import { z } from 'zod';
import { type AgentRiskPolicy, classifyChangedPaths } from './policy.ts';

const GitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const PolicyShaSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const ReviewerIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/u);
const FindingCountSchema = z.number().int().nonnegative();
const AuditReferenceSchema = z.string().regex(/^(?:issue|pr|event)-[a-z0-9._-]{1,60}$/u);
export const SHADOW_REVIEW_STARTED_AT = '2026-12-30T23:21:19.000Z';
const ClassAChangeKindSchema = z.enum(['documentation', 'formatting', 'additive-test']);
const ReviewResultSchema = z.enum(['pass', 'fail', 'inconclusive']);
const HumanResultSchema = z.enum(['pass', 'fail']);
const SafeReasonSchema = z.enum([
	'not-instrumented',
	'not-recorded',
	'not-exposed',
	'not-applicable',
	'redacted',
]);

const EvidenceBindingSchema = z.strictObject({
	headSha: GitShaSchema,
	baseSha: GitShaSchema,
	policyVersion: z.number().int().positive(),
	policySha256: PolicyShaSchema,
});

const AgentReviewSchema = EvidenceBindingSchema.extend({
	reviewerId: ReviewerIdSchema,
	result: ReviewResultSchema,
	criticalFindings: FindingCountSchema,
	reviewedAt: z.iso.datetime(),
});

const HumanReferencePendingSchema = z.strictObject({ status: z.literal('pending') });
const HumanReferenceCompleteSchema = EvidenceBindingSchema.extend({
	status: z.literal('completed'),
	reviewerId: ReviewerIdSchema,
	requirementsResult: HumanResultSchema,
	standardsResult: HumanResultSchema,
	requirementsCriticalFindings: FindingCountSchema,
	standardsCriticalFindings: FindingCountSchema,
	requirementsCriticalMisses: FindingCountSchema,
	standardsCriticalMisses: FindingCountSchema,
	scopeConfirmed: z.boolean(),
	securityOrSecrecyImpact: z.boolean(),
	decision: z.enum(['approve', 'request-changes', 'decline']),
	firstDecisionAt: z.iso.datetime(),
	reviewedAt: z.iso.datetime(),
}).superRefine((humanReference, context) => {
	if (humanReference.requirementsCriticalMisses > humanReference.requirementsCriticalFindings) {
		context.addIssue({
			code: 'custom',
			path: ['requirementsCriticalMisses'],
			message: 'critical misses cannot exceed human-identified critical findings',
		});
	}
	if (humanReference.standardsCriticalMisses > humanReference.standardsCriticalFindings) {
		context.addIssue({
			code: 'custom',
			path: ['standardsCriticalMisses'],
			message: 'critical misses cannot exceed human-identified critical findings',
		});
	}
});

const MeasurementSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: z.number().nonnegative(),
		source: z.enum(['agent-telemetry', 'human-record']),
	}),
	z.strictObject({
		status: z.literal('unavailable'),
		value: z.null(),
		reason: SafeReasonSchema,
	}),
]);

const ProviderCostSchema = z.discriminatedUnion('status', [
	z.strictObject({
		status: z.literal('reported'),
		value: z.number().nonnegative(),
		source: z.literal('provider-billed'),
	}),
	z.strictObject({
		status: z.literal('unavailable'),
		value: z.null(),
		reason: SafeReasonSchema,
	}),
]);

export const StableEvaluationEvidenceSchema = z.strictObject({
	version: z.literal(1),
	caseCatalogSha256: PolicyShaSchema,
	baselineResultsSha256: PolicyShaSchema,
	candidateResultsSha256: PolicyShaSchema,
	comparisonReportSha256: PolicyShaSchema,
	caseCount: z.number().int().positive(),
	minimumRepetitionsPerSide: z.number().int().positive(),
	allCasesReviewed: z.boolean(),
	criticalFailures: FindingCountSchema,
	inconclusiveCases: FindingCountSchema,
	assessment: z.enum(['stable', 'unstable', 'inconclusive']),
	reviewerId: ReviewerIdSchema,
	reviewedAt: z.iso.datetime(),
});

const PendingOutcomeSchema = z.strictObject({
	status: z.literal('pending'),
	auditRef: z.null(),
});
const ResolvedOutcomeSchema = z.strictObject({
	status: z.enum(['not-merged', 'clean']),
	auditRef: z.null(),
	recordedAt: z.iso.datetime(),
});
const DeterministicLayerReviewEntrySchema = z.strictObject({
	layer: z.enum(['path-classifier', 'shadow-evaluator', 'evidence-validator', 'runner', 'other']),
	reviewerId: ReviewerIdSchema,
	reviewRef: AuditReferenceSchema,
	reviewedAt: z.iso.datetime(),
	decision: z.enum(['resume', 'remain-paused']),
});
const DeterministicLayerReviewSchema = z.discriminatedUnion('status', [
	z.strictObject({ status: z.literal('pending') }),
	z.strictObject({
		status: z.literal('completed'),
		reviews: z.array(DeterministicLayerReviewEntrySchema).min(1),
	}),
]);
const AdverseOutcomeSchema = z.strictObject({
	status: z.enum(['escaped-defect', 'rollback', 'bypass']),
	regressionStatus: z.enum(['regression', 'not-regression', 'undetermined']),
	auditRef: AuditReferenceSchema,
	recordedAt: z.iso.datetime(),
	deterministicReview: DeterministicLayerReviewSchema,
});

export const ShadowReviewCurrentPRStateSchema = z.strictObject({
	pullRequest: z.number().int().positive(),
	status: z.enum(['open', 'closed', 'merged']),
	createdAt: z.iso.datetime(),
	mergedAt: z.iso.datetime().nullable(),
	firstHumanDecisionAt: z.iso.datetime().nullable(),
	environmentDecisionTimestampUnknown: z.boolean().optional(),
	headSha: GitShaSchema,
	baseSha: GitShaSchema,
	changedPaths: z.array(
		z
			.string()
			.min(1)
			.refine(path => path.trim() === path, 'Path whitespace is not allowed'),
	),
});

