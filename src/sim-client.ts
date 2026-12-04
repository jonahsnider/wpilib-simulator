import Emittery, { type ReadonlyEmittery } from 'emittery';
import { diagnostics } from './diagnostics.ts';
import type { Wpilib2026DataMap } from './generated/wpilib-2026.ts';
import type { Wpilib2027DataMap } from './generated/wpilib-2027.ts';

/** The WPILib release a simulator runs, detected when the client connects. */
export type WpilibVersion = 2026 | 2027;

/**
 * Data for each message type sent by a WPILib 2026 or 2027 simulator, keyed by the message `type`.
 * Each type has the keys from both years, ex. `DriverStation` has 2027's `<opModes`.
 */
export type WpilibDataMap = {
	[K in keyof Wpilib2026DataMap | keyof Wpilib2027DataMap]: (K extends keyof Wpilib2026DataMap
		? Wpilib2026DataMap[K]
		: unknown) &
		(K extends keyof Wpilib2027DataMap ? Wpilib2027DataMap[K] : unknown);
};

/** A message from the simulator. `data` holds only the values that changed. */
export interface SimMessage {
	readonly type: string;
	readonly device: string;
	readonly data: Readonly<Record<string, unknown>>;
}

/** How the WebSocket connection closed. */
export interface SimCloseInfo {
	readonly code: number;
	readonly reason: string;
}

/** Events emitted by {@link SimClient.events}. */
export interface SimClientEvents {
	/** Every valid message from the simulator, emitted after it's merged into the client's device state. */
	message: SimMessage;
	/** The connection closed. */
	close: SimCloseInfo;
}

/** Options for {@link SimClient.connect}. */
export interface SimClientOptions {
	/** WebSocket URL of the simulator. Defaults to `ws://localhost:3300/wpilibws`. */
	url?: string;
	/**
	 * Disable the robot when {@link SimClient.close} is called. Defaults to `true`.
	 *
	 * The simulator keeps its state when a client disconnects, so without this, the robot stays enabled.
	 * This can't help when the process exits without calling `close()`.
	 */
	disableOnClose?: boolean;
}

/** Robot mode. 2026 calls utility mode "test" mode. */
export type RobotMode = 'autonomous' | 'teleoperated' | 'utility';

/** Alliance station. */
export type AllianceStation = 'red1' | 'red2' | 'red3' | 'blue1' | 'blue2' | 'blue3';

/** Direction of a joystick POV (D-pad). */
export type PovDirection =
	| 'centered'
	| 'up'
	| 'right-up'
	| 'right'
	| 'right-down'
	| 'down'
	| 'left-down'
	| 'left'
	| 'left-up';

/**
 * Inputs for a simulated joystick. Each array replaces the joystick's previous array.
 * Buttons are indexed from 0 on the wire: index 0 is button 0 in 2027 and button 1 in 2026.
 */
export interface JoystickInputs {
	/** Axis values, from -1 to 1. */
	axes?: readonly number[];
	/** Button states, `true` when pressed. */
	buttons?: readonly boolean[];
	/** POV directions. */
	povs?: readonly PovDirection[];
}

const DEFAULT_URL = 'ws://localhost:3300/wpilibws';
// The server sends every device's initial state in one burst, but not the Driver Station first.
// connect() resolves once no new device has appeared for this long.
const INITIAL_STATE_SETTLE_MS = 50;
const MAX_JOYSTICKS = 6;
const ROBOT_MODES = { autonomous: 1, teleoperated: 2, utility: 3 } as const;
// [2027 HAL_JoystickPOV bitmask, 2026 angle in degrees]
const POVS: Record<PovDirection, readonly [number, number]> = {
	centered: [0, -1],
	up: [1, 0],
	'right-up': [3, 45],
	right: [2, 90],
	'right-down': [6, 135],
	down: [4, 180],
	'left-down': [12, 225],
	left: [8, 270],
	'left-up': [9, 315],
};

type JoystickWireInputs = { '>axes': number[]; '>buttons': boolean[]; '>povs': number[] };

