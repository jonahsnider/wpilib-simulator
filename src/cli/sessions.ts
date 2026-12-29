import { fork, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { sessionUrls, type SimulatorSession } from '../session.ts';
import { launch } from './launch.ts';

const root = join(homedir(), '.wpilib-simulator', 'sessions');
const host = '127.0.0.1';

function projectPath() {
	let dir = process.cwd();
	while (!existsSync(join(dir, 'build.gradle')) && !existsSync(join(dir, 'build.gradle.kts'))) {
		if (dirname(dir) === dir || existsSync(join(dir, '.git'))) return process.cwd();
		dir = dirname(dir);
	}
	return dir;
}

function workspace(project: string) {
	return join(root, createHash('sha256').update(project).digest('hex').slice(0, 24));
}

export interface Session extends SimulatorSession {
	readonly pid: number;
	readonly controlPort: number;
}

function pathFor(name: string) {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(name))
		throw new Error(
			'Use 1 to 64 letters, numbers, dots, underscores or hyphens. Start the session name with a letter or number.',
		);
	return join(workspace(projectPath()), name + '.json');
}

function request(session: Session, action: 'status' | 'stop' | 'ready') {
	return new Promise<boolean | undefined>((resolve) => {
		const socket = createConnection({ host, port: session.controlPort });
		socket.setTimeout(1500, () => socket.destroy());
		socket.on('error', (error: NodeJS.ErrnoException) => {
			if (error.code === 'ECONNREFUSED') resolve(undefined);
			socket.destroy();
		});
		socket.on('connect', () => socket.write(action + ' ' + session.id + '\n'));
		let response = '';
		socket.on('data', (chunk) => {
			response += chunk;
			if (response.length > 100) socket.destroy();
		});
		socket.on('close', () => resolve(response === session.id + '\n'));
	});
}

async function read(file: string): Promise<Session | undefined> {
	let data: string;
	try {
		data = await readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
	const session: Session = JSON.parse(data);
	const active = await request(session, 'status');
	if (active) return session;
	// The owner opens its listener before publishing the file. PIDs can be reused after a crash.
	if (active === undefined && (await readFile(file, 'utf8').catch(() => undefined)) === data)
		await rm(file, { force: true });
	return undefined;
}

async function entries(path: string) {
	return readdir(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === 'ENOENT') return [];
		throw error;
	});
}

export async function list(all: boolean) {
	const dirs = all ? (await entries(root)).map((dir) => join(root, dir)) : [workspace(projectPath())];
	const files = await Promise.all(
		dirs.map(async (dir) =>
			(await entries(dir)).filter((file) => file.endsWith('.json')).map((file) => join(dir, file)),
		),
	);
	return (await Promise.all(files.flat().map(read))).filter((session) => session !== undefined);
}

export async function target(name: string | undefined, url: string | undefined, fallback: string) {
	if (url !== undefined) {
		if (name !== undefined) throw new Error('Choose either --url or --session.');
		return url;
	}
	const selected = name ?? process.env.WPILIB_SIMULATOR_SESSION;
	const file = pathFor(selected ?? 'default');
	const session = await read(file);
	if (selected === undefined && !session && !existsSync(file)) return fallback;
	if (!session)
		throw new Error(
			'No running session named "' + (selected ?? 'default') + '" in this project. Run wpilib-simulator list.',
		);
	if (!(await request(session, 'ready'))) throw new Error(`Session "${session.name}" is not ready.`);
	return sessionUrls(session).halSimUrl;
}

async function waitUntil(done: () => Promise<boolean>, deadline: number): Promise<boolean> {
	if (await done()) return true;
	if (Date.now() >= deadline) return false;
	await delay(100);
	return waitUntil(done, deadline);
}

function listening(port: number) {
	return new Promise<boolean>((resolve) => {
		const socket = createConnection({ host, port });
		socket.setTimeout(500, () => socket.destroy());
		socket.once('connect', () => {
			resolve(true);
			socket.destroy();
		});
		socket.on('error', () => socket.destroy());
		socket.once('close', () => resolve(false));
	});
}

export async function stop(name: string) {
	const file = pathFor(name);
	const session = await read(file);
	if (!session || !(await request(session, 'stop')))
		throw new Error('Could not stop session "' + name + '". Run wpilib-simulator list.');
	if (
		await waitUntil(
			async () => !(await readFile(file, 'utf8').catch(() => '')).includes(session.id),
			Date.now() + 10000,
		)
	)
		return;
	throw new Error('Gradle is still stopping session "' + name + '".');
}

