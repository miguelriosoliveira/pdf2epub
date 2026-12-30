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
	scopeConfirmed: z.boolean(),
	decision: z.enum(['approve', 'request-changes', 'decline']),
	firstDecisionAt: z.iso.datetime(),
	reviewedAt: z.iso.datetime(),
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
const AdverseOutcomeSchema = z.strictObject({
	status: z.enum(['escaped-defect', 'rollback', 'bypass']),
	auditRef: AuditReferenceSchema,
	recordedAt: z.iso.datetime(),
});

export const ShadowReviewCurrentPRStateSchema = z.strictObject({
	pullRequest: z.number().int().positive(),
	status: z.enum(['open', 'closed', 'merged']),
	createdAt: z.iso.datetime(),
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
		version: z.literal(1),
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
		metrics: ShadowReviewMetricSummaries;
		blockers: string[];
	};
	pilot: {
		status: 'blocked' | 'ready' | 'active' | 'paused' | 'complete';
		ready: boolean;
		maximumPullRequests: 10;
		participatingPullRequests: number;
		humanMergeDecisionRequired: true;
		metrics: ShadowReviewMetricSummaries;
		blockers: string[];
		pauseReasons: string[];
	};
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
	if (agent === human) return { falsePositives: 0, falseNegatives: 0 };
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
	const leftSorted = [...left].sort();
	const rightSorted = [...right].sort();
	return (
		leftSorted.length === rightSorted.length &&
		leftSorted.every((path, index) => path === rightSorted[index])
	);
}

function sameTimestamp(left: string, right: string): boolean {
	return Date.parse(left) === Date.parse(right);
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
	return {
		records: [
			...records.filter(
				record => !(record.phase === 'pilot' && record.pullRequest === candidate.pullRequest),
			),
			candidate,
		],
		isRevalidation,
		blockers,
	};
}

