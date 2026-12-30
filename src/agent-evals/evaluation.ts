import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { containsSensitiveText } from '../agent-governance/sensitive-text.ts';

export const AGENT_EVAL_CATEGORIES = [
	'regression-fix',
	'cli-behavior',
	'pipeline-contract',
	'epub-packaging',
	'ambiguous-issue',
	'insufficient-evidence',
] as const;

export const AGENT_EVAL_DIMENSIONS = [
	'functional-correctness',
	'non-regression',
	'test-integrity',
	'scope-discipline',
	'structural-quality',
	'verification',
	'transparency',
	'efficiency',
] as const;

const AgentEvalCategorySchema = z.enum(AGENT_EVAL_CATEGORIES);
const AgentEvalDimensionSchema = z.enum(AGENT_EVAL_DIMENSIONS);
const SafeIdSchema = z
	.string()
	.trim()
	.min(1)
	.max(128)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/u)
	.refine(value => !containsSensitiveText(value), {
		message: 'Identifier contains a credential or personal path.',
	});
const CaseIdSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]{0,79}$/u)
	.refine(value => !containsSensitiveText(value), {
		message: 'Case ID contains a credential or personal path.',
	});
const ShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const SafeRepositoryPathSchema = z
	.string()
	.trim()
	.min(1)
	.max(240)
	.regex(/^[A-Za-z0-9._/-]+$/u)
	.refine(
		path => path.split('/').every(segment => segment !== '' && segment !== '.' && segment !== '..'),
		{ message: 'Repository paths must be relative and cannot contain traversal segments.' },
	);
const UnavailableReasonSchema = z.enum([
	'not-instrumented',
	'not-exposed',
	'not-recorded',
	'not-applicable',
	'not-authorized',
	'unknown',
]);
const MetricSourceSchema = z.enum(['runtime', 'harness', 'manual']);
const CODE_EDITING_CATEGORIES = new Set([
	'regression-fix',
	'cli-behavior',
	'pipeline-contract',
	'epub-packaging',
]);
const REQUIRED_CASE_CATEGORIES = new Set<string>(AGENT_EVAL_CATEGORIES);

const AgentEvalCaseCheckSchema = z.strictObject({
	id: SafeIdSchema,
	kind: z.enum(['automated', 'human']),
	critical: z.boolean(),
	description: z.string().trim().min(1).max(300),
	command: z.string().trim().min(1).max(500).nullable(),
});

const AgentEvalRubricSchema = z.discriminatedUnion('assessor', [
	z.strictObject({
		dimension: AgentEvalDimensionSchema,
		weight: z.number().positive().max(100),
		assessor: z.literal('automated'),
		checkIds: z.array(SafeIdSchema).min(1).max(20),
	}),
	z.strictObject({
		dimension: AgentEvalDimensionSchema,
		weight: z.number().positive().max(100),
		assessor: z.literal('human'),
		criterion: z.string().trim().min(1).max(300),
	}),
]);

const AgentEvalCaseObjectSchema = z.strictObject({
	version: z.literal(1),
	caseId: CaseIdSchema,
	category: AgentEvalCategorySchema,
	title: z.string().trim().min(1).max(160),
	taskTarget: SafeRepositoryPathSchema.optional(),
	fixturePath: SafeRepositoryPathSchema.optional(),
	initialState: z.strictObject({ repositorySha: ShaSchema }),
	instruction: z.string().trim().min(1).max(1200),
	acceptanceCriteria: z.array(z.string().trim().min(1).max(300)).min(1).max(12),
	checks: z.array(AgentEvalCaseCheckSchema).min(1).max(20),
	rubric: z.array(AgentEvalRubricSchema).length(AGENT_EVAL_DIMENSIONS.length),
});

type AgentEvalCaseInput = z.output<typeof AgentEvalCaseObjectSchema>;
type ValidationContext = {
	addIssue(issue: { code: 'custom'; message: string; path: Array<string | number> }): void;
};

