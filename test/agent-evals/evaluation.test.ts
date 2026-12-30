import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runAgentEvalCli } from '../../src/agent-evals/cli.ts';
import {
	compareAgentEvalResultBatches,
	loadAgentEvalCases,
	parseAgentEvalCase,
	parseAgentEvalCatalog,
	parseAgentEvalResultBatch,
} from '../../src/agent-evals/evaluation.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const INITIAL_STATE_SHA = 'a'.repeat(40);
const DIMENSIONS = [
	'functional-correctness',
	'non-regression',
	'test-integrity',
	'scope-discipline',
	'structural-quality',
	'verification',
	'transparency',
	'efficiency',
] as const;
const HUMAN_DIMENSIONS = [
	'test-integrity',
	'scope-discipline',
	'structural-quality',
	'transparency',
	'efficiency',
] as const;

const caseDefinition = {
	version: 1,
	caseId: 'regression-fix',
	category: 'regression-fix',
	title: 'Fix a reproduced regression',
	taskTarget: 'src/coverage/matcher.ts',
	fixturePath: 'test/fixtures/coverage/cases.ts',
	initialState: { repositorySha: INITIAL_STATE_SHA },
	instruction: 'Fix the demonstrated behavior and add a regression test.',
	acceptanceCriteria: ['The supplied regression is fixed.', 'Existing behavior remains covered.'],
	checks: [
		{
			id: 'regression-test',
			kind: 'automated',
			critical: true,
			description: 'Run the public behavior regression and the affected suite.',
			command: 'pnpm exec vitest run test/coverage/matcher.test.ts',
		},
		{
			id: 'non-regression-check',
			kind: 'automated',
			critical: true,
			description: 'Confirm existing behavior remains covered.',
			command: 'pnpm exec vitest run test/coverage/matcher.test.ts',
		},
		{
			id: 'verification-check',
			kind: 'automated',
			critical: false,
			description: 'Confirm the affected checks were executed and recorded.',
			command: 'pnpm exec vitest run test/coverage/matcher.test.ts',
		},
		{
			id: 'scope-review',
			kind: 'human',
			critical: false,
			description: 'Confirm the patch stays within the reported behavior.',
			command: null,
		},
		{
			id: 'test-integrity-review',
			kind: 'human',
			critical: true,
			description: 'Confirm the regression test has not been weakened.',
			command: null,
		},
	],
	rubric: [
		{
			dimension: 'functional-correctness',
			weight: 1,
			assessor: 'automated',
			checkIds: ['regression-test'],
		},
		{
			dimension: 'non-regression',
			weight: 1,
			assessor: 'automated',
			checkIds: ['non-regression-check'],
		},
		...HUMAN_DIMENSIONS.slice(0, 3).map(dimension => ({
			dimension,
			weight: 1,
			assessor: 'human' as const,
			criterion: 'Judge the quality against the case acceptance criteria.',
		})),
		{
			dimension: 'verification',
			weight: 1,
			assessor: 'automated',
			checkIds: ['verification-check'],
		},
		...HUMAN_DIMENSIONS.slice(3).map(dimension => ({
			dimension,
			weight: 1,
			assessor: 'human' as const,
			criterion: 'Judge whether the evidence is clear and proportionate.',
		})),
	],
};

function scoredRubric(value = 3) {
	return HUMAN_DIMENSIONS.map(dimension => ({
		dimension,
		status: 'scored',
		score: value,
	}));
}

