import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vite-plus/test';

const bin = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));

test.skipIf(process.platform === 'win32')(
	'isolates named sessions and stops only the selected owner',
	async ({ onTestFinished }) => {
		const home = await mkdtemp(join(tmpdir(), 'sessions-'));
		const project = join(home, 'robot');
		const other = join(home, 'other');
		const cli = async (cwd: string, ...args: string[]) =>
			JSON.parse(
				(
					await promisify(execFile)(process.execPath, [bin, ...args, '--json'], {
						cwd,
						env: { ...process.env, HOME: home, WPILIB_SIMULATOR_SESSION: 'physics' },
					})
				).stdout,
			);
		onTestFinished(async () => {
			await Promise.allSettled([
				cli(project, '-s', 'physics', 'stop'),
				cli(project, '--session=drive', 'stop'),
				cli(other, 'stop'),
			]);
			await rm(home, { recursive: true, force: true });
		});
		await Promise.all(
			[project, other].map(async (dir) => {
				await mkdir(dir);
				await writeFile(join(dir, 'build.gradle'), '');
				// Keep the wrapper alive like a Gradle client, without requiring a robot project.
				await writeFile(
					join(dir, 'gradlew'),
					`exec node -e 'console.log("Robot program startup complete"+"x".repeat(9000)); setInterval(()=>{}, 1000)'`,
				);
			}),
		);
		const [a, b, c] = await Promise.all([
			cli(project, 'start'),
			cli(project, '-s=drive', 'start'),
			cli(other, '--session', 'physics', 'start'),
		]);
		expect(a.name).toBe('physics');
		expect(b.name).toBe('drive');
		expect(c.name).toBe('physics');
		expect(new Set([a, b, c].flatMap((s) => [s.ntPort, s.halSimPort])).size).toBe(6);
		expect(await cli(project, 'list')).toHaveLength(2);
		expect(await cli(project, 'list', '--all')).toHaveLength(3);
		await expect(cli(project, 'start', '--session=drive')).rejects.toMatchObject({
			stderr: expect.stringContaining('already running'),
		});
		// A dead owner's PID may already belong to a different process.
		const root = join(home, '.wpilib-simulator', 'sessions');
		const files = await Promise.all(
			(await readdir(root)).map(async (dir) => ({ dir, files: await readdir(join(root, dir)) })),
		);
		const workspace = files.find((entry) => entry.files.includes('drive.json'))!.dir;
		await cli(project, 'stop', '--session', 'drive');
		expect(await cli(project, 'list')).toEqual([a]);
		await expect(cli(project, '-s', 'drive', 'status')).rejects.toMatchObject({
			stderr: expect.stringContaining('No running session'),
		});
		expect(await cli(other, 'list')).toEqual([c]);
		await writeFile(join(root, workspace, 'drive.json'), JSON.stringify({ ...b, pid: process.pid }));
		expect((await cli(project, '--session', 'drive', 'start')).id).not.toBe(b.id);
	},
);