/**
 * A client for a robot program's simulator WebSocket server (`halsim_ws_server`), for WPILib 2026 and 2027.
 *
 * The client keeps the latest data for every device the simulator reports. Changes made with the
 * Driver Station and joystick setters in the same microtask are sent together, followed by `>new_data`
 * so robot code sees them at once.
 */
export class SimClient implements AsyncDisposable {
	/** Connect to a simulator. Resolves once the simulator has sent the initial state of every device. */
	static async connect(options: SimClientOptions = {}): Promise<SimClient> {
		const url = options.url ?? DEFAULT_URL;
		let socket: WebSocket;
		try {
			socket = new WebSocket(url);
		} catch (cause) {
			throw diagnostics.SIM_C0006({ url, cause });
		}
		const client = new SimClient(socket, options.disableOnClose ?? true);
		try {
			await client.#ready.promise;
		} catch (cause) {
			throw diagnostics.SIM_C0001({ url, cause });
		}
		return client;
	}

	/** Events for messages from the simulator and for the connection closing. Listeners run on a later microtask. */
	readonly events: ReadonlyEmittery<SimClientEvents>;
	/** Settles when the connection closes. */
	readonly closed: Promise<SimCloseInfo>;

	readonly #socket: WebSocket;
	readonly #disableOnClose: boolean;
	readonly #emitter = new Emittery<SimClientEvents>();
	readonly #ready = Promise.withResolvers<void>();
	readonly #devices = new Map<string, Map<string, Readonly<Record<string, unknown>>>>();
	readonly #joystickInputs = new Map<string, JoystickWireInputs>();
	readonly #pendingJoysticks = new Set<string>();
	#pendingDriverStation: Record<string, unknown> = {};
	#flushScheduled = false;
	#closing = false;
	#version: WpilibVersion | undefined;
	#settleTimer: ReturnType<typeof setTimeout> | undefined;
	#settled = false;

