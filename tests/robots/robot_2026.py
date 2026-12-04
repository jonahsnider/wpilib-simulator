# Test robot for WPILib 2026. It copies what robot code sees from the Driver
# Station and joystick 0 into the "Probe" SimDevice, so tests can check the
# values the robot actually received instead of the server's echo.
import hal
import wpilib

OUT = hal.SimDevice.Direction.kOutput
ROBOT_MODES = ["unknown", "autonomous", "teleoperated", "utility"]
STATIONS = ["unknown", "red1", "red2", "red3", "blue1", "blue2", "blue3"]


class Robot(wpilib.TimedRobot):
    def robotInit(self):
        self.stick = wpilib.Joystick(0)
        probe = hal.SimDevice("Probe")
        self.probe = probe
        self.enabled = probe.createBoolean("enabled", OUT, False)
        self.robot_mode = probe.createEnum("robotMode", OUT, ROBOT_MODES, 0)
        self.station = probe.createEnum("station", OUT, STATIONS, 0)
        self.match_time = probe.createDouble("matchTime", OUT, 0)
        self.axis0 = probe.createDouble("axis0", OUT, 0)
        self.axis1 = probe.createDouble("axis1", OUT, 0)
        # Buttons are numbered from 1 in 2026, so wire index 0 is button 1.
        self.button0 = probe.createBoolean("button0", OUT, False)
        self.button2 = probe.createBoolean("button2", OUT, False)
        self.pov0 = probe.createDouble("pov0", OUT, 0)
        self.input = probe.createDouble("input", hal.SimDevice.Direction.kInput, 0)
        self.input_echo = probe.createDouble("inputEcho", OUT, 0)

    def robotPeriodic(self):
        ds = wpilib.DriverStation
        self.enabled.set(ds.isEnabled())
        if ds.isAutonomous():
            mode = 1
        elif ds.isTest():
            mode = 3
        else:
            mode = 2
        self.robot_mode.set(mode)
        alliance = ds.getAlliance()
        location = ds.getLocation()
        if alliance is None or location is None:
            self.station.set(0)
        else:
            offset = 0 if alliance == ds.Alliance.kRed else 3
            self.station.set(offset + location)
        self.match_time.set(ds.getMatchTime())
        self.axis0.set(self.stick.getRawAxis(0))
        self.axis1.set(self.stick.getRawAxis(1))
        self.button0.set(self.stick.getRawButton(1))
        self.button2.set(self.stick.getRawButton(3))
        self.pov0.set(self.stick.getPOV(0))
        self.input_echo.set(self.input.get())
