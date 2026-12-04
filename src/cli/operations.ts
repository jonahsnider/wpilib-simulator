// Operations shared by the CLI commands and the MCP tools. Each one is defined once, with a Schema
// for its parameters and result, so both interfaces get the same names, descriptions, and validation.
import { connect as tcpConnect } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Schema } from 'effect';
import { Diagnostic } from 'nostics';
import { diagnostics } from '../diagnostics.ts';
import { SimClient, type RobotMode, type SimMessage } from '../index.ts';

export const DEFAULT_URL = 'ws://localhost:3300/wpilibws';
// Another client may be finishing a short command, so retry before reporting the simulator as busy.
const BUSY_RETRY_MS = 3000;
const MAX_WATCH_MESSAGES = 1000;
const ROBOT_MODE_NAMES = ['unknown', 'autonomous', 'teleoperated', 'utility'] as const;

export interface OperationContext {
	/** Aborted when the command is interrupted, ex. by Ctrl+C. */
	readonly signal: AbortSignal;
	/** Receives streamed results, ex. each message `watch` sees. When set, they aren't collected in the result. */
	readonly onMessage?: (message: WatchedMessage) => void;
}

export interface Operation<P extends Schema.Struct.Fields = any, S extends Schema.Struct.Fields = any> {
	readonly name: string;
	readonly description: string;
	readonly parameters: P;
	readonly success: S;
	/** Parameters the CLI takes as positional arguments, in order. */
	readonly positionals?: readonly (keyof P & string)[];
	/** The operation only reads from the simulator. */
	readonly readOnly?: boolean;
	readonly run: (
		url: string,
		params: Schema.Struct.Type<P>,
		context: OperationContext,
	) => Promise<Schema.Struct.Type<S>>;
	/** Plain-text output for the CLI. */
	readonly format: (result: Schema.Struct.Type<S>) => string;
	/** Plain-text output for each streamed message. */
	readonly formatMessage?: (message: WatchedMessage) => string;
}

function operation<P extends Schema.Struct.Fields, S extends Schema.Struct.Fields>(
	op: Operation<P, S>,
): Operation<P, S> {
	return op;
}

function optional<S extends Schema.Top>(schema: S, description: string) {
	return Schema.optionalKey(schema).annotate({ description });
}

const DeviceData = Schema.Record(Schema.String, Schema.Unknown);
const Device = {
	type: Schema.String.annotate({ description: 'Message type, ex. PWM, DIO, Joystick, or SimDevice' }),
	device: Schema.String.annotate({ description: 'Device name, ex. 0 for PWM channel 0. Empty for DriverStation' }),
};
const RobotModeName = Schema.Literals(['autonomous', 'teleoperated', 'utility']);
const Station = Schema.Literals(['red1', 'red2', 'red3', 'blue1', 'blue2', 'blue3']);
const Pov = Schema.Literals([
	'centered',
	'up',
	'right-up',
	'right',
	'right-down',
	'down',
	'left-down',
	'left',
	'left-up',
]);
const OpMode = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	group: Schema.String,
	description: Schema.String,
	robotMode: Schema.String,
});
const Watched = Schema.Struct({
	time: Schema.Finite.annotate({ description: 'Seconds since watching started' }),
	type: Schema.String,
	device: Schema.String,
	data: DeviceData.annotate({ description: 'The values that changed' }),
});
type WatchedMessage = typeof Watched.Type;

