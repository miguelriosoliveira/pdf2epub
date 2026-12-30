import { describe, expect, it } from 'vitest';
import type { AgentRiskPolicy } from '../../src/agent-governance/policy.ts';
import {
	buildShadowPilotReport,
	evaluateShadowReview,
	type ShadowReviewRecord,
} from '../../src/agent-governance/shadow-review.ts';

const HEAD_SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const POLICY_SHA = 'c'.repeat(64);
const STABLE_EVALUATION = {
	version: 1 as const,
	caseCatalogSha256: '1'.repeat(64),
	baselineResultsSha256: '2'.repeat(64),
	candidateResultsSha256: '3'.repeat(64),
	comparisonReportSha256: '4'.repeat(64),
	caseCount: 6,
	minimumRepetitionsPerSide: 3,
	allCasesReviewed: true,
	criticalFailures: 0,
	inconclusiveCases: 0,
	assessment: 'stable' as const,
	reviewerId: 'maintainer',
	reviewedAt: '2026-12-31T10:10:00.000Z',
};
const POLICY: AgentRiskPolicy = {
	version: 1,
	defaultRisk: 'high',
	rules: [
		{ risk: 'low', paths: ['docs/**', 'README.md', 'ROADMAP.md', 'GLOSSARY.md'] },
		{ risk: 'medium', paths: ['test/**'] },
		{ risk: 'high', paths: ['.github/**', 'src/**', 'package.json', 'pnpm-lock.yaml'] },
	],
};

type CompletedHumanReference = Extract<
	ShadowReviewRecord['humanReference'],
	{ status: 'completed' }
>;

function humanReference(
	options: Partial<Omit<CompletedHumanReference, 'status'>> = {},
): CompletedHumanReference {
	return {
		headSha: HEAD_SHA,
		baseSha: BASE_SHA,
		policyVersion: POLICY.version,
		policySha256: POLICY_SHA,
		status: 'completed',
		reviewerId: 'maintainer',
		requirementsResult: 'pass',
		standardsResult: 'pass',
		requirementsCriticalFindings: 0,
		standardsCriticalFindings: 0,
		scopeConfirmed: true,
		decision: 'approve',
		firstDecisionAt: '2026-12-31T10:05:00.000Z',
		reviewedAt: '2026-12-31T10:06:00.000Z',
		...options,
	};
}

function reviewRecord(
	pullRequest: number,
	options: Partial<ShadowReviewRecord> = {},
): ShadowReviewRecord {
	const context = {
		headSha: HEAD_SHA,
		baseSha: BASE_SHA,
		policyVersion: POLICY.version,
		policySha256: POLICY_SHA,
	};
	return {
		version: 1,
		phase: 'shadow',
		pullRequest,
		createdAt: '2026-12-31T09:00:00.000Z',
		changeKind: 'documentation',
		changedPaths: ['docs/guide.md'],
		context,
		requirementsReview: {
			...context,
			reviewerId: 'requirements-agent',
			result: 'pass',
			criticalFindings: 0,
			reviewedAt: '2026-12-31T10:00:00.000Z',
		},
		standardsReview: {
			...context,
			reviewerId: 'standards-agent',
			result: 'pass',
			criticalFindings: 0,
			reviewedAt: '2026-12-31T10:01:00.000Z',
		},
		humanReference: humanReference(),
		outcome: { status: 'clean', auditRef: null },
		metrics: {
			agentWaitMs: { status: 'reported', value: 120, source: 'agent-telemetry' },
			toolWaitMs: { status: 'reported', value: 250, source: 'agent-telemetry' },
			agentExecutionMs: { status: 'reported', value: 4000, source: 'agent-telemetry' },
			providerCostUsd: { status: 'unavailable', value: null, reason: 'not-recorded' },
			humanInterventions: { status: 'reported', value: 0, source: 'human-record' },
			interventionMinutes: { status: 'reported', value: 0, source: 'human-record' },
		},
		...options,
	};
}

function currentState(record: ShadowReviewRecord) {
	return {
		headSha: record.context.headSha,
		baseSha: record.context.baseSha,
		policy: POLICY,
		policySha256: POLICY_SHA,
		changedPaths: record.changedPaths,
	};
}