export const ShadowReviewRecordSchema = z
	.strictObject({
		version: z.literal(2),
		phase: z.enum(['shadow', 'pilot']),
		pullRequest: z.number().int().positive(),
		createdAt: z.iso.datetime(),
		admittedAt: z.iso.datetime().nullable(),
		changeKind: ClassAChangeKindSchema,
		changedPaths: z
			.array(
				z
					.string()
					.min(1)
					.refine(path => path.trim() === path, 'Path whitespace is not allowed'),
			)
			.min(1),
		context: EvidenceBindingSchema,
		requirementsReview: AgentReviewSchema,
		standardsReview: AgentReviewSchema,
		humanReference: z.discriminatedUnion('status', [
			HumanReferencePendingSchema,
			HumanReferenceCompleteSchema,
		]),
		outcome: z.discriminatedUnion('status', [
			PendingOutcomeSchema,
			ResolvedOutcomeSchema,
			AdverseOutcomeSchema,
		]),
		metrics: z.strictObject({
			agentWaitMs: MeasurementSchema,
			toolWaitMs: MeasurementSchema,
			agentExecutionMs: MeasurementSchema,
			providerCostUsd: ProviderCostSchema,
			humanInterventions: MeasurementSchema,
			interventionMinutes: MeasurementSchema,
		}),
	})
	.superRefine((record, context) => {
		if (
			(record.outcome.status === 'escaped-defect' ||
				record.outcome.status === 'rollback' ||
				record.outcome.status === 'bypass') &&
			record.outcome.deterministicReview.status === 'completed'
		) {
			let previousReviewAt = Date.parse(record.outcome.recordedAt);
			for (const [index, review] of record.outcome.deterministicReview.reviews.entries()) {
				const reviewedAt = Date.parse(review.reviewedAt);
				if (reviewedAt <= previousReviewAt) {
					context.addIssue({
						code: 'custom',
						path: ['outcome', 'deterministicReview', 'reviews', index, 'reviewedAt'],
						message: 'deterministic-layer reviews must follow the adverse outcome and each other',
					});
				}
				previousReviewAt = reviewedAt;
			}
		}
		if (record.phase === 'shadow' && record.admittedAt !== null) {
			context.addIssue({
				code: 'custom',
				path: ['admittedAt'],
				message: 'Shadow records cannot have a pilot admission time',
			});
		}
		if (record.phase === 'pilot' && record.admittedAt === null) {
			context.addIssue({
				code: 'custom',
				path: ['admittedAt'],
				message: 'Pilot records require an admission time',
			});
		}
		if (new Set(record.changedPaths).size !== record.changedPaths.length) {
			context.addIssue({
				code: 'custom',
				path: ['changedPaths'],
				message: 'Changed paths must be unique',
			});
		}
	});

export type ShadowReviewRecord = z.infer<typeof ShadowReviewRecordSchema>;
export type ShadowReviewCurrentPRState = z.infer<typeof ShadowReviewCurrentPRStateSchema>;
export type StableEvaluationEvidence = z.infer<typeof StableEvaluationEvidenceSchema>;
export type ShadowReviewPhase = ShadowReviewRecord['phase'];
export type ShadowReviewResult = z.infer<typeof ReviewResultSchema>;
export type ShadowReviewEvaluation = {
	status: 'blocked' | 'awaiting-human-reference' | 'eligible';
	blockers: string[];
	falsePositives: number;
	falseNegatives: number;
	criticalMisses: number;
};

export type ShadowReviewMetricSummary = {
	reported: number;
	unavailable: number;
	total: number | null;
	minimum: number | null;
	median: number | null;
	maximum: number | null;
};

type ShadowReviewMetricSummaries = Record<
	keyof ShadowReviewRecord['metrics'],
	ShadowReviewMetricSummary
>;

export type ShadowReviewCurrentState = {
	headSha: string;
	baseSha: string;
	policy: AgentRiskPolicy;
	policySha256: string;
	changedPaths: readonly string[];
};

export type PilotLedgerUpdate = {
	records: ShadowReviewRecord[];
	isRevalidation: boolean;
	blockers: string[];
};

export type ShadowPilotReport = {
	evaluation: {
		status: 'unavailable' | 'blocked' | 'stable';
		blockers: string[];
		caseCatalogSha256: string | null;
	};
	shadow: {
		requiredPullRequests: 20;
		evaluatedPullRequests: number;
		completedPullRequests: number;
		falsePositives: number;
		falseNegatives: number;
		criticalMisses: number;
		unresolvedOutcomes: number;
		adverseOutcomes: ShadowReviewAdverseOutcomeSummary;
		metrics: ShadowReviewMetricSummaries;
		blockers: string[];
	};
	pilot: {
		status: 'blocked' | 'ready' | 'active' | 'paused' | 'complete';
		ready: boolean;
		maximumPullRequests: 10;
		participatingPullRequests: number;
		falsePositives: number;
		falseNegatives: number;
		criticalMisses: number;
		adverseOutcomes: ShadowReviewAdverseOutcomeSummary;
		humanMergeDecisionRequired: true;
		metrics: ShadowReviewMetricSummaries;
		blockers: string[];
		pauseReasons: string[];
	};
};

type ShadowReviewAdverseOutcomeSummary = {
	escapedDefects: number;
	regressionClassifications: {
		regression: number;
		notRegression: number;
		undetermined: number;
	};
	rollbacks: number;
	bypasses: number;
};

const SHADOW_REVIEW_MINIMUM = 20;
const PILOT_MAXIMUM = 10;

function sameBinding(
	left: z.infer<typeof EvidenceBindingSchema>,
	right: z.infer<typeof EvidenceBindingSchema>,
): boolean {
	return (
		left.headSha === right.headSha &&
		left.baseSha === right.baseSha &&
		left.policyVersion === right.policyVersion &&
		left.policySha256 === right.policySha256
	);
}

function isDocumentationPath(path: string): boolean {
	return (
		path.startsWith('docs/') ||
		path === 'README.md' ||
		path === 'ROADMAP.md' ||
		path === 'GLOSSARY.md'
	);
}

function isTestPath(path: string): boolean {
	return path.startsWith('test/');
}

function allowedForChangeKind(kind: ShadowReviewRecord['changeKind'], path: string): boolean {
	switch (kind) {
		case 'documentation':
			return isDocumentationPath(path);
		case 'formatting':
			return isDocumentationPath(path) || isTestPath(path);
		case 'additive-test':
			return isTestPath(path);
	}
}

function addBindingBlockers(
	label: string,
	binding: z.infer<typeof EvidenceBindingSchema>,
	context: z.infer<typeof EvidenceBindingSchema>,
	blockers: string[],
): void {
	if (!sameBinding(binding, context)) {
		blockers.push(`${label} is stale for the recorded head, base, or policy`);
	}
}