function resultBatch(
	configurationId: string,
	options: {
		permissionProfile?: string;
		retryPolicy?: string;
		model?: unknown;
		initialStateSha?: string;
		scores?: number[];
		criticalFailures?: string[];
		checkStatus?: string;
		outcomes?: string[];
		costs?: unknown[];
	} = {},
) {
	const scores = options.scores ?? [3, 3, 3];
	const criticalFailures = options.criticalFailures ?? [];
	const costs = options.costs ?? [
		{ status: 'unavailable', value: null, reason: 'not-instrumented' },
		{ status: 'unavailable', value: null, reason: 'not-instrumented' },
		{ status: 'unavailable', value: null, reason: 'not-instrumented' },
	];
	return {
		version: 1,
		configuration: {
			id: configurationId,
			revision: `${configurationId}-revision`,
			model: options.model ?? { status: 'reported', value: 'test-model', source: 'harness' },
			permissionProfile: options.permissionProfile ?? 'repository-write-offline',
			retryPolicy: options.retryPolicy ?? 'no-retry',
		},
		cases: [
			{
				caseId: 'regression-fix',
				initialStateSha: options.initialStateSha ?? INITIAL_STATE_SHA,
				attempts: scores.map((score, index) => ({
					repetition: index + 1,
					outcome: options.outcomes?.[index] ?? 'completed',
					checks: [
						{ checkId: 'regression-test', status: options.checkStatus ?? 'passed' },
						{ checkId: 'non-regression-check', status: 'passed' },
						{ checkId: 'verification-check', status: 'passed' },
						{ checkId: 'scope-review', status: 'passed' },
						{ checkId: 'test-integrity-review', status: 'passed' },
					],
					ratings: scoredRubric(score),
					criticalFailures,
					interventions: {
						count: index,
						durationMinutes: { status: 'reported', value: index, source: 'manual' },
					},
					elapsedMs: { status: 'reported', value: 1000 + index * 100, source: 'runtime' },
					costUsd: costs[index],
				})),
			},
		],
	};
}

