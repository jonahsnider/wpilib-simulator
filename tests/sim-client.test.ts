// These tests drive real RobotPy simulators. The test robots copy what robot code sees into the
// "Probe" SimDevice, so assertions check what the robot received, not the server's echo.
import { setTimeout } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { afterAll, beforeAll, describe, expect, test } from 'vite-plus/test';
import { SimClient } from '../src/index.ts';
import { startRobotPySim, type RobotPySim } from './helpers/robotpy-sim.ts';

function probe(client: SimClient, key: string): unknown {
	return client.getDevice('SimDevice', 'Probe')?.[key];
}

// The robot reports each Probe value in its own message, so wait for each value separately.
async function waitForProbe(client: SimClient, key: string, matches: (value: unknown) => boolean): Promise<unknown> {
	if (!matches(probe(client, key))) {
		const match = client.events.once('message', () => matches(probe(client, key)));
		await Promise.race([match, setTimeout(5000)]);
		match.off();
	}
	return probe(client, key);
}

async function expectProbe(client: SimClient, key: string, expected: unknown): Promise<void> {
	expect(await waitForProbe(client, key, (value) => isDeepStrictEqual(value, expected)), key).toEqual(expected);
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

	test('detects the version and reports every device', async () => {
		await using client = await SimClient.connect({ url });

		expect(client.wpilibVersion).toBe(version);
		expect(client.getDevice('DriverStation', '')?.['>enabled']).toBe(false);
		// Ports robot code never initialized are reported too.
		expect(client.getDevice('AI', '0')?.['<init']).toBe(false);
		// The server sends SimDevices after the Driver Station, so this checks connect() waited for them.
		expect(probe(client, '<enabled')).toBe(false);
	});

	test('enables the robot in each robot mode', async () => {
		await using client = await SimClient.connect({ url });

		client.setRobotMode('autonomous');
		client.setEnabled(true);
		await expectProbe(client, '<enabled', true);
		await expectProbe(client, '<robotMode', 'autonomous');

		client.setRobotMode('utility');
		await expectProbe(client, '<robotMode', 'utility');

		client.setRobotMode('teleoperated');
		await expectProbe(client, '<robotMode', 'teleoperated');
	});

	test('sets the station and match time', async () => {
		await using client = await SimClient.connect({ url });

		client.setStation('blue2');
		// Robot code reads the match time as -1 while disabled.
		client.setEnabled(true);
		client.setMatchTime(12.5);
		await expectProbe(client, '<station', 'blue2');
		const matchTime = await waitForProbe(client, '<matchTime', (value) => value !== -1);
		expect(matchTime).toBeGreaterThan(10);
		expect(matchTime).toBeLessThanOrEqual(12.5);
	});

	test('sends joystick inputs and keeps arrays that are left out', async () => {
		await using client = await SimClient.connect({ url });

		client.setJoystick(0, { axes: [0.5, -0.25], buttons: [true, false, true], povs: ['right'] });
		await expectProbe(client, '<axis0', 0.5);
		await expectProbe(client, '<axis1', -0.25);
		// Probe button0 and button2 are wire indexes 0 and 2, buttons 1 and 3 in 2026.
		await expectProbe(client, '<button0', true);
		await expectProbe(client, '<button2', true);
		await expectProbe(client, '<pov0', version === 2027 ? 2 : 90);

		client.setJoystick(0, { buttons: [false, false, true], povs: ['left-up'] });
		await expectProbe(client, '<button0', false);
		await expectProbe(client, '<pov0', version === 2027 ? 9 : 315);
		expect(probe(client, '<axis0')).toBe(0.5);
		expect(probe(client, '<button2')).toBe(true);

		// The server's echo of joystick inputs is empty, so the client reports what it sent.
		expect(client.getDevice('Joystick', '0')?.['>buttons']).toEqual([false, false, true]);
		client.setJoystick(0, { axes: [], buttons: [], povs: [] });
	});

	test('sends other inputs right away', async () => {
		await using client = await SimClient.connect({ url });

		client.send('SimDevice', 'Probe', { '>input': 4.5 });
		await expectProbe(client, '<inputEcho', 4.5);
	});

	test('disables the robot on close unless told not to', async () => {
		const keepEnabled = await SimClient.connect({ url, disableOnClose: false });
		keepEnabled.setEnabled(true);
		await expectProbe(keepEnabled, '<enabled', true);
		await keepEnabled.close();

		const disableOnClose = await SimClient.connect({ url });
		await expectProbe(disableOnClose, '<enabled', true);
		await disableOnClose.close();
		expect(() => disableOnClose.setEnabled(true)).toThrow(expect.objectContaining({ name: 'SIM_C0002' }));

		await using client = await SimClient.connect({ url });
		expect(client.getDevice('DriverStation', '')?.['>enabled']).toBe(false);
		await expectProbe(client, '<enabled', false);
	});

	test.runIf(version === 2026)('rejects OpModes', async () => {
		await using client = await SimClient.connect({ url });

		expect(() => client.setOpMode('1')).toThrow(expect.objectContaining({ name: 'SIM_C0003' }));
	});

	test('rejects a second client', async () => {
		await using client = await SimClient.connect({ url });

		await expect(SimClient.connect({ url })).rejects.toMatchObject({ name: 'SIM_C0001', cause: expect.any(Error) });
		expect(client.getDevice('DriverStation', '')).toBeDefined();
	});
});
