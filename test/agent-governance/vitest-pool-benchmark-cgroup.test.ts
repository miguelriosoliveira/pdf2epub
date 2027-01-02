import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import {
	BENCHMARK_HARNESS_EXCLUDES,
	BENCHMARK_TEST_NAME_PATTERN,
	main,
} from '../../scripts/benchmark-vitest-pools.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const scriptPath = join(repoRoot, 'scripts/benchmark-vitest-pools.ts');

function parseCommands(argsPath: string): string[][] {
	return readFileSync(argsPath, 'utf8')
		.trim()
		.split('\n')
		.map(line => JSON.parse(line) as string[]);
}

function expectHarnessExcluded(commands: string[][]) {
	expect(commands).toHaveLength(12);
	const expectedExclusions = readdirSync(import.meta.dirname)
		.filter(file => file.startsWith('vitest-pool-benchmark') && file.endsWith('.test.ts'))
		.map(file => `--exclude=test/agent-governance/${file}`)
		.sort();
	for (const args of commands) {
		expect(args.filter(arg => arg.startsWith('--exclude=')).sort()).toEqual(expectedExclusions);
		expect(args).toContain(`--testNamePattern=${BENCHMARK_TEST_NAME_PATTERN}`);
	}
}

type ShimFault =
	| 'missing-test-report'
	| 'different-coverage'
	| 'different-timing-gate-outcome'
	| 'different-hit-counts'
	| 'different-padded-hit-counts'
	| 'malformed-lcov'
	| 'malformed-record-body'
	| 'inconsistent-lcov-line-totals'
	| 'inconsistent-lcov-function-totals'
	| 'inconsistent-lcov-branch-totals'
	| 'mismatched-lcov-function-records'
	| 'invalid-coverage-encoding';

function writePnpmShim(binDir: string, delayMs = 0, fault?: ShimFault): string {
	const pnpmPath = join(binDir, 'pnpm');
	writeFileSync(
		pnpmPath,
		`#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
if (args.includes('vitest') && args.includes('--version')) {
	process.stdout.write('vitest 5.1.2\\n');
} else if (args.includes('--version')) {
	process.stdout.write('pnpm 12.31.0\\n');
} else {
	if (process.env.BENCHMARK_ARGS_FILE) {
		appendFileSync(process.env.BENCHMARK_ARGS_FILE, JSON.stringify(args) + '\\n');
	}
	const resultPath = args.find(arg => arg.startsWith('--outputFile='))?.slice('--outputFile='.length);
	const coverageDir = args.find(arg => arg.startsWith('--coverage.reportsDirectory='))?.slice('--coverage.reportsDirectory='.length);
	if (!resultPath || !coverageDir) process.exit(2);
	const fault = ${JSON.stringify(fault)} === 'malformed-record-body' || ${JSON.stringify(fault)} === 'inconsistent-lcov-line-totals' || ${JSON.stringify(fault)} === 'inconsistent-lcov-function-totals' || ${JSON.stringify(fault)} === 'inconsistent-lcov-branch-totals' || ${JSON.stringify(fault)} === 'mismatched-lcov-function-records' || ${JSON.stringify(fault)} === 'different-timing-gate-outcome'
		? ${JSON.stringify(fault)}
		: args.includes('--pool=threads') ? ${JSON.stringify(fault ?? null)} : null;
	if (fault === 'missing-test-report') {
		process.stderr.write('Vitest stopped before writing its reports.\\n');
		process.exit(1);
	}
	await mkdir(dirname(resultPath), { recursive: true });
	await mkdir(coverageDir, { recursive: true });
	await writeFile(resultPath, JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true }));
	const hits = fault === 'different-hit-counts' ? 7 : 1;
	const hitCount = fault === 'different-padded-hit-counts' ? '0007' : String(hits);
	const branchHits = fault === 'different-coverage' ? 0 : hits;
	const branchHitCount = fault === 'different-padded-hit-counts' ? '0007' : String(branchHits);
	const invalidEncoding = ${JSON.stringify(fault)} === 'invalid-coverage-encoding';
	const filename = invalidEncoding ? String.fromCharCode(args.includes('--pool=threads') ? 129 : 128) : 'example';
	const lcov = ${JSON.stringify(fault)} === 'malformed-lcov'
		? 'this is not LCOV\\n'
		: ${JSON.stringify(fault)} === 'different-timing-gate-outcome'
			? [
				'TN:',
				'SF:src/coverage/metrics.ts',
				'FN:1404,timingGate',
				'FNDA:1,timingGate',
				'FNF:1',
				'FNH:1',
				'DA:1404,1',
				'BRDA:1404,115,0,1',
				'BRDA:1404,115,1,' + Number(args.includes('--pool=threads')),
				'BRF:2',
				'BRH:' + (1 + Number(args.includes('--pool=threads'))),
				'LF:1',
				'LH:1',
				'end_of_record',
				'',
			].join('\\n')
		: ${JSON.stringify(fault)} === 'malformed-record-body'
			? 'SF:src/example.ts\\nnot LCOV\\nend_of_record\\n'
			: ${JSON.stringify(fault)} === 'inconsistent-lcov-line-totals'
				? 'SF:src/example.ts\\nFN:1,work\\nFNDA:1,work\\nFNF:1\\nFNH:1\\nBRF:0\\nBRH:0\\nLF:1\\nLH:1\\nend_of_record\\n'
			: ${JSON.stringify(fault)} === 'inconsistent-lcov-function-totals'
				? 'SF:src/example.ts\\nFN:1,work\\nFNDA:0,work\\nFNF:1\\nFNH:1\\nBRF:0\\nBRH:0\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n'
			: ${JSON.stringify(fault)} === 'inconsistent-lcov-branch-totals'
				? 'SF:src/example.ts\\nFN:1,work\\nFNDA:1,work\\nFNF:1\\nFNH:1\\nBRDA:1,0,0,-\\nBRF:1\\nBRH:1\\nDA:1,1\\nLF:1\\nLH:1\\nend_of_record\\n'
			: ${JSON.stringify(fault)} === 'mismatched-lcov-function-records'
				? 'SF:src/example.ts\\nFN:1,work\\nFNDA:0,other\\nFNF:1\\nFNH:0\\nBRF:0\\nBRH:0\\nDA:1,0\\nLF:1\\nLH:0\\nend_of_record\\n'
			: [
		'TN:', 'SF:src/' + filename + '.ts', 'FN:1,work', 'FNDA:' + hitCount + ',work', 'FNF:1', 'FNH:' + Number(hits > 0),
		'DA:1,' + hitCount, 'BRDA:1,0,0,' + branchHitCount, 'BRF:1', 'BRH:' + Number(branchHits > 0),
		'LF:1', 'LH:1', 'end_of_record', '',
	].join('\\n');
	await writeFile(join(coverageDir, 'lcov.info'), Buffer.from(lcov, 'latin1'));
	if (${delayMs} > 0) await new Promise(resolve => setTimeout(resolve, ${delayMs}));
}
`,
	);
	chmodSync(pnpmPath, 0o755);
	return pnpmPath;
}