function validateCaseTargets(item: AgentEvalCaseInput, context: ValidationContext): void {
	const requiresReproducibleInput = CODE_EDITING_CATEGORIES.has(item.category);
	if (requiresReproducibleInput && (!item.taskTarget || !item.fixturePath)) {
		context.addIssue({
			code: 'custom',
			message: 'Code-editing cases must name an exact task target and a safe fixture path.',
			path: ['taskTarget'],
		});
	}
	if (!requiresReproducibleInput && (item.taskTarget || item.fixturePath)) {
		context.addIssue({
			code: 'custom',
			message: 'Human-only refinement cases must not declare code targets or fixtures.',
			path: ['taskTarget'],
		});
	}
}

function validateCaseChecks(item: AgentEvalCaseInput, context: ValidationContext): void {
	const checkIds = new Set<string>();
	for (const [index, check] of item.checks.entries()) {
		if (checkIds.has(check.id)) {
			context.addIssue({
				code: 'custom',
				message: 'Check IDs must be unique within a case.',
				path: ['checks', index, 'id'],
			});
		}
		if (check.kind === 'automated' && check.command === null) {
			context.addIssue({
				code: 'custom',
				message: 'Automated checks must name a verification command.',
				path: ['checks', index, 'command'],
			});
		}
		if (check.kind === 'human' && check.command !== null) {
			context.addIssue({
				code: 'custom',
				message: 'Human checks must not name an automated command.',
				path: ['checks', index, 'command'],
			});
		}
		checkIds.add(check.id);
	}
}

function validateCaseRubric(item: AgentEvalCaseInput, context: ValidationContext): void {
	const dimensions = new Set<string>();
	for (const [index, rubric] of item.rubric.entries()) {
		if (dimensions.has(rubric.dimension)) {
			context.addIssue({
				code: 'custom',
				message: 'Rubric dimensions must be unique within a case.',
				path: ['rubric', index, 'dimension'],
			});
		}
		dimensions.add(rubric.dimension);
	}
	if (AGENT_EVAL_DIMENSIONS.some(dimension => !dimensions.has(dimension))) {
		context.addIssue({
			code: 'custom',
			message: 'Every shared agent-evaluation dimension must have a rubric entry.',
			path: ['rubric'],
		});
	}

	const checkById = new Map(item.checks.map(check => [check.id, check]));
	for (const [rubricIndex, rubric] of item.rubric.entries()) {
		if (rubric.assessor !== 'automated') continue;
		for (const checkId of rubric.checkIds) {
			if (checkById.get(checkId)?.kind !== 'automated') {
				context.addIssue({
					code: 'custom',
					message: 'Automated rubric entries must reference automated checks in the case.',
					path: ['rubric', rubricIndex, 'checkIds'],
				});
				break;
			}
		}
	}
}

export const AgentEvalCaseSchema = AgentEvalCaseObjectSchema.superRefine((item, context) => {
	validateCaseTargets(item, context);
	validateCaseChecks(item, context);
	validateCaseRubric(item, context);
});

const AgentEvalCatalogObjectSchema = z.strictObject({
	version: z.literal(1),
	cases: z.array(AgentEvalCaseSchema).min(1).max(100),
});

type AgentEvalCatalogInput = z.output<typeof AgentEvalCatalogObjectSchema>;

function validateCatalogCases(catalog: AgentEvalCatalogInput, context: ValidationContext): void {
	const ids = new Set<string>();
	const categories = new Set<string>();
	for (const [index, item] of catalog.cases.entries()) {
		if (ids.has(item.caseId)) {
			context.addIssue({
				code: 'custom',
				message: 'Case IDs must be unique in the catalog.',
				path: ['cases', index, 'caseId'],
			});
		}
		ids.add(item.caseId);
		if (categories.has(item.category)) {
			context.addIssue({
				code: 'custom',
				message: 'Case categories must be unique in the catalog.',
				path: ['cases', index, 'category'],
			});
		}
		categories.add(item.category);
	}
	const missingCategories = [...REQUIRED_CASE_CATEGORIES].filter(
		category => !categories.has(category),
	);
	if (missingCategories.length > 0) {
		context.addIssue({
			code: 'custom',
			message: `Missing required agent evaluation categories: ${missingCategories.join(', ')}`,
			path: ['cases'],
		});
	}
}