export async function start(name: string) {
	const file = pathFor(name);
	if (await read(file)) throw new Error('Session "' + name + '" is already running in this project.');
	const child = fork(process.argv[1]!, ['__session', name], {
		detached: true,
		stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
	});
	return new Promise<Session>((resolve, reject) => {
		child.once('error', reject);
		child.once('exit', () => reject(new Error('The session process exited before the simulator started.')));
		child.once('message', (message: { error: string } | { session: Session }) => {
			child.disconnect();
			child.unref();
			if ('error' in message) reject(new Error(message.error));
			else resolve(message.session);
		});
	});
}

async function listen(server: Server) {
	return new Promise<number>((resolve, reject) => {
		server.once('error', reject);
		server.listen(0, host, () => {
			const address = server.address();
			if (address && typeof address !== 'string') resolve(address.port);
		});
	});
}

async function freePort() {
	const server = createServer();
	const port = await listen(server);
	server.close();
	return port;
}

export async function supervise(name: string) {
	const project = projectPath();
	const file = pathFor(name);
	const id = randomUUID();
	const dir = await mkdtemp(join(tmpdir(), 'wpilib-simulator-'));
	const pending = join(dirname(file), id + '.tmp');
	let registered = false;
	let ready = false;
	let stopping = false;
	let child: Awaited<ReturnType<typeof launch>> | undefined;
	function terminate() {
		stopping = true;
		if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
		if (process.platform === 'win32') spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true });
		else child.kill('SIGTERM');
	}
	const server = createServer((socket) => {
		socket.setTimeout(1500, () => socket.destroy());
		socket.on('error', () => socket.destroy());
		let input = '';
		socket.on('data', (chunk) => {
			input += chunk;
			if (input.length > 100) {
				socket.destroy();
				return;
			}
			if (!input.includes('\n')) return;
			socket.pause();
			const stop = input === 'stop ' + id + '\n';
			const status = input === `status ${id}\n`;
			const running = ready && !stopping && input === `ready ${id}\n`;
			socket.end(stop || status || running ? id + '\n' : '');
			if (stop) terminate();
		});
	});
	try {
		const controlPort = await listen(server);
		const [ntPort, halSimPort] = await Promise.all([freePort(), freePort()]);
		const session = { project, name, id, pid: process.pid, controlPort, ntPort, halSimPort };
		await mkdir(dirname(file), { recursive: true, mode: 0o700 });
		await writeFile(pending, JSON.stringify(session), { mode: 0o600 });
		// An atomic claim prevents two agents starting the same session concurrently.
		try {
			await link(pending, file);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'EEXIST')
				throw new Error('Session "' + name + '" is already in use.');
			throw error;
		}
		registered = true;
		await rm(pending);
		child = await launch(project, dir, ntPort, halSimPort);
		process.on('SIGTERM', terminate);
		process.on('SIGINT', terminate);
		process.on('disconnect', () => {
			if (!ready) terminate();
		});
		if (stopping || !process.connected) terminate();
		let output = '';
		const startupTimeout = setTimeout(() => {
			output += '\nTimed out waiting for the robot to start.';
			terminate();
		}, 180000);
		child.once('close', () => clearTimeout(startupTimeout));
		const log = (chunk: Buffer) => {
			output += chunk.toString();
			if (!stopping && !ready && output.includes('Robot program startup complete')) {
				clearTimeout(startupTimeout);
				ready = true;
				process.send?.({ session });
			}
			output = output.slice(-5000);
		};
		child.stdout.on('data', log);
		child.stderr.on('data', log);
		await new Promise<void>((resolve, reject) => {
			child!.once('error', reject);
			child!.once('close', () => resolve());
		});
		stopping = true;
		// The Gradle daemon owns the robot JVM. It can outlive the wrapper by a few seconds.
		if (ready)
			await waitUntil(
				async () => !(await Promise.all([listening(ntPort), listening(halSimPort)])).some(Boolean),
				Date.now() + 15000,
			);
		if (!ready) throw new Error(output.trim() || 'Gradle stopped before the robot started.');
	} finally {
		server.close();
		if (registered) await rm(file, { force: true });
		await rm(pending, { force: true });
		await rm(dir, { recursive: true, force: true });
	}
}