	private constructor(socket: WebSocket, disableOnClose: boolean) {
		this.#socket = socket;
		this.#disableOnClose = disableOnClose;
		this.events = this.#emitter;

		const closed = Promise.withResolvers<SimCloseInfo>();
		this.closed = closed.promise;
		// Bun and Deno say why a connection failed, ex. the HTTP 409 for a second client. Node's error is empty.
		let error: unknown;
		socket.addEventListener('error', (event) => {
			error ??= 'error' in event ? event.error : undefined;
			// Node 22 doesn't close a connection that fails to open, so reject here too.
			this.#ready.reject(error ?? new Error("The connection couldn't open"));
		});
		socket.addEventListener('message', (event) => this.#handleMessage(event.data));
		socket.addEventListener('close', (event) => {
			this.#closing = true;
			clearTimeout(this.#settleTimer);
			const info = { code: event.code, reason: event.reason };
			this.#ready.reject(error ?? new Error(`The connection closed with code ${event.code}`));
			closed.resolve(info);
			this.#emit('close', info);
		});
		// A rejected connect() is the only signal for a connection that never opens.
		this.#ready.promise.catch(() => {});
	}

	/** The WPILib release the simulator runs. */
	get wpilibVersion(): WpilibVersion {
		return this.#version!;
	}

	/**
	 * Every device the simulator has reported, by message type and then device name.
	 * A device's data object is replaced, not mutated, when any of its values change.
	 * The simulator reports every port, including ones robot code hasn't initialized (`"<init": false`).
	 */
	get devices(): ReadonlyMap<string, ReadonlyMap<string, Readonly<Record<string, unknown>>>> {
		return this.#devices;
	}

	/** Get the latest data for a device, ex. `getDevice('DriverStation', '')` or `getDevice('PWM', '0')`. */
	getDevice<K extends keyof WpilibDataMap>(type: K, device: string): Readonly<WpilibDataMap[K]> | undefined {
		return this.#devices.get(type)?.get(device) as WpilibDataMap[K] | undefined;
	}

	/** Send a message right away. Use this for inputs without a setter, ex. an analog input's voltage. */
	send<K extends keyof WpilibDataMap>(type: K, device: string, data: WpilibDataMap[K]): void {
		this.#assertOpen();
		this.#socket.send(JSON.stringify({ type, device, data }));
	}

	/** Enable or disable the robot. */
	setEnabled(enabled: boolean): void {
		this.#queueDriverStation({ '>enabled': enabled });
	}

	/** Set the robot mode. This is independent of whether the robot is enabled. */
	setRobotMode(mode: RobotMode): void {
		this.#queueDriverStation(
			this.wpilibVersion === 2027
				? { '>robotMode': ROBOT_MODES[mode] }
				: { '>autonomous': mode === 'autonomous', '>test': mode === 'utility' },
		);
	}

	/**
	 * Select an OpMode by its ID from the `<opModes` list, or `''` for none. Only WPILib 2027 has OpModes.
	 * This also sets the robot mode to the OpMode's, since robot code only sees an OpMode that matches
	 * the current robot mode. Simulators that don't send `<opModes` accept any ID.
	 */
	setOpMode(id: string): void {
		if (this.wpilibVersion !== 2027) {
			throw diagnostics.SIM_C0003({ version: this.wpilibVersion });
		}
		const options = this.getDevice('DriverStation', '')?.['<opModes'];
		const opMode = options?.find((option) => option.id === id);
		if (options && !opMode && id !== '' && id !== '0') {
			throw diagnostics.SIM_C0005({ id, available: options.map((option) => option.id) });
		}
		this.#queueDriverStation(opMode ? { '>opMode': id, '>robotMode': opMode.robotMode } : { '>opMode': id });
	}

	/** Set whether the robot is emergency stopped. */
	setEStop(stopped: boolean): void {
		this.#queueDriverStation({ '>estop': stopped });
	}

	/** Set whether the Driver Station reports an FMS connection. */
	setFmsAttached(attached: boolean): void {
		this.#queueDriverStation({ '>fms': attached });
	}

	/** Set whether a Driver Station is attached. */
	setDsAttached(attached: boolean): void {
		this.#queueDriverStation({ '>ds': attached });
	}

	/** Set the alliance station. */
	setStation(station: AllianceStation): void {
		this.#queueDriverStation({ '>station': station });
	}

	/**
	 * Set the match time in seconds; -1 means no match. Only the simulation GUI counts it down while the robot is
	 * enabled. Without the GUI, it stays at this value.
	 */
	setMatchTime(seconds: number): void {
		this.#queueDriverStation({ '>match_time': seconds });
	}

	/** Set the game-specific message. */
	setGameData(gameData: string): void {
		this.#queueDriverStation({ '>game_data': gameData });
	}

	/**
	 * Set a joystick's inputs. Arrays you pass replace the joystick's previous ones; arrays you
	 * leave out keep their last value.
	 */
	setJoystick(index: number, inputs: JoystickInputs): void {
		if (!Number.isInteger(index) || index < 0 || index >= MAX_JOYSTICKS) {
			throw diagnostics.SIM_C0004({ index });
		}
		const device = String(index);
		const next = { ...(this.#joystickInputs.get(device) ?? { '>axes': [], '>buttons': [], '>povs': [] }) };
		if (inputs.axes) next['>axes'] = [...inputs.axes];
		if (inputs.buttons) next['>buttons'] = [...inputs.buttons];
		if (inputs.povs) {
			const encoding = this.wpilibVersion === 2027 ? 0 : 1;
			next['>povs'] = inputs.povs.map((direction) => POVS[direction][encoding]);
		}
		this.#joystickInputs.set(device, next);
		this.#pendingJoysticks.add(device);
		this.#queueDriverStation({});
	}

	/** Close the connection, disabling the robot first unless `disableOnClose` was `false`. */
	async close(): Promise<SimCloseInfo> {
		if (!this.#closing) {
			if (this.#disableOnClose) {
				this.#pendingDriverStation['>enabled'] = false;
			}
			this.#flush();
			this.#closing = true;
			// Queued messages are sent before the close handshake starts.
			this.#socket.close(1000);
		}
		return this.closed;
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	#handleMessage(raw: unknown): void {
		const message = parseMessage(raw);
		if (!message) {
			return;
		}
		// The initial Driver Station state includes `>autonomous`. 2027 sends `>robotMode` with it.
		if (this.#version === undefined && message.type === 'DriverStation' && '>autonomous' in message.data) {
			this.#version = '>robotMode' in message.data ? 2027 : 2026;
		}
		const isNewDevice = this.#merge(message);
		if (!this.#settled && this.#version !== undefined && (isNewDevice || this.#settleTimer === undefined)) {
			clearTimeout(this.#settleTimer);
			this.#settleTimer = setTimeout(() => {
				this.#settled = true;
				this.#ready.resolve();
			}, INITIAL_STATE_SETTLE_MS);
		}
		this.#emit('message', message);
	}

	/** Returns whether the message is the first from its device. */
	#merge({ type, device, data }: SimMessage): boolean {
		let devices = this.#devices.get(type);
		if (!devices) {
			devices = new Map();
			this.#devices.set(type, devices);
		}
		const previous = devices.get(device);
		// The server's joystick echo doesn't carry the inputs it received: 2026 and 2027 always send
		// empty `>buttons`, and 2027 alpha 8 also sends empty `>axes` and `>povs`. Report the inputs
		// this client sent instead.
		const sent: Record<string, unknown> | undefined =
			type === 'Joystick' ? this.#joystickInputs.get(device) : undefined;
		let next: Record<string, unknown> | undefined;
		for (const [key, received] of Object.entries(data)) {
			const value = sent && key in sent ? sent[key] : received;
			if (previous && key in previous && jsonEqual(previous[key], value)) {
				continue;
			}
			next ??= { ...previous };
			next[key] = value;
		}
		if (next || !previous) {
			devices.set(device, next ?? {});
		}
		return !previous;
	}

	#emit<K extends keyof SimClientEvents>(event: K, data: SimClientEvents[K]): void {
		// Emittery calls listeners asynchronously and rejects if one throws. Rethrow so the error isn't lost.
		this.#emitter.emit(event, data).catch((error: unknown) => {
			queueMicrotask(() => {
				throw error;
			});
		});
	}

	#queueDriverStation(data: Record<string, unknown>): void {
		this.#assertOpen();
		Object.assign(this.#pendingDriverStation, data);
		if (!this.#flushScheduled) {
			this.#flushScheduled = true;
			queueMicrotask(() => this.#flush());
		}
	}

	#flush(): void {
		this.#flushScheduled = false;
		const hasPending = this.#pendingJoysticks.size > 0 || Object.keys(this.#pendingDriverStation).length > 0;
		if (!hasPending || this.#closing) {
			return;
		}
		// Joystick data reaches robot code only after a Driver Station message with `>new_data`.
		for (const device of this.#pendingJoysticks) {
			this.#socket.send(JSON.stringify({ type: 'Joystick', device, data: this.#joystickInputs.get(device) }));
		}
		this.#socket.send(
			JSON.stringify({ type: 'DriverStation', device: '', data: { ...this.#pendingDriverStation, '>new_data': true } }),
		);
		this.#pendingJoysticks.clear();
		this.#pendingDriverStation = {};
	}

	#assertOpen(): void {
		if (this.#closing) {
			throw diagnostics.SIM_C0002();
		}
	}
}

// Validates the envelope as the protocol requires. Data values aren't checked.
function parseMessage(raw: unknown): SimMessage | undefined {
	if (typeof raw !== 'string') {
		return undefined;
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (
		isObject(value) &&
		typeof value['type'] === 'string' &&
		typeof value['device'] === 'string' &&
		isObject(value['data'])
	) {
		return value as unknown as SimMessage;
	}
	return undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function jsonEqual(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) {
		return true;
	}
	if (Array.isArray(a)) {
		return Array.isArray(b) && a.length === b.length && a.every((value, i) => jsonEqual(value, b[i]));
	}
	if (!isObject(a) || !isObject(b)) {
		return false;
	}
	const keys = Object.keys(a);
	return keys.length === Object.keys(b).length && keys.every((key) => key in b && jsonEqual(a[key], b[key]));
}