const status = operation({
	name: 'status',
	description:
		"Show the Driver Station state: enabled, robot mode, OpMode, station, and match time. The simulator doesn't report game data",
	readOnly: true,
	parameters: {},
	success: {
		url: Schema.String,
		wpilibVersion: Schema.Finite,
		enabled: Schema.Boolean,
		robotMode: Schema.String,
		opMode: Schema.String.annotate({
			description: 'ID of the selected OpMode, or empty for none. Always empty in 2026',
		}),
		estop: Schema.Boolean,
		fms: Schema.Boolean,
		dsAttached: Schema.Boolean,
		station: Schema.String,
		matchTime: Schema.Finite.annotate({ description: 'Seconds left in the match period, or -1 for no match' }),
		opModes: Schema.Array(OpMode).annotate({
			description: 'OpModes the robot program registered. Always empty in 2026',
		}),
	},
	async run(url) {
		await using client = await connect(url);
		const ds = client.getDevice('DriverStation', '') ?? {};
		return {
			url,
			wpilibVersion: client.wpilibVersion,
			enabled: ds['>enabled'] ?? false,
			robotMode: currentRobotMode(client),
			opMode: ds['>opMode'] === '0' ? '' : (ds['>opMode'] ?? ''),
			estop: ds['>estop'] ?? false,
			fms: ds['>fms'] ?? false,
			dsAttached: ds['>ds'] ?? false,
			station: ds['>station'] ?? 'unknown',
			matchTime: ds['>match_time'] ?? -1,
			opModes: (ds['<opModes'] ?? []).map(({ id, name, group, description, robotMode }) => ({
				id,
				name,
				group,
				description,
				robotMode: ROBOT_MODE_NAMES[robotMode],
			})),
		};
	},
	format(result) {
		const selected = result.opModes.find((option) => option.id === result.opMode);
		const rows: [string, string][] = [
			['Enabled', yesNo(result.enabled)],
			['Robot mode', result.robotMode],
		];
		if (result.wpilibVersion === 2027) {
			rows.push(['OpMode', selected ? `${selected.name} (ID ${selected.id})` : result.opMode || 'none']);
		}
		rows.push(
			['E-stopped', yesNo(result.estop)],
			['FMS attached', yesNo(result.fms)],
			['DS attached', yesNo(result.dsAttached)],
			['Station', result.station],
			['Match time', String(result.matchTime)],
		);
		let text = `WPILib ${result.wpilibVersion} simulator at ${result.url}\n${table(rows.map(([key, value]) => [`${key}:`, value]))}`;
		if (result.wpilibVersion === 2027) {
			text += result.opModes.length
				? `\n\nOpModes:\n${table([
						['ID', 'Name', 'Robot mode', 'Group', 'Description'],
						...result.opModes.map((o) => [o.id, o.name, o.robotMode, o.group, o.description]),
					])}`
				: '\n\nThe robot program has no OpModes.';
		}
		return text;
	},
});

const devices = operation({
	name: 'devices',
	description:
		'List devices and their data. Lists only devices robot code initialized, plus ones without an init flag, ex. DriverStation and Joystick',
	readOnly: true,
	parameters: {
		type: optional(Schema.String, 'Only list devices with this message type, ex. PWM'),
		all: optional(Schema.Boolean, 'Include ports robot code never initialized'),
	},
	success: { devices: Schema.Array(Schema.Struct({ ...Device, data: DeviceData })) },
	async run(url, { type, all }) {
		await using client = await connect(url);
		const result = [];
		for (const [deviceType, byName] of client.devices) {
			if (type !== undefined && deviceType !== type) continue;
			for (const [device, data] of byName) {
				if (all || isInitialized(client, deviceType, device, data)) {
					result.push({ type: deviceType, device, data });
				}
			}
		}
		return { devices: result };
	},
	format: ({ devices }) =>
		devices.length
			? table(devices.map(({ type, device, data }) => [type, device || '""', JSON.stringify(data)]))
			: 'No devices match.',
});

const get = operation({
	name: 'get',
	description: "Show one device's data, ex. type PWM and device 0",
	readOnly: true,
	positionals: ['type', 'device'],
	parameters: Device,
	success: { ...Device, data: DeviceData },
	async run(url, { type, device }) {
		await using client = await connect(url);
		const data = client.devices.get(type)?.get(device);
		if (!data) {
			throw diagnostics.SIM_L0003({ type, device });
		}
		return { type, device, data };
	},
	format: ({ data }) => table(Object.entries(data).map(([key, value]) => [key, JSON.stringify(value)])),
});