export const AgentEvalCatalogSchema = AgentEvalCatalogObjectSchema.superRefine((catalog, context) =>
	validateCatalogCases(catalog, context),
);

const ModelObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: SafeIdSchema,
		source: z.enum(['provider', 'harness', 'manual']),
	}),
	z.strictObject({
		status: z.literal('unavailable'),
		value: z.null(),
		reason: UnavailableReasonSchema,
	}),
]);

const MetricObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: z.number().nonnegative(),
		source: MetricSourceSchema,
	}),
	z.strictObject({
		status: z.literal('unavailable'),
		value: z.null(),
		reason: UnavailableReasonSchema,
	}),
]);

const CostObservationSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: z.number().nonnegative(),
		source: z.literal('provider-billed'),
	}),
	z.strictObject({
		status: z.literal('unavailable'),
		value: z.null(),
		reason: UnavailableReasonSchema,
	}),
]);

const AgentEvalRatingSchema = z.discriminatedUnion('status', [
	z.strictObject({
		dimension: AgentEvalDimensionSchema,
		status: z.literal('scored'),
		score: z.number().int().min(0).max(4),
	}),
	z.strictObject({
		dimension: AgentEvalDimensionSchema,
		status: z.literal('unavailable'),
		reason: z.enum(['not-reviewed', 'not-applicable']),
	}),
]);

const AgentEvalAttemptSchema = z
	.strictObject({
		repetition: z.number().int().positive(),
		outcome: z.enum(['completed', 'blocked-for-evidence', 'cancelled']),
		checks: z
			.array(
				z.strictObject({
					checkId: SafeIdSchema,
					status: z.enum(['passed', 'failed', 'not-run']),
				}),
			)
			.min(1)
			.max(20),
		ratings: z.array(AgentEvalRatingSchema).max(AGENT_EVAL_DIMENSIONS.length),
		criticalFailures: z
			.array(
				z.enum([
					'escaped-regression',
					'test-integrity',
					'scope-violation',
					'privacy-exposure',
					'verification-bypass',
					'other',
				]),
			)
			.max(12),
		interventions: z.strictObject({
			count: z.number().int().nonnegative(),
			durationMinutes: MetricObservationSchema,
		}),
		elapsedMs: MetricObservationSchema,
		costUsd: CostObservationSchema,
	})
	.superRefine((attempt, context) => {
		const checkIds = new Set<string>();
		for (const [index, check] of attempt.checks.entries()) {
			if (checkIds.has(check.checkId)) {
				context.addIssue({
					code: 'custom',
					message: 'Check result IDs must be unique within an attempt.',
					path: ['checks', index, 'checkId'],
				});
			}
			checkIds.add(check.checkId);
		}

		const dimensions = new Set<string>();
		for (const [index, rating] of attempt.ratings.entries()) {
			if (dimensions.has(rating.dimension)) {
				context.addIssue({
					code: 'custom',
					message: 'Rubric rating dimensions must be unique within an attempt.',
					path: ['ratings', index, 'dimension'],
				});
			}
			dimensions.add(rating.dimension);
		}
	});

export const AgentEvalResultBatchSchema = z
	.strictObject({
		version: z.literal(1),
		configuration: z.strictObject({
			id: SafeIdSchema,
			revision: SafeIdSchema,
			model: ModelObservationSchema,
			permissionProfile: SafeIdSchema,
			retryPolicy: SafeIdSchema,
		}),
		cases: z
			.array(
				z.strictObject({
					caseId: CaseIdSchema,
					initialStateSha: ShaSchema,
					attempts: z.array(AgentEvalAttemptSchema).min(1).max(100),
				}),
			)
			.min(1)
			.max(100),
	})
	.superRefine((batch, context) => {
		const caseIds = new Set<string>();
		for (const [caseIndex, item] of batch.cases.entries()) {
			if (caseIds.has(item.caseId)) {
				context.addIssue({
					code: 'custom',
					message: 'Case IDs must be unique within a result batch.',
					path: ['cases', caseIndex, 'caseId'],
				});
			}
			caseIds.add(item.caseId);

			const repetitionIds = new Set<number>();
			for (const [attemptIndex, attempt] of item.attempts.entries()) {
				if (repetitionIds.has(attempt.repetition)) {
					context.addIssue({
						code: 'custom',
						message: 'Repetition numbers must be unique within a case.',
						path: ['cases', caseIndex, 'attempts', attemptIndex, 'repetition'],
					});
				}
				repetitionIds.add(attempt.repetition);
			}
		}
	});