function runCliBenchmark() {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-benchmark-'));
	try {
		const binDir = join(tempRoot, 'bin');
		const outputDir = join(tempRoot, 'evidence');
		const argsPath = join(tempRoot, 'vitest-args.jsonl');
		const preloadPath = join(tempRoot, 'cgroup-preload.mjs');
		mkdirSync(binDir, { recursive: true });
		const pnpmPath = writePnpmShim(binDir, 110);
		writeFileSync(
			preloadPath,
			`import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
let memoryRead = 0;
let cpuRead = 0;
const originalReadFileSync = fs.readFileSync.bind(fs);
if (process.env.BENCHMARK_VITEST_EXECUTABLE) {
	Object.defineProperty(process, 'execPath', { value: process.env.BENCHMARK_VITEST_EXECUTABLE });
}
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
		cpuRead += 1000;
		return 'usage_usec ' + cpuRead + '\\n';
	}
	return originalReadFileSync(path, ...args);
};
syncBuiltinESMExports();
Object.defineProperty(process, 'platform', { value: 'linux' });
`,
		);
		const result = spawnSync(
			process.execPath,
			['--import', preloadPath, scriptPath, '--output-dir', outputDir, '--require-cgroup'],
			{
				cwd: repoRoot,
				env: {
					...process.env,
					PATH: `${binDir}:${process.env.PATH ?? ''}`,
					BENCHMARK_VITEST_EXECUTABLE: pnpmPath,
					BENCHMARK_ARGS_FILE: argsPath,
				},
				encoding: 'utf8',
				timeout: 15_000,
			},
		);
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		return { report, result, commands: parseCommands(argsPath) };
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

function fakeCgroup(cpuUsageMicros: () => number | null) {
	return {
		path: '/benchmark',
		memoryLimitBytes: null,
		cpuMax: '100000 100000',
		memoryCurrent: () => 1000,
		cpuUsageMicros,
	};
}

it('exercises the full benchmark pipeline with injected cgroup telemetry', async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-in-process-'));
	const binDir = join(tempRoot, 'bin');
	const outputDir = join(tempRoot, 'evidence');
	const argsPath = join(tempRoot, 'vitest-args.jsonl');
	const originalPath = process.env.PATH;
	const originalArgsPath = process.env.BENCHMARK_ARGS_FILE;
	let cpuRead = 0;
	mkdirSync(binDir, { recursive: true });
	const pnpmPath = writePnpmShim(binDir);
	process.env.PATH = `${binDir}:${originalPath ?? ''}`;
	process.env.BENCHMARK_ARGS_FILE = argsPath;
	try {
		const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
			createCgroup: () => fakeCgroup(() => (cpuRead += 1000)),
			memorySampleIntervalMs: 1,
			vitestCommand: { executable: pnpmPath, prefixArgs: ['exec', 'vitest'] },
		});
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		expectHarnessExcluded(parseCommands(argsPath));
		expect(exitCode).toBe(0);
		expect(report.runs).toHaveLength(12);
		expect(report.summary.pools.forks.count).toBe(6);
		expect(report.summary.pools.threads.count).toBe(6);
		expect(report.summary.pools.forks.medianCpuUsageMicros).toBe(1000);
		expect(report.metadata.method.memorySampleIntervalMs).toBe(1);
		expect(report.metadata.method.excludedHarnessTests).toEqual(BENCHMARK_HARNESS_EXCLUDES);
		expect(report.metadata.method.testNamePattern).toBe(BENCHMARK_TEST_NAME_PATTERN);
		expect(report.checks.cgroupMemoryComplete).toBe(true);
		expect(report.checks.cgroupCpuComplete).toBe(true);
		expect(report.status).toBe('complete');
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		if (originalArgsPath === undefined) delete process.env.BENCHMARK_ARGS_FILE;
		else process.env.BENCHMARK_ARGS_FILE = originalArgsPath;
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 10_000);

it('rejects benchmark evidence output inside the measured checkout', async () => {
	const checkoutTempRoot = mkdtempSync(join(repoRoot, 'vitest-pool-output-dir-'));
	const outputDir = join(checkoutTempRoot, 'evidence');
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-output-dir-test-'));
	const binDir = join(tempRoot, 'bin');
	const outputAlias = join(tempRoot, 'checkout-link');
	const originalPath = process.env.PATH;
	mkdirSync(binDir, { recursive: true });
	symlinkSync(checkoutTempRoot, outputAlias, 'dir');
	const pnpmPath = writePnpmShim(binDir);
	process.env.PATH = `${binDir}:${originalPath ?? ''}`;
	try {
		for (const path of [outputDir, join(outputAlias, 'evidence')]) {
			await expect(
				main(['--output-dir', path], {
					createCgroup: () => fakeCgroup(() => 1000),
					memorySampleIntervalMs: 1,
					vitestCommand: { executable: pnpmPath, prefixArgs: ['exec', 'vitest'] },
				}),
			).rejects.toThrow('--output-dir must be outside the repository checkout.');
		}
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(checkoutTempRoot, { recursive: true, force: true });
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 15_000);

it('does not call the benchmark complete when cgroup CPU usage is unavailable', async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-in-process-'));
	const binDir = join(tempRoot, 'bin');
	const outputDir = join(tempRoot, 'evidence');
	const originalPath = process.env.PATH;
	mkdirSync(binDir, { recursive: true });
	const pnpmPath = writePnpmShim(binDir);
	process.env.PATH = `${binDir}:${originalPath ?? ''}`;
	try {
		const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
			createCgroup: () => fakeCgroup(() => null),
			memorySampleIntervalMs: 1,
			vitestCommand: { executable: pnpmPath, prefixArgs: ['exec', 'vitest'] },
		});
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		expect(exitCode).toBe(1);
		expect(report.checks.cgroupMemoryComplete).toBe(true);
		expect(report.checks.cgroupCpuComplete).toBe(false);
		expect(report.summary.pools.forks.medianCpuUsageMicros).toBeNull();
		expect(report.status).toBe('invalid');
	} finally {
		if (originalPath === undefined) delete process.env.PATH;
		else process.env.PATH = originalPath;
		rmSync(tempRoot, { recursive: true, force: true });
	}
}, 10_000);

