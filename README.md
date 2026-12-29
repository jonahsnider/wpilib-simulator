# wpilib-simulator

Control a simulated WPILib robot from JavaScript or TypeScript, the command line, or via MCP. The package connects to the simulator's WebSocket server (`halsim_ws_server`), so you can enable the robot, set its mode and OpMode, send joystick inputs, and read simulated devices.

It ships a library, a `wpilib-simulator` CLI, an MCP server, and an agent skill. It supports WPILib 2026 and 2027 (2026 support will be removed in Jan 2027).

```sh
pnpm add wpilib-simulator
```

The ESM library runs anywhere with a global `WebSocket`: browsers, Node.js 22+, Bun, and Deno. The CLI and MCP server need Node.js 22+.

## How-to guides

### Start a simulator with the WebSocket server

- Java and C++: add `wpi.sim.addWebsocketsServer().defaultEnabled = true` to `build.gradle`, then run the simulation.
- RobotPy: run `robotpy sim --ws-server`.

To send joystick inputs, also turn off the simulation GUI, which overwrites them. In Java and C++, set `wpi.sim.addGui().defaultEnabled = false`. In RobotPy, add `--nogui`.

### Enable the robot

```ts
import { SimClient } from 'wpilib-simulator';

await using client = await SimClient.connect();

client.setRobotMode('autonomous');
client.setEnabled(true);
```

`connect` uses `ws://localhost:3300/wpilibws` unless you pass `url`. When the `using` block ends, the client disables the robot and closes.

### Send joystick inputs

```ts
client.setJoystick(0, { axes: [0, -0.5], buttons: [true, false], povs: ['up'] });
client.setJoystick(0, { buttons: [false, true] });
```

The second call replaces the buttons and keeps the axes and POVs.

### Select an OpMode

```ts
const opModes = client.getDevice('DriverStation', '')?.['<opModes'] ?? [];
const auto = opModes.find((opMode) => opMode.name === 'Two Piece Auto');
if (auto) {
	client.setOpMode(auto.id);
	client.setEnabled(true);
}
```

`setOpMode` also sets the robot mode to the OpMode's. OpModes need a WPILib 2027 build that includes [allwpilib#9660](https://github.com/wpilibsuite/allwpilib/pull/9660), which is newer than 2027 alpha 8.

### Read simulated devices

```ts
console.log(client.getDevice('PWM', '0')?.['<raw']);

client.events.on('message', ({ data: message }) => {
	if (message.type === 'SimDevice' && message.device === 'Gyro:Pigeon2[1]') {
		console.log(message.data);
	}
});
```

### Set other inputs

Send inputs without a setter, such as analog voltages and SimDevice values, with `send`:

```ts
client.send('AI', '0', { '>voltage': 2.5 });
client.send('SimDevice', 'Gyro:Pigeon2[1]', { '>yaw': 90 });
```

### Run multiple Java simulations

In a GradleRIO robot project, start a session for each task. For a multi-project build, run these commands in the robot subproject.

```sh
npx wpilib-simulator --session physics start
npx wpilib-simulator -s=drive start
npx wpilib-simulator list
npx wpilib-simulator -s physics enable --mode autonomous
npx wpilib-simulator --session physics stop
npx wpilib-simulator -s drive stop
```

Each session runs in the background with its own NetworkTables and HALSim ports and a temporary NetworkTables file. Persistent values start empty and are deleted when the session stops. The CLI configures Gradle for that run without editing the project. Robot code still shares the project's working directory. Use separate worktrees if your robot writes to fixed paths.

Set `WPILIB_SIMULATOR_SESSION=physics` in an agent's environment to select its session. An explicit `--session` or `-s` overrides the variable. Without either, commands use the project's `default` session if one is running. Use `list --all` to include other projects and worktrees.

For a JavaScript client, pass a session from `wpilib-simulator list --json` to `sessionUrls(session)`. Use `ntUrl` as the NetworkTables base URL or pass `halSimUrl` to `SimClient.connect({ url: halSimUrl })`.