const enable = operation({
	name: 'enable',
	description:
		'Enable the robot, optionally setting the robot mode or selecting an OpMode first. The robot stays enabled after the command exits',
	parameters: {
		mode: optional(RobotModeName, 'Robot mode to enable in. Defaults to the current mode'),
		opmode: optional(
			Schema.String,
			"Name or ID of the OpMode to select (WPILib 2027 only). Also sets the robot mode to the OpMode's",
		),
	},
	success: {
		robotMode: Schema.String,
		opMode: Schema.optionalKey(Schema.Struct({ id: Schema.String, name: Schema.String })),
	},
	async run(url, { mode, opmode }) {
		await using client = await connect(url);
		let selected: { id: string; name: string; robotMode: number } | undefined;
		if (opmode !== undefined) {
			if (client.wpilibVersion !== 2027) {
				throw diagnostics.SIM_C0003({ version: client.wpilibVersion });
			}
			const options = client.getDevice('DriverStation', '')?.['<opModes'] ?? [];
			// An ID is unique, so it wins over an OpMode named like another's ID.
			const byId = options.find((option) => option.id === opmode);
			const matches = byId ? [byId] : options.filter((option) => option.name === opmode);
			if (matches.length === 0) {
				throw diagnostics.SIM_L0004({
					opMode: opmode,
					available: options.map((option) => `${option.name} (ID ${option.id})`),
				});
			}
			if (matches.length > 1) {
				throw diagnostics.SIM_L0005({ opMode: opmode, ids: matches.map((option) => option.id) });
			}
			selected = matches[0]!;
			if (mode !== undefined && ROBOT_MODE_NAMES[selected.robotMode] !== mode) {
				throw diagnostics.SIM_L0006({
					opMode: selected.name,
					opModeRobotMode: ROBOT_MODE_NAMES[selected.robotMode],
					robotMode: mode,
				});
			}
			client.setOpMode(selected.id);
		} else if (mode !== undefined) {
			client.setRobotMode(mode);
		}
		client.setEnabled(true);
		return {
			robotMode: selected ? ROBOT_MODE_NAMES[selected.robotMode] : (mode ?? currentRobotMode(client)),
			...(selected && { opMode: { id: selected.id, name: selected.name } }),
		};
	},
	format: ({ robotMode, opMode }) =>
		`Enabled the robot in ${robotMode} mode${opMode ? ` with OpMode ${opMode.name} (ID ${opMode.id})` : ''}.`,
});

const disable = operation({
	name: 'disable',
	description: 'Disable the robot',
	parameters: {},
	success: {},
	async run(url) {
		await using client = await connect(url);
		client.setEnabled(false);
		return {};
	},
	format: () => 'Disabled the robot.',
});

const estop = operation({
	name: 'estop',
	description: 'Emergency stop the robot, or clear the emergency stop',
	parameters: { clear: optional(Schema.Boolean, 'Clear the emergency stop instead') },
	success: { estop: Schema.Boolean },
	async run(url, { clear }) {
		await using client = await connect(url);
		client.setEStop(!clear);
		return { estop: !clear };
	},
	format: ({ estop }) => (estop ? 'Emergency stopped the robot.' : 'Cleared the emergency stop.'),
});

const ds = operation({
	name: 'ds',
	description: 'Set Driver Station values other than the enabled state and robot mode',
	parameters: {
		station: optional(Station, 'Alliance station'),
		matchTime: optional(
			Schema.Finite,
			'Match time in seconds; -1 means no match. Only the simulation GUI counts it down while the robot is enabled. Without the GUI, it stays at this value',
		),
		gameData: optional(Schema.String, 'Game-specific message'),
		fms: optional(Schema.Boolean, 'Whether the Driver Station reports an FMS connection'),
	},
	success: {
		station: Schema.optionalKey(Schema.String),
		matchTime: Schema.optionalKey(Schema.Finite),
		gameData: Schema.optionalKey(Schema.String),
		fms: Schema.optionalKey(Schema.Boolean),
	},
	async run(url, params) {
		if (Object.keys(params).length === 0) {
			throw diagnostics.SIM_L0007();
		}
		await using client = await connect(url);
		if (params.station !== undefined) client.setStation(params.station);
		if (params.matchTime !== undefined) client.setMatchTime(params.matchTime);
		if (params.gameData !== undefined) client.setGameData(params.gameData);
		if (params.fms !== undefined) client.setFmsAttached(params.fms);
		return params;
	},
	format: (result) => {
		const changes = [
			result.station !== undefined && `station to ${result.station}`,
			result.matchTime !== undefined && `match time to ${result.matchTime}`,
			result.gameData !== undefined && `game data to ${JSON.stringify(result.gameData)}`,
			result.fms !== undefined && `FMS attached to ${yesNo(result.fms)}`,
		].filter(Boolean);
		return `Set ${changes.join(', ')}.`;
	},
});