it.each(['cpu counter decreased', 'memory read failed'] as const)(
	'rejects incomplete cgroup telemetry when %s',
	async fault => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-incomplete-cgroup-'));
		const outputDir = join(tempRoot, 'evidence');
		let cpuReads = 0;
		let memoryReads = 0;
		const cgroup = {
			...fakeCgroup(() => {
				cpuReads += 1;
				return fault === 'cpu counter decreased' ? (cpuReads % 2 === 1 ? 1000 : 100) : cpuReads;
			}),
			memoryCurrent: () => {
				memoryReads += 1;
				return fault === 'memory read failed' && memoryReads === 2 ? null : 1000;
			},
		};
		try {
			const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
				createCgroup: () => cgroup,
				memorySampleIntervalMs: 1,
				vitestCommand: { executable: writePnpmShim(tempRoot, 40), prefixArgs: ['exec', 'vitest'] },
			});
			const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
			expect(exitCode).toBe(1);
			expect(report.status).toBe('invalid');
			expect(report.checks.cgroupCpuComplete).toBe(fault !== 'cpu counter decreased');
			expect(report.checks.cgroupMemoryComplete).toBe(fault !== 'memory read failed');
			if (fault === 'cpu counter decreased') {
				expect(report.runs[0].cpuUsageMicros).toBeNull();
				expect(report.runs[0].cpuUsageMicrosSamples).toEqual([1000, 100]);
			} else {
				expect(report.runs[0].memory.currentSamplesBytes).toContain(null);
			}
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	},
	10_000,
);

