#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { availableParallelism, cpus, tmpdir, totalmem } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

export const POOL_ORDER = [
	'forks',
	'threads',
	'threads',
	'forks',
	'forks',
	'threads',
	'threads',
	'forks',
	'forks',
	'threads',
	'threads',
	'forks',
] as const;
export const PAIR_COUNT = POOL_ORDER.length / 2;
export type Pool = (typeof POOL_ORDER)[number];
export const BENCHMARK_HARNESS_EXCLUDES = [
	'test/agent-governance/vitest-pool-benchmark.test.ts',
	'test/agent-governance/vitest-pool-benchmark-cgroup.test.ts',
	'test/agent-governance/vitest-pool-benchmark-raw-cgroup.test.ts',
] as const;
export const BENCHMARK_TEST_NAME_PATTERN =
	'^(?!.*(?:runs the full deterministic offline qualification script cleanly and formats aggregate results without private data|reports median and dispersion for paired runs and each measured phase|marks renderBuffersBounded as null when unmeasured and distinguishes memory by phase)).*$';
const TIMING_GATE_COVERAGE_BRANCH = {
	source: 'src/coverage/metrics.ts',
	line: 1404,
	block: 115,
} as const;
const TESSERACT_CACHE_PATH_ENV = 'PDF2EPUB_TESSERACT_CACHE_PATH';
const UNIFIED_CGROUP_CONTROLLER = /^0:{2}/u;
const SYSTEM_GIT_EXECUTABLE = '/usr/bin/git';

export function parseArgs(args: string[]) {
	let outputDir: string | undefined;
	let requireCgroup = false;
	let help = false;
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index];
		if (argument === '--require-cgroup') requireCgroup = true;
		else if (argument === '--help') help = true;
		else if (argument === '--output-dir') {
			const value = args[index + 1];
			if (!value || value.startsWith('--')) throw new Error('--output-dir requires a path.');
			outputDir = value;
			index += 1;
		} else throw new Error(`Unknown benchmark option: ${argument}`);
	}
	return { ...(outputDir === undefined ? {} : { outputDir }), requireCgroup, help };
}

async function realpathWithMissingSegments(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
		const parent = dirname(path);
		if (parent === path) throw error;
		return resolve(await realpathWithMissingSegments(parent), basename(path));
	}
}

function pathIsWithinDirectory(directory: string, path: string): boolean {
	const relativePath = relative(directory, path);
	return (
		relativePath === '' ||
		(!isAbsolute(relativePath) && relativePath !== '..' && !relativePath.startsWith(`..${sep}`))
	);
}

export function parseCgroupPath(contents: string): string | null {
	return (
		contents
			.split(/\r?\n/u)
			.find(line => UNIFIED_CGROUP_CONTROLLER.test(line))
			?.slice(3) ?? null
	);
}

export function parseBytes(contents: string): number | null {
	const value = contents.trim();
	if (!/^\d+$/u.test(value)) return null;
	const bytes = Number(value);
	return Number.isSafeInteger(bytes) ? bytes : null;
}

export function parseCpuUsageMicros(contents: string): number | null {
	const value = contents
		.split(/\r?\n/u)
		.find(line => line.startsWith('usage_usec '))
		?.slice(11);
	if (!value || !/^\d+$/u.test(value)) return null;
	const usage = Number(value);
	return Number.isSafeInteger(usage) ? usage : null;
}

export function parseTestResults(value: unknown) {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) {
		throw new Error('Vitest JSON report must be an object.');
	}
	const report = value as Record<string, unknown>;
	const count = (key: string) => {
		const result = report[key];
		if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0) {
			throw new Error(`Vitest JSON report has an invalid ${key} count.`);
		}
		return result;
	};
	const results = {
		total: count('numTotalTests'),
		passed: count('numPassedTests'),
		failed: count('numFailedTests'),
		pending: count('numPendingTests'),
		todo: count('numTodoTests'),
		success: report.success,
	};
	if (results.passed + results.failed + results.pending + results.todo !== results.total) {
		throw new Error('Vitest JSON report test counts do not add up to the total.');
	}
	if (typeof results.success !== 'boolean')
		throw new Error('Vitest JSON report has no success value.');
	return results;
}