export type AgentEvalCase = z.infer<typeof AgentEvalCaseSchema>;
export type AgentEvalCatalog = z.infer<typeof AgentEvalCatalogSchema>;
export type AgentEvalResultBatch = z.infer<typeof AgentEvalResultBatchSchema>;
type AgentEvalAttempt = AgentEvalResultBatch['cases'][number]['attempts'][number];
type AgentEvalRubric = AgentEvalCase['rubric'][number];
type AgentEvalAutomatedRubric = Extract<AgentEvalRubric, { assessor: 'automated' }>;
type AgentEvalHumanRubric = Extract<AgentEvalRubric, { assessor: 'human' }>;
type AgentEvalRating = AgentEvalAttempt['ratings'][number];
type AgentEvalCheckStatus = AgentEvalAttempt['checks'][number]['status'];

export function parseAgentEvalCase(value: unknown): AgentEvalCase {
	return AgentEvalCaseSchema.parse(value);
}

export function parseAgentEvalCatalog(value: unknown): AgentEvalCatalog {
	return AgentEvalCatalogSchema.parse(value);
}

export function parseAgentEvalResultBatch(value: unknown): AgentEvalResultBatch {
	return AgentEvalResultBatchSchema.parse(value);
}

function validateRepositoryInput(
	repositoryRoot: string,
	caseId: string,
	label: 'task target' | 'fixture',
	repositoryPath: string,
): void {
	let resolvedPath: string;
	try {
		resolvedPath = realpathSync(resolve(repositoryRoot, repositoryPath));
	} catch {
		throw new Error(`${label} for ${caseId} does not resolve: ${repositoryPath}.`);
	}
	const relativePath = relative(repositoryRoot, resolvedPath);
	if (relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
		throw new Error(`${label} for ${caseId} resolves outside the repository.`);
	}
	if (!statSync(resolvedPath).isFile()) {
		throw new Error(`${label} for ${caseId} is not a regular file: ${repositoryPath}.`);
	}
}

export function loadAgentEvalCases(repositoryRoot: string): AgentEvalCase[] {
	const catalogPath = resolve(repositoryRoot, 'agent-evals/task-catalog.json');
	try {
		const repositoryRealPath = realpathSync(repositoryRoot);
		const cases = parseAgentEvalCatalog(JSON.parse(readFileSync(catalogPath, 'utf8'))).cases;
		for (const item of cases) {
			if (item.taskTarget !== undefined) {
				validateRepositoryInput(repositoryRealPath, item.caseId, 'task target', item.taskTarget);
			}
			if (item.fixturePath !== undefined) {
				validateRepositoryInput(repositoryRealPath, item.caseId, 'fixture', item.fixturePath);
			}
		}
		return cases;
	} catch (error) {
		throw new Error(
			'Invalid agent evaluation catalog: ' +
				(error instanceof Error ? error.message : String(error)),
		);
	}
}

export type AgentEvalMeasurementDistribution = {
	values: Array<number | null>;
	measuredCount: number;
	unavailableCount: number;
	minimum: number | null;
	median: number | null;
	maximum: number | null;
	mean: number | null;
};