it('reports complete telemetry when the CLI reads a Linux cgroup', () => {
	const { report, result, commands } = runCliBenchmark();
	expect(result.status, `expected complete benchmark status, got stdout: ${result.stdout}`).toBe(0);
	expectHarnessExcluded(commands);
	expect(report.checks.cgroupMemoryComplete).toBe(true);
	expect(report.checks.cgroupCpuComplete).toBe(true);
	expect(report.summary.pools.forks.medianCpuUsageMicros).toBe(1000);
	expect(report.metadata.method.memorySampleIntervalMs).toBe(100);
	expect(report.status).toBe('complete');
}, 15_000);

it('rejects a non-positive memory sampling interval before starting runs', async () => {
	await expect(main(['--help'], { memorySampleIntervalMs: 0 })).rejects.toThrow(
		'Memory sample interval must be a positive safe integer.',
	);
});

it('records why a required cgroup is unavailable and starts no measurements', async () => {
	const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-no-cgroup-'));
	const outputDir = join(tempRoot, 'evidence');
	try {
		const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
			createCgroup: () => null,
			vitestCommand: { executable: writePnpmShim(tempRoot), prefixArgs: ['exec', 'vitest'] },
		});
		const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
		expect(exitCode).toBe(1);
		expect(report).toMatchObject({
			status: 'invalid',
			failureReason: 'Required Linux cgroup v2 memory.current is unavailable.',
			metadata: { cgroup: null },
			runs: [],
		});
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
});