export function median(values: number[]): number | null {
	if (values.length === 0 || values.some(value => !Number.isFinite(value))) return null;
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	const upper = sorted[middle];
	if (upper === undefined) return null;
	if (sorted.length % 2 !== 0) return upper;
	const lower = sorted[middle - 1];
	return lower === undefined ? null : (lower + upper) / 2;
}

interface Cgroup {
	path: string;
	memoryLimitBytes: number | null;
	cpuMax: string | null;
	memoryCurrent: () => number | null;
	cpuUsageMicros: () => number | null;
}

interface BenchmarkDependencies {
	createCgroup?: () => Cgroup | null;
	memorySampleIntervalMs?: number;
	vitestCommand?: VitestCommand;
	readCheckout?: (root: string) => CheckoutState;
}

interface VitestCommand {
	executable: string;
	prefixArgs: string[];
}

interface CheckoutState {
	headSha: string;
	status: string[];
}

interface BenchmarkRuntime {
	cgroup: Cgroup | null;
	memorySampleIntervalMs: number;
	vitestCommand: VitestCommand;
	checkout: () => CheckoutState;
}

function readCheckout(root: string): CheckoutState {
	const records = execFileSync(
		SYSTEM_GIT_EXECUTABLE,
		['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'],
		{
			cwd: root,
			encoding: 'utf8',
		},
	)
		.split('\0')
		.filter(Boolean);
	const headSha = /^# branch\.oid ((?:[a-f0-9]{40}|[a-f0-9]{64}))$/u.exec(records[0] ?? '')?.[1];
	if (headSha === undefined) throw new Error('Git status did not identify a checked-out commit.');
	const firstPath = records.findIndex(record => !record.startsWith('# '));
	return { headSha, status: firstPath === -1 ? [] : records.slice(firstPath) };
}

function fileContents(path: string): string | null {
	try {
		return readFileSync(path, 'utf8');
	} catch {
		return null;
	}
}

function createCgroup(): Cgroup | null {
	if (process.platform !== 'linux') return null;
	const cgroupPath = parseCgroupPath(fileContents('/proc/self/cgroup') ?? '');
	if (cgroupPath === null) return null;
	const root = '/sys/fs/cgroup';
	const directory = resolve(root, `.${cgroupPath}`);
	if (directory !== root && !directory.startsWith(`${root}${sep}`)) return null;
	const memoryPath = join(directory, 'memory.current');
	if (parseBytes(fileContents(memoryPath) ?? '') === null) return null;
	return {
		path: cgroupPath || '/',
		memoryLimitBytes: parseBytes(fileContents(join(directory, 'memory.max')) ?? ''),
		cpuMax: fileContents(join(directory, 'cpu.max'))?.trim() ?? null,
		memoryCurrent: () => parseBytes(fileContents(memoryPath) ?? ''),
		cpuUsageMicros: () => parseCpuUsageMicros(fileContents(join(directory, 'cpu.stat')) ?? ''),
	};
}

interface Run {
	index: number;
	pair: number;
	pool: Pool;
	startedAt: string;
	wallDurationMs: number;
	exitCode: number | null;
	error: string | null;
	tests: ReturnType<typeof parseTestResults> | null;
	lcovSha256: string | null;
	coverageOutcomeSha256: string | null;
	checkout: { before: CheckoutState; after: CheckoutState };
	memory: {
		baselineBytes: number | null;
		peakDeltaBytes: number | null;
		sampleCount: number;
		currentSamplesBytes: Array<number | null>;
	} | null;
	cpuUsageMicros: number | null;
	cpuUsageMicrosSamples: Array<number | null>;
	stdoutFile: string;
	stderrFile: string;
	testResultsFile: string;
	coverageDirectory: string;
}

async function jsonFile(path: string): Promise<unknown> {
	try {
		return JSON.parse(await readFile(path, 'utf8')) as unknown;
	} catch {
		return null;
	}
}

