import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { main } from '../../scripts/benchmark-vitest-pools.ts';

it('retains the raw cgroup memory and CPU samples in each run artifact', async () => {
	const temporaryRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-raw-cgroup-'));
	const shimPath = join(temporaryRoot, 'vitest-shim.mjs');
	const outputPath = join(temporaryRoot, 'evidence');
	let memoryValue = 1000;
	let cpuValue = 0;
	writeFileSync(
		shimPath,
		`import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
if (args.includes('--version')) {
	process.stdout.write('vitest 5.1.2\\n');
} else {
	const resultPath = args.find(arg => arg.startsWith('--outputFile='))?.slice('--outputFile='.length);
	const coveragePath = args.find(arg => arg.startsWith('--coverage.reportsDirectory='))?.slice('--coverage.reportsDirectory='.length);
	if (!resultPath || !coveragePath) process.exit(2);
	await mkdir(dirname(resultPath), { recursive: true });
	await mkdir(coveragePath, { recursive: true });
	await writeFile(resultPath, JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true }));
	await writeFile(
		join(coveragePath, 'lcov.info'),
			'TN:\\nSF:src/example.ts\\nFNF:0\\nFNH:0\\nBRF:0\\nBRH:0\\nDA:1,0\\nLF:1\\nLH:0\\nend_of_record\\n',
	);
	await new Promise(resolve => setTimeout(resolve, 5));
}
`,
	);

	try {
		const exitCode = await main(['--output-dir', outputPath, '--require-cgroup'], {
			createCgroup: () => ({
				path: '/benchmark',
				memoryLimitBytes: null,
				cpuMax: 'max 100000',
				memoryCurrent: () => (memoryValue += 100),
				cpuUsageMicros: () => (cpuValue += 250),
			}),
			memorySampleIntervalMs: 1,
			vitestCommand: { executable: process.execPath, prefixArgs: [shimPath] },
		});
		const report = JSON.parse(readFileSync(join(outputPath, 'benchmark.json'), 'utf8')) as {
			runs: Array<{
				memory: { baselineBytes: number; sampleCount: number; currentSamplesBytes: number[] };
				cpuUsageMicrosSamples: number[];
			}>;
		};
		const firstRun = report.runs[0];

		expect(exitCode).toBe(0);
		expect(firstRun).toMatchObject({
			memory: { currentSamplesBytes: expect.any(Array) },
			cpuUsageMicrosSamples: [250, 500],
		});
		expect(firstRun?.memory.currentSamplesBytes).toContain(firstRun?.memory.baselineBytes);
		expect(firstRun?.memory.currentSamplesBytes.length).toBeGreaterThanOrEqual(3);
		expect(firstRun?.memory.sampleCount).toBe(firstRun?.memory.currentSamplesBytes.length);
	} finally {
		rmSync(temporaryRoot, { recursive: true, force: true });
	}
});
