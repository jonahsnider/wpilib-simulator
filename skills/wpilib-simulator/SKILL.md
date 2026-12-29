---
name: wpilib-simulator
description: Test and debug robot code end-to-end by controlling WPILib robot simulation with the wpilib-simulator CLI. Enable or disable the robot, set the robot mode or OpMode, send joystick inputs, read and wait on simulated devices, then analyze the run's WPILOG.
license: MIT
---

# Debug a robot in simulation

The `wpilib-simulator` CLI talks to a running robot simulation over its WebSocket server (`halsim_ws_server`). Each command connects, does one thing, and exits. Run `wpilib-simulator <command> --help` to see its flags.

Use the globally installed `wpilib-simulator` if available, or run `npx wpilib-simulator` otherwise.

## Start the simulation

For a Java robot, run `wpilib-simulator --session physics start` in the robot's Gradle project. Choose a unique name for your task. Set `WPILIB_SIMULATOR_SESSION=physics` for subsequent commands or pass `-s physics` to each one. Run `wpilib-simulator list --all` to see sessions across worktrees. When finished, run `wpilib-simulator -s physics stop`. Leave other sessions running.

To start a simulator manually, use the commands below.

- Java and C++: in `build.gradle`, set `wpi.sim.addWebsocketsServer().defaultEnabled = true` and `wpi.sim.addGui().defaultEnabled = false`, then run `./gradlew run` for Java 2027, `./gradlew simulateJava` for Java 2026, or `./gradlew simulateNative` for C++.
- RobotPy: `robotpy sim --ws-server --nogui`.

Turn off the simulation GUI, because it overwrites joystick inputs. A manually started server listens on `ws://localhost:3300/wpilibws`. If you are using a different port, pass `--url` to every command, ex. when `HALSIMWS_PORT` is set.

## Drive the robot

```sh
wpilib-simulator status
wpilib-simulator enable --mode autonomous
wpilib-simulator wait DIO 0 '<>value' --until true --timeout 5
wpilib-simulator watch --type PWM --duration 3
wpilib-simulator disable
```

- Check the state
  - `status`: the Driver Station state, plus the robot's OpModes in WPILib 2027.
  - `devices`: the devices robot code initialized, with their data. `get <type> <device>` shows just one.
  - Keys keep their direction prefix: `<` means robot code sets it (ex. motor outputs), `>` means it's an input to robot code (ex. sensors), and `<>` means both.
- Control the robot
  - `enable --mode autonomous`, or `enable --opmode <name or ID>` in 2027. `disable` when you're done.
  - `estop` and `estop --clear` toggle the emergency stop.
  - `ds` sets the station, match time, game data, and FMS flag.
- Send inputs
  - `joystick 0 --axes 0,-0.5 --buttons 1,0 --povs up`. Anything you leave out is cleared, so `joystick 0` alone releases everything.
  - `send AI 0 '{">voltage": 2.5}'` for anything else, ex. a SimDevice's `>` values.
- Wait and watch
  - `wait <type> <device> <key> --until <value>` returns as soon as the value matches, so use it instead of sleeping. `--until` is parsed as JSON when it can be (`true`, `90`) and is a string otherwise.
  - `watch --type PWM --duration 3` prints changes as they arrive.
- Output and errors
  - Add `--json` to any command for JSON. `watch --json` prints one object per line.

## Gotchas

- Quote device names and keys in the shell: `<` and `>` are redirections, and names like `Gyro:Pigeon2[1]` contain glob characters.
- The robot keeps its state between commands. `enable` leaves it enabled and `joystick` leaves its inputs set, so run `disable` and clear joysticks when you finish or before you hand the simulation back.
- The simulator accepts one client at a time. Don't keep `watch` running in the background while you run other commands; a command fails with "Another client is connected" after retrying for 3 seconds.
- The simulator reports the match time as -1 while the robot is disabled. Without the simulation GUI, it doesn't count down: `ds --match-time 15` stays at 15 until you set it again.
- `get Joystick 0` doesn't show the inputs you sent, because the server's echo leaves them out. Check what robot code did with them instead.
- OpModes need WPILib 2027 with [allwpilib#9660](https://github.com/wpilibsuite/allwpilib/pull/9660). In 2026, set the robot mode with `enable --mode`.

## Analyze the run

To analyze WPILOGs created during the run, use the [analyze-wpilog](https://www.skills.sh/jonahsnider/wpilog-parser/analyze-wpilog) skill to read it.
