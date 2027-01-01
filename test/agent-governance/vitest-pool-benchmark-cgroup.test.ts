import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { main } from '../../scripts/benchmark-vitest-pools.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const scriptPath = join(repoRoot, 'scripts/benchmark-vitest-pools.ts');

function writePnpmShim(binDir: string) {
	const pnpmPath = join(binDir, 'pnpm');
	writeFileSync(
		pnpmPath,
		`#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
if (args.includes('vitest') && args.includes('--version')) {
	process.stdout.write('vitest 5.1.2\\n');
} else if (args.includes('--version')) {
	process.stdout.write('pnpm 12.31.0\\n');
} else {
	const resultPath = args.find(arg => arg.startsWith('--outputFile='))?.slice('--outputFile='.length);
	const coverageDir = args.find(arg => arg.startsWith('--coverage.reportsDirectory='))?.slice('--coverage.reportsDirectory='.length);
	if (!resultPath || !coverageDir) process.exit(2);
	await mkdir(dirname(resultPath), { recursive: true });
	await mkdir(coverageDir, { recursive: true });
	await writeFile(resultPath, JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true }));
	await writeFile(join(coverageDir, 'lcov.info'), 'TN:\\nSF:src/example.ts\\nend_of_record\\n');
	await new Promise(resolve => setTimeout(resolve, 250));
}
`,
	);
	chmodSync(pnpmPath, 0o755);
}

function runBenchmark(cpuStatsAvailable: boolean) {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-benchmark-'));
	try {
		const binDir = join(tempRoot, 'bin');
		const outputDir = join(tempRoot, 'evidence');
		const preloadPath = join(tempRoot, 'cgroup-preload.mjs');
		mkdirSync(binDir, { recursive: true });
		writeFileSync(
			preloadPath,
			`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
let memoryRead = 0;
let cpuRead = 0;
const originalReadFileSync = fs.readFileSync.bind(fs);
fs.readFileSync = (path, ...args) => {
	const file = String(path);
	if (file === '/proc/self/cgroup') return '0::/benchmark\\n';
	if (file === '/sys/fs/cgroup/benchmark/memory.current') {
		memoryRead += 1;
		return String(1000 + memoryRead) + '\\n';
	}
	if (file === '/sys/fs/cgroup/benchmark/memory.max') return 'max\\n';
	if (file === '/sys/fs/cgroup/benchmark/cpu.max') return '100000 100000\\n';
	if (file === '/sys/fs/cgroup/benchmark/cpu.stat') {
		if (${cpuStatsAvailable}) {
			cpuRead += 1000;
			return 'usage_usec ' + cpuRead + '\\n';
		}
		const error = new Error('cpu.stat is unavailable in this cgroup');
		error.code = 'ENOENT';
		throw error;
	}
	return originalReadFileSync(path, ...args);
};
syncBuiltinESMExports();
Object.defineProperty(process, 'platform', { value: 'linux' });
`,
		);
		writePnpmShim(binDir);
		const result = spawnSync(
			process.execPath,
			['--import', preloadPath, scriptPath, '--output-dir', outputDir, '--require-cgroup'],
			{
				cwd: repoRoot,
				env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
				encoding: 'utf8',
				timeout: 30_000,
			},
		);
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		return { report, result };
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

it('exercises the full benchmark pipeline with complete injected cgroup telemetry', async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-in-process-'));
	const binDir = join(tempRoot, 'bin');
	const outputDir = join(tempRoot, 'evidence');
	const originalPath = process.env.PATH;
	mkdirSync(binDir, { recursive: true });
	writePnpmShim(binDir);
	process.env.PATH = `${binDir}:${originalPath ?? ''}`;
	let memoryRead = 0;
	let cpuRead = 0;
	try {
		const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
			createCgroup: () => ({
				path: '/benchmark',
				memoryLimitBytes: null,
				cpuMax: '100000 100000',
				memoryCurrent: () => 1000 + memoryRead++,
				cpuUsageMicros: () => (cpuRead += 1000),
			}),
		});
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		expect(exitCode).toBe(0);
		expect(report.runs).toHaveLength(12);
		expect(report.summary.pools.forks.count).toBe(6);
		expect(report.summary.pools.threads.count).toBe(6);
		expect(report.summary.pools.forks.medianCpuUsageMicros).toBe(1000);
		expect(report.checks.cgroupMemoryComplete).toBe(true);
		expect(report.checks.cgroupCpuComplete).toBe(true);
		expect(report.status).toBe('complete');
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 20_000);

it('reports a complete benchmark when cgroup CPU usage is available for every run', () => {
	const { report, result } = runBenchmark(true);
	expect(result.status, `expected complete benchmark status, got stdout: ${result.stdout}`).toBe(0);
	expect(report.checks.cgroupMemoryComplete).toBe(true);
	expect(report.checks.cgroupCpuComplete).toBe(true);
	expect(report.summary.pools.forks.medianCpuUsageMicros).toBe(1000);
	expect(report.status).toBe('complete');
}, 20_000);

it('does not call a benchmark complete when cgroup CPU usage is unavailable', () => {
	const { report, result } = runBenchmark(false);
	expect(result.status, `expected invalid benchmark status, got stdout: ${result.stdout}`).toBe(1);
	expect(report.checks.cgroupMemoryComplete).toBe(true);
	expect(report.checks.cgroupCpuComplete).toBe(false);
	expect(report.summary.pools.forks.medianCpuUsageMicros).toBeNull();
	expect(report.status).toBe('invalid');
}, 20_000);