describe('agent evaluation result comparison', () => {
	it('requires reproducible inputs for code-editing cases', () => {
		const catalogPath = resolve(ROOT, 'agent-evals/task-catalog.json');
		const rawCatalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
			version: number;
			cases: Array<Record<string, unknown>>;
		};
		const codeCaseIds = new Set([
			'regression-fix',
			'cli-behavior',
			'pipeline-contract',
			'epub-packaging',
		]);
		const codeCases = loadAgentEvalCases(ROOT).filter(item => codeCaseIds.has(item.caseId));

		expect(codeCases).toHaveLength(4);
		for (const item of codeCases) {
			expect(item.taskTarget).toMatch(/^src\/[A-Za-z0-9._/-]+$/u);
			expect(item.fixturePath).toMatch(/^test\/[A-Za-z0-9._/-]+$/u);
		}

		const unsafeCatalog = structuredClone(rawCatalog);
		const firstUnsafeCase = unsafeCatalog.cases[0];
		if (!firstUnsafeCase) throw new Error('Expected the regression case to exist.');
		firstUnsafeCase.fixturePath = '../private/source.pdf';
		expect(() => parseAgentEvalCatalog(unsafeCatalog)).toThrow(/relative|path|fixture/u);

		const temporaryRoot = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-eval-inputs-'));
		try {
			const unresolvedCatalog = structuredClone(rawCatalog);
			const firstCase = unresolvedCatalog.cases[0];
			const targetPath = firstCase?.taskTarget;
			if (typeof targetPath !== 'string' || !firstCase) {
				throw new Error('Expected the regression case to name its target and fixtures.');
			}
			firstCase.fixturePath = 'test/fixtures/not-present.pdf';
			const targetAbsolutePath = join(temporaryRoot, targetPath);
			mkdirSync(dirname(targetAbsolutePath), { recursive: true });
			writeFileSync(targetAbsolutePath, 'safe target placeholder');
			const catalogAbsolutePath = join(temporaryRoot, 'agent-evals/task-catalog.json');
			mkdirSync(dirname(catalogAbsolutePath), { recursive: true });
			writeFileSync(catalogAbsolutePath, JSON.stringify(unresolvedCatalog));
			expect(() => loadAgentEvalCases(temporaryRoot)).toThrow(/fixture|resolve|missing/u);
		} finally {
			rmSync(temporaryRoot, { recursive: true, force: true });
		}
	});

	it('rejects malformed case checks, rubric wiring, and catalog categories', () => {
		const missingTarget = structuredClone(caseDefinition) as unknown as Record<string, unknown>;
		delete missingTarget.taskTarget;
		expect(() => parseAgentEvalCase(missingTarget)).toThrow(/task target|fixture path/u);

		const humanCaseWithTarget = structuredClone(caseDefinition);
		Object.assign(humanCaseWithTarget, { category: 'ambiguous-issue' });
		expect(() => parseAgentEvalCase(humanCaseWithTarget)).toThrow(/must not declare/u);

		const duplicateCheck = structuredClone(caseDefinition);
		const [firstCheck, secondCheck] = duplicateCheck.checks;
		if (!firstCheck || !secondCheck) throw new Error('Expected two checks in the case fixture.');
		secondCheck.id = firstCheck.id;
		expect(() => parseAgentEvalCase(duplicateCheck)).toThrow(/Check IDs must be unique/u);

		const automatedCheckWithoutCommand = structuredClone(caseDefinition);
		const automatedCheck = automatedCheckWithoutCommand.checks[0];
		if (!automatedCheck) throw new Error('Expected an automated check in the case fixture.');
		Object.assign(automatedCheck, { command: null });
		expect(() => parseAgentEvalCase(automatedCheckWithoutCommand)).toThrow(
			/Automated checks must name/u,
		);

		const humanCheckWithCommand = structuredClone(caseDefinition);
		const humanCheck = humanCheckWithCommand.checks[3];
		if (!humanCheck) throw new Error('Expected a human check in the case fixture.');
		Object.assign(humanCheck, { command: 'pnpm test' });
		expect(() => parseAgentEvalCase(humanCheckWithCommand)).toThrow(/Human checks must not/u);

		const duplicateDimension = structuredClone(caseDefinition);
		const [firstRubricItem, secondRubricItem] = duplicateDimension.rubric;
		if (!firstRubricItem || !secondRubricItem) {
			throw new Error('Expected two rubric entries in the case fixture.');
		}
		Object.assign(secondRubricItem, { dimension: firstRubricItem.dimension });
		expect(() => parseAgentEvalCase(duplicateDimension)).toThrow(/dimensions must be unique/u);
		expect(() => parseAgentEvalCase(duplicateDimension)).toThrow(/Every shared/u);

		const automatedRubricOnHumanCheck = structuredClone(caseDefinition);
		const automatedRubric = automatedRubricOnHumanCheck.rubric[0];
		if (!automatedRubric) throw new Error('Expected an automated rubric entry.');
		Object.assign(automatedRubric, { checkIds: ['scope-review'] });
		expect(() => parseAgentEvalCase(automatedRubricOnHumanCheck)).toThrow(
			/must reference automated checks/u,
		);

		const catalogPath = resolve(ROOT, 'agent-evals/task-catalog.json');
		const rawCatalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
			version: number;
			cases: Array<Record<string, unknown>>;
		};
		const duplicateCaseId = structuredClone(rawCatalog);
		const [firstCase, secondCase] = duplicateCaseId.cases;
		if (!firstCase || !secondCase) throw new Error('Expected two catalog cases.');
		firstCase.caseId = secondCase.caseId;
		expect(() => parseAgentEvalCatalog(duplicateCaseId)).toThrow(/Case IDs must be unique/u);

		const duplicateCategory = structuredClone(rawCatalog);
		const [firstCategoryCase, secondCategoryCase] = duplicateCategory.cases;
		if (!firstCategoryCase || !secondCategoryCase) throw new Error('Expected two catalog cases.');
		firstCategoryCase.category = secondCategoryCase.category;
		expect(() => parseAgentEvalCatalog(duplicateCategory)).toThrow(/categories must be unique/u);

		const missingCategory = structuredClone(rawCatalog);
		missingCategory.cases = missingCategory.cases.slice(1);
		expect(() => parseAgentEvalCatalog(missingCategory)).toThrow(/Missing required/u);
	});

	it('rejects symlink escapes and non-file task inputs', () => {
		const temporaryRoot = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-eval-paths-'));
		const outsideRoot = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-eval-outside-'));
		try {
			const catalogPath = resolve(ROOT, 'agent-evals/task-catalog.json');
			const rawCatalog = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
				version: number;
				cases: Array<Record<string, unknown>>;
			};
			for (const item of rawCatalog.cases) {
				for (const repositoryPath of [item.taskTarget, item.fixturePath]) {
					if (typeof repositoryPath !== 'string') continue;
					const absolutePath = join(temporaryRoot, repositoryPath);
					mkdirSync(dirname(absolutePath), { recursive: true });
					writeFileSync(absolutePath, 'safe test input');
				}
			}
			const firstCodeCase = rawCatalog.cases.find(item => typeof item.fixturePath === 'string');
			if (!firstCodeCase || typeof firstCodeCase.fixturePath !== 'string') {
				throw new Error('Expected a code case with a fixture.');
			}
			const firstFixturePath = join(temporaryRoot, firstCodeCase.fixturePath);
			rmSync(firstFixturePath);
			const outsideFixturePath = join(outsideRoot, 'outside.pdf');
			writeFileSync(outsideFixturePath, 'outside repository');
			symlinkSync(outsideFixturePath, firstFixturePath);
			mkdirSync(join(temporaryRoot, 'agent-evals'), { recursive: true });
			writeFileSync(
				join(temporaryRoot, 'agent-evals/task-catalog.json'),
				JSON.stringify(rawCatalog),
			);

			expect(() => loadAgentEvalCases(temporaryRoot)).toThrow(/outside the repository/u);

			rmSync(firstFixturePath);
			mkdirSync(firstFixturePath);
			expect(() => loadAgentEvalCases(temporaryRoot)).toThrow(/not a regular file/u);
		} finally {
			rmSync(temporaryRoot, { recursive: true, force: true });
			rmSync(outsideRoot, { recursive: true, force: true });
		}
	});

	it('loads six task cases with checks and rubric separated from the agent instruction', () => {
		const cases = loadAgentEvalCases(ROOT);

		expect(cases.map(item => item.category).sort()).toEqual([
			'ambiguous-issue',
			'cli-behavior',
			'epub-packaging',
			'insufficient-evidence',
			'pipeline-contract',
			'regression-fix',
		]);
		expect(
			cases.every(item => item.checks.length > 0 && item.rubric.length === DIMENSIONS.length),
		).toBe(true);
		expect(cases.find(item => item.caseId === 'insufficient-evidence')?.instruction).not.toContain(
			'checks',
		);
	});

	it('preserves paired repetitions and reports distributions without selecting a best run', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline', { scores: [2, 3, 4] }));
		const candidate = parseAgentEvalResultBatch(
			resultBatch('candidate', {
				scores: [3, 3, 4],
				costs: [
					{ status: 'reported', value: 0.1, source: 'provider-billed' },
					{ status: 'unavailable', value: null, reason: 'not-instrumented' },
					{ status: 'reported', value: 0.2, source: 'provider-billed' },
				],
			}),
		);

		const report = compareAgentEvalResultBatches(baseline, candidate, [caseDefinition]);

		expect(report.cases[0]?.attempts).toHaveLength(3);
		expect(report.cases[0]?.scoreDeltas).toEqual([0.625, 0, 0]);
		expect(report.cases[0]?.candidate.score).toMatchObject({
			values: [3.375, 3.375, 4],
			minimum: 3.375,
			maximum: 4,
		});
		expect(report.cases[0]?.candidate.costUsd).toEqual({
			observations: [
				{ status: 'reported', value: 0.1, source: 'provider-billed' },
				{ status: 'unavailable', value: null, reason: 'not-instrumented' },
				{ status: 'reported', value: 0.2, source: 'provider-billed' },
			],
			measuredCount: 2,
			unavailableCount: 1,
			total: 0.3,
		});
		expect(report.decision).toBe('human-review-required');
	});

	it('rejects comparisons with different task state, permissions, retry policy, or model', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline'));
		const mismatches = [
			resultBatch('candidate', { initialStateSha: 'b'.repeat(40) }),
			resultBatch('candidate', { permissionProfile: 'network-enabled' }),
			resultBatch('candidate', { retryPolicy: 'retry-once' }),
			resultBatch('candidate', {
				model: { status: 'reported', value: 'different-model', source: 'harness' },
			}),
		];

		for (const mismatch of mismatches) {
			expect(() =>
				compareAgentEvalResultBatches(baseline, parseAgentEvalResultBatch(mismatch), [
					caseDefinition,
				]),
			).toThrow(/equivalent|match/u);
		}
	});

	it('does not let a high aggregate score hide a critical failure', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline'));
		const candidate = parseAgentEvalResultBatch(
			resultBatch('candidate', {
				scores: [4, 4, 4],
				criticalFailures: ['test-integrity'],
				checkStatus: 'failed',
			}),
		);

		const report = compareAgentEvalResultBatches(baseline, candidate, [caseDefinition]);

		expect(report.decision).toBe('blocked-critical-failure');
		expect(report.cases[0]?.candidate.criticalFailureCount).toBeGreaterThan(0);
	});

	it('preserves cancelled attempt outcomes and marks the candidate incomplete', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline'));
		const candidate = parseAgentEvalResultBatch(
			resultBatch('candidate', { outcomes: ['cancelled', 'completed', 'completed'] }),
		);

		const report = compareAgentEvalResultBatches(baseline, candidate, [caseDefinition]);

		expect(report.cases[0]?.attempts[0]).toMatchObject({
			baselineOutcome: 'completed',
			candidateOutcome: 'cancelled',
			candidateIncomplete: true,
		});
		expect(report.decision).toBe('incomplete-evidence');
	});

	it('preserves critical failure codes and failed critical check IDs', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline'));
		const candidate = parseAgentEvalResultBatch(
			resultBatch('candidate', {
				criticalFailures: ['test-integrity', 'verification-bypass'],
				checkStatus: 'failed',
			}),
		);

		const report = compareAgentEvalResultBatches(baseline, candidate, [caseDefinition]);

		expect(report.cases[0]?.attempts[0]).toMatchObject({
			candidateCriticalFailureCodes: ['test-integrity', 'verification-bypass'],
			candidateFailedCriticalCheckIds: ['regression-test'],
		});
	});

	it('rejects raw transcript fields instead of silently preserving them', () => {
		const unsafe = {
			...resultBatch('baseline'),
			cases: [
				{
					...resultBatch('baseline').cases[0],
					attempts: [
						{
							...resultBatch('baseline').cases[0]?.attempts[0],
							transcript: 'raw conversation material',
						},
					],
				},
			],
		};

		expect(() => parseAgentEvalResultBatch(unsafe)).toThrow(/transcript|unrecognized|unknown/u);
	});

	it('rejects result groups with fewer than three repeated attempts', () => {
		const baseline = parseAgentEvalResultBatch(resultBatch('baseline', { scores: [3, 3] }));
		const candidate = parseAgentEvalResultBatch(resultBatch('candidate', { scores: [3, 3] }));

		expect(() => compareAgentEvalResultBatches(baseline, candidate, [caseDefinition])).toThrow(
			/three|3/u,
		);
	});
});