In desktop DogLog Studio, choose **Watch simulator session** to see live data. Connect controls only when you're ready to take over. Disconnect controls before sending more CLI commands.

### Drive the simulator from the command line

```sh
npx wpilib-simulator status
npx wpilib-simulator enable --mode autonomous
npx wpilib-simulator joystick 0 --axes 0,-0.5 --buttons 1,0 --povs up
npx wpilib-simulator wait DIO 0 '<>value' --until true
npx wpilib-simulator disable
```

Quote data keys in the shell, since `<` and `>` are redirections. Add `--json` to any command for JSON output.

### Connect an agent with MCP

Add the server to your agent's MCP configuration:

```json
{
	"mcpServers": {
		"wpilib-simulator": { "command": "npx", "args": ["-y", "wpilib-simulator", "mcp"] }
	}
}
```

Use `mcp --session physics` to follow a named session across restarts, or `mcp --url <url>` to connect to a specific simulator.

### Install the agent skill

The skill at `skills/wpilib-simulator/SKILL.md` teaches agents to start a simulation, drive it with the CLI, and analyze the run's log with [wpilog-parser](https://github.com/jonahsnider/wpilog-parser).

```sh
# https://skills.sh/
npx skills add jonahsnider/wpilib-simulator
```

With [pnpm 12.11.0 or later](https://pnpm.io/agent-skills), install the package and run `pnpm approve` to approve its skill.

## Reference

An [API report](etc/wpilib-simulator.api.md) is generated from the source automatically. For the CLI, run `npx wpilib-simulator --help`, or `--help` after a command.

### CLI and MCP behavior

- Each robot command connects, does its work, and disconnects. Commands don't disable the robot when they exit, so the robot stays enabled until you run `disable`.
- When another client is connected, a command retries for 3 seconds before failing, so short commands can run back to back.
- Robot commands accept `--url` to bypass session discovery. Without a selected session or URL, they connect to `ws://localhost:3300/wpilibws`. `watch --json` prints one JSON object per line.
- `devices` decides whether a solenoid is initialized from its PCM, since the server doesn't send `<init` for solenoids.
- The MCP server exposes the robot commands with parameters in camelCase. `watch` returns up to 1,000 messages.

### Errors

Errors are [nostics](https://nostics.dev) `Diagnostic`s, which extend `Error`. `name` is a stable code, `message` says what went wrong, and `fix` says what to do. Check `name` rather than `message`, since messages can change. [`src/diagnostics.ts`](src/diagnostics.ts) lists every code: `SIM_C` codes come from `SimClient`, and `SIM_L` codes from the CLI and MCP server.

A failed command prints the error on stderr and exits with code 1. With `--json`, it prints `{"error": {"code", "message", "fix", "data"}}` instead. MCP tools return the same object with `isError: true`. Errors in the command line itself, such as an unknown flag, come from the CLI framework without a code, and print the command's help.

### Limitations

- The simulator accepts one client at a time. A second client fails to connect.
- The client doesn't reconnect. Connect again after the simulator restarts.
- While a real Driver Station is connected through `halsim_ds_socket`, the simulator ignores Driver Station and joystick inputs.
- The simulator doesn't send the Driver Station display output (`HAL_WriteDisplayAnsi`).
- The simulator doesn't report game data back, so the Driver Station device never has `>game_data`.

## Explanation

### Why `close()` disables the robot

The simulator keeps its state when a client disconnects, so a robot enabled by a closed app stays enabled. A real Driver Station disables the robot when its connection drops, and `close()` does the same. It can't help if the process exits without calling `close()`.

CLI commands work the other way: each one disconnects as soon as it finishes, so disabling on exit would undo `enable`.

### Where the client differs from the protocol docs

WPILib's protocol docs and AsyncAPI spec lag behind the server. The client follows what the server sends:

- 2027 sends POVs as bitmasks. The docs still describe angles, which 2026 uses. The client converts direction names to either.
- The 2027 server sends `<leds` and `<start` where the docs list `<outputs` and `<output_port`.
- The server's joystick echo doesn't contain the inputs it received. `getDevice('Joystick', …)` reports what this client sent instead.