const joystick = operation({
	name: 'joystick',
	description:
		"Set a joystick's axes, buttons, and POVs. Inputs left out are cleared, and the joystick keeps these inputs after the command exits",
	positionals: ['index'],
	parameters: {
		index: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 5 })).annotate({
			description: 'Joystick port, from 0 to 5',
		}),
		axes: optional(Schema.Array(Schema.Finite), 'Axis values from -1 to 1, ex. 0.5,-0.25'),
		buttons: optional(
			Schema.Array(Schema.Boolean),
			'Button states, true when pressed. Index 0 is button 0 in WPILib 2027 and button 1 in 2026',
		),
		povs: optional(Schema.Array(Pov), 'POV (D-pad) directions, ex. up or left-down'),
	},
	success: {
		index: Schema.Finite,
		axes: Schema.Array(Schema.Finite),
		buttons: Schema.Array(Schema.Boolean),
		povs: Schema.Array(Schema.String),
	},
	async run(url, { index, axes = [], buttons = [], povs = [] }) {
		await using client = await connect(url);
		client.setJoystick(index, { axes, buttons, povs });
		return { index, axes, buttons, povs };
	},
	format: ({ index, axes, buttons, povs }) =>
		`Set joystick ${index}: axes [${axes.join(', ')}], buttons [${buttons.map(Number).join(', ')}], POVs [${povs.join(', ')}].`,
});

const send = operation({
	name: 'send',
	description: 'Send a raw message to the simulator, ex. to set an analog input voltage or a SimDevice input',
	positionals: ['type', 'device', 'data'],
	parameters: {
		...Device,
		data: DeviceData.annotate({
			description: 'Values to set, keyed with their direction prefix, ex. {">voltage": 2.5}',
		}),
	},
	success: { ...Device, data: DeviceData },
	async run(url, { type, device, data }) {
		await using client = await connect(url);
		client.send(type as never, device, data as never);
		return { type, device, data };
	},
	format: ({ type, device, data }) => `Sent ${type} ${device || '""'} ${JSON.stringify(data)}.`,
});

const wait = operation({
	name: 'wait',
	description: "Wait until a device's value equals the given value, ex. a SimDevice's <position reaching 10",
	readOnly: true,
	positionals: ['type', 'device', 'key'],
	parameters: {
		...Device,
		key: Schema.String.annotate({ description: 'Data key with its direction prefix, ex. <speed' }),
		until: Schema.Unknown.annotate({ description: 'Value to wait for, compared as JSON' }),
		timeout: optional(Schema.Finite.check(Schema.isGreaterThan(0)), 'Seconds to wait before failing. Defaults to 10'),
	},
	success: {
		...Device,
		key: Schema.String,
		value: Schema.Unknown,
		seconds: Schema.Finite.annotate({ description: 'Seconds the value took to match' }),
	},
	async run(url, { type, device, key, until, timeout = 10 }, { signal }) {
		await using client = await connect(url);
		const start = performance.now();
		const read = () => client.devices.get(type)?.get(device)?.[key];
		if (!isDeepStrictEqual(read(), until)) {
			const match = client.events.once('message', () => isDeepStrictEqual(read(), until));
			try {
				await Promise.race([match, setTimeout(timeout * 1000, undefined, { signal })]);
			} finally {
				match.off();
			}
			if (!isDeepStrictEqual(read(), until)) {
				throw diagnostics.SIM_L0008({ type, device, key, expected: until, value: read(), timeout });
			}
		}
		return { type, device, key, value: read(), seconds: round((performance.now() - start) / 1000) };
	},
	format: ({ type, device, key, value, seconds }) =>
		`${type} ${device || '""'} ${key} is ${JSON.stringify(value)} after ${seconds} s.`,
});