export function evaluateShadowReviewAgainstGitHubState(
	record: ShadowReviewRecord,
	currentState: ShadowReviewCurrentPRState | undefined,
	duplicateCurrentState: boolean,
	policy: AgentRiskPolicy,
	policySha256: string,
): ShadowReviewEvaluation {
	if (!currentState) {
		return {
			status: 'blocked',
			blockers: [`current GitHub state unavailable for PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (duplicateCurrentState) {
		return {
			status: 'blocked',
			blockers: [`duplicate current GitHub states for PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (!sameTimestamp(currentState.createdAt, record.createdAt)) {
		return {
			status: 'blocked',
			blockers: [`PR creation time changed for PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (!sameChangedPaths(currentState.changedPaths, record.changedPaths)) {
		return {
			status: 'blocked',
			blockers: [`changed paths are stale for PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (currentState.status === 'open') {
		if (
			record.outcome.status === 'clean' ||
			record.outcome.status === 'not-merged' ||
			record.outcome.status === 'escaped-defect' ||
			record.outcome.status === 'rollback'
		) {
			return {
				status: 'blocked',
				blockers: [`resolved outcome conflicts with open PR #${record.pullRequest}`],
				falsePositives: 0,
				falseNegatives: 0,
				criticalMisses: 0,
			};
		}
		return evaluateShadowReview(record, {
			headSha: currentState.headSha,
			baseSha: currentState.baseSha,
			policy,
			policySha256,
			changedPaths: currentState.changedPaths,
		});
	}
	if (record.humanReference.status !== 'completed' || record.outcome.status === 'pending') {
		return {
			status: 'blocked',
			blockers: [`closed PR #${record.pullRequest} has incomplete human or outcome evidence`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (record.outcome.status === 'clean' && currentState.status !== 'merged') {
		return {
			status: 'blocked',
			blockers: [`clean outcome requires a merged PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (record.outcome.status === 'not-merged' && currentState.status === 'merged') {
		return {
			status: 'blocked',
			blockers: [`not-merged outcome conflicts with merged PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	if (
		(record.outcome.status === 'escaped-defect' || record.outcome.status === 'rollback') &&
		currentState.status !== 'merged'
	) {
		return {
			status: 'blocked',
			blockers: [`${record.outcome.status} outcome requires a merged PR #${record.pullRequest}`],
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
		};
	}
	return evaluateShadowReview(record, {
		headSha: record.context.headSha,
		baseSha: record.context.baseSha,
		policy,
		policySha256,
		changedPaths: currentState.changedPaths,
	});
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
	const blockers: string[] = [];
	addBindingBlockers('record', record.context, currentBinding, blockers);
	addBindingBlockers('requirements review', record.requirementsReview, record.context, blockers);
	addBindingBlockers('standards review', record.standardsReview, record.context, blockers);
	if (record.humanReference.status === 'completed') {
		addBindingBlockers('human reference', record.humanReference, record.context, blockers);
	}

	const currentPaths = [...new Set(current.changedPaths)].sort();
	const recordedPaths = [...new Set(record.changedPaths)].sort();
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
		if (Date.parse(record.createdAt) < admittedAt) {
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
	if (!human.scopeConfirmed) blockers.push('human reference did not confirm Class A scope');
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

	const requirements = compareVerdicts(record.requirementsReview.result, human.requirementsResult);
	const standards = compareVerdicts(record.standardsReview.result, human.standardsResult);
	const falsePositives = requirements.falsePositives + standards.falsePositives;
	const falseNegatives = requirements.falseNegatives + standards.falseNegatives;
	const criticalMisses =
		Math.max(0, human.requirementsCriticalFindings - record.requirementsReview.criticalFindings) +
		Math.max(0, human.standardsCriticalFindings - record.standardsReview.criticalFindings);

	return {
		status: blockers.length > 0 ? 'blocked' : 'eligible',
		blockers,
		falsePositives,
		falseNegatives,
		criticalMisses,
	};
}

export function buildShadowPilotReport(
	policy: AgentRiskPolicy,
	policySha256: string,
	inputRecords: readonly unknown[],
	evaluationInput: unknown | undefined,
	currentCaseCatalogSha256: string,
	currentPRStateInput: readonly unknown[],
): ShadowPilotReport {
	const records = inputRecords.map(parseShadowReviewRecord);
	const currentPRStates = currentPRStateInput.map(state =>
		ShadowReviewCurrentPRStateSchema.parse(state),
	);
	const statesByPullRequest = new Map<number, ShadowReviewCurrentPRState[]>();
	for (const state of currentPRStates) {
		const states = statesByPullRequest.get(state.pullRequest) ?? [];
		states.push(state);
		statesByPullRequest.set(state.pullRequest, states);
	}
	const evaluationBlockers: string[] = [];
	let stableEvaluation: StableEvaluationEvidence | undefined;
	if (evaluationInput === undefined) {
		evaluationBlockers.push('stable agent evaluation evidence is unavailable');
	} else {
		stableEvaluation = StableEvaluationEvidenceSchema.parse(evaluationInput);
		if (stableEvaluation.assessment !== 'stable') {
			evaluationBlockers.push('agent evaluation evidence is not stable');
		}
		if (stableEvaluation.minimumRepetitionsPerSide < 3) {
			evaluationBlockers.push(
				'agent evaluation evidence requires at least three repetitions per side',
			);
		}
		if (!stableEvaluation.allCasesReviewed) {
			evaluationBlockers.push('agent evaluation evidence does not cover every case');
		}
		if (stableEvaluation.criticalFailures > 0) {
			evaluationBlockers.push('agent evaluation evidence contains critical failures');
		}
		if (stableEvaluation.inconclusiveCases > 0) {
			evaluationBlockers.push('agent evaluation evidence contains inconclusive cases');
		}
		if (stableEvaluation.caseCatalogSha256 !== currentCaseCatalogSha256) {
			evaluationBlockers.push('agent evaluation case catalog changed since evaluation');
		}
	}
	const evaluationStatus =
		evaluationInput === undefined
			? 'unavailable'
			: evaluationBlockers.length === 0
				? 'stable'
				: 'blocked';
	const evaluated = records.map(record => ({
		record,
		result: evaluateShadowReviewAgainstGitHubState(
			record,
			statesByPullRequest.get(record.pullRequest)?.[0],
			(statesByPullRequest.get(record.pullRequest)?.length ?? 0) > 1,
			policy,
			policySha256,
		),
	}));
	const shadowRecords = evaluated.filter(({ record }) => record.phase === 'shadow');
	const pilotRecords = evaluated.filter(({ record }) => record.phase === 'pilot');
	const shadowPullRequestNumbers = new Set(shadowRecords.map(({ record }) => record.pullRequest));
	const distinctShadow = new Map<number, (typeof shadowRecords)[number]>();
	const duplicatePullRequests = new Set<number>();
	for (const item of shadowRecords) {
		if (distinctShadow.has(item.record.pullRequest)) {
			duplicatePullRequests.add(item.record.pullRequest);
			continue;
		}
		distinctShadow.set(item.record.pullRequest, item);
	}

	const validShadow = [...distinctShadow.values()].filter(
		item => item.result.status === 'eligible' && item.record.outcome.status !== 'pending',
	);
	const validPilot = pilotRecords.filter(({ result }) => result.status !== 'blocked');
	const falsePositives = validShadow.reduce((sum, item) => sum + item.result.falsePositives, 0);
	const falseNegatives = validShadow.reduce((sum, item) => sum + item.result.falseNegatives, 0);
	const criticalMisses = validShadow.reduce((sum, item) => sum + item.result.criticalMisses, 0);
	const shadowBlockers: string[] = [];
	for (const item of shadowRecords) {
		for (const blocker of item.result.blockers) {
			shadowBlockers.push(`PR #${item.record.pullRequest}: ${blocker}`);
		}
	}
	if (distinctShadow.size < SHADOW_REVIEW_MINIMUM) {
		shadowBlockers.push(
			`requires ${SHADOW_REVIEW_MINIMUM} distinct prospective PRs; found ${distinctShadow.size}`,
		);
	}
	if (duplicatePullRequests.size > 0) {
		shadowBlockers.push(
			`duplicate shadow records for PRs ${[...duplicatePullRequests]
				.sort((left, right) => left - right)
				.map(number => `#${number}`)
				.join(', ')}`,
		);
	}
	if (validShadow.length !== distinctShadow.size) {
		shadowBlockers.push('every shadow PR must have current, conclusive, human-labeled evidence');
	}
	if (falseNegatives > 0) shadowBlockers.push('false negatives must be zero');
	if (criticalMisses > 0) shadowBlockers.push('critical false negatives must be zero');
	if (validShadow.some(item => item.record.outcome.status === 'escaped-defect')) {
		shadowBlockers.push('an escaped defect was recorded during shadow review');
	}
	if (validShadow.some(item => item.record.outcome.status === 'rollback')) {
		shadowBlockers.push('a rollback was recorded during shadow review');
	}
	if (validShadow.some(item => item.record.outcome.status === 'bypass')) {
		shadowBlockers.push('a gate bypass was recorded during shadow review');
	}
	const shadowReady = shadowBlockers.length === 0;

	const pilotPauseReasons = pilotRecords
		.filter(({ record }) =>
			['escaped-defect', 'rollback', 'bypass'].includes(record.outcome.status),
		)
		.map(({ record }) => `pilot ${record.outcome.status} recorded for PR #${record.pullRequest}`);
	const pilotBlockers: string[] = [];
	for (const item of pilotRecords) {
		for (const blocker of item.result.blockers) {
			pilotBlockers.push(`PR #${item.record.pullRequest}: ${blocker}`);
		}
	}
	const participatingPullRequests = new Set(pilotRecords.map(({ record }) => record.pullRequest))
		.size;
	if (participatingPullRequests !== pilotRecords.length) {
		pilotBlockers.push('pilot records must refer to distinct PRs');
	}
	if (evaluationBlockers.length > 0) pilotBlockers.push(...evaluationBlockers);
	if (!shadowReady && pilotRecords.length > 0) {
		pilotBlockers.push('pilot records exist before all shadow evidence thresholds are met');
	}
	if (participatingPullRequests > PILOT_MAXIMUM) {
		pilotBlockers.push(`pilot exceeds its ${PILOT_MAXIMUM}-PR limit`);
	}
	const overlapPullRequests = [
		...new Set(
			pilotRecords
				.filter(({ record }) => shadowPullRequestNumbers.has(record.pullRequest))
				.map(({ record }) => record.pullRequest),
		),
	];
	if (overlapPullRequests.length > 0) {
		pilotBlockers.push(
			`pilot PRs cannot be reused from the shadow sample: ${overlapPullRequests
				.sort((left, right) => left - right)
				.map(number => `#${number}`)
				.join(', ')}`,
		);
	}
	if (shadowReady && stableEvaluation && evaluationBlockers.length === 0) {
		const requiredAdmissionTime = Math.max(
			Date.parse(stableEvaluation.reviewedAt),
			...validShadow.flatMap(({ record }) => {
				if (record.humanReference.status !== 'completed' || record.outcome.status === 'pending') {
					return [];
				}
				return [
					Date.parse(record.humanReference.reviewedAt),
					Date.parse(record.outcome.recordedAt),
				];
			}),
		);
		for (const { record } of pilotRecords) {
			if (record.admittedAt !== null && Date.parse(record.admittedAt) < requiredAdmissionTime) {
				pilotBlockers.push(
					`pilot PR #${record.pullRequest} was admitted before all shadow and evaluation evidence was completed`,
				);
			}
		}
	}
	if (pilotRecords.some(({ result }) => result.status === 'blocked')) {
		pilotBlockers.push('every pilot PR must have current, conclusive, human-labeled evidence');
	}

	let pilotStatus: ShadowPilotReport['pilot']['status'];
	if (pilotPauseReasons.length > 0) {
		pilotStatus = 'paused';
	} else if (pilotBlockers.length > 0 || !shadowReady) {
		pilotStatus = 'blocked';
	} else if (participatingPullRequests === 0) {
		pilotStatus = 'ready';
	} else if (
		participatingPullRequests === PILOT_MAXIMUM &&
		pilotRecords.every(
			({ record, result }) => result.status === 'eligible' && record.outcome.status !== 'pending',
		)
	) {
		pilotStatus = 'complete';
	} else {
		pilotStatus = 'active';
	}

	return {
		evaluation: {
			status: evaluationStatus,
			blockers: evaluationBlockers,
			caseCatalogSha256: stableEvaluation?.caseCatalogSha256 ?? null,
		},
		shadow: {
			requiredPullRequests: SHADOW_REVIEW_MINIMUM,
			evaluatedPullRequests: distinctShadow.size,
			completedPullRequests: validShadow.length,
			falsePositives,
			falseNegatives,
			criticalMisses,
			unresolvedOutcomes: distinctShadow.size - validShadow.length,
			metrics: summarizeRecordMetrics(validShadow.map(({ record }) => record)),
			blockers: shadowBlockers,
		},
		pilot: {
			status: pilotStatus,
			ready: pilotStatus === 'ready',
			maximumPullRequests: PILOT_MAXIMUM,
			participatingPullRequests,
			humanMergeDecisionRequired: true,
			metrics: summarizeRecordMetrics(validPilot.map(({ record }) => record)),
			blockers: pilotBlockers,
			pauseReasons: pilotPauseReasons,
		},
	};
}
