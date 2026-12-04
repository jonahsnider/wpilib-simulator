# wpilib-simulator

Control a simulated WPILib robot from JavaScript or TypeScript. The client connects to the simulator's WebSocket server (`halsim_ws_server`), so you can enable the robot, set its mode and OpMode, send joystick inputs, and read simulated devices.

The ESM package runs anywhere with a global `WebSocket`: browsers, Node.js 22+, Bun, and Deno. It supports WPILib 2026 and 2027. The next major version drops 2026.

```sh
pnpm add wpilib-simulator
```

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

## Reference

### `SimClient`

| Member                                                                                                                                | Description                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `SimClient.connect({ url, disableOnClose })`                                                                                          | Connects and resolves once the simulator sends its initial state. `disableOnClose` defaults to `true`.    |
| `wpilibVersion`                                                                                                                       | `2026` or `2027`, detected on connect.                                                                    |
| `devices`, `getDevice(type, device)`                                                                                                  | Latest data for every device the simulator reports.                                                       |
| `events`                                                                                                                              | Read-only [Emittery](https://github.com/sindresorhus/emittery) emitter with `message` and `close` events. |
| `setEnabled`, `setRobotMode`, `setOpMode`, `setEStop`, `setFmsAttached`, `setDsAttached`, `setStation`, `setMatchTime`, `setGameData` | Driver Station inputs. `setOpMode` throws on 2026.                                                        |
| `setJoystick(index, { axes, buttons, povs })`                                                                                         | Joystick inputs for indexes 0 to 5.                                                                       |
| `send(type, device, data)`                                                                                                            | Sends one message right away.                                                                             |
| `close()`, `closed`                                                                                                                   | Closes the connection, disabling the robot first if `disableOnClose` is set. `closed` settles on close.   |

See the [API report](etc/wpilib-simulator.api.md) for every exported type.

### Behavior

- Driver Station and joystick setters called in the same microtask are sent together, followed by `>new_data`.
- POVs are direction names, ex. `'up'` or `'left-down'`.
- Buttons are indexed from 0 on the wire. Index 0 is button 0 in 2027 and button 1 in 2026.
- `devices` includes ports robot code hasn't initialized (`"<init": false`).
- A device's data object is replaced, not mutated, when it changes.
- Listeners run on a later microtask than the message that triggered them.

### Limitations

- The simulator accepts one client at a time. A second client fails to connect.
- The client doesn't reconnect. Connect again after the simulator restarts.
- While a real Driver Station is connected through `halsim_ds_socket`, the simulator ignores Driver Station and joystick inputs.
- The simulator doesn't send the Driver Station display output (`HAL_WriteDisplayAnsi`).

## Explanation

### Why `close()` disables the robot

The simulator keeps its state when a client disconnects, so a robot enabled by a closed app stays enabled. A real Driver Station disables the robot when its connection drops, and `close()` does the same. It can't help if the process exits without calling `close()`.

### Where the client differs from the protocol docs

WPILib's protocol docs and AsyncAPI spec lag behind the server. The client follows what the server sends:

- 2027 sends POVs as bitmasks. The docs still describe angles, which 2026 uses. The client converts direction names to either.
- The 2027 server sends `<leds` and `<start` where the docs list `<outputs` and `<output_port`.
- The server's joystick echo doesn't contain the inputs it received. `getDevice('Joystick', …)` reports what this client sent instead.

## Development

The types in `src/generated` come from WPILib's AsyncAPI specs in `spec/`, with patches for where they differ from the server. Run `pnpm generate` after changing the specs or `scripts/generate-types.ts`.

The tests start real RobotPy simulators for 2026 and 2027, so they need [uv](https://docs.astral.sh/uv/). The test robots and their RobotPy versions are a uv workspace in `tests/robots`, with a member for each WPILib year.