function isValidLcovRecordEntry(line: string): boolean {
	return (
		/^FN:\d+,.+$/u.test(line) ||
		/^FNDA:\d+,.+$/u.test(line) ||
		/^FNF:\d+$/u.test(line) ||
		/^FNH:\d+$/u.test(line) ||
		/^BRDA:\d+,\d+,\d+,(?:\d+|-)$/u.test(line) ||
		/^BRF:\d+$/u.test(line) ||
		/^BRH:\d+$/u.test(line) ||
		/^DA:\d+,\d+(?:,[^,\r\n]+)?$/u.test(line) ||
		/^LF:\d+$/u.test(line) ||
		/^LH:\d+$/u.test(line)
	);
}

interface LcovLineTotals {
	dataRecords: number;
	hitRecords: number;
	foundTotal: number | undefined;
	hitTotal: number | undefined;
	functionRecords: number;
	hitFunctionRecords: number;
	functionNames: Set<string>;
	functionDataNames: Set<string>;
	foundFunctionTotal: number | undefined;
	hitFunctionTotal: number | undefined;
	branchRecords: number;
	hitBranchRecords: number;
	foundBranchTotal: number | undefined;
	hitBranchTotal: number | undefined;
}

interface LcovRecordState {
	inRecord: boolean;
	recordCount: number;
	lineTotals: LcovLineTotals | null;
}

function consumeLcovLineTotal(line: string, totals: LcovLineTotals): boolean {
	const dataCount = /^DA:\d+,(\d+)/u.exec(line)?.[1];
	if (dataCount !== undefined) {
		totals.dataRecords += 1;
		if (/[1-9]/u.test(dataCount)) totals.hitRecords += 1;
		return true;
	}
	const functionName = /^FN:\d+,(.+)$/u.exec(line)?.[1];
	if (functionName !== undefined) {
		if (totals.functionNames.has(functionName)) return false;
		totals.functionNames.add(functionName);
		totals.functionRecords += 1;
	}
	const functionData = /^FNDA:(\d+),(.+)$/u.exec(line);
	if (functionData !== null) {
		const [, hitCount, functionDataName] = functionData;
		if (functionDataName === undefined || totals.functionDataNames.has(functionDataName))
			return false;
		totals.functionDataNames.add(functionDataName);
		if (hitCount !== undefined && /[1-9]/u.test(hitCount)) totals.hitFunctionRecords += 1;
	}
	const branchHit = /^BRDA:\d+,\d+,\d+,(\d+|-)$/u.exec(line)?.[1];
	if (branchHit !== undefined) {
		totals.branchRecords += 1;
		if (branchHit !== '-' && /[1-9]/u.test(branchHit)) totals.hitBranchRecords += 1;
	}
	for (const [prefix, field] of [
		['LF:', 'foundTotal'],
		['LH:', 'hitTotal'],
		['FNF:', 'foundFunctionTotal'],
		['FNH:', 'hitFunctionTotal'],
		['BRF:', 'foundBranchTotal'],
		['BRH:', 'hitBranchTotal'],
	] as const) {
		if (!line.startsWith(prefix)) continue;
		const value = Number(line.slice(prefix.length));
		if (totals[field] !== undefined || !Number.isSafeInteger(value)) return false;
		totals[field] = value;
	}
	return true;
}

function lcovLineTotalsMatch(totals: LcovLineTotals | null): boolean {
	return (
		totals?.foundTotal !== undefined &&
		totals.hitTotal !== undefined &&
		totals.foundTotal === totals.dataRecords &&
		totals.hitTotal === totals.hitRecords &&
		totals.foundFunctionTotal !== undefined &&
		totals.hitFunctionTotal !== undefined &&
		totals.foundFunctionTotal === totals.functionRecords &&
		totals.hitFunctionTotal === totals.hitFunctionRecords &&
		totals.functionDataNames.size === totals.functionNames.size &&
		[...totals.functionNames].every(name => totals.functionDataNames.has(name)) &&
		totals.foundBranchTotal !== undefined &&
		totals.hitBranchTotal !== undefined &&
		totals.foundBranchTotal === totals.branchRecords &&
		totals.hitBranchTotal === totals.hitBranchRecords
	);
}