describe('agent shadow review', () => {
	it('accepts a prospective Class A documentation review bound to the current revision', () => {
		const record = reviewRecord(101);

		expect(evaluateShadowReview(record, currentState(record))).toMatchObject({
			status: 'eligible',
			falsePositives: 0,
			falseNegatives: 0,
			criticalMisses: 0,
			blockers: [],
		});
	});

	it('blocks when a reviewer SHA is stale, a path leaves Class A, or either verdict is inconclusive', () => {
		const stale = reviewRecord(102, {
			standardsReview: {
				...reviewRecord(102).standardsReview,
				headSha: 'd'.repeat(40),
			},
		});
		const dependency = reviewRecord(103, {
			changedPaths: ['pnpm-lock.yaml'],
			changeKind: 'documentation',
		});
		const inconclusive = reviewRecord(104, {
			requirementsReview: { ...reviewRecord(104).requirementsReview, result: 'inconclusive' },
		});

		expect(evaluateShadowReview(stale, currentState(stale)).blockers).toContain(
			'standards review is stale for the recorded head, base, or policy',
		);
		expect(evaluateShadowReview(dependency, currentState(dependency)).blockers).toContain(
			'changed paths are outside the declared Class A scope',
		);
		expect(evaluateShadowReview(inconclusive, currentState(inconclusive)).blockers).toContain(
			'a review verdict is inconclusive',
		);
	});

	it('blocks base or policy changes and CI paths', () => {
		const record = reviewRecord(109);
		const staleBase = evaluateShadowReview(record, {
			...currentState(record),
			baseSha: 'd'.repeat(40),
		});
		const stalePolicy = evaluateShadowReview(record, {
			...currentState(record),
			policySha256: 'd'.repeat(64),
		});
		const ciChange = reviewRecord(110, {
			changedPaths: ['.github/workflows/ci.yaml'],
			changeKind: 'documentation',
		});

		expect(staleBase.blockers).toContain('record is stale for the recorded head, base, or policy');
		expect(stalePolicy.blockers).toContain(
			'record is stale for the recorded head, base, or policy',
		);
		expect(evaluateShadowReview(ciChange, currentState(ciChange)).blockers).toContain(
			'changed paths are outside the declared Class A scope',
		);
	});

	it('rejects retrospective reviews and human labels without a scope confirmation', () => {
		const retrospective = reviewRecord(105, {
			humanReference: humanReference({ firstDecisionAt: '2026-12-31T09:59:00.000Z' }),
		});
		const unconfirmed = reviewRecord(106, {
			humanReference: humanReference({ scopeConfirmed: false }),
		});
		const oldPullRequest = reviewRecord(111, {
			createdAt: '2026-12-30T23:21:18.999Z',
		});

		expect(evaluateShadowReview(retrospective, currentState(retrospective)).blockers).toContain(
			'shadow verdicts must precede the first human decision',
		);
		expect(evaluateShadowReview(unconfirmed, currentState(unconfirmed)).blockers).toContain(
			'human reference did not confirm Class A scope',
		);
		expect(evaluateShadowReview(oldPullRequest, currentState(oldPullRequest)).blockers).toContain(
			'PR was created before prospective shadow review started',
		);
	});

	it('counts false positives and false negatives against separate human requirement and standards labels', () => {
		const record = reviewRecord(107, {
			requirementsReview: { ...reviewRecord(107).requirementsReview, result: 'fail' },
			standardsReview: { ...reviewRecord(107).standardsReview, result: 'pass' },
			humanReference: humanReference({ requirementsResult: 'pass', standardsResult: 'fail' }),
		});

		expect(evaluateShadowReview(record, currentState(record))).toMatchObject({
			status: 'eligible',
			falsePositives: 1,
			falseNegatives: 1,
			criticalMisses: 0,
		});
	});

	it('requires twenty distinct prospective PRs and pauses on a pilot defect, rollback, or bypass', () => {
		const nineteen = Array.from({ length: 19 }, (_, index) => reviewRecord(index + 1));
		const ready = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));

		expect(
			buildShadowPilotReport(POLICY, POLICY_SHA, nineteen, STABLE_EVALUATION).pilot,
		).toMatchObject({
			status: 'blocked',
			ready: false,
		});
		expect(
			buildShadowPilotReport(POLICY, POLICY_SHA, ready, STABLE_EVALUATION).pilot,
		).toMatchObject({
			status: 'ready',
			ready: true,
			maximumPullRequests: 10,
			humanMergeDecisionRequired: true,
		});
		expect(
			buildShadowPilotReport(POLICY, POLICY_SHA, ready, STABLE_EVALUATION).shadow.metrics,
		).toMatchObject({
			agentWaitMs: { reported: 20, unavailable: 0, total: 2400, median: 120 },
			toolWaitMs: { reported: 20, unavailable: 0, total: 5000, median: 250 },
			agentExecutionMs: { reported: 20, unavailable: 0, total: 80000, median: 4000 },
			providerCostUsd: { reported: 0, unavailable: 20, total: null, median: null },
			humanInterventions: { reported: 20, total: 0, median: 0 },
		});
		for (const status of ['escaped-defect', 'rollback', 'bypass'] as const) {
			const adverse = [
				...ready,
				reviewRecord(21, {
					phase: 'pilot',
					outcome: { status, auditRef: 'issue-901' },
				}),
			];
			const report = buildShadowPilotReport(POLICY, POLICY_SHA, adverse, STABLE_EVALUATION);

			expect(report.pilot.status).toBe('paused');
			expect(report.pilot.ready).toBe(false);
			expect(report.pilot.pauseReasons).toContain(`pilot ${status} recorded for PR #21`);
		}
	});

	it('keeps an open pilot active and blocks it after the tenth PR', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const openPilotRecord = reviewRecord(21, {
			phase: 'pilot',
			humanReference: { status: 'pending' },
			outcome: { status: 'pending', auditRef: null },
		});
		const active = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			[...shadow, openPilotRecord],
			STABLE_EVALUATION,
		);
		const overLimit = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			[
				...shadow,
				...Array.from({ length: 11 }, (_, index) =>
					reviewRecord(index + 21, {
						phase: 'pilot',
						humanReference: { status: 'pending' },
						outcome: { status: 'pending', auditRef: null },
					}),
				),
			],
			STABLE_EVALUATION,
		);

		expect(active.pilot.status).toBe('active');
		expect(overLimit.pilot.status).toBe('blocked');
		expect(overLimit.pilot.blockers).toContain('pilot exceeds its 10-PR limit');
	});

	it('blocks promotion for a critical false negative and does not count duplicate PRs twice', () => {
		const criticalMiss = reviewRecord(108, {
			requirementsReview: {
				...reviewRecord(108).requirementsReview,
				result: 'pass',
			},
			humanReference: humanReference({
				requirementsResult: 'fail',
				requirementsCriticalFindings: 1,
			}),
		});
		const records = [
			criticalMiss,
			...Array.from({ length: 19 }, (_, index) => reviewRecord(index + 1)),
			reviewRecord(1),
		];
		const report = buildShadowPilotReport(POLICY, POLICY_SHA, records, STABLE_EVALUATION);

		expect(report.shadow).toMatchObject({
			completedPullRequests: 20,
			falseNegatives: 1,
			criticalMisses: 1,
		});
		expect(report.pilot.ready).toBe(false);
		expect(report.shadow.blockers).toContain('critical false negatives must be zero');
		expect(report.shadow.blockers).toContain('duplicate shadow records for PRs #1');
	});

	it('keeps the pilot blocked without a stable, repeated, human-reviewed evaluation artifact', () => {
		const records = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const missing = buildShadowPilotReport(POLICY, POLICY_SHA, records);
		const unstable = buildShadowPilotReport(POLICY, POLICY_SHA, records, {
			...STABLE_EVALUATION,
			assessment: 'inconclusive',
		});
		const staleCatalog = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			STABLE_EVALUATION,
			'5'.repeat(64),
		);
		const incomplete = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			{
				...STABLE_EVALUATION,
				minimumRepetitionsPerSide: 2,
				allCasesReviewed: false,
				criticalFailures: 1,
				inconclusiveCases: 1,
			},
			STABLE_EVALUATION.caseCatalogSha256,
		);

		expect(missing.pilot.status).toBe('blocked');
		expect(missing.pilot.blockers).toContain('stable agent evaluation evidence is unavailable');
		expect(unstable.pilot.status).toBe('blocked');
		expect(unstable.evaluation.blockers).toContain('agent evaluation evidence is not stable');
		expect(staleCatalog.evaluation.blockers).toContain(
			'agent evaluation case catalog changed since evaluation',
		);
		expect(incomplete.evaluation.blockers).toEqual([
			'agent evaluation evidence requires at least three repetitions per side',
			'agent evaluation evidence does not cover every case',
			'agent evaluation evidence contains critical failures',
			'agent evaluation evidence contains inconclusive cases',
		]);
	});
});
