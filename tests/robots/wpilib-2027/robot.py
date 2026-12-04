# Test robot for WPILib 2027. It copies what robot code sees from the Driver
# Station and joystick 0 into the "Probe" SimDevice, so tests can check the
# values the robot actually received instead of the server's echo.
import hal
import wpilib

OUT = hal.SimDevice.Direction.OUTPUT
ROBOT_MODES = ["unknown", "autonomous", "teleoperated", "utility"]
STATIONS = ["unknown", "red1", "red2", "red3", "blue1", "blue2", "blue3"]


class Robot(wpilib.TimedRobot):
    def __init__(self):
        super().__init__()
        self.stick = wpilib.Joystick(0)
        probe = hal.SimDevice("Probe")
        self.probe = probe
        self.enabled = probe.create_boolean("enabled", OUT, False)
        self.robot_mode = probe.create_enum("robotMode", OUT, ROBOT_MODES, 0)
        self.station = probe.create_enum("station", OUT, STATIONS, 0)
        self.match_time = probe.create_double("matchTime", OUT, 0)
        self.axis0 = probe.create_double("axis0", OUT, 0)
        self.axis1 = probe.create_double("axis1", OUT, 0)
        # Buttons are numbered from 0 in 2027, matching the wire array index.
        self.button0 = probe.create_boolean("button0", OUT, False)
        self.button2 = probe.create_boolean("button2", OUT, False)
        self.pov0 = probe.create_double("pov0", OUT, 0)
        self.input = probe.create_double("input", hal.SimDevice.Direction.INPUT, 0)
        self.input_echo = probe.create_double("inputEcho", OUT, 0)

    def robot_periodic(self):
        self.enabled.set(wpilib.RobotState.is_enabled())
        self.robot_mode.set(int(wpilib.RobotState.get_robot_mode().value))
        self.station.set(int(hal.get_alliance_station()[0].value))
        self.match_time.set(hal.get_match_time()[0])
        self.axis0.set(self.stick.get_raw_axis(0))
        self.axis1.set(self.stick.get_raw_axis(1))
        self.button0.set(self.stick.get_raw_button(0))
        self.button2.set(self.stick.get_raw_button(2))
        self.pov0.set(float(int(self.stick.get_pov(0))))
        self.input_echo.set(self.input.get())