function consumeLcovLine(line: string, state: LcovRecordState): boolean {
	if (line === '') return true;
	if (line.startsWith('SF:')) {
		if (state.inRecord || line.length === 3) return false;
		state.inRecord = true;
		state.recordCount += 1;
		state.lineTotals = {
			dataRecords: 0,
			hitRecords: 0,
			foundTotal: undefined,
			hitTotal: undefined,
			functionRecords: 0,
			hitFunctionRecords: 0,
			functionNames: new Set(),
			functionDataNames: new Set(),
			foundFunctionTotal: undefined,
			hitFunctionTotal: undefined,
			branchRecords: 0,
			hitBranchRecords: 0,
			foundBranchTotal: undefined,
			hitBranchTotal: undefined,
		};
		return true;
	}
	if (line === 'end_of_record') {
		if (!state.inRecord || !lcovLineTotalsMatch(state.lineTotals)) return false;
		state.inRecord = false;
		state.lineTotals = null;
		return true;
	}
	if (state.inRecord) return isValidLcovRecordEntry(line);
	return line.startsWith('TN:');
}

function hasValidLcovStructure(contents: string): boolean {
	if (contents.includes('\0')) return false;
	const state: LcovRecordState = { inRecord: false, recordCount: 0, lineTotals: null };
	for (const line of contents.split(/\r?\n/u)) {
		if (!consumeLcovLine(line, state)) return false;
		if (
			state.inRecord &&
			state.lineTotals !== null &&
			!consumeLcovLineTotal(line, state.lineTotals)
		) {
			return false;
		}
	}
	return state.recordCount > 0 && !state.inRecord;
}

async function coverageDigests(
	path: string,
): Promise<Pick<Run, 'lcovSha256' | 'coverageOutcomeSha256'>> {
	const contents = await readFile(path).catch(() => null);
	if (contents === null) return { lcovSha256: null, coverageOutcomeSha256: null };
	const lcovSha256 = createHash('sha256').update(contents).digest('hex');
	try {
		const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(contents);
		if (!hasValidLcovStructure(decoded)) throw new Error('Malformed LCOV structure.');
		// Keep source and coverage coordinates, misses, unexecuted branches, and totals.
		// Positive hit counts are equivalent; this gate's branch outcome is timing-sensitive.
		let source = '';
		let timingGateBranchCount = 0;
		let timingGateBranchHits = 0;
		const outcomes = decoded
			.split(/\r?\n/u)
			.flatMap(line => {
				if (line.startsWith('SF:')) source = line.slice(3);
				if (source === TIMING_GATE_COVERAGE_BRANCH.source) {
					const branch = /^BRDA:1404,115,[01],(\d+|-)$/u.exec(line);
					if (branch) {
						timingGateBranchCount += 1;
						if (branch[1] !== '-' && Number(branch[1]) > 0) timingGateBranchHits += 1;
						return [];
					}
					if (line.startsWith('BRF:'))
						return [`BRF:${Number(line.slice(4)) - timingGateBranchCount}`];
					if (line.startsWith('BRH:'))
						return [`BRH:${Number(line.slice(4)) - timingGateBranchHits}`];
				}
				if (/^FNDA:0*[1-9]\d*(?=,)/u.test(line))
					return [
						line.replace(/^(FNDA:)0*[1-9]\d*(?=,)/u, (_match, prefix: string) => `${prefix}1`),
					];
				if (/^DA:\d+,0*[1-9]\d*(?=,|$)/u.test(line))
					return [
						line.replace(/^(DA:\d+,)0*[1-9]\d*(?=,|$)/u, (_match, prefix: string) => `${prefix}1`),
					];
				if (/^BRDA:\d+,[^,\r\n]+,[^,\r\n]+,0*[1-9]\d*$/u.test(line))
					return [
						line.replace(
							/^(BRDA:\d+,[^,\r\n]+,[^,\r\n]+,)0*[1-9]\d*$/u,
							(_match, prefix: string) => `${prefix}1`,
						),
					];
				return [line];
			})
			.join('\n');
		return {
			lcovSha256,
			coverageOutcomeSha256: createHash('sha256').update(outcomes).digest('hex'),
		};
	} catch {
		return { lcovSha256, coverageOutcomeSha256: null };
	}
}

async function saveReport(path: string, value: unknown): Promise<void> {
	const temporaryPath = `${path}.tmp`;
	await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
	await rename(temporaryPath, path);
}