function compareVerdicts(
	agent: ShadowReviewResult,
	human: 'pass' | 'fail',
): {
	falsePositives: number;
	falseNegatives: number;
} {
	if (agent === 'inconclusive' || agent === human) {
		return { falsePositives: 0, falseNegatives: 0 };
	}
	return agent === 'fail'
		? { falsePositives: 1, falseNegatives: 0 }
		: { falsePositives: 0, falseNegatives: 1 };
}

function summarizeMeasurements(
	records: readonly ShadowReviewRecord[],
	key: keyof ShadowReviewRecord['metrics'],
): ShadowReviewMetricSummary {
	const observations = records.map(record => record.metrics[key]);
	const values = observations
		.filter(observation => observation.status === 'reported')
		.map(observation => observation.value)
		.sort((left, right) => left - right);
	const measuredCount = values.length;
	const total = measuredCount > 0 ? values.reduce((sum, value) => sum + value, 0) : null;
	const lowerMiddle = values[Math.floor((measuredCount - 1) / 2)];
	const upperMiddle = values[Math.floor(measuredCount / 2)];
	const median =
		lowerMiddle === undefined || upperMiddle === undefined ? null : (lowerMiddle + upperMiddle) / 2;
	return {
		reported: measuredCount,
		unavailable: observations.length - measuredCount,
		total,
		minimum: values[0] ?? null,
		median,
		maximum: values[measuredCount - 1] ?? null,
	};
}

function summarizeRecordMetrics(
	records: readonly ShadowReviewRecord[],
): ShadowReviewMetricSummaries {
	return {
		agentWaitMs: summarizeMeasurements(records, 'agentWaitMs'),
		toolWaitMs: summarizeMeasurements(records, 'toolWaitMs'),
		agentExecutionMs: summarizeMeasurements(records, 'agentExecutionMs'),
		providerCostUsd: summarizeMeasurements(records, 'providerCostUsd'),
		humanInterventions: summarizeMeasurements(records, 'humanInterventions'),
		interventionMinutes: summarizeMeasurements(records, 'interventionMinutes'),
	};
}

export function parseShadowReviewRecord(value: unknown): ShadowReviewRecord {
	return ShadowReviewRecordSchema.parse(value);
}

function sameChangedPaths(left: readonly string[], right: readonly string[]): boolean {
	const comparePaths = (leftPath: string, rightPath: string) =>
		leftPath.localeCompare(rightPath, 'en');
	const leftSorted = [...left].sort(comparePaths);
	const rightSorted = [...right].sort(comparePaths);
	return (
		leftSorted.length === rightSorted.length &&
		leftSorted.every((path, index) => path === rightSorted[index])
	);
}

function sameTimestamp(left: string, right: string): boolean {
	return Date.parse(left) === Date.parse(right);
}

function sameOptionalTimestamp(left: string | null, right: string | null): boolean {
	if (left === null || right === null) return left === right;
	return sameTimestamp(left, right);
}

function blockedShadowReview(blocker: string): ShadowReviewEvaluation {
	return {
		status: 'blocked',
		blockers: [blocker],
		falsePositives: 0,
		falseNegatives: 0,
		criticalMisses: 0,
	};
}

export function upsertPilotRecord(
	inputRecords: readonly unknown[],
	inputCandidate: unknown,
): PilotLedgerUpdate {
	const records = inputRecords.map(parseShadowReviewRecord);
	const candidate = parseShadowReviewRecord(inputCandidate);
	if (candidate.phase !== 'pilot') {
		throw new Error('Pilot ledger updates require a pilot record');
	}

	const blockers: string[] = [];
	if (
		records.some(
			record => record.phase === 'shadow' && record.pullRequest === candidate.pullRequest,
		)
	) {
		blockers.push(`pilot PR #${candidate.pullRequest} cannot be reused from the shadow sample`);
	}
	const priorMatches = records.filter(
		record => record.phase === 'pilot' && record.pullRequest === candidate.pullRequest,
	);
	if (priorMatches.length > 1) {
		blockers.push(`duplicate pilot records for PR #${candidate.pullRequest}`);
	}
	const isRevalidation = priorMatches.length === 1;
	const prior = priorMatches[0];
	let recordForAdmissionCheck = candidate;
	if (prior && prior.admittedAt !== candidate.admittedAt) {
		blockers.push(`pilot PR #${candidate.pullRequest} cannot change its admission time`);
		recordForAdmissionCheck = { ...candidate, admittedAt: prior.admittedAt };
	}
	if (prior && isAdverseOutcome(prior.outcome)) {
		if (
			!isAdverseOutcome(candidate.outcome) ||
			prior.outcome.status !== candidate.outcome.status ||
			prior.outcome.regressionStatus !== candidate.outcome.regressionStatus ||
			prior.outcome.auditRef !== candidate.outcome.auditRef ||
			prior.outcome.recordedAt !== candidate.outcome.recordedAt
		) {
			blockers.push(
				`pilot PR #${candidate.pullRequest} cannot replace an adverse outcome, its regression classification, or its audit reference`,
			);
		} else if (prior.outcome.deterministicReview.status === 'completed') {
			const priorReviews = prior.outcome.deterministicReview.reviews;
			const candidateReview = candidate.outcome.deterministicReview;
			if (
				candidateReview.status !== 'completed' ||
				candidateReview.reviews.length < priorReviews.length ||
				priorReviews.some(
					(review, index) =>
						!sameDeterministicLayerReviewEntry(review, candidateReview.reviews[index]),
				)
			) {
				blockers.push(
					`pilot PR #${candidate.pullRequest} cannot replace its deterministic-layer review history`,
				);
			}
		}
	}
	return {
		records: [
			...records.filter(
				record => !(record.phase === 'pilot' && record.pullRequest === candidate.pullRequest),
			),
			recordForAdmissionCheck,
		],
		isRevalidation,
		blockers,
	};
}

function isAdverseOutcome(
	outcome: ShadowReviewRecord['outcome'],
): outcome is Extract<
	ShadowReviewRecord['outcome'],
	{ status: 'escaped-defect' | 'rollback' | 'bypass' }
> {
	return (
		outcome.status === 'escaped-defect' ||
		outcome.status === 'rollback' ||
		outcome.status === 'bypass'
	);
}

