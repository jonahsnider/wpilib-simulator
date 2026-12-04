import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { WpilibVersion } from '../../src/index.ts';

const ROBOTPY_VERSIONS: Record<WpilibVersion, string> = {
	2026: '2026.2.2',
	2027: '2027.0.0a8',
};

export interface RobotPySim {
	url: string;
	output: () => string;
	stop: () => Promise<void>;
}

/** Start a real RobotPy simulator running `tests/robots/robot_<version>.py` with the WebSocket server. Needs `uv`. */
export async function startRobotPySim(version: WpilibVersion): Promise<RobotPySim> {
	const port = await freePort();
	const robotpy = ROBOTPY_VERSIONS[version];
	const main = new URL(`../robots/robot_${version}.py`, import.meta.url).pathname;
	// The simulator writes NetworkTables and GUI settings to its working directory.
	const cwd = await mkdtemp(join(tmpdir(), 'wpilib-simulator-'));
	const child = spawn(
		'uv',
		[
			'run',
			'--no-project',
			'--python',
			'3.13',
			'--with',
			`robotpy==${robotpy}`,
			'--with',
			`robotpy-halsim-ws==${robotpy}`,
			'python',
			'-m',
			'robotpy',
			'--main',
			main,
			'sim',
			'--nogui',
			'--ws-server',
		],
		{ cwd, env: { ...process.env, HALSIMWS_PORT: String(port) }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
	);

	let output = '';
	const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
	await new Promise<void>((resolve, reject) => {
		const onData = (chunk: Buffer) => {
			output += chunk.toString();
			if (output.includes('Robot program startup complete')) {
				resolve();
			}
		};
		child.stdout.on('data', onData);
		child.stderr.on('data', onData);
		child.once('exit', (code) => reject(new Error(`RobotPy sim exited with code ${code}:\n${output}`)));
	});

	return {
		url: `ws://localhost:${port}/wpilibws`,
		output: () => output,
		stop: async () => {
			// uv starts Python as a child process, so stop the whole process group.
			process.kill(-child.pid!, 'SIGTERM');
			await exited;
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

async function freePort(): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	await new Promise((resolve) => server.close(resolve));
	if (typeof address !== 'object' || address === null) {
		throw new Error('Could not find a free port');
	}
	return address.port;
}
