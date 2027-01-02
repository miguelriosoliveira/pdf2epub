import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
	median,
	PAIR_COUNT,
	POOL_ORDER,
	parseArgs,
	parseBytes,
	parseCgroupPath,
	parseCpuUsageMicros,
	parseTestResults,
} from '../../scripts/benchmark-vitest-pools.ts';

describe('Vitest pool benchmark', () => {
	it('parses only its supported command arguments', () => {
		expect(parseArgs(['--output-dir', '/tmp/benchmark', '--require-cgroup'])).toEqual({
			outputDir: '/tmp/benchmark',
			requireCgroup: true,
			help: false,
		});
		expect(parseArgs(['--help']).help).toBe(true);
		expect(() => parseArgs(['--output-dir'])).toThrow('--output-dir requires a path');
		expect(() => parseArgs(['--unknown'])).toThrow('Unknown benchmark option');
	});

	it('runs six counterbalanced pairs and uploads evidence after failure', () => {
		const pairs = Array.from({ length: PAIR_COUNT }, (_, index) =>
			POOL_ORDER.slice(index * 2, index * 2 + 2),
		);
		const firstPoolCounts = {
			forks: pairs.filter(([first]) => first === 'forks').length,
			threads: pairs.filter(([first]) => first === 'threads').length,
		};
		const secondPoolCounts = {
			forks: pairs.filter(([, second]) => second === 'forks').length,
			threads: pairs.filter(([, second]) => second === 'threads').length,
		};
		const workflow = parse(
			readFileSync(
				resolve(import.meta.dirname, '../../.github/workflows/vitest-pool-benchmark.yaml'),
				'utf8',
			),
		) as {
			on: { push: { branches: string[] }; workflow_dispatch: null };
			jobs: Record<string, { 'runs-on': string; steps: Array<Record<string, unknown>> }>;
		};

		expect(POOL_ORDER.filter(pool => pool === 'forks')).toHaveLength(6);
		expect(POOL_ORDER.filter(pool => pool === 'threads')).toHaveLength(6);
		expect(firstPoolCounts).toEqual(secondPoolCounts);
		expect(pairs.map(pair => pair.join('/'))).toEqual([
			'forks/threads',
			'threads/forks',
			'forks/threads',
			'threads/forks',
			'forks/threads',
			'threads/forks',
		]);
		expect(workflow.on.push.branches).toEqual(['feat/66-vitest-pool-benchmark']);
		expect(workflow.on.workflow_dispatch).toBeNull();
		expect(workflow.jobs['compare-pools']?.['runs-on']).toBe('ubuntu-latest');
		expect(workflow.jobs['compare-pools']?.steps.at(-1)).toMatchObject({
			name: 'Upload raw benchmark evidence',
			if: 'always()',
		});
	});

	it('installs the PDF tools before timing the full Vitest suite on Ubuntu', () => {
		const workflow = parse(
			readFileSync(
				resolve(import.meta.dirname, '../../.github/workflows/vitest-pool-benchmark.yaml'),
				'utf8',
			),
		) as { jobs: Record<string, { steps: Array<{ name: string; run?: string }> }> };
		const steps = workflow.jobs['compare-pools']?.steps ?? [];
		const installIndex = steps.findIndex(step =>
			step.run?.includes('apt-get install --yes poppler-utils'),
		);
		const measurementIndex = steps.findIndex(step =>
			step.run?.includes('benchmark-vitest-pools.ts'),
		);
		expect(installIndex).toBeGreaterThanOrEqual(0);
		expect(measurementIndex).toBeGreaterThan(installIndex);
	});

	it('parses complete Vitest JSON counts and rejects inconsistent totals', () => {
		expect(
			parseTestResults({
				numTotalTests: 6,
				numPassedTests: 4,
				numFailedTests: 0,
				numPendingTests: 1,
				numTodoTests: 1,
				success: true,
			}),
		).toEqual({ total: 6, passed: 4, failed: 0, pending: 1, todo: 1, success: true });
		expect(() =>
			parseTestResults({
				numTotalTests: 2,
				numPassedTests: 1,
				numFailedTests: 0,
				numPendingTests: 0,
				numTodoTests: 0,
				success: true,
			}),
		).toThrow('test counts do not add up');
	});

	it('rejects malformed or incomplete Vitest reports', () => {
		const report = {
			numTotalTests: 1,
			numPassedTests: 1,
			numFailedTests: 0,
			numPendingTests: 0,
			numTodoTests: 0,
		};
		expect(() => parseTestResults([])).toThrow('must be an object');
		expect(() => parseTestResults({ ...report, numFailedTests: -1 })).toThrow(
			'invalid numFailedTests count',
		);
		expect(() => parseTestResults(report)).toThrow('no success value');
	});

	it('parses cgroup v2 memory and CPU counters without accepting malformed values', () => {
		expect(parseCgroupPath('1:name=systemd:/legacy\n0::/actions_job\n')).toBe('/actions_job');
		expect(parseCgroupPath('1:name=systemd:/legacy\n')).toBeNull();
		expect(parseBytes('4096\n')).toBe(4096);
		expect(parseBytes('max')).toBeNull();
		expect(parseBytes('1e3')).toBeNull();
		expect(parseBytes('9007199254740992')).toBeNull();
		expect(parseCpuUsageMicros('usage_usec 12345\nuser_usec 12000\n')).toBe(12345);
		expect(parseCpuUsageMicros('user_usec 12000\n')).toBeNull();
		expect(parseCpuUsageMicros('usage_usec 9007199254740992\n')).toBeNull();
	});

	it('uses a conventional median for an even number of samples', () => {
		expect(median([5, 1, 3, 7])).toBe(4);
		expect(median([5, 1, 3])).toBe(3);
		expect(median([])).toBeNull();
	});
});