async function runVitest(
	index: number,
	pool: Pool,
	root: string,
	outputDir: string,
	cgroup: Cgroup | null,
	memorySampleIntervalMs: number,
	vitestCommand: VitestCommand,
) {
	const name = `run-${String(index + 1).padStart(2, '0')}-${pool}`;
	const runDir = join(outputDir, name);
	const coverageDir = join(runDir, 'coverage');
	const resultPath = join(runDir, 'test-results.json');
	await mkdir(runDir);
	const args = [
		'run',
		'--coverage',
		'--coverage.reporter=lcov',
		'--coverage.reporter=text-summary',
		`--coverage.reportsDirectory=${coverageDir}`,
		`--pool=${pool}`,
		`--testNamePattern=${BENCHMARK_TEST_NAME_PATTERN}`,
		'--isolate',
		'--sequence.shuffle',
		'--sequence.seed=1000',
		'--reporter=json',
		`--outputFile=${resultPath}`,
		...BENCHMARK_HARNESS_EXCLUDES.map(test => `--exclude=${test}`),
	];
	const startedAt = new Date().toISOString();
	const start = performance.now();
	const baselineBytes = cgroup?.memoryCurrent() ?? null;
	let peakBytes = baselineBytes;
	const currentSamplesBytes = cgroup === null ? [] : [baselineBytes];
	const sample = () => {
		if (cgroup === null) return;
		const bytes = cgroup.memoryCurrent();
		currentSamplesBytes.push(bytes);
		if (bytes !== null) peakBytes = Math.max(peakBytes ?? bytes, bytes);
	};
	const timer = setInterval(sample, memorySampleIntervalMs);
	const cpuStart = cgroup?.cpuUsageMicros() ?? null;
	const stdout: Buffer[] = [];
	const stderr: Buffer[] = [];
	let exitCode: number | null = null;
	let error: string | null = null;
	try {
		const tesseractCachePath = join(tmpdir(), 'pdf2epub-vitest-pool-benchmark-tesseract');
		await mkdir(tesseractCachePath, { recursive: true });
		const child = spawn(vitestCommand.executable, [...vitestCommand.prefixArgs, ...args], {
			cwd: root,
			env: { ...process.env, CI: 'true', [TESSERACT_CACHE_PATH_ENV]: tesseractCachePath },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		child.stdout?.on('data', chunk => stdout.push(Buffer.from(chunk)));
		child.stderr?.on('data', chunk => stderr.push(Buffer.from(chunk)));
		await new Promise<void>(resolveClose => {
			child.once('error', cause => {
				error = cause.message;
				resolveClose();
			});
			child.once('close', code => {
				exitCode = code;
				resolveClose();
			});
		});
	} finally {
		clearInterval(timer);
		sample();
	}
	const wallDurationMs = Math.round((performance.now() - start) * 100) / 100;
	const cpuEnd = cgroup?.cpuUsageMicros() ?? null;
	await Promise.all([
		writeFile(join(runDir, 'stdout.log'), Buffer.concat(stdout)),
		writeFile(join(runDir, 'stderr.log'), Buffer.concat(stderr)),
	]);
	let tests: ReturnType<typeof parseTestResults> | null = null;
	try {
		const result = await jsonFile(resultPath);
		if (result !== null) tests = parseTestResults(result);
	} catch (cause) {
		error = [error, cause instanceof Error ? cause.message : String(cause)]
			.filter(Boolean)
			.join('; ');
	}
	const run: Omit<Run, 'checkout'> = {
		index: index + 1,
		pair: Math.floor(index / 2) + 1,
		pool,
		startedAt,
		wallDurationMs,
		exitCode,
		error,
		tests,
		...(await coverageDigests(join(coverageDir, 'lcov.info'))),
		memory:
			cgroup === null
				? null
				: {
						baselineBytes,
						peakDeltaBytes:
							baselineBytes === null || peakBytes === null
								? null
								: Math.max(0, peakBytes - baselineBytes),
						sampleCount: currentSamplesBytes.length,
						currentSamplesBytes,
					},
		cpuUsageMicrosSamples: cgroup === null ? [] : [cpuStart, cpuEnd],
		cpuUsageMicros:
			cpuStart === null || cpuEnd === null || cpuEnd < cpuStart ? null : cpuEnd - cpuStart,
		stdoutFile: `${name}/stdout.log`,
		stderrFile: `${name}/stderr.log`,
		testResultsFile: `${name}/test-results.json`,
		coverageDirectory: `${name}/coverage`,
	};
	return run;
}

function summarize(runs: Run[]) {
	const pools = {} as Record<
		Pool,
		{
			count: number;
			medianWallMs: number | null;
			wallRangeMs: number[];
			medianMemoryDeltaBytes: number | null;
			medianCpuUsageMicros: number | null;
			coverageHashes: string[];
		}
	>;
	for (const pool of ['forks', 'threads'] as const) {
		const samples = runs.filter(run => run.pool === pool);
		const durations = samples.map(run => run.wallDurationMs);
		pools[pool] = {
			count: samples.length,
			medianWallMs: median(durations),
			wallRangeMs: durations.length ? [Math.min(...durations), Math.max(...durations)] : [],
			medianMemoryDeltaBytes: median(
				samples.flatMap(run =>
					run.memory?.peakDeltaBytes === null || !run.memory ? [] : [run.memory.peakDeltaBytes],
				),
			),
			medianCpuUsageMicros: median(
				samples.flatMap(run => (run.cpuUsageMicros === null ? [] : [run.cpuUsageMicros])),
			),
			coverageHashes: [
				...new Set(samples.flatMap(run => (run.lcovSha256 ? [run.lcovSha256] : []))),
			],
		};
	}
	const pairedDifferences = Array.from({ length: PAIR_COUNT }, (_, index) => {
		const pair = runs.filter(run => run.pair === index + 1);
		const forks = pair.find(run => run.pool === 'forks');
		const threads = pair.find(run => run.pool === 'threads');
		return {
			pair: index + 1,
			order: pair.map(run => run.pool),
			forksMinusThreadsWallMs:
				forks && threads ? forks.wallDurationMs - threads.wallDurationMs : null,
			forksMinusThreadsMemoryDeltaBytes:
				forks?.memory?.peakDeltaBytes != null && threads?.memory?.peakDeltaBytes != null
					? forks.memory.peakDeltaBytes - threads.memory.peakDeltaBytes
					: null,
		};
	});
	return {
		pools,
		pairedDifferences,
		medianForksMinusThreadsWallMs: median(
			pairedDifferences.flatMap(pair =>
				pair.forksMinusThreadsWallMs === null ? [] : [pair.forksMinusThreadsWallMs],
			),
		),
	};
}

interface BenchmarkReport {
	version: number;
	status: string;
	metadata: Record<string, unknown>;
	runs: Run[];
	[key: string]: unknown;
}

function createMetadata(
	root: string,
	cgroup: Cgroup | null,
	startedAt: string,
	memorySampleIntervalMs: number,
	vitestCommand: VitestCommand,
	initialCheckout: CheckoutState,
) {
	return {
		startedAt,
		headSha: initialCheckout.headSha,
		branch: process.env.GITHUB_REF_NAME ?? null,
		runId: process.env.GITHUB_RUN_ID ?? null,
		runAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
		nodeVersion: process.version,
		vitestVersion: execFileSync(
			vitestCommand.executable,
			[...vitestCommand.prefixArgs, '--version'],
			{ cwd: root, encoding: 'utf8' },
		).trim(),
		platform: process.platform,
		architecture: process.arch,
		runnerOs: process.env.RUNNER_OS ?? null,
		runnerImage: process.env.ImageOS ?? null,
		runnerImageVersion: process.env.ImageVersion ?? null,
		availableParallelism: availableParallelism(),
		cpuModel: cpus()[0]?.model ?? null,
		hostMemoryBytes: totalmem(),
		workingTreeClean: initialCheckout.status.length === 0,
		initialCheckoutStatus: initialCheckout.status,
		cgroup: cgroup
			? { path: cgroup.path, memoryLimitBytes: cgroup.memoryLimitBytes, cpuMax: cgroup.cpuMax }
			: null,
		method: {
			runsPerPool: PAIR_COUNT,
			order: POOL_ORDER,
			isolate: true,
			shuffle: true,
			seed: 1000,
			tesseractCache:
				'shared system-temporary directory outside the measured checkout for all pool runs',
			memorySampleIntervalMs,
			excludedHarnessTests: BENCHMARK_HARNESS_EXCLUDES,
			testNamePattern: BENCHMARK_TEST_NAME_PATTERN,
			coverageComparison: 'exact-lcov-except-positive-hit-counts-and-timing-gate-branch-outcome',
			coverageOutcomeExclusions: [
				{
					...TIMING_GATE_COVERAGE_BRANCH,
					reason:
						'The 50-page qualification measures elapsed time under different pool scheduling.',
				},
			],
		},
		limitations: [
			'Cgroup CPU and memory values cover the runner cgroup, not only the Vitest process tree.',
			'Memory.current is sampled at the recorded interval and can miss shorter peaks.',
			'GitHub Actions cost is not measured; no billing account or invoice was queried.',
		],
	};
}

async function createInitialReport(
	root: string,
	outputDir: string,
	cgroup: Cgroup | null,
	startedAt: string,
	memorySampleIntervalMs: number,
	vitestCommand: VitestCommand,
	initialCheckout: CheckoutState,
): Promise<BenchmarkReport> {
	const report: BenchmarkReport = {
		version: 2,
		status: 'running',
		metadata: createMetadata(
			root,
			cgroup,
			startedAt,
			memorySampleIntervalMs,
			vitestCommand,
			initialCheckout,
		),
		runs: [],
	};
	await mkdir(outputDir);
	await saveReport(join(outputDir, 'benchmark.json'), report);
	return report;
}

async function runScheduledBenchmarks(
	options: ReturnType<typeof parseArgs>,
	report: BenchmarkReport,
	root: string,
	outputDir: string,
	runtime: BenchmarkRuntime,
): Promise<string | null> {
	const { cgroup, memorySampleIntervalMs, vitestCommand, checkout } = runtime;
	if (options.requireCgroup && cgroup === null) {
		return 'Required Linux cgroup v2 memory.current is unavailable.';
	}
	for (let index = 0; index < POOL_ORDER.length; index += 1) {
		const pool = POOL_ORDER[index];
		if (pool === undefined) continue;
		const before = checkout();
		const run = await runVitest(
			index,
			pool,
			root,
			outputDir,
			cgroup,
			memorySampleIntervalMs,
			vitestCommand,
		);
		report.runs.push({ ...run, checkout: { before, after: checkout() } });
		await saveReport(join(outputDir, 'benchmark.json'), report);
	}
	return null;
}

function allRunsPassed(runs: Run[]): boolean {
	return (
		runs.length === POOL_ORDER.length &&
		runs.every(run => run.exitCode === 0 && run.tests?.success === true && run.tests.failed === 0)
	);
}

function testCountsConsistent(runs: Run[]): boolean {
	const expected = runs.find(run => run.tests !== null)?.tests;
	return (
		expected !== undefined &&
		expected !== null &&
		runs.length === POOL_ORDER.length &&
		runs.every(run => JSON.stringify(run.tests) === JSON.stringify(expected))
	);
}

function coverageOutcomesConsistent(runs: Run[]): boolean {
	return (
		runs.length === POOL_ORDER.length &&
		runs.every(run => run.coverageOutcomeSha256 !== null) &&
		new Set(runs.map(run => run.coverageOutcomeSha256)).size === 1
	);
}

function checkoutStateUnchanged(runs: Run[], initialCheckout: CheckoutState): boolean {
	const expectedStatus = JSON.stringify(initialCheckout.status);
	const matches = (state: CheckoutState) =>
		state.headSha === initialCheckout.headSha && JSON.stringify(state.status) === expectedStatus;
	return (
		runs.length === POOL_ORDER.length &&
		runs.every(run => matches(run.checkout.before) && matches(run.checkout.after))
	);
}

function cgroupMemoryComplete(runs: Run[], cgroup: Cgroup | null): boolean {
	return (
		cgroup !== null &&
		runs.length === POOL_ORDER.length &&
		runs.every(
			run =>
				run.memory !== null &&
				run.memory.peakDeltaBytes !== null &&
				run.memory.sampleCount >= 3 &&
				run.memory.currentSamplesBytes.every(sample => sample !== null),
		)
	);
}

function cgroupCpuComplete(runs: Run[], cgroup: Cgroup | null): boolean {
	return (
		cgroup !== null &&
		runs.length === POOL_ORDER.length &&
		runs.every(run => run.cpuUsageMicros !== null && run.cpuUsageMicrosSamples.length >= 2)
	);
}

function evaluateRuns(runs: Run[], cgroup: Cgroup | null, initialCheckout: CheckoutState) {
	const checks = {
		allRunsPassed: allRunsPassed(runs),
		testCountsConsistent: testCountsConsistent(runs),
		coverageOutcomesIdentical: coverageOutcomesConsistent(runs),
		checkoutStateUnchanged: checkoutStateUnchanged(runs, initialCheckout),
		cgroupMemoryComplete: cgroupMemoryComplete(runs, cgroup),
		cgroupCpuComplete: cgroupCpuComplete(runs, cgroup),
	};
	return { checks, valid: Object.values(checks).every(Boolean) };
}

async function finalizeReport(
	report: BenchmarkReport,
	outputDir: string,
	failureReason: string | null,
	cgroup: Cgroup | null,
	initialCheckout: CheckoutState,
): Promise<number> {
	const evaluation = evaluateRuns(report.runs, cgroup, initialCheckout);
	const valid = failureReason === null && evaluation.valid;
	Object.assign(report, {
		status: valid ? 'complete' : 'invalid',
		completedAt: new Date().toISOString(),
		failureReason,
		checks: evaluation.checks,
		summary: summarize(report.runs),
	});
	const reportPath = join(outputDir, 'benchmark.json');
	await saveReport(reportPath, report);
	process.stdout.write(
		`${JSON.stringify({ status: report.status, reportPath, checks: evaluation.checks, summary: report.summary })}\n`,
	);
	return valid ? 0 : 1;
}

export async function main(
	args: string[],
	dependencies: BenchmarkDependencies = {},
): Promise<number> {
	const options = parseArgs(args);
	const memorySampleIntervalMs = dependencies.memorySampleIntervalMs ?? 100;
	if (!Number.isSafeInteger(memorySampleIntervalMs) || memorySampleIntervalMs <= 0) {
		throw new Error('Memory sample interval must be a positive safe integer.');
	}
	if (options.help) {
		process.stdout.write(
			'Usage: benchmark-vitest-pools [--output-dir <path>] [--require-cgroup]\n' +
				'Benchmark evidence must be written outside the repository checkout.\n',
		);
		return 0;
	}
	const root = resolve(import.meta.dirname, '..');
	const outputDir = resolve(
		options.outputDir ?? process.env.RUNNER_TEMP ?? tmpdir(),
		options.outputDir ? '' : `vitest-pool-benchmark-${Date.now()}`,
	);
	const realRoot = await realpathWithMissingSegments(root);
	const realOutputDir = await realpathWithMissingSegments(outputDir);
	if (pathIsWithinDirectory(realRoot, realOutputDir)) {
		throw new Error('--output-dir must be outside the repository checkout.');
	}
	const cgroup = dependencies.createCgroup ? dependencies.createCgroup() : createCgroup();
	const startedAt = new Date().toISOString();
	const vitestCommand = dependencies.vitestCommand ?? {
		executable: process.execPath,
		prefixArgs: [resolve(root, 'node_modules/vitest/vitest.mjs')],
	};
	const checkout = () => (dependencies.readCheckout ?? readCheckout)(root);
	const initialCheckout = checkout();
	const report = await createInitialReport(
		root,
		outputDir,
		cgroup,
		startedAt,
		memorySampleIntervalMs,
		vitestCommand,
		initialCheckout,
	);
	const failureReason = await runScheduledBenchmarks(options, report, root, outputDir, {
		cgroup,
		memorySampleIntervalMs,
		vitestCommand,
		checkout,
	});
	return finalizeReport(report, outputDir, failureReason, cgroup, initialCheckout);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
	try {
		process.exitCode = await main(process.argv.slice(2));
	} catch (error) {
		process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
		process.exitCode = 1;
	}
}