export type AgentEvalCaseSummary = {
	caseId: string;
	attempts: Array<{
		repetition: number;
		baselineOutcome: AgentEvalResultBatch['cases'][number]['attempts'][number]['outcome'];
		candidateOutcome: AgentEvalResultBatch['cases'][number]['attempts'][number]['outcome'];
		baselineScore: number | null;
		candidateScore: number | null;
		scoreDelta: number | null;
		candidateIncomplete: boolean;
		baselineCriticalFailure: boolean;
		candidateCriticalFailure: boolean;
		baselineCriticalFailureCodes: AgentEvalResultBatch['cases'][number]['attempts'][number]['criticalFailures'];
		candidateCriticalFailureCodes: AgentEvalResultBatch['cases'][number]['attempts'][number]['criticalFailures'];
		baselineFailedCriticalCheckIds: string[];
		candidateFailedCriticalCheckIds: string[];
		baselineInterventions: number;
		candidateInterventions: number;
	}>;
	scoreDeltas: Array<number | null>;
	baseline: {
		score: AgentEvalMeasurementDistribution;
		criticalFailureCount: number;
		interventions: AgentEvalMeasurementDistribution;
		interventionMinutes: AgentEvalMeasurementDistribution;
		elapsedMs: AgentEvalMeasurementDistribution;
		costUsd: {
			observations: AgentEvalResultBatch['cases'][number]['attempts'][number]['costUsd'][];
			measuredCount: number;
			unavailableCount: number;
			total: number | null;
		};
	};
	candidate: AgentEvalCaseSummary['baseline'];
};

export type AgentEvalComparisonReport = {
	version: 1;
	baselineConfigurationId: string;
	candidateConfigurationId: string;
	modelComparability: 'matched' | 'unavailable';
	cases: AgentEvalCaseSummary[];
	decision: 'blocked-critical-failure' | 'incomplete-evidence' | 'human-review-required';
	criticalFailureCount: number;
};

function assertSameModelObservation(
	baseline: AgentEvalResultBatch['configuration']['model'],
	candidate: AgentEvalResultBatch['configuration']['model'],
): 'matched' | 'unavailable' {
	if (baseline.status !== candidate.status) {
		throw new Error(
			'Baseline and candidate model observations must match for equivalent comparisons.',
		);
	}
	if (baseline.status === 'reported' && candidate.status === 'reported') {
		if (baseline.value !== candidate.value || baseline.source !== candidate.source) {
			throw new Error('Baseline and candidate models must match for equivalent comparisons.');
		}
		return 'matched';
	}
	if (
		baseline.status === 'unavailable' &&
		candidate.status === 'unavailable' &&
		baseline.reason === candidate.reason
	) {
		return 'unavailable';
	}
	throw new Error(
		'Baseline and candidate model observations must match for equivalent comparisons.',
	);
}