const watch = operation({
	name: 'watch',
	description: `Watch the changes the simulator reports for a while. The CLI prints every change as it arrives; the MCP tool returns up to ${MAX_WATCH_MESSAGES}`,
	readOnly: true,
	parameters: {
		type: optional(Schema.String, 'Only watch devices with this message type, ex. PWM'),
		device: optional(Schema.String, 'Only watch the device with this name'),
		duration: optional(Schema.Finite.check(Schema.isGreaterThan(0)), 'Seconds to watch. Defaults to 5'),
	},
	success: {
		messages: Schema.Array(Watched),
		truncated: Schema.Boolean.annotate({ description: `More than ${MAX_WATCH_MESSAGES} messages arrived` }),
	},
	async run(url, { type, device, duration = 5 }, { signal, onMessage }) {
		await using client = await connect(url);
		const start = performance.now();
		const messages: WatchedMessage[] = [];
		let truncated = false;
		const listener = ({ data: message }: { data: SimMessage }) => {
			if ((type !== undefined && message.type !== type) || (device !== undefined && message.device !== device)) {
				return;
			}
			const watched = { time: round((performance.now() - start) / 1000), ...pick(message) };
			if (onMessage) {
				onMessage(watched);
			} else if (messages.length < MAX_WATCH_MESSAGES) {
				messages.push(watched);
			} else {
				truncated = true;
			}
		};
		client.events.on('message', listener);
		try {
			await setTimeout(duration * 1000, undefined, { signal }).catch(() => {});
		} finally {
			client.events.off('message', listener);
		}
		return { messages, truncated };
	},
	format: ({ messages, truncated }) =>
		messages.map(formatWatched).join('\n') + (truncated ? `\nStopped after ${MAX_WATCH_MESSAGES} messages.` : ''),
	formatMessage: formatWatched,
});

export const operations: readonly Operation[] = [
	status,
	devices,
	get,
	enable,
	disable,
	estop,
	ds,
	joystick,
	send,
	wait,
	watch,
];

/** Connect without disabling on close, since commands leave the robot as they set it. */
async function connect(url: string, deadline = performance.now() + BUSY_RETRY_MS): Promise<SimClient> {
	try {
		return await SimClient.connect({ url, disableOnClose: false });
	} catch (error) {
		if (!(error instanceof Diagnostic) || error.name !== 'SIM_C0001') {
			throw error;
		}
		// The server refuses a second client with HTTP 409, which WebSocket reports like any other failure.
		if (!(await isListening(url))) {
			throw diagnostics.SIM_L0001({ url, cause: error });
		}
		if (performance.now() >= deadline) {
			throw diagnostics.SIM_L0002({ url, cause: error });
		}
		await setTimeout(200);
		return connect(url, deadline);
	}
}

function isListening(url: string): Promise<boolean> {
	const { hostname, port, protocol } = new URL(url);
	return new Promise((resolve) => {
		const socket = tcpConnect({
			host: hostname.replace(/^\[|\]$/g, ''),
			port: Number(port || (protocol === 'wss:' ? 443 : 80)),
		});
		socket.once('connect', () => {
			socket.destroy();
			resolve(true);
		});
		socket.once('error', () => resolve(false));
	});
}

function isInitialized(client: SimClient, type: string, device: string, data: Readonly<Record<string, unknown>>) {
	// The server doesn't send `<init` for solenoids, so use their PCM's. Their device names are `<pcm>,<channel>`.
	if (type === 'Solenoid') {
		return client.getDevice('CTREPCM', device.split(',')[0]!)?.['<init'] === true;
	}
	return data['<init'] !== false;
}

function currentRobotMode(client: SimClient): RobotMode | 'unknown' {
	const ds = client.getDevice('DriverStation', '') ?? {};
	if (client.wpilibVersion === 2027) {
		return ROBOT_MODE_NAMES[ds['>robotMode'] ?? 0];
	}
	return ds['>test'] ? 'utility' : ds['>autonomous'] ? 'autonomous' : 'teleoperated';
}

function formatWatched({ time, type, device, data }: WatchedMessage): string {
	return `${time.toFixed(3)}s  ${type} ${device || '""'}  ${JSON.stringify(data)}`;
}

function pick({ type, device, data }: SimMessage) {
	return { type, device, data };
}

function table(rows: readonly (readonly string[])[]): string {
	const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column]?.length ?? 0))) ?? [];
	return rows
		.map((row) =>
			row
				.map((cell, column) => cell.padEnd(widths[column]!))
				.join('  ')
				.trimEnd(),
		)
		.join('\n');
}

function yesNo(value: boolean): string {
	return value ? 'yes' : 'no';
}

function round(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}