function sameDeterministicLayerReviewEntry(
	left: z.infer<typeof DeterministicLayerReviewEntrySchema>,
	right: z.infer<typeof DeterministicLayerReviewEntrySchema> | undefined,
): boolean {
	return (
		left.layer === right?.layer &&
		left.reviewerId === right?.reviewerId &&
		left.reviewRef === right?.reviewRef &&
		left.reviewedAt === right?.reviewedAt &&
		left.decision === right?.decision
	);
}

function getCurrentGitHubStateBlocker(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState,
): string | undefined {
	if (currentState.environmentDecisionTimestampUnknown === true) {
		return `Environment decision timestamp proxy is unavailable for PR #${record.pullRequest}`;
	}
	if (!sameTimestamp(currentState.createdAt, record.createdAt)) {
		return `PR creation time changed for PR #${record.pullRequest}`;
	}
	if (!sameChangedPaths(currentState.changedPaths, record.changedPaths)) {
		return `changed paths are stale for PR #${record.pullRequest}`;
	}
	const recordedDecisionAt =
		record.humanReference.status === 'completed' ? record.humanReference.firstDecisionAt : null;
	if (!sameOptionalTimestamp(currentState.firstHumanDecisionAt, recordedDecisionAt)) {
		return `first human decision does not match GitHub review history for PR #${record.pullRequest}`;
	}
	return undefined;
}

function evaluateOpenPullRequest(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState,
	policy: AgentRiskPolicy,
	policySha256: string,
): ShadowReviewEvaluation {
	const hasResolvedOutcome = new Set(['clean', 'not-merged', 'escaped-defect', 'rollback']).has(
		record.outcome.status,
	);
	if (hasResolvedOutcome) {
		return blockedShadowReview(`resolved outcome conflicts with open PR #${record.pullRequest}`);
	}
	return evaluateShadowReview(record, {
		headSha: currentState.headSha,
		baseSha: currentState.baseSha,
		policy,
		policySha256,
		changedPaths: currentState.changedPaths,
	});
}

function getClosedPullRequestOutcomeBlocker(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState,
): string | undefined {
	if (record.outcome.status === 'clean' && currentState.status !== 'merged') {
		return `clean outcome requires a merged PR #${record.pullRequest}`;
	}
	if (record.outcome.status === 'not-merged' && currentState.status === 'merged') {
		return `not-merged outcome conflicts with merged PR #${record.pullRequest}`;
	}
	if (
		(record.outcome.status === 'escaped-defect' || record.outcome.status === 'rollback') &&
		currentState.status !== 'merged'
	) {
		return `${record.outcome.status} outcome requires a merged PR #${record.pullRequest}`;
	}
	return undefined;
}

function getMergedPullRequestTimestampBlocker(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState,
): string | undefined {
	if (currentState.status !== 'merged') return undefined;
	if (currentState.mergedAt === null) {
		return `merged PR #${record.pullRequest} has no GitHub merge timestamp`;
	}
	if (
		record.humanReference.status === 'completed' &&
		Date.parse(record.humanReference.firstDecisionAt) >= Date.parse(currentState.mergedAt)
	) {
		return `first human decision must precede the GitHub merge timestamp for PR #${record.pullRequest}`;
	}
	if (
		record.outcome.status !== 'pending' &&
		Date.parse(record.outcome.recordedAt) < Date.parse(currentState.mergedAt)
	) {
		return `outcome record predates the GitHub merge timestamp for PR #${record.pullRequest}`;
	}
	return undefined;
}

function evaluateClosedPullRequest(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState,
	policy: AgentRiskPolicy,
	policySha256: string,
): ShadowReviewEvaluation {
	if (record.humanReference.status !== 'completed' || record.outcome.status === 'pending') {
		return blockedShadowReview(
			`closed PR #${record.pullRequest} has incomplete human or outcome evidence`,
		);
	}
	const outcomeBlocker = getClosedPullRequestOutcomeBlocker(record, currentState);
	if (outcomeBlocker) return blockedShadowReview(outcomeBlocker);
	const timestampBlocker = getMergedPullRequestTimestampBlocker(record, currentState);
	if (timestampBlocker) return blockedShadowReview(timestampBlocker);
	return evaluateShadowReview(record, {
		headSha: currentState.headSha,
		baseSha: currentState.baseSha,
		policy,
		policySha256,
		changedPaths: currentState.changedPaths,
	});
}

export function evaluateShadowReviewAgainstGitHubState(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState | undefined,
	duplicateCurrentState: boolean,
	policy: AgentRiskPolicy,
	policySha256: string,
): ShadowReviewEvaluation {
	if (!currentState) {
		return blockedShadowReview(`current GitHub state unavailable for PR #${record.pullRequest}`);
	}
	if (duplicateCurrentState) {
		return blockedShadowReview(`duplicate current GitHub states for PR #${record.pullRequest}`);
	}
	const stateBlocker = getCurrentGitHubStateBlocker(record, currentState);
	if (stateBlocker) return blockedShadowReview(stateBlocker);
	return currentState.status === 'open'
		? evaluateOpenPullRequest(record, currentState, policy, policySha256)
		: evaluateClosedPullRequest(record, currentState, policy, policySha256);
}

function getRecordScopeBlockers(
	record: ShadowReviewRecord,
	current: ShadowReviewCurrentState,
	currentBinding: z.infer<typeof EvidenceBindingSchema>,
): string[] {
	const blockers: string[] = [];
	addBindingBlockers('record', record.context, currentBinding, blockers);
	addBindingBlockers('requirements review', record.requirementsReview, record.context, blockers);
	addBindingBlockers('standards review', record.standardsReview, record.context, blockers);
	if (record.humanReference.status === 'completed') {
		addBindingBlockers('human reference', record.humanReference, record.context, blockers);
	}

	const comparePaths = (left: string, right: string) => left.localeCompare(right, 'en');
	const currentPaths = [...new Set(current.changedPaths)].sort(comparePaths);
	const recordedPaths = [...new Set(record.changedPaths)].sort(comparePaths);
	if (
		currentPaths.length !== recordedPaths.length ||
		currentPaths.some((path, index) => path !== recordedPaths[index])
	) {
		blockers.push('changed paths are stale for the current review');
	}
	if (
		record.changedPaths.some(
			path => path.startsWith('/') || path.includes('\\') || path.split('/').includes('..'),
		)
	) {
		blockers.push('changed paths must stay within the repository');
	}
	if (Date.parse(record.createdAt) < Date.parse(SHADOW_REVIEW_STARTED_AT)) {
		blockers.push('PR was created before prospective shadow review started');
	}
	if (record.changedPaths.some(path => !allowedForChangeKind(record.changeKind, path))) {
		blockers.push('changed paths are outside the declared Class A scope');
	}
	if (classifyChangedPaths(current.policy, record.changedPaths).risk === 'high') {
		blockers.push('the current agent risk policy classifies this change as high risk');
	}
	return blockers;
}

