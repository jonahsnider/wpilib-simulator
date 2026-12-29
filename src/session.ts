/** A local simulation reported by `wpilib-simulator list --json`. */
export interface SimulatorSession {
	/** Unique to this run, even if a new session reuses the name or ports. */
	readonly id: string;
	readonly name: string;
	/** Absolute path to the robot project or Gradle subproject. */
	readonly project: string;
	readonly ntPort: number;
	readonly halSimPort: number;
}

/** NetworkTables base URL for watching a session and HALSim WebSocket URL for controlling it. */
export function sessionUrls(session: SimulatorSession) {
	return {
		ntUrl: `ws://127.0.0.1:${session.ntPort}`,
		halSimUrl: `ws://127.0.0.1:${session.halSimPort}/wpilibws`,
	};
}