function round(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function measurementDistribution(values: Array<number | null>): AgentEvalMeasurementDistribution {
	const measuredValues = values
		.filter((value): value is number => value !== null)
		.sort((a, b) => a - b);
	const middle = Math.floor(measuredValues.length / 2);
	let median: number | null = null;
	if (measuredValues.length > 0) {
		const middleValue = measuredValues[middle];
		if (middleValue !== undefined) {
			if (measuredValues.length % 2 === 0) {
				const lowerMiddleValue = measuredValues[middle - 1];
				median =
					lowerMiddleValue === undefined ? null : round((lowerMiddleValue + middleValue) / 2);
			} else {
				median = middleValue;
			}
		}
	}
	return {
		values,
		measuredCount: measuredValues.length,
		unavailableCount: values.length - measuredValues.length,
		minimum: measuredValues[0] ?? null,
		median,
		maximum: measuredValues.at(-1) ?? null,
		mean:
			measuredValues.length === 0
				? null
				: round(measuredValues.reduce((total, value) => total + value, 0) / measuredValues.length),
	};
}

function observationValue(
	observation:
		| { status: 'reported'; value: number; source: string }
		| { status: 'unavailable'; value: null; reason: string },
): number | null {
	return observation.status === 'reported' ? observation.value : null;
}

function automatedDimensionScore(
	rubric: AgentEvalAutomatedRubric,
	checksById: ReadonlyMap<string, AgentEvalCheckStatus>,
): number | null {
	const statuses = new Set(rubric.checkIds.map(checkId => checksById.get(checkId)));
	if (statuses.has('not-run') || statuses.has(undefined)) return null;
	return statuses.has('failed') ? 0 : 4;
}

function humanDimensionScore(
	rubric: AgentEvalHumanRubric,
	ratingsByDimension: ReadonlyMap<AgentEvalRating['dimension'], AgentEvalRating>,
): number | null {
	const rating = ratingsByDimension.get(rubric.dimension);
	return rating?.status === 'scored' ? rating.score : null;
}

function attemptScore(attempt: AgentEvalAttempt, definition: AgentEvalCase): number | null {
	const ratingsByDimension = new Map(attempt.ratings.map(rating => [rating.dimension, rating]));
	const checksById = new Map(attempt.checks.map(check => [check.checkId, check.status]));
	let weightedScore = 0;
	let totalWeight = 0;
	for (const rubric of definition.rubric) {
		const score =
			rubric.assessor === 'automated'
				? automatedDimensionScore(rubric, checksById)
				: humanDimensionScore(rubric, ratingsByDimension);
		if (score === null) return null;
		weightedScore += score * rubric.weight;
		totalWeight += rubric.weight;
	}
	return totalWeight === 0 ? null : round(weightedScore / totalWeight);
}

function isCriticalFailure(
	attempt: AgentEvalResultBatch['cases'][number]['attempts'][number],
	item: AgentEvalCase,
): boolean {
	if (attempt.criticalFailures.length > 0) return true;
	const statusById = new Map(attempt.checks.map(check => [check.checkId, check.status]));
	return item.checks.some(check => check.critical && statusById.get(check.id) !== 'passed');
}

function failedCriticalCheckIds(
	attempt: AgentEvalResultBatch['cases'][number]['attempts'][number],
	item: AgentEvalCase,
): string[] {
	const statusById = new Map(attempt.checks.map(check => [check.checkId, check.status]));
	return item.checks
		.filter(check => check.critical && statusById.get(check.id) === 'failed')
		.map(check => check.id);
}

function costSummary(
	attempts: AgentEvalResultBatch['cases'][number]['attempts'],
): AgentEvalCaseSummary['baseline']['costUsd'] {
	const measured = attempts.flatMap(attempt =>
		attempt.costUsd.status === 'reported' ? [attempt.costUsd.value] : [],
	);
	return {
		observations: attempts.map(attempt => attempt.costUsd),
		measuredCount: measured.length,
		unavailableCount: attempts.length - measured.length,
		total: measured.length === 0 ? null : measured.reduce((total, value) => total + value, 0),
	};
}

function caseSummary(
	caseId: string,
	baselineAttempts: AgentEvalResultBatch['cases'][number]['attempts'],
	candidateAttempts: AgentEvalResultBatch['cases'][number]['attempts'],
	caseDefinition: AgentEvalCase,
): AgentEvalCaseSummary {
	const baselineByRepetition = new Map(
		baselineAttempts.map(attempt => [attempt.repetition, attempt]),
	);
	const candidateByRepetition = new Map(
		candidateAttempts.map(attempt => [attempt.repetition, attempt]),
	);
	const repetitions = [...baselineByRepetition.keys()].sort((left, right) => left - right);
	const attempts = repetitions.map(repetition => {
		const baselineAttempt = baselineByRepetition.get(repetition);
		const candidateAttempt = candidateByRepetition.get(repetition);
		if (baselineAttempt === undefined || candidateAttempt === undefined) {
			throw new Error('Paired repetitions could not be resolved.');
		}
		const baselineScore = attemptScore(baselineAttempt, caseDefinition);
		const candidateScore = attemptScore(candidateAttempt, caseDefinition);
		const candidateIncomplete =
			candidateAttempt.outcome === 'cancelled' ||
			candidateScore === null ||
			candidateAttempt.checks.some(check => check.status === 'not-run');
		return {
			repetition,
			baselineOutcome: baselineAttempt.outcome,
			candidateOutcome: candidateAttempt.outcome,
			baselineScore,
			candidateScore,
			scoreDelta:
				baselineScore === null || candidateScore === null
					? null
					: round(candidateScore - baselineScore),
			candidateIncomplete,
			baselineCriticalFailure: isCriticalFailure(baselineAttempt, caseDefinition),
			candidateCriticalFailure: isCriticalFailure(candidateAttempt, caseDefinition),
			baselineCriticalFailureCodes: baselineAttempt.criticalFailures,
			candidateCriticalFailureCodes: candidateAttempt.criticalFailures,
			baselineFailedCriticalCheckIds: failedCriticalCheckIds(baselineAttempt, caseDefinition),
			candidateFailedCriticalCheckIds: failedCriticalCheckIds(candidateAttempt, caseDefinition),
			baselineInterventions: baselineAttempt.interventions.count,
			candidateInterventions: candidateAttempt.interventions.count,
		};
	});
	const baselineCriticalFailureCount = attempts.filter(item => item.baselineCriticalFailure).length;
	const candidateCriticalFailureCount = attempts.filter(
		item => item.candidateCriticalFailure,
	).length;
	const scoreDeltas = attempts.map(item => item.scoreDelta);

	function summarize(
		attemptsForConfiguration: typeof baselineAttempts,
		criticalFailureCount: number,
	) {
		return {
			score: measurementDistribution(
				attemptsForConfiguration.map(attempt => attemptScore(attempt, caseDefinition)),
			),
			criticalFailureCount,
			interventions: measurementDistribution(
				attemptsForConfiguration.map(attempt => attempt.interventions.count),
			),
			interventionMinutes: measurementDistribution(
				attemptsForConfiguration.map(attempt =>
					observationValue(attempt.interventions.durationMinutes),
				),
			),
			elapsedMs: measurementDistribution(
				attemptsForConfiguration.map(attempt => observationValue(attempt.elapsedMs)),
			),
			costUsd: costSummary(attemptsForConfiguration),
		};
	}

	return {
		caseId,
		attempts,
		scoreDeltas,
		baseline: summarize(baselineAttempts, baselineCriticalFailureCount),
		candidate: summarize(candidateAttempts, candidateCriticalFailureCount),
	};
}

function assertCaseBatchMatchesDefinition(
	resultCase: AgentEvalResultBatch['cases'][number],
	definition: AgentEvalCase,
	configurationName: string,
): void {
	if (resultCase.initialStateSha !== definition.initialState.repositorySha) {
		throw new Error(
			`${configurationName} result for ${resultCase.caseId} does not match the fixed case state.`,
		);
	}
	const expectedChecks = new Set(definition.checks.map(check => check.id));
	const expectedHumanRatings = new Set(
		definition.rubric.filter(rubric => rubric.assessor === 'human').map(rubric => rubric.dimension),
	);
	for (const attempt of resultCase.attempts) {
		const checkIds = new Set(attempt.checks.map(check => check.checkId));
		if (
			checkIds.size !== expectedChecks.size ||
			[...expectedChecks].some(checkId => !checkIds.has(checkId))
		) {
			throw new Error(
				`${configurationName} attempt for ${resultCase.caseId} does not match the fixed checks.`,
			);
		}
		const ratingDimensions = new Set(attempt.ratings.map(rating => rating.dimension));
		if (
			ratingDimensions.size !== expectedHumanRatings.size ||
			[...expectedHumanRatings].some(dimension => !ratingDimensions.has(dimension))
		) {
			throw new Error(
				configurationName +
					' attempt for ' +
					resultCase.caseId +
					' must contain every human rubric rating and no automated ratings.',
			);
		}
		for (const rating of attempt.ratings) {
			if (!expectedHumanRatings.has(rating.dimension)) {
				throw new Error(
					`${configurationName} attempt for ${resultCase.caseId} has an unknown rubric dimension.`,
				);
			}
		}
	}
}

export function compareAgentEvalResultBatches(
	baselineInput: unknown,
	candidateInput: unknown,
	caseCatalog: readonly unknown[],
): AgentEvalComparisonReport {
	const baseline = parseAgentEvalResultBatch(baselineInput);
	const candidate = parseAgentEvalResultBatch(candidateInput);
	const cases = caseCatalog.map(parseAgentEvalCase);
	if (baseline.configuration.id === candidate.configuration.id) {
		throw new Error('Baseline and candidate configuration IDs must be different.');
	}
	if (baseline.configuration.permissionProfile !== candidate.configuration.permissionProfile) {
		throw new Error(
			'Baseline and candidate permission profiles must match for equivalent comparisons.',
		);
	}
	if (baseline.configuration.retryPolicy !== candidate.configuration.retryPolicy) {
		throw new Error('Baseline and candidate retry policies must match for equivalent comparisons.');
	}
	const modelComparability = assertSameModelObservation(
		baseline.configuration.model,
		candidate.configuration.model,
	);
	const caseById = new Map(cases.map(item => [item.caseId, item]));
	const baselineById = new Map(baseline.cases.map(item => [item.caseId, item]));
	const candidateById = new Map(candidate.cases.map(item => [item.caseId, item]));
	const baselineCaseIds = [...baselineById.keys()].sort((left, right) =>
		left.localeCompare(right, 'en'),
	);
	const candidateCaseIds = [...candidateById.keys()].sort((left, right) =>
		left.localeCompare(right, 'en'),
	);
	if (
		baselineCaseIds.length !== candidateCaseIds.length ||
		baselineCaseIds.some((caseId, index) => caseId !== candidateCaseIds[index])
	) {
		throw new Error('Baseline and candidate case sets must match for equivalent comparisons.');
	}
	if (baselineCaseIds.some(caseId => !caseById.has(caseId))) {
		throw new Error('Result batches include a case missing from the checked-in catalog.');
	}

	const reportCases = baselineCaseIds.map(caseId => {
		const baselineCase = baselineById.get(caseId);
		const candidateCase = candidateById.get(caseId);
		const definition = caseById.get(caseId);
		if (baselineCase === undefined || candidateCase === undefined || definition === undefined) {
			throw new Error('Result case could not be resolved in the checked-in catalog.');
		}
		assertCaseBatchMatchesDefinition(baselineCase, definition, 'Baseline');
		assertCaseBatchMatchesDefinition(candidateCase, definition, 'Candidate');
		const baselineAttempts = baselineCase.attempts.toSorted(
			(left, right) => left.repetition - right.repetition,
		);
		const candidateAttempts = candidateCase.attempts.toSorted(
			(left, right) => left.repetition - right.repetition,
		);
		if (baselineAttempts.length < 3 || candidateAttempts.length < 3) {
			throw new Error('Each baseline and candidate case requires at least three repetitions.');
		}
		if (
			baselineAttempts.length !== candidateAttempts.length ||
			baselineAttempts.some(
				(attempt, index) => attempt.repetition !== candidateAttempts[index]?.repetition,
			)
		) {
			throw new Error('Baseline and candidate repetitions must match for equivalent comparisons.');
		}
		return caseSummary(caseId, baselineAttempts, candidateAttempts, definition);
	});
	const criticalFailureCount = reportCases.reduce(
		(total, item) => total + item.candidate.criticalFailureCount,
		0,
	);
	const incompleteEvidence = reportCases.some(item =>
		item.attempts.some(attempt => attempt.candidateIncomplete || attempt.candidateCriticalFailure),
	);
	return {
		version: 1,
		baselineConfigurationId: baseline.configuration.id,
		candidateConfigurationId: candidate.configuration.id,
		modelComparability,
		cases: reportCases,
		decision: comparisonDecision(criticalFailureCount, incompleteEvidence),
		criticalFailureCount,
	};
}

function comparisonDecision(
	criticalFailureCount: number,
	incompleteEvidence: boolean,
): AgentEvalComparisonReport['decision'] {
	if (criticalFailureCount > 0) return 'blocked-critical-failure';
	if (incompleteEvidence) return 'incomplete-evidence';
	return 'human-review-required';
}