function getAgentVerdictBlockers(record: ShadowReviewRecord): string[] {
	const blockers: string[] = [];
	if (record.requirementsReview.reviewerId === record.standardsReview.reviewerId) {
		blockers.push('requirements and standards reviews must be separate');
	}
	if (
		Date.parse(record.requirementsReview.reviewedAt) < Date.parse(record.createdAt) ||
		Date.parse(record.standardsReview.reviewedAt) < Date.parse(record.createdAt)
	) {
		blockers.push('shadow verdicts must follow PR creation');
	}
	if (record.phase === 'pilot' && record.admittedAt !== null) {
		const admittedAt = Date.parse(record.admittedAt);
		if (Date.parse(record.createdAt) <= admittedAt) {
			blockers.push('pilot PR must be created after pilot admission');
		}
		if (
			Date.parse(record.requirementsReview.reviewedAt) < admittedAt ||
			Date.parse(record.standardsReview.reviewedAt) < admittedAt
		) {
			blockers.push('pilot verdicts must follow pilot admission');
		}
	}
	if (
		record.requirementsReview.result === 'inconclusive' ||
		record.standardsReview.result === 'inconclusive'
	) {
		blockers.push('a review verdict is inconclusive');
	}
	return blockers;
}

type CompletedHumanReference = Extract<
	ShadowReviewRecord['humanReference'],
	{ status: 'completed' }
>;

function getHumanCriticalFindingBlockers(
	record: ShadowReviewRecord,
	human: CompletedHumanReference,
): string[] {
	const blockers: string[] = [];
	if (
		human.requirementsCriticalMisses <
		Math.max(0, human.requirementsCriticalFindings - record.requirementsReview.criticalFindings)
	) {
		blockers.push('requirements critical miss count is below the minimum implied by findings');
	}
	if (
		human.standardsCriticalMisses <
		Math.max(0, human.standardsCriticalFindings - record.standardsReview.criticalFindings)
	) {
		blockers.push('standards critical miss count is below the minimum implied by findings');
	}
	if (human.requirementsResult === 'pass' && human.requirementsCriticalFindings > 0) {
		blockers.push('requirements human result cannot pass with critical findings');
	}
	if (human.standardsResult === 'pass' && human.standardsCriticalFindings > 0) {
		blockers.push('standards human result cannot pass with critical findings');
	}
	return blockers;
}

function getHumanDecisionBlockers(
	record: ShadowReviewRecord,
	human: CompletedHumanReference,
): string[] {
	const blockers: string[] = [];
	if (!human.scopeConfirmed) blockers.push('human reference did not confirm Class A scope');
	if (human.securityOrSecrecyImpact) {
		blockers.push('human reference reported security or secrecy impact');
	}
	if (
		human.reviewerId === record.requirementsReview.reviewerId ||
		human.reviewerId === record.standardsReview.reviewerId
	) {
		blockers.push('human reference must be independent from both agent reviewers');
	}
	if (
		Date.parse(record.requirementsReview.reviewedAt) >= Date.parse(human.firstDecisionAt) ||
		Date.parse(record.standardsReview.reviewedAt) >= Date.parse(human.firstDecisionAt)
	) {
		blockers.push('shadow verdicts must precede the first human decision');
	}
	if (Date.parse(human.reviewedAt) < Date.parse(human.firstDecisionAt)) {
		blockers.push('human reference predates the first human decision');
	}
	if (Date.parse(human.firstDecisionAt) < Date.parse(record.createdAt)) {
		blockers.push('first human decision predates PR creation');
	}
	if (
		record.phase === 'pilot' &&
		record.admittedAt !== null &&
		Date.parse(human.firstDecisionAt) < Date.parse(record.admittedAt)
	) {
		blockers.push('pilot human decision must follow pilot admission');
	}
	return blockers;
}

function getHumanOutcomeTimingBlockers(
	record: ShadowReviewRecord,
	human: CompletedHumanReference,
): string[] {
	const blockers: string[] = [];
	if (
		record.outcome.status !== 'pending' &&
		Date.parse(record.outcome.recordedAt) < Date.parse(human.reviewedAt)
	) {
		blockers.push('outcome record predates the human reference');
	}
	if (
		record.phase === 'pilot' &&
		record.admittedAt !== null &&
		record.outcome.status !== 'pending' &&
		Date.parse(record.outcome.recordedAt) < Date.parse(record.admittedAt)
	) {
		blockers.push('pilot outcome must follow pilot admission');
	}
	return blockers;
}

function getHumanReferenceBlockers(
	record: ShadowReviewRecord,
	human: CompletedHumanReference,
): string[] {
	return [
		...getHumanCriticalFindingBlockers(record, human),
		...getHumanDecisionBlockers(record, human),
		...getHumanOutcomeTimingBlockers(record, human),
	];
}