it.each([
	{ scenario: 'missing-test-report', fault: 'missing-test-report', valid: false },
	{ scenario: 'different-coverage', fault: 'different-coverage', valid: false },
	{ scenario: 'timing gate outcome differs', fault: 'different-timing-gate-outcome', valid: true },
	{ scenario: 'different-hit-counts', fault: 'different-hit-counts', valid: true },
	{ scenario: 'malformed-lcov', fault: 'malformed-lcov', valid: false },
	{ scenario: 'malformed record body', fault: 'malformed-record-body', valid: false },
	{
		scenario: 'inconsistent LCOV line totals',
		fault: 'inconsistent-lcov-line-totals',
		valid: false,
	},
	{
		scenario: 'inconsistent LCOV function totals',
		fault: 'inconsistent-lcov-function-totals',
		valid: false,
	},
	{
		scenario: 'inconsistent LCOV branch totals',
		fault: 'inconsistent-lcov-branch-totals',
		valid: false,
	},
	{
		scenario: 'mismatched LCOV function records',
		fault: 'mismatched-lcov-function-records',
		valid: false,
	},
	{
		scenario: 'different zero-padded positive hit counts',
		fault: 'different-padded-hit-counts',
		valid: true,
	},
	{ scenario: 'checkout mutation', fault: undefined, valid: false },
	{ scenario: 'commit changes with clean status', fault: undefined, valid: false },
	{ scenario: 'invalid-coverage-encoding', fault: 'invalid-coverage-encoding', valid: false },
] as const)(
	'preserves evidence and checks comparability with $scenario',
	async ({ scenario, fault, valid }) => {
		const tempRoot = mkdtempSync(join(tmpdir(), 'vitest-pool-invalid-measurement-'));
		const outputDir = join(tempRoot, 'evidence');
		try {
			let cpuUsage = 0;
			let statusCalls = 0;
			const headSha = 'a'.repeat(40);
			const differentHeadSha = 'b'.repeat(40);
			const readCheckout = () => {
				statusCalls += 1;
				return {
					headSha:
						statusCalls > 2 && scenario === 'commit changes with clean status'
							? differentHeadSha
							: headSha,
					status: statusCalls > 2 && scenario === 'checkout mutation' ? ['?? generated.txt'] : [],
				};
			};
			const exitCode = await main(['--output-dir', outputDir, '--require-cgroup'], {
				createCgroup: () => fakeCgroup(() => ++cpuUsage),
				memorySampleIntervalMs: 1,
				readCheckout,
				vitestCommand: {
					executable: writePnpmShim(tempRoot, 20, fault),
					prefixArgs: ['exec', 'vitest'],
				},
			});
			const report = JSON.parse(readFileSync(join(outputDir, 'benchmark.json'), 'utf8'));
			expect(
				exitCode,
				JSON.stringify({
					checks: report.checks,
					coverage: report.runs.map(
						(run: { pool: string; coverageOutcomeSha256: string | null }) => ({
							pool: run.pool,
							digest: run.coverageOutcomeSha256,
						}),
					),
				}),
			).toBe(valid ? 0 : 1);
			expect(report.status).toBe(valid ? 'complete' : 'invalid');
			expect(report.runs).toHaveLength(12);
			expect(report.checks.coverageOutcomesIdentical).toBe(valid || fault === undefined);
			expect(report.checks.checkoutStateUnchanged).toBe(fault !== undefined);
			if (fault === 'missing-test-report') {
				expect(report.checks.allRunsPassed).toBe(false);
				expect(report.runs[1]).toMatchObject({
					pool: 'threads',
					exitCode: 1,
					tests: null,
					lcovSha256: null,
				});
				expect(readFileSync(join(outputDir, report.runs[1].stderrFile), 'utf8')).toContain(
					'Vitest stopped before writing its reports.',
				);
			} else if (fault === undefined) {
				expect(report.metadata.headSha).toBe(headSha);
				expect(report.runs[0].checkout).toEqual({
					before: { headSha, status: [] },
					after:
						scenario === 'checkout mutation'
							? { headSha, status: ['?? generated.txt'] }
							: { headSha: differentHeadSha, status: [] },
				});
			} else {
				expect(report.checks.allRunsPassed).toBe(true);
				expect(report.checks.testCountsConsistent).toBe(true);
				expect(report.runs[0].lcovSha256).toMatch(/^[a-f0-9]{64}$/u);
				expect(report.runs[1].lcovSha256).toMatch(/^[a-f0-9]{64}$/u);
				if (fault === 'different-timing-gate-outcome') {
					expect(report.runs[0].lcovSha256).not.toBe(report.runs[1].lcovSha256);
					expect(report.runs[0].coverageOutcomeSha256).toBe(report.runs[1].coverageOutcomeSha256);
					expect(report.metadata.method.coverageOutcomeExclusions).toContainEqual({
						source: 'src/coverage/metrics.ts',
						line: 1404,
						block: 115,
						reason:
							'The 50-page qualification measures elapsed time under different pool scheduling.',
					});
				}
				if (
					fault !== 'malformed-lcov' &&
					fault !== 'malformed-record-body' &&
					fault !== 'inconsistent-lcov-line-totals' &&
					fault !== 'inconsistent-lcov-function-totals' &&
					fault !== 'inconsistent-lcov-branch-totals' &&
					fault !== 'mismatched-lcov-function-records'
				) {
					expect(report.runs[0].lcovSha256).not.toBe(report.runs[1].lcovSha256);
				}
				if (fault === 'invalid-coverage-encoding')
					expect(report.runs[0].coverageOutcomeSha256).toBeNull();
				if (
					fault === 'malformed-lcov' ||
					fault === 'malformed-record-body' ||
					fault === 'inconsistent-lcov-line-totals' ||
					fault === 'inconsistent-lcov-function-totals' ||
					fault === 'inconsistent-lcov-branch-totals' ||
					fault === 'mismatched-lcov-function-records'
				) {
					expect(report.runs[0].coverageOutcomeSha256).toBeNull();
					expect(report.checks.coverageOutcomesIdentical).toBe(false);
				}
			}
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	},
	10_000,
);
