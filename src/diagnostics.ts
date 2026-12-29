import { defineDiagnostics } from 'nostics';

const ISSUES_URL = 'https://github.com/jonahsnider/wpilib-simulator/issues';

/**
 * Stable codes for errors callers can act on. `SIM_C` codes come from `SimClient`, and `SIM_L` codes
 * from the CLI and MCP server. Published codes must not be reused for a different error.
 */
export const diagnostics = defineDiagnostics({
	codes: {
		SIM_C0001: {
			why: (p: { url: string }) => `Couldn't connect to the simulator at ${p.url}`,
			fix: "Start the robot program's simulation with the WebSocket server (halsim_ws_server) enabled, check the URL, and close any other client, since the simulator accepts one at a time.",
		},
		SIM_C0002: {
			why: 'The client is closed',
			fix: 'Connect a new client with SimClient.connect().',
		},
		SIM_C0003: {
			why: (p: { version: number }) => `OpModes require WPILib 2027, but the simulator runs WPILib ${p.version}`,
			fix: 'Set the robot mode instead of selecting an OpMode.',
		},
		SIM_C0004: {
			why: (p: { index: number }) => `Joystick index ${p.index} is out of range`,
			fix: 'Use an integer from 0 to 5.',
		},
		SIM_C0005: {
			why: (p: { id: string }) => `The robot program has no OpMode with ID ${p.id}`,
			fix: (p: { available: readonly string[] }) =>
				p.available.length
					? `Use an ID from the Driver Station's <opModes list: ${p.available.join(', ')}.`
					: 'The robot program registered no OpModes, so select none with an empty ID.',
		},
		SIM_C0006: {
			why: (p: { url: string }) => `Invalid simulator URL "${p.url}"`,
			fix: 'Use a WebSocket URL, ex. ws://localhost:3300/wpilibws.',
		},
		SIM_L0001: {
			why: (p: { url: string }) => `No simulator is listening at ${p.url}`,
			fix: "Start the robot program's simulation with the WebSocket server (halsim_ws_server) enabled, or set --url to the simulator's address.",
		},
		SIM_L0002: {
			why: (p: { url: string }) => `Another client is connected to the simulator at ${p.url}`,
			fix: 'Stop the other client, ex. a running watch command, a dashboard, or a script using SimClient, then retry. The simulator accepts one client at a time.',
		},
		SIM_L0003: {
			why: (p: { type: string; device: string }) => `The simulator has no ${p.type} device named "${p.device}"`,
			fix: 'List the devices the simulator reports with `devices --all`.',
		},
		SIM_L0004: {
			why: (p: { opMode: string }) => `No OpMode is named "${p.opMode}" or has that ID`,
			fix: (p: { available: readonly string[] }) =>
				p.available.length
					? `Use one of the robot program's OpModes: ${p.available.join(', ')}.`
					: 'The robot program registered no OpModes. Set the robot mode with --mode instead.',
			data: (p: { available: readonly string[] }) => ({ available: p.available }),
		},
		SIM_L0005: {
			why: (p: { opMode: string }) => `Several OpModes are named "${p.opMode}"`,
			fix: (p: { ids: readonly string[] }) => `Select one by its ID instead: ${p.ids.join(', ')}.`,
		},
		SIM_L0006: {
			why: (p: { opMode: string; opModeRobotMode: string; robotMode: string }) =>
				`OpMode ${p.opMode} runs in ${p.opModeRobotMode} mode, not ${p.robotMode}`,
			fix: "Leave out --mode, since selecting an OpMode also sets the robot mode to the OpMode's.",
		},
		SIM_L0007: {
			why: 'No Driver Station value to set',
			fix: 'Pass at least one of --station, --match-time, --game-data, or --fms.',
		},
		SIM_L0008: {
			why: (p: { type: string; device: string; key: string; expected: unknown; value: unknown; timeout: number }) =>
				`Timed out after ${p.timeout} s waiting for ${p.type} "${p.device}" ${p.key} to equal ${JSON.stringify(p.expected)}. Its value is ${JSON.stringify(p.value) ?? 'missing'}`,
			fix: 'Check that robot code sets this value and that the robot is enabled if it needs to be, or raise --timeout.',
			data: (p: { value: unknown }) => ({ value: p.value }),
		},
		SIM_L0009: {
			why: (p: { parameter: string; problem: string }) => `Invalid ${p.parameter}: ${p.problem}`,
			fix: (p: { parameter: string; description: string }) => `Pass ${p.parameter} as described: ${p.description}.`,
		},
		SIM_L0011: { why: (p: { message: string }) => p.message },
		SIM_L0010: {
			why: (p: { message: string }) => `Unexpected error: ${p.message}`,
			fix: `This is a bug in wpilib-simulator. Report it at ${ISSUES_URL} with the command you ran.`,
		},
	},
});