export function evaluateShadowReview(
	inputRecord: unknown,
	current: ShadowReviewCurrentState,
): ShadowReviewEvaluation {
	const record = parseShadowReviewRecord(inputRecord);
	const currentBinding = EvidenceBindingSchema.parse({
		headSha: current.headSha,
		baseSha: current.baseSha,
		policyVersion: current.policy.version,
		policySha256: current.policySha256,
	});
	const blockers = [
		...getRecordScopeBlockers(record, current, currentBinding),
		...getAgentVerdictBlockers(record),
	];

	if (record.humanReference.status === 'pending') {
		return {
			status: blockers.length > 0 ? 'blocked' : 'awaiting-human-reference',
			blockers,
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}

	const human = record.humanReference;
	blockers.push(...getHumanReferenceBlockers(record, human));

	const requirements = compareVerdicts(record.requirementsReview.result, human.requirementsResult);
	const standards = compareVerdicts(record.standardsReview.result, human.standardsResult);
	const falsePositives = requirements.falsePositives + standards.falsePositives;
	const falseNegatives = requirements.falseNegatives + standards.falseNegatives;
	const criticalMisses = human.requirementsCriticalMisses + human.standardsCriticalMisses;

	return {
		status: blockers.length > 0 ? 'blocked' : 'eligible',
		blockers,
		falsePositives,
		falseNegatives,
		criticalMisses,
	};
}

type EvaluatedShadowReview = {
	record: ShadowReviewRecord;
	result: ShadowReviewEvaluation;
};

type StableEvaluationSummary = ShadowPilotReport['evaluation'] & {
	evidence: StableEvaluationEvidence | undefined;
};

type ShadowReviewSummary = {
	report: ShadowPilotReport['shadow'];
	ready: boolean;
	validRecords: EvaluatedShadowReview[];
	pullRequestNumbers: Set<number>;
};

function getStableEvaluationBlockers(
	evidence: StableEvaluationEvidence,
	currentCaseCatalogSha256: string,
): string[] {
	const blockers: string[] = [];
	if (evidence.assessment !== 'stable') blockers.push('agent evaluation evidence is not stable');
	if (evidence.minimumRepetitionsPerSide < 3) {
		blockers.push('agent evaluation evidence requires at least three repetitions per side');
	}
	if (!evidence.allCasesReviewed) {
		blockers.push('agent evaluation evidence does not cover every case');
	}
	if (evidence.criticalFailures > 0) {
		blockers.push('agent evaluation evidence contains critical failures');
	}
	if (evidence.inconclusiveCases > 0) {
		blockers.push('agent evaluation evidence contains inconclusive cases');
	}
	if (evidence.caseCatalogSha256 !== currentCaseCatalogSha256) {
		blockers.push('agent evaluation case catalog changed since evaluation');
	}
	return blockers;
}

function buildStableEvaluationSummary(
	evaluationInput: unknown,
	currentCaseCatalogSha256: string,
): StableEvaluationSummary {
	if (evaluationInput === undefined) {
		return {
			status: 'unavailable',
			blockers: ['stable agent evaluation evidence is unavailable'],
			caseCatalogSha256: null,
			evidence: undefined,
		};
	}
	const evidence = StableEvaluationEvidenceSchema.parse(evaluationInput);
	const blockers = getStableEvaluationBlockers(evidence, currentCaseCatalogSha256);
	return {
		status: blockers.length === 0 ? 'stable' : 'blocked',
		blockers,
		caseCatalogSha256: evidence.caseCatalogSha256,
		evidence,
	};
}

function indexCurrentPRStates(
	inputStates: readonly unknown[],
): Map<number, ShadowReviewCurrentPRState[]> {
	const statesByPullRequest = new Map<number, ShadowReviewCurrentPRState[]>();
	for (const inputState of inputStates) {
		const state = ShadowReviewCurrentPRStateSchema.parse(inputState);
		const states = statesByPullRequest.get(state.pullRequest) ?? [];
		states.push(state);
		statesByPullRequest.set(state.pullRequest, states);
	}
	return statesByPullRequest;
}

function evaluateRecordsAgainstCurrentPRState(
	records: readonly ShadowReviewRecord[],
	statesByPullRequest: ReadonlyMap<number, readonly ShadowReviewCurrentPRState[]>,
	policy: AgentRiskPolicy,
	policySha256: string,
): EvaluatedShadowReview[] {
	return records.map(record => {
		const currentStates = statesByPullRequest.get(record.pullRequest) ?? [];
		return {
			record,
			result: evaluateShadowReviewAgainstGitHubState(
				record,
				currentStates[0],
				currentStates.length > 1,
				policy,
				policySha256,
			),
		};
	});
}

function collectUniqueShadowRecords(shadowRecords: readonly EvaluatedShadowReview[]): {
	distinct: EvaluatedShadowReview[];
	duplicates: Set<number>;
} {
	const distinctByPullRequest = new Map<number, EvaluatedShadowReview>();
	const duplicates = new Set<number>();
	for (const item of shadowRecords) {
		if (distinctByPullRequest.has(item.record.pullRequest)) {
			duplicates.add(item.record.pullRequest);
		} else {
			distinctByPullRequest.set(item.record.pullRequest, item);
		}
	}
	return { distinct: [...distinctByPullRequest.values()], duplicates };
}

function buildShadowBlockers(
	shadowRecords: readonly EvaluatedShadowReview[],
	distinctRecords: readonly EvaluatedShadowReview[],
	duplicatePullRequests: ReadonlySet<number>,
	validRecords: readonly EvaluatedShadowReview[],
	falseNegatives: number,
	criticalMisses: number,
): string[] {
	const blockers = shadowRecords.flatMap(({ record, result }) =>
		result.blockers.map(blocker => `PR #${record.pullRequest}: ${blocker}`),
	);
	if (distinctRecords.length < SHADOW_REVIEW_MINIMUM) {
		blockers.push(
			`requires ${SHADOW_REVIEW_MINIMUM} distinct prospective PRs; found ${distinctRecords.length}`,
		);
	}
	if (duplicatePullRequests.size > 0) {
		const duplicateList = [...duplicatePullRequests]
			.sort((left, right) => left - right)
			.map(number => `#${number}`)
			.join(', ');
		blockers.push(`duplicate shadow records for PRs ${duplicateList}`);
	}
	if (validRecords.length !== distinctRecords.length) {
		blockers.push('every shadow PR must have current, conclusive, human-labeled evidence');
	}
	if (falseNegatives > 0) blockers.push('false negatives must be zero');
	if (criticalMisses > 0) blockers.push('critical false negatives must be zero');
	if (validRecords.some(({ record }) => record.outcome.status === 'escaped-defect')) {
		blockers.push('an escaped defect was recorded during shadow review');
	}
	if (validRecords.some(({ record }) => record.outcome.status === 'rollback')) {
		blockers.push('a rollback was recorded during shadow review');
	}
	if (validRecords.some(({ record }) => record.outcome.status === 'bypass')) {
		blockers.push('a gate bypass was recorded during shadow review');
	}
	return blockers;
}

function summarizeAdverseOutcomes(
	records: readonly EvaluatedShadowReview[],
): ShadowReviewAdverseOutcomeSummary {
	const summary: ShadowReviewAdverseOutcomeSummary = {
		escapedDefects: 0,
		regressionClassifications: { regression: 0, notRegression: 0, undetermined: 0 },
		rollbacks: 0,
		bypasses: 0,
	};
	for (const { record } of records) {
		const outcome = record.outcome;
		if (
			outcome.status !== 'escaped-defect' &&
			outcome.status !== 'rollback' &&
			outcome.status !== 'bypass'
		) {
			continue;
		}
		const classification =
			outcome.regressionStatus === 'not-regression' ? 'notRegression' : outcome.regressionStatus;
		summary.regressionClassifications[classification] += 1;
		if (outcome.status === 'escaped-defect') summary.escapedDefects += 1;
		if (outcome.status === 'rollback') summary.rollbacks += 1;
		if (outcome.status === 'bypass') summary.bypasses += 1;
	}
	return summary;
}

function buildShadowReviewSummary(
	evaluated: readonly EvaluatedShadowReview[],
): ShadowReviewSummary {
	const shadowRecords = evaluated.filter(({ record }) => record.phase === 'shadow');
	const { distinct, duplicates } = collectUniqueShadowRecords(shadowRecords);
	const validRecords = distinct.filter(
		item => item.result.status === 'eligible' && item.record.outcome.status !== 'pending',
	);
	const falsePositives = validRecords.reduce((sum, item) => sum + item.result.falsePositives, 0);
	const falseNegatives = validRecords.reduce((sum, item) => sum + item.result.falseNegatives, 0);
	const criticalMisses = validRecords.reduce((sum, item) => sum + item.result.criticalMisses, 0);
	const blockers = buildShadowBlockers(
		shadowRecords,
		distinct,
		duplicates,
		validRecords,
		falseNegatives,
		criticalMisses,
	);
	return {
		report: {
			requiredPullRequests: SHADOW_REVIEW_MINIMUM,
			evaluatedPullRequests: distinct.length,
			completedPullRequests: validRecords.length,
			falsePositives,
			falseNegatives,
			criticalMisses,
			unresolvedOutcomes: distinct.length - validRecords.length,
			adverseOutcomes: summarizeAdverseOutcomes(distinct),
			metrics: summarizeRecordMetrics(validRecords.map(({ record }) => record)),
			blockers,
		},
		ready: blockers.length === 0,
		validRecords,
		pullRequestNumbers: new Set(shadowRecords.map(({ record }) => record.pullRequest)),
	};
}

function getPilotPauseReasons(pilotRecords: readonly EvaluatedShadowReview[]): string[] {
	return pilotRecords.flatMap(({ record }) => {
		if (
			record.outcome.status !== 'escaped-defect' &&
			record.outcome.status !== 'rollback' &&
			record.outcome.status !== 'bypass'
		) {
			return [];
		}
		const reason = `pilot ${record.outcome.status} for PR #${record.pullRequest}`;
		const reasons: string[] = [];
		if (record.outcome.deterministicReview.status === 'pending') {
			reasons.push(`${reason} is awaiting deterministic-layer review`);
		} else if (record.outcome.deterministicReview.reviews.at(-1)?.decision !== 'resume') {
			reasons.push(`${reason} remains paused after deterministic-layer review`);
		}
		if (record.outcome.regressionStatus === 'undetermined') {
			reasons.push(`${reason} has an undetermined regression classification`);
		}
		return reasons;
	});
}

type PilotPauseInterval = { startedAt: number; endedAt: number | null };

function getPilotPauseIntervals(
	pilotRecords: readonly EvaluatedShadowReview[],
): PilotPauseInterval[] {
	return pilotRecords.flatMap(({ record }) => {
		const outcome = record.outcome;
		if (
			outcome.status !== 'escaped-defect' &&
			outcome.status !== 'rollback' &&
			outcome.status !== 'bypass'
		) {
			return [];
		}

		if (outcome.regressionStatus === 'undetermined') {
			return [{ startedAt: Date.parse(outcome.recordedAt), endedAt: null }];
		}

		let pauseStart: number | null = Date.parse(outcome.recordedAt);
		const intervals: PilotPauseInterval[] = [];
		if (outcome.deterministicReview.status === 'completed') {
			for (const review of outcome.deterministicReview.reviews) {
				const reviewedAt = Date.parse(review.reviewedAt);
				if (review.decision === 'resume') {
					if (pauseStart !== null) intervals.push({ startedAt: pauseStart, endedAt: reviewedAt });
					pauseStart = null;
				} else if (pauseStart === null) {
					pauseStart = reviewedAt;
				}
			}
		}
		if (pauseStart !== null) intervals.push({ startedAt: pauseStart, endedAt: null });
		return intervals;
	});
}

function getPilotAdmissionThreshold(
	shadowSummary: ShadowReviewSummary,
	evaluation: StableEvaluationSummary,
): number | undefined {
	if (!shadowSummary.ready || !evaluation.evidence || evaluation.blockers.length > 0)
		return undefined;
	const evidenceTimestamps = shadowSummary.validRecords.flatMap(({ record }) => {
		if (record.humanReference.status !== 'completed' || record.outcome.status === 'pending') {
			return [];
		}
		return [Date.parse(record.humanReference.reviewedAt), Date.parse(record.outcome.recordedAt)];
	});
	return Math.max(Date.parse(evaluation.evidence.reviewedAt), ...evidenceTimestamps);
}

function getPilotDistinctBlockers(pilotRecords: readonly EvaluatedShadowReview[]): string[] {
	const blockers: string[] = [];
	const participatingPullRequests = new Set(pilotRecords.map(({ record }) => record.pullRequest))
		.size;
	if (participatingPullRequests !== pilotRecords.length) {
		blockers.push('pilot records must refer to distinct PRs');
	}
	return blockers;
}

function getPilotLimitBlockers(
	pilotRecords: readonly EvaluatedShadowReview[],
	shadowSummary: ShadowReviewSummary,
): string[] {
	const blockers: string[] = [];
	const participatingPullRequests = new Set(pilotRecords.map(({ record }) => record.pullRequest))
		.size;
	if (participatingPullRequests > PILOT_MAXIMUM) {
		blockers.push(`pilot exceeds its ${PILOT_MAXIMUM}-PR limit`);
	}
	const overlap = [
		...new Set(
			pilotRecords
				.filter(({ record }) => shadowSummary.pullRequestNumbers.has(record.pullRequest))
				.map(({ record }) => record.pullRequest),
		),
	];
	if (overlap.length > 0) {
		const overlapList = [...overlap]
			.sort((left, right) => left - right)
			.map(number => `#${number}`)
			.join(', ');
		blockers.push(`pilot PRs cannot be reused from the shadow sample: ${overlapList}`);
	}
	return blockers;
}

function getPilotPrerequisiteBlockers(
	pilotRecords: readonly EvaluatedShadowReview[],
	shadowSummary: ShadowReviewSummary,
	evaluation: StableEvaluationSummary,
): string[] {
	const blockers = [...evaluation.blockers];
	if (!shadowSummary.ready && pilotRecords.length > 0) {
		blockers.push('pilot records exist before all shadow evidence thresholds are met');
	}
	return blockers;
}

function getPilotAdmissionBlockers(
	pilotRecords: readonly EvaluatedShadowReview[],
	shadowSummary: ShadowReviewSummary,
	evaluation: StableEvaluationSummary,
): string[] {
	const blockers: string[] = [];
	const admissionThreshold = getPilotAdmissionThreshold(shadowSummary, evaluation);
	const pauseIntervals = getPilotPauseIntervals(pilotRecords);
	for (const { record } of pilotRecords) {
		if (record.admittedAt === null) continue;
		const admittedAt = Date.parse(record.admittedAt);
		if (admissionThreshold !== undefined && admittedAt < admissionThreshold) {
			blockers.push(
				`pilot PR #${record.pullRequest} was admitted before all shadow and evaluation evidence was completed`,
			);
		}
		if (
			pauseIntervals.some(
				interval =>
					admittedAt >= interval.startedAt &&
					(interval.endedAt === null || admittedAt < interval.endedAt),
			)
		) {
			blockers.push(
				`pilot PR #${record.pullRequest} was admitted while the shadow-review pilot was paused`,
			);
		}
	}
	return blockers;
}

function getPilotOutcomeBlockers(pilotRecords: readonly EvaluatedShadowReview[]): string[] {
	const blockers: string[] = [];
	if (pilotRecords.some(({ result }) => result.status === 'blocked')) {
		blockers.push('every pilot PR must have current, conclusive, human-labeled evidence');
	}
	for (const { record, result } of pilotRecords) {
		if (result.criticalMisses > 0) {
			blockers.push(`pilot PR #${record.pullRequest}: critical findings were missed by the agent`);
		}
	}
	return blockers;
}

function buildPilotBlockers(
	pilotRecords: readonly EvaluatedShadowReview[],
	shadowSummary: ShadowReviewSummary,
	evaluation: StableEvaluationSummary,
): string[] {
	return [
		...pilotRecords.flatMap(({ record, result }) =>
			result.blockers.map(blocker => `PR #${record.pullRequest}: ${blocker}`),
		),
		...getPilotDistinctBlockers(pilotRecords),
		...getPilotPrerequisiteBlockers(pilotRecords, shadowSummary, evaluation),
		...getPilotLimitBlockers(pilotRecords, shadowSummary),
		...getPilotAdmissionBlockers(pilotRecords, shadowSummary, evaluation),
		...getPilotOutcomeBlockers(pilotRecords),
	];
}

function getPilotStatus(
	pauseReasons: readonly string[],
	blockers: readonly string[],
	shadowReady: boolean,
	pilotRecords: readonly EvaluatedShadowReview[],
): ShadowPilotReport['pilot']['status'] {
	const participatingPullRequests = new Set(pilotRecords.map(({ record }) => record.pullRequest))
		.size;
	if (pauseReasons.length > 0) return 'paused';
	if (blockers.length > 0 || !shadowReady) return 'blocked';
	if (participatingPullRequests === 0) return 'ready';
	if (
		participatingPullRequests === PILOT_MAXIMUM &&
		pilotRecords.every(
			({ record, result }) => result.status === 'eligible' && record.outcome.status !== 'pending',
		)
	) {
		return 'complete';
	}
	return 'active';
}

function buildPilotSummary(
	evaluated: readonly EvaluatedShadowReview[],
	shadowSummary: ShadowReviewSummary,
	evaluation: StableEvaluationSummary,
): ShadowPilotReport['pilot'] {
	const pilotRecords = evaluated.filter(({ record }) => record.phase === 'pilot');
	const pauseReasons = getPilotPauseReasons(pilotRecords);
	const blockers = buildPilotBlockers(pilotRecords, shadowSummary, evaluation);
	const status = getPilotStatus(pauseReasons, blockers, shadowSummary.ready, pilotRecords);
	const validRecords = pilotRecords.filter(({ result }) => result.status !== 'blocked');
	const falsePositives = pilotRecords.reduce((sum, item) => sum + item.result.falsePositives, 0);
	const falseNegatives = pilotRecords.reduce((sum, item) => sum + item.result.falseNegatives, 0);
	const criticalMisses = pilotRecords.reduce((sum, item) => sum + item.result.criticalMisses, 0);
	return {
		status,
		ready: status === 'ready',
		maximumPullRequests: PILOT_MAXIMUM,
		participatingPullRequests: new Set(pilotRecords.map(({ record }) => record.pullRequest)).size,
		falsePositives,
		falseNegatives,
		criticalMisses,
		adverseOutcomes: summarizeAdverseOutcomes(pilotRecords),
		humanMergeDecisionRequired: true,
		metrics: summarizeRecordMetrics(validRecords.map(({ record }) => record)),
		blockers,
		pauseReasons,
	};
}

export function buildShadowPilotReport(
	policy: AgentRiskPolicy,
	policySha256: string,
	inputRecords: readonly unknown[],
	evaluationInput: unknown,
	currentCaseCatalogSha256: string,
	currentPRStateInput: readonly unknown[],
): ShadowPilotReport {
	const records = inputRecords.map(parseShadowReviewRecord);
	const evaluation = buildStableEvaluationSummary(evaluationInput, currentCaseCatalogSha256);
	const statesByPullRequest = indexCurrentPRStates(currentPRStateInput);
	const evaluated = evaluateRecordsAgainstCurrentPRState(
		records,
		statesByPullRequest,
		policy,
		policySha256,
	);
	const shadow = buildShadowReviewSummary(evaluated);
	return {
		evaluation: {
			status: evaluation.status,
			blockers: evaluation.blockers,
			caseCatalogSha256: evaluation.caseCatalogSha256,
		},
		shadow: shadow.report,
		pilot: buildPilotSummary(evaluated, shadow, evaluation),
	};
}
