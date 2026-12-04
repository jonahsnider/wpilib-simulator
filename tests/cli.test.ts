// These tests run the built CLI (`pnpm build` first) against real RobotPy simulators.
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { SimClient } from '../src/index.ts';
import { freePort, startRobotPySim, type RobotPySim } from './helpers/robotpy-sim.ts';

const BIN = new URL('../dist/cli.mjs', import.meta.url).pathname;

async function cli(...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	try {
		const { stdout, stderr } = await promisify(execFile)('node', [BIN, ...args]);
		return { code: 0, stdout, stderr };
	} catch (error) {
		const { code, stdout, stderr } = error as { code: number; stdout: string; stderr: string };
		return { code, stdout, stderr };
	}
}

describe.each([2026, 2027] as const)('WPILib %i', (version) => {
	let sim: RobotPySim;
	let url: string;

	beforeAll(async () => {
		sim = await startRobotPySim(version);
		url = sim.url;
	});

	afterAll(async () => {
		await sim?.stop();
	});

	test('leaves the robot enabled after the command exits', async () => {
		expect((await cli('enable', '--mode', 'autonomous', '--url', url)).code).toBe(0);
		// The test robot copies what robot code sees into the Probe SimDevice.
		expect((await cli('wait', 'SimDevice', 'Probe', '<enabled', '--until', 'true', '--url', url)).code).toBe(0);
		expect((await cli('wait', 'SimDevice', 'Probe', '<robotMode', '--until', 'autonomous', '--url', url)).code).toBe(0);

		const status = JSON.parse((await cli('status', '--json', '--url', url)).stdout);
		expect(status).toMatchObject({ wpilibVersion: version, enabled: true, robotMode: 'autonomous' });

		expect((await cli('disable', '--url', url)).code).toBe(0);
		expect((await cli('wait', 'SimDevice', 'Probe', '<enabled', '--until', 'false', '--url', url)).code).toBe(0);
	});

	test('parses joystick lists', async () => {
		const set = await cli('joystick', '0', '--axes=-0.5,0.25', '--buttons', '1,0,1', '--povs', 'right', '--url', url);
		expect(set).toMatchObject({ code: 0, stderr: '' });

		const wait = (key: string, value: string) => cli('wait', 'SimDevice', 'Probe', key, '--until', value, '--url', url);
		expect((await wait('<axis0', '-0.5')).code).toBe(0);
		expect((await wait('<axis1', '0.25')).code).toBe(0);
		expect((await wait('<button2', 'true')).code).toBe(0);
		expect((await wait('<pov0', version === 2027 ? '2' : '90')).code).toBe(0);
		await cli('joystick', '0', '--url', url);
	});

	test('reports a simulator that another client is using', async () => {
		await using client = await SimClient.connect({ url });

		const result = await cli('status', '--url', url);
		expect(result.code).toBe(1);
		expect(result.stdout).toBe('');
		expect(result.stderr).toContain('[SIM_L0002]');
		expect(client.getDevice('DriverStation', '')).toBeDefined();
	});

	test('serves the commands as MCP tools', async () => {
		const server = spawn('node', [BIN, 'mcp', '--url', url], { stdio: ['pipe', 'pipe', 'inherit'] });
		const pending = new Map<number, (result: unknown) => void>();
		createInterface({ input: server.stdout }).on('line', (line) => {
			const message = JSON.parse(line);
			pending.get(message.id)?.(message.result);
		});
		const request = (id: number, method: string, params: unknown) =>
			new Promise((resolve) => {
				pending.set(id, resolve);
				server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
			});
		try {
			await request(1, 'initialize', {
				protocolVersion: '2025-11-25',
				capabilities: {},
				clientInfo: { name: 'test', version: '0' },
			});
			const result = await request(2, 'tools/call', { name: 'status', arguments: {} });
			expect(result).toMatchObject({ isError: false, structuredContent: { wpilibVersion: version } });
		} finally {
			server.kill();
			await once(server, 'exit');
		}
	});
});

test('reports a missing simulator as JSON', async () => {
	const url = `ws://localhost:${await freePort()}/wpilibws`;

	const result = await cli('status', '--json', '--url', url);
	expect(result.code).toBe(1);
	expect(result.stdout).toBe('');
	expect(JSON.parse(result.stderr)).toMatchObject({ error: { code: 'SIM_L0001', fix: expect.any(String) } });
});