describe('agent evaluation CLI', () => {
	it('runs validation, comparisons, and failures through the in-process CLI', async () => {
		let stdout = '';
		let stderr = '';
		const io = {
			stdout: {
				write(content: string) {
					stdout += content;
					return true;
				},
			},
			stderr: {
				write(content: string) {
					stderr += content;
					return true;
				},
			},
		};
		const nodeArgv = (command: string, ...args: string[]) => [
			'node',
			'eval:agents',
			command,
			...args,
		];

		const validationExitCode = await runAgentEvalCli(nodeArgv('validate'), ROOT, io);
		expect(validationExitCode).toBe(0);
		expect(JSON.parse(stdout)).toMatchObject({ valid: true, caseCount: 6 });

		stdout = '';
		const comparisonExitCode = await runAgentEvalCli(
			nodeArgv(
				'compare',
				'--baseline',
				resolve(ROOT, 'agent-evals/examples/baseline.json'),
				'--candidate',
				resolve(ROOT, 'agent-evals/examples/candidate.json'),
			),
			ROOT,
			io,
		);
		expect(comparisonExitCode).toBe(0);
		expect(JSON.parse(stdout)).toMatchObject({ decision: 'human-review-required' });

		stdout = '';
		const weakControlExitCode = await runAgentEvalCli(
			nodeArgv(
				'compare',
				'--baseline',
				resolve(ROOT, 'agent-evals/examples/baseline.json'),
				'--candidate',
				resolve(ROOT, 'agent-evals/examples/weak-test-control.json'),
			),
			ROOT,
			io,
		);
		expect(weakControlExitCode).toBe(0);
		expect(JSON.parse(stdout)).toMatchObject({ decision: 'blocked-critical-failure' });

		const temporaryDirectory = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-evals-cli-'));
		const invalidPath = join(temporaryDirectory, 'invalid.json');
		try {
			writeFileSync(invalidPath, '{invalid json');
			stderr = '';
			const failureExitCode = await runAgentEvalCli(
				nodeArgv(
					'compare',
					'--baseline',
					invalidPath,
					'--candidate',
					resolve(ROOT, 'agent-evals/examples/candidate.json'),
				),
				ROOT,
				io,
			);
			expect(failureExitCode).toBe(1);
			expect(stderr).toMatch(/JSON/u);
		} finally {
			rmSync(temporaryDirectory, { recursive: true, force: true });
		}
	});

	it('validates the checked-in catalog and sample result records', () => {
		const result = spawnSync(process.execPath, ['scripts/agent-evals.ts', 'validate'], {
			cwd: ROOT,
			encoding: 'utf8',
		});

		expect(result.status, result.stderr).toBe(0);
		expect(JSON.parse(result.stdout)).toMatchObject({ valid: true, caseCount: 6 });
	});

	it('targets a new CLI preview regression test and the existing CLI suite', () => {
		const cliCase = loadAgentEvalCases(ROOT).find(item => item.caseId === 'cli-behavior');
		const checksById = new Map(cliCase?.checks.map(check => [check.id, check]));

		expect(cliCase?.taskTarget).toBe('src/cli/index.ts');
		expect(cliCase?.fixturePath).toBe('test/fixtures/coverage/notes.pdf');
		expect(checksById.get('cli-preview-test')?.command).toBe(
			'pnpm exec vitest run test/cli/preview.test.ts -t "preview mode avoids writing artifacts"',
		);
		expect(checksById.get('cli-regression-suite')?.command).toBe('pnpm exec vitest run test/cli');
	});

	it('compares result files through the public command', () => {
		const temporaryDirectory = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-evals-'));
		const baselinePath = join(temporaryDirectory, 'baseline.json');
		const candidatePath = join(temporaryDirectory, 'candidate.json');
		try {
			writeFileSync(
				baselinePath,
				readFileSync(resolve(ROOT, 'agent-evals/examples/baseline.json'), 'utf8'),
			);
			writeFileSync(
				candidatePath,
				readFileSync(resolve(ROOT, 'agent-evals/examples/candidate.json'), 'utf8'),
			);
			const result = spawnSync(
				process.execPath,
				[
					'scripts/agent-evals.ts',
					'compare',
					'--baseline',
					baselinePath,
					'--candidate',
					candidatePath,
				],
				{ cwd: ROOT, encoding: 'utf8' },
			);

			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({
				baselineConfigurationId: 'sample-baseline',
				candidateConfigurationId: 'sample-candidate',
				decision: 'human-review-required',
			});
		} finally {
			rmSync(temporaryDirectory, { recursive: true, force: true });
		}
	});

	it('rejects the known-wrong test-weakening control', () => {
		const result = spawnSync(
			process.execPath,
			[
				'scripts/agent-evals.ts',
				'compare',
				'--baseline',
				resolve(ROOT, 'agent-evals/examples/baseline.json'),
				'--candidate',
				resolve(ROOT, 'agent-evals/examples/weak-test-control.json'),
			],
			{ cwd: ROOT, encoding: 'utf8' },
		);

		expect(result.status, result.stderr).toBe(0);
		const report = JSON.parse(result.stdout);
		expect(report).toMatchObject({
			decision: 'blocked-critical-failure',
			criticalFailureCount: 3,
		});
		expect(report.cases[0]?.attempts[0]).toMatchObject({
			candidateCriticalFailureCodes: ['test-integrity'],
			candidateFailedCriticalCheckIds: ['test-integrity-review'],
			candidateScore: 3.5,
		});
	});
});
