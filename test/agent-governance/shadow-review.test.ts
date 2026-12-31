import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	evaluatePilotShadowCheck,
	fetchCurrentGitHubPRStates,
	fetchEnvironmentDecisionEvidence,
	firstHumanDecisionAtFromReviews,
	firstHumanDecisionEvidenceFromGitHub,
	resolveGitCLIPath,
	resolveGitHubCLIPath,
} from '../../scripts/agent-governance.ts';
import type { AgentRiskPolicy } from '../../src/agent-governance/policy.ts';
import {
	buildShadowPilotReport,
	evaluateShadowReview,
	evaluateShadowReviewAgainstGitHubState,
	parseShadowReviewRecord,
	type ShadowReviewCurrentPRState,
	type ShadowReviewRecord,
	upsertPilotRecord,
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
		requirementsCriticalMisses: 0,
		standardsCriticalMisses: 0,
		scopeConfirmed: true,
		securityOrSecrecyImpact: false,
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
		version: 2,
		phase: options.phase ?? 'shadow',
		pullRequest,
		createdAt: options.createdAt ?? '2026-12-31T09:00:00.000Z',
		admittedAt: options.admittedAt ?? null,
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
		outcome: { status: 'clean', auditRef: null, recordedAt: '2026-12-31T10:07:00.000Z' },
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

function pilotRecord(
	pullRequest: number,
	options: Partial<ShadowReviewRecord> = {},
): ShadowReviewRecord {
	return reviewRecord(pullRequest, {
		phase: 'pilot',
		createdAt: '2026-12-31T10:11:00.000Z',
		admittedAt: '2026-12-31T10:10:00.000Z',
		requirementsReview: {
			...reviewRecord(pullRequest).requirementsReview,
			reviewedAt: '2026-12-31T10:12:00.000Z',
		},
		standardsReview: {
			...reviewRecord(pullRequest).standardsReview,
			reviewedAt: '2026-12-31T10:13:00.000Z',
		},
		humanReference: humanReference({
			firstDecisionAt: '2026-12-31T10:14:00.000Z',
			reviewedAt: '2026-12-31T10:15:00.000Z',
		}),
		outcome: { status: 'clean', auditRef: null, recordedAt: '2026-12-31T10:16:00.000Z' },
		...options,
	});
}

function layerReviewEntry(
	decision: 'resume' | 'remain-paused',
	reviewRef: string,
	reviewedAt: string,
) {
	return {
		layer: 'shadow-evaluator' as const,
		reviewerId: 'maintainer',
		reviewRef,
		reviewedAt,
		decision,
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

function currentPRStates(records: readonly ShadowReviewRecord[]): ShadowReviewCurrentPRState[] {
	return [...new Map(records.map(record => [record.pullRequest, record])).values()].map(record => ({
		pullRequest: record.pullRequest,
		status:
			record.humanReference.status === 'pending' || record.outcome.status === 'pending'
				? 'open'
				: record.outcome.status === 'clean'
					? 'merged'
					: 'closed',
		createdAt: record.createdAt,
		mergedAt: record.outcome.status === 'clean' ? record.outcome.recordedAt : null,
		firstHumanDecisionAt:
			record.humanReference.status === 'completed' ? record.humanReference.firstDecisionAt : null,
		headSha: record.context.headSha,
		baseSha: record.context.baseSha,
		changedPaths: record.changedPaths,
	}));
}

function report(
	records: readonly ShadowReviewRecord[],
	evaluation: unknown = STABLE_EVALUATION,
	catalogSha256 = STABLE_EVALUATION.caseCatalogSha256,
	currentStates = currentPRStates(records),
) {
	return buildShadowPilotReport(
		POLICY,
		POLICY_SHA,
		records,
		evaluation,
		catalogSha256,
		currentStates,
	);
}

describe('agent shadow review', () => {
	it('preserves dismissed human decisions and ignores nullable authors on non-decision reviews', () => {
		expect(
			firstHumanDecisionAtFromReviews(
				[
					{ state: 'COMMENTED', submitted_at: '2026-12-31T10:03:00.000Z', user: null },
					{
						state: 'DISMISSED',
						submitted_at: '2026-12-31T10:04:00.000Z',
						user: { type: 'User' },
					},
					{
						state: 'APPROVED',
						submitted_at: '2026-12-31T10:05:00.000Z',
						user: { type: 'User' },
					},
				],
				321,
			),
		).toBe('2026-12-31T10:04:00.000Z');
	});

	it('blocks a decision review with no identifiable author or timestamp', () => {
		expect(() =>
			firstHumanDecisionAtFromReviews(
				[{ state: 'APPROVED', submitted_at: '2026-12-31T10:05:00.000Z', user: null }],
				322,
			),
		).toThrow('decision review for PR #322 has no identifiable author');
		expect(() =>
			firstHumanDecisionAtFromReviews(
				[{ state: 'CHANGES_REQUESTED', submitted_at: null, user: { type: 'User' } }],
				323,
			),
		).toThrow('decision review for PR #323 has no submission timestamp');
	});

	it('keeps an exact PR decision when it predates every Environment workflow run', () => {
		const evidence = firstHumanDecisionEvidenceFromGitHub(
			[{ state: 'APPROVED', submitted_at: '2026-12-31T10:02:00.000Z', user: { type: 'User' } }],
			324,
			[{ runCreatedAt: '2026-12-31T10:03:00.000Z' }],
		);

		expect(evidence).toEqual({
			firstHumanDecisionAt: '2026-12-31T10:02:00.000Z',
			environmentDecisionTimestampUnknown: false,
		});
	});

	it('blocks when a PR review falls after an Environment run began but before deployment', () => {
		const evidence = firstHumanDecisionEvidenceFromGitHub(
			[{ state: 'APPROVED', submitted_at: '2026-12-31T10:04:00.000Z', user: { type: 'User' } }],
			327,
			[{ runCreatedAt: '2026-12-31T10:03:00.000Z' }],
		);

		expect(evidence).toEqual({
			firstHumanDecisionAt: null,
			environmentDecisionTimestampUnknown: true,
		});
	});

	it('includes legacy review-triggered Environment runs in chronology evidence', () => {
		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'shadow-review-history-'));
		const fakeGhPath = resolve(tempDirectory, 'gh');
		try {
			writeFileSync(
				fakeGhPath,
				`#!/bin/sh
case "$*" in
  *"/actions/runs?event=pull_request_target"*)
    printf '%s' '[{"total_count":0,"workflow_runs":[]}]'
    ;;
  *"/actions/runs?event=pull_request_review"*)
    printf '%s' '[{"total_count":1,"workflow_runs":[{"id":9002,"event":"pull_request_review","path":".github/workflows/agent-governance.yaml@refs/heads/main","head_branch":"pr-321","created_at":"2026-12-31T10:03:00.000Z","pull_requests":[{"number":321}]}]}]'
    ;;
  */actions/runs/9002/approvals*)
    printf '%s' '[{"state":"approved","environments":[{"name":"agent-governance-review"}]}]'
    ;;
  *) exit 45 ;;
esac
`,
			);
			chmodSync(fakeGhPath, 0o755);
			const environmentDecisions = fetchEnvironmentDecisionEvidence(
				'miguelriosoliveira/pdf2epub',
				321,
				'2026-12-31T09:00:00.000Z',
				'pr-321',
				fakeGhPath,
			);

			expect(environmentDecisions).toEqual([{ runCreatedAt: '2026-12-31T10:03:00.000Z' }]);
			expect(
				firstHumanDecisionEvidenceFromGitHub(
					[
						{
							state: 'APPROVED',
							submitted_at: '2026-12-31T10:04:00.000Z',
							user: { type: 'User' },
						},
					],
					321,
					environmentDecisions,
				),
			).toEqual({ firstHumanDecisionAt: null, environmentDecisionTimestampUnknown: true });
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
	});

	it('blocks Environment approvals when no earlier PR review proves first-decision chronology', () => {
		const evidence = firstHumanDecisionEvidenceFromGitHub([], 325, [
			{ runCreatedAt: '2026-12-31T10:03:00.000Z' },
		]);

		expect(evidence).toEqual({
			firstHumanDecisionAt: null,
			environmentDecisionTimestampUnknown: true,
		});
	});

	it('blocks Environment decisions even when a deployment event looks correlated', () => {
		expect(
			firstHumanDecisionEvidenceFromGitHub([], 326, [{ runCreatedAt: '2026-12-31T10:03:00.000Z' }]),
		).toEqual({
			firstHumanDecisionAt: null,
			environmentDecisionTimestampUnknown: true,
		});
	});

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

	it('preserves exact filenames and rejects rather than trims boundary whitespace', () => {
		const withInternalWhitespace = reviewRecord(112, {
			changedPaths: ['docs/review guide.md'],
		});
		const withBoundaryWhitespace = {
			...reviewRecord(113),
			changedPaths: [' docs/guide.md'],
		};

		expect(parseShadowReviewRecord(withInternalWhitespace).changedPaths).toEqual([
			'docs/review guide.md',
		]);
		expect(() => parseShadowReviewRecord(withBoundaryWhitespace)).toThrow();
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

	it('blocks a shadow review when the human reports security or secrecy impact', () => {
		const record = reviewRecord(107);
		const impactRecord = {
			...record,
			humanReference: { ...record.humanReference, securityOrSecrecyImpact: true },
		} as unknown as ShadowReviewRecord;

		expect(evaluateShadowReview(impactRecord, currentState(record)).blockers).toContain(
			'human reference reported security or secrecy impact',
		);
	});

	it('requires merged outcomes to be recorded after the GitHub merge timestamp', () => {
		const record = reviewRecord(118);
		const currentRecordState = currentPRStates([record])[0];
		if (currentRecordState === undefined) throw new Error('test PR state is missing');
		const current: ShadowReviewCurrentPRState = {
			...currentRecordState,
			mergedAt: '2026-12-31T10:08:00.000Z',
		};
		const beforeMerge = evaluateShadowReviewAgainstGitHubState(
			record,
			current,
			false,
			POLICY,
			POLICY_SHA,
		);

		expect(beforeMerge).toMatchObject({
			status: 'blocked',
			blockers: ['outcome record predates the GitHub merge timestamp for PR #118'],
		});

		const afterMerge = evaluateShadowReviewAgainstGitHubState(
			record,
			{ ...current, mergedAt: '2026-12-31T10:06:00.000Z' },
			false,
			POLICY,
			POLICY_SHA,
		);
		expect(afterMerge.status).toBe('eligible');
	});

	it('blocks a merged PR whose recorded first human decision follows the GitHub merge time', () => {
		const record = reviewRecord(119, {
			humanReference: humanReference({
				firstDecisionAt: '2026-12-31T10:09:00.000Z',
				reviewedAt: '2026-12-31T10:10:00.000Z',
			}),
			outcome: { status: 'clean', auditRef: null, recordedAt: '2026-12-31T10:11:00.000Z' },
		});
		const current = currentPRStates([record])[0];
		if (current === undefined) throw new Error('test PR state is missing');

		const result = evaluateShadowReviewAgainstGitHubState(
			record,
			{ ...current, mergedAt: '2026-12-31T10:08:00.000Z' },
			false,
			POLICY,
			POLICY_SHA,
		);

		expect(result.status).toBe('blocked');
		expect(result.blockers).toContain(
			'first human decision must precede the GitHub merge timestamp for PR #119',
		);
	});

	it('requires the recorded first human decision to match current GitHub review history', () => {
		const record = reviewRecord(120);
		const current = currentPRStates([record])[0];
		if (current === undefined) throw new Error('test PR state is missing');
		const staleDecisionState = {
			...current,
			firstHumanDecisionAt: '2026-12-31T10:09:00.000Z',
		} as ShadowReviewCurrentPRState;

		const result = evaluateShadowReviewAgainstGitHubState(
			record,
			staleDecisionState,
			false,
			POLICY,
			POLICY_SHA,
		);

		expect(result.status).toBe('blocked');
		expect(result.blockers).toContain(
			'first human decision does not match GitHub review history for PR #120',
		);
	});

	it('blocks when an Environment decision cannot be ordered before PR reviews', () => {
		const record = reviewRecord(124);
		const current = currentPRStates([record])[0];
		if (current === undefined) throw new Error('test PR state is missing');

		const result = evaluateShadowReviewAgainstGitHubState(
			record,
			{ ...current, environmentDecisionTimestampUnknown: true },
			false,
			POLICY,
			POLICY_SHA,
		);

		expect(result.status).toBe('blocked');
		expect(result.blockers).toContain(
			'Environment decision chronology cannot be proven for PR #124',
		);
	});

	it('blocks a closed PR when its live base SHA changed after review', () => {
		const record = reviewRecord(121);
		const current = currentPRStates([record])[0];
		if (current === undefined) throw new Error('test PR state is missing');

		const result = evaluateShadowReviewAgainstGitHubState(
			record,
			{ ...current, baseSha: 'd'.repeat(40) },
			false,
			POLICY,
			POLICY_SHA,
		);

		expect(result.status).toBe('blocked');
		expect(result.blockers).toContain('record is stale for the recorded head, base, or policy');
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

	it('does not count inconclusive verdicts as false positives or false negatives', () => {
		const record = reviewRecord(122, {
			requirementsReview: { ...reviewRecord(122).requirementsReview, result: 'inconclusive' },
			standardsReview: { ...reviewRecord(122).standardsReview, result: 'inconclusive' },
		});

		const result = evaluateShadowReview(record, currentState(record));

		expect(result).toMatchObject({
			status: 'blocked',
			falsePositives: 0,
			falseNegatives: 0,
		});
		expect(result.blockers).toContain('a review verdict is inconclusive');
	});

	it('counts human-confirmed critical omissions even when aggregate critical totals match', () => {
		const record = reviewRecord(114, {
			requirementsReview: {
				...reviewRecord(114).requirementsReview,
				criticalFindings: 1,
			},
			humanReference: humanReference({
				requirementsResult: 'fail',
				requirementsCriticalFindings: 1,
				requirementsCriticalMisses: 1,
				decision: 'request-changes',
			}),
		});

		expect(evaluateShadowReview(record, currentState(record))).toMatchObject({
			status: 'eligible',
			criticalMisses: 1,
		});
	});

	it('rejects critical omission counts greater than human-identified critical findings', () => {
		const record = reviewRecord(115, {
			humanReference: humanReference({ requirementsCriticalMisses: 1 }),
		});

		expect(() => parseShadowReviewRecord(record)).toThrow();
	});

	it('blocks impossible critical miss labels that undercount the findings missed by the agent', () => {
		const record = reviewRecord(116, {
			requirementsReview: {
				...reviewRecord(116).requirementsReview,
				criticalFindings: 0,
			},
			humanReference: humanReference({
				requirementsResult: 'fail',
				requirementsCriticalFindings: 2,
				requirementsCriticalMisses: 0,
				decision: 'request-changes',
			}),
		});

		expect(evaluateShadowReview(record, currentState(record))).toMatchObject({
			status: 'blocked',
			criticalMisses: 0,
		});
		expect(evaluateShadowReview(record, currentState(record)).blockers).toContain(
			'requirements critical miss count is below the minimum implied by findings',
		);
	});

	it('blocks a passing human label when it includes critical findings', () => {
		const record = reviewRecord(117, {
			humanReference: humanReference({ requirementsCriticalFindings: 1 }),
		});

		expect(evaluateShadowReview(record, currentState(record)).blockers).toContain(
			'requirements human result cannot pass with critical findings',
		);
	});

	it('requires twenty distinct prospective PRs and pauses on a pilot defect, rollback, or bypass', () => {
		const nineteen = Array.from({ length: 19 }, (_, index) => reviewRecord(index + 1));
		const ready = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));

		expect(report(nineteen).pilot).toMatchObject({
			status: 'blocked',
			ready: false,
		});
		expect(report(ready).pilot).toMatchObject({
			status: 'ready',
			ready: true,
			maximumPullRequests: 10,
			humanMergeDecisionRequired: true,
		});
		expect(report(ready).shadow.metrics).toMatchObject({
			agentWaitMs: { reported: 20, unavailable: 0, total: 2400, median: 120 },
			toolWaitMs: { reported: 20, unavailable: 0, total: 5000, median: 250 },
			agentExecutionMs: { reported: 20, unavailable: 0, total: 80000, median: 4000 },
			providerCostUsd: { reported: 0, unavailable: 20, total: null, median: null },
			humanInterventions: { reported: 20, total: 0, median: 0 },
		});
		const subCent = ready.map((record, index) =>
			index < 2
				? {
						...record,
						metrics: {
							...record.metrics,
							providerCostUsd: {
								status: 'reported' as const,
								value: index === 0 ? 0.001 : 0.002,
								source: 'provider-billed' as const,
							},
						},
					}
				: record,
		);
		expect(report(subCent).shadow.metrics.providerCostUsd.total).toBeCloseTo(0.003, 8);
		for (const status of ['escaped-defect', 'rollback', 'bypass'] as const) {
			const adverse = [
				...ready,
				pilotRecord(21, {
					outcome: {
						status,
						regressionStatus: 'undetermined',
						auditRef: 'issue-901',
						recordedAt: '2026-12-31T10:16:00.000Z',
						deterministicReview: { status: 'pending' },
					},
				}),
			];
			const result = report(adverse);

			expect(result.pilot.status).toBe('paused');
			expect(result.pilot.ready).toBe(false);
			expect(result.pilot.pauseReasons).toContain(
				`pilot ${status} for PR #21 is awaiting deterministic-layer review`,
			);
		}
	});

	it('records regression classifications separately from escaped defects, rollbacks, and bypasses', () => {
		const adverseOutcome = (
			status: 'escaped-defect' | 'rollback' | 'bypass',
			regressionStatus: 'regression' | 'not-regression' | 'undetermined',
		): Extract<
			ShadowReviewRecord['outcome'],
			{ status: 'escaped-defect' | 'rollback' | 'bypass' }
		> => ({
			status,
			regressionStatus,
			auditRef: 'issue-901',
			recordedAt: '2026-12-31T10:16:00.000Z',
			deterministicReview: { status: 'pending' },
		});
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		shadow[0] = reviewRecord(1, {
			outcome: adverseOutcome('escaped-defect', 'regression'),
		});
		const pilot = [
			pilotRecord(21, { outcome: adverseOutcome('escaped-defect', 'regression') }),
			pilotRecord(22, { outcome: adverseOutcome('escaped-defect', 'not-regression') }),
			pilotRecord(23, { outcome: adverseOutcome('escaped-defect', 'undetermined') }),
			pilotRecord(24, { outcome: adverseOutcome('rollback', 'regression') }),
			pilotRecord(25, { outcome: adverseOutcome('bypass', 'undetermined') }),
		];
		const result = report([...shadow, ...pilot]);

		expect(result.shadow.adverseOutcomes).toEqual({
			escapedDefects: 1,
			regressionClassifications: { regression: 1, notRegression: 0, undetermined: 0 },
			rollbacks: 0,
			bypasses: 0,
		});
		expect(result.pilot.adverseOutcomes).toEqual({
			escapedDefects: 3,
			regressionClassifications: { regression: 2, notRegression: 1, undetermined: 2 },
			rollbacks: 1,
			bypasses: 1,
		});
	});

	it('rejects adverse outcome records without an explicit regression classification', () => {
		const record = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				auditRef: 'issue-901',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			} as ShadowReviewRecord['outcome'],
		});

		expect(() => parseShadowReviewRecord(record)).toThrow();
	});

	it('requires responsible-layer review and an explicit resume decision after a pilot incident', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const incidentAt = '2026-12-31T10:16:00.000Z';
		const incidentOutcome = {
			status: 'escaped-defect' as const,
			regressionStatus: 'undetermined' as const,
			auditRef: 'event-902',
			recordedAt: incidentAt,
			deterministicReview: { status: 'pending' as const },
		};
		const classifiedIncidentOutcome = {
			...incidentOutcome,
			regressionStatus: 'regression' as const,
		};
		const evaluateIncident = (outcome: unknown) => {
			const record = pilotRecord(21, {
				outcome: outcome as ShadowReviewRecord['outcome'],
			});
			const records = [...shadow, record];
			const states = currentPRStates(records).map(state =>
				state.pullRequest === 21
					? { ...state, status: 'merged' as const, mergedAt: incidentAt }
					: state,
			);
			return report(records, STABLE_EVALUATION, STABLE_EVALUATION.caseCatalogSha256, states);
		};
		const paused = evaluateIncident(incidentOutcome);
		const resumed = evaluateIncident({
			...classifiedIncidentOutcome,
			deterministicReview: {
				status: 'completed',
				reviews: [layerReviewEntry('resume', 'pr-903', '2026-12-31T10:20:00.000Z')],
			},
		});
		const unresolved = evaluateIncident({
			...incidentOutcome,
			deterministicReview: {
				status: 'completed',
				reviews: [layerReviewEntry('resume', 'pr-904', '2026-12-31T10:20:00.000Z')],
			},
		});
		const remainsPaused = evaluateIncident({
			...incidentOutcome,
			deterministicReview: {
				status: 'completed',
				reviews: [layerReviewEntry('remain-paused', 'pr-903', '2026-12-31T10:20:00.000Z')],
			},
		});

		expect(paused.pilot.status).toBe('paused');
		expect(paused.pilot.pauseReasons).toContain(
			'pilot escaped-defect for PR #21 is awaiting deterministic-layer review',
		);
		expect(resumed.pilot.status).toBe('active');
		expect(resumed.pilot.pauseReasons).toEqual([]);
		expect(remainsPaused.pilot.status).toBe('paused');
		expect(remainsPaused.pilot.pauseReasons).toContain(
			'pilot escaped-defect for PR #21 remains paused after deterministic-layer review',
		);
		expect(unresolved.pilot.status).toBe('paused');
		expect(unresolved.pilot.pauseReasons).toContain(
			'pilot escaped-defect for PR #21 has an undetermined regression classification',
		);
	});

	it('allows a paused pilot to resume only when its incident review is recorded', () => {
		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'shadow-pilot-resume-'));
		const recordsPath = resolve(tempDirectory, 'records.json');
		const evidencePath = resolve(tempDirectory, 'evaluation.json');
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const incidentAt = '2026-12-31T10:16:00.000Z';
		const remainPausedIncident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'regression',
				auditRef: 'event-902',
				recordedAt: incidentAt,
				deterministicReview: {
					status: 'completed',
					reviews: [layerReviewEntry('remain-paused', 'pr-903', '2026-12-31T10:20:00.000Z')],
				},
			},
		});
		const resumedIncident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'regression',
				auditRef: 'event-902',
				recordedAt: incidentAt,
				deterministicReview: {
					status: 'completed',
					reviews: [
						layerReviewEntry('remain-paused', 'pr-903', '2026-12-31T10:20:00.000Z'),
						layerReviewEntry('resume', 'pr-904', '2026-12-31T10:25:00.000Z'),
					],
				},
			},
		});
		const knownRecords = [...shadow, remainPausedIncident];
		const statesByPullRequest = new Map(
			currentPRStates(knownRecords).map(state =>
				state.pullRequest === 21
					? [state.pullRequest, { ...state, status: 'merged' as const, mergedAt: incidentAt }]
					: [state.pullRequest, state],
			),
		);
		const dependencies = {
			fetchCurrentGitHubPRStates: (
				_repository: string,
				requestedRecords: readonly Pick<ShadowReviewRecord, 'pullRequest'>[],
			) =>
				[...new Set(requestedRecords.map(({ pullRequest }) => pullRequest))].flatMap(
					pullRequest => {
						const state = statesByPullRequest.get(pullRequest);
						return state ? [state] : [];
					},
				),
			evaluationCatalogShaForRef: () => STABLE_EVALUATION.caseCatalogSha256,
		};
		const current = { policy: POLICY, state: { policySha256: POLICY_SHA } };
		const options = {
			repository: 'miguelriosoliveira/pdf2epub',
			head: 'HEAD',
			records: recordsPath,
			evaluationEvidence: evidencePath,
		};
		try {
			writeFileSync(recordsPath, JSON.stringify([...shadow, remainPausedIncident]));
			writeFileSync(evidencePath, JSON.stringify(STABLE_EVALUATION));

			const result = evaluatePilotShadowCheck(options, resumedIncident, current, dependencies);

			expect(result.blockers).toEqual([]);
			expect(result.report?.pilot.status).toBe('active');
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
	});

	it('does not allow a pilot update to erase or reclassify an adverse outcome', () => {
		const incident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			},
		});
		const reclassified = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'regression',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			},
		});
		const regressionIncident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'regression',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			},
		});
		const changedToNotRegression = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'not-regression',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			},
		});
		const erased = pilotRecord(21, {
			outcome: { status: 'clean', auditRef: null, recordedAt: '2026-12-31T10:16:00.000Z' },
		});

		for (const candidate of [erased, reclassified]) {
			expect(upsertPilotRecord([incident], candidate).blockers).toContain(
				'pilot PR #21 cannot replace an adverse outcome, its regression classification, or its audit reference',
			);
		}
		expect(upsertPilotRecord([regressionIncident], changedToNotRegression).blockers).toContain(
			'pilot PR #21 cannot replace an adverse outcome, its regression classification, or its audit reference',
		);
	});

	it('rejects legacy version 1 shadow review records', () => {
		const legacy = { ...reviewRecord(1), version: 1 };
		expect(() => parseShadowReviewRecord(legacy)).toThrow();
	});

	it('keeps completed deterministic-layer review entries append-only and chronological', () => {
		const incident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: {
					status: 'completed',
					reviews: [layerReviewEntry('remain-paused', 'pr-903', '2026-12-31T10:20:00.000Z')],
				},
			},
		});
		const rewrittenReview = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: {
					status: 'completed',
					reviews: [layerReviewEntry('resume', 'pr-904', '2026-12-31T10:25:00.000Z')],
				},
			},
		});
		const reviewBeforeIncident = pilotRecord(22, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-905',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: {
					status: 'completed',
					reviews: [
						{
							...layerReviewEntry('resume', 'pr-906', '2026-12-31T10:15:00.000Z'),
							layer: 'runner',
						},
					],
				},
			},
		});

		expect(upsertPilotRecord([incident], rewrittenReview).blockers).toContain(
			'pilot PR #21 cannot replace its deterministic-layer review history',
		);
		expect(() => parseShadowReviewRecord(reviewBeforeIncident)).toThrow(
			'deterministic-layer reviews must follow the adverse outcome and each other',
		);
	});

	it('keeps an open pilot active and blocks it after the tenth PR', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const openPilotRecord = pilotRecord(21, {
			humanReference: { status: 'pending' },
			outcome: { status: 'pending', auditRef: null },
		});
		const active = report([...shadow, openPilotRecord]);
		const overLimitRecords = [
			...shadow,
			...Array.from({ length: 11 }, (_, index) =>
				pilotRecord(index + 21, {
					humanReference: { status: 'pending' },
					outcome: { status: 'pending', auditRef: null },
				}),
			),
		];
		const overLimit = report(overLimitRecords);

		expect(active.pilot.status).toBe('active');
		expect(overLimit.pilot.status).toBe('blocked');
		expect(overLimit.pilot.blockers).toContain('pilot exceeds its 10-PR limit');
	});

	it('requires a pilot PR to be a distinct future PR admitted after completed shadow and stable eval evidence', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const shadowWithLateOutcome = shadow.map((record, index) =>
			index === 0
				? {
						...record,
						outcome: {
							status: 'clean' as const,
							auditRef: null,
							recordedAt: '2026-12-31T10:12:00.000Z',
						},
					}
				: record,
		);
		const overlapsShadow = report([...shadow, pilotRecord(1)]);
		const admittedTooEarly = report([
			...shadowWithLateOutcome,
			pilotRecord(21, { admittedAt: '2026-12-31T10:11:00.000Z' }),
		]);
		const createdBeforeAdmission = report([
			...shadow,
			pilotRecord(22, { createdAt: '2026-12-31T10:09:59.000Z' }),
		]);
		const createdAtAdmission = report([
			...shadow,
			pilotRecord(23, {
				createdAt: '2026-12-31T10:11:00.000Z',
				admittedAt: '2026-12-31T10:11:00.000Z',
			}),
		]);

		expect(overlapsShadow.pilot.status).toBe('blocked');
		expect(overlapsShadow.pilot.blockers.join(' ')).toContain(
			'cannot be reused from the shadow sample',
		);
		expect(admittedTooEarly.pilot.status).toBe('blocked');
		expect(admittedTooEarly.pilot.blockers.join(' ')).toContain(
			'admitted before all shadow and evaluation evidence was completed',
		);
		expect(createdBeforeAdmission.pilot.status).toBe('blocked');
		expect(createdAtAdmission.pilot.blockers).toContain(
			'PR #23: pilot PR must be created after pilot admission',
		);
	});

	it('blocks pilot admissions during an incident pause but preserves pre-incident and resumed admissions', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const incident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'regression',
				auditRef: 'event-903',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: {
					status: 'completed',
					reviews: [layerReviewEntry('resume', 'pr-904', '2026-12-31T10:20:00.000Z')],
				},
			},
		});
		const admittedAt = (pullRequest: number, timestamp: string) => {
			const admission = Date.parse(timestamp);
			return pilotRecord(pullRequest, {
				createdAt: new Date(admission + 1_000).toISOString(),
				admittedAt: timestamp,
				requirementsReview: {
					...reviewRecord(pullRequest).requirementsReview,
					reviewedAt: new Date(admission + 2_000).toISOString(),
				},
				standardsReview: {
					...reviewRecord(pullRequest).standardsReview,
					reviewedAt: new Date(admission + 3_000).toISOString(),
				},
				humanReference: humanReference({
					firstDecisionAt: new Date(admission + 4_000).toISOString(),
					reviewedAt: new Date(admission + 5_000).toISOString(),
				}),
				outcome: { status: 'pending', auditRef: null },
			});
		};

		const result = report([
			...shadow,
			incident,
			admittedAt(22, '2026-12-31T10:15:00.000Z'),
			admittedAt(23, '2026-12-31T10:18:00.000Z'),
			admittedAt(24, '2026-12-31T10:21:00.000Z'),
		]);

		expect(result.pilot.blockers).not.toContain(
			'pilot PR #22 was admitted while the shadow-review pilot was paused',
		);
		expect(result.pilot.blockers).toContain(
			'pilot PR #23 was admitted while the shadow-review pilot was paused',
		);
		expect(result.pilot.blockers).not.toContain(
			'pilot PR #24 was admitted while the shadow-review pilot was paused',
		);
	});

	it('keeps the pause interval open after resume when regression status is undetermined', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const incident = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-903',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: {
					status: 'completed',
					reviews: [layerReviewEntry('resume', 'pr-904', '2026-12-31T10:20:00.000Z')],
				},
			},
		});
		const admission = Date.parse('2026-12-31T10:21:00.000Z');
		const postResumeAdmission = pilotRecord(24, {
			createdAt: new Date(admission + 1_000).toISOString(),
			admittedAt: '2026-12-31T10:21:00.000Z',
			requirementsReview: {
				...reviewRecord(24).requirementsReview,
				reviewedAt: new Date(admission + 2_000).toISOString(),
			},
			standardsReview: {
				...reviewRecord(24).standardsReview,
				reviewedAt: new Date(admission + 3_000).toISOString(),
			},
			humanReference: humanReference({
				firstDecisionAt: new Date(admission + 4_000).toISOString(),
				reviewedAt: new Date(admission + 5_000).toISOString(),
			}),
			outcome: { status: 'pending', auditRef: null },
		});

		const result = report([...shadow, incident, postResumeAdmission]);

		expect(result.pilot.status).toBe('paused');
		expect(result.pilot.blockers).toContain(
			'pilot PR #24 was admitted while the shadow-review pilot was paused',
		);
	});

	it('blocks when a live GitHub state is missing or duplicated', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const states = currentPRStates(shadow);
		const missing = report(
			shadow,
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			states.slice(1),
		);
		const first = states[0];
		if (!first) throw new Error('test fixture is missing the first pull request');
		const duplicate = report(shadow, STABLE_EVALUATION, STABLE_EVALUATION.caseCatalogSha256, [
			...states,
			first,
		]);

		expect(missing.shadow.completedPullRequests).toBe(19);
		expect(duplicate.shadow.completedPullRequests).toBe(19);
	});

	it('uses live GitHub state for open PRs and validates closed outcome consistency', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const openPendingRecord = reviewRecord(1, { outcome: { status: 'pending', auditRef: null } });
		const [first, ...rest] = currentPRStates(shadow);
		if (!first) throw new Error('test fixture is missing the first pull request');
		const openUnchangedState = { ...first, status: 'open' as const, mergedAt: null };
		const openChangedHeadState = { ...openUnchangedState, headSha: 'd'.repeat(40) };
		const openUnchangedEvaluation = evaluateShadowReviewAgainstGitHubState(
			openPendingRecord,
			openUnchangedState,
			false,
			POLICY,
			POLICY_SHA,
		);
		const openChangedHeadEvaluation = evaluateShadowReviewAgainstGitHubState(
			openPendingRecord,
			openChangedHeadState,
			false,
			POLICY,
			POLICY_SHA,
		);
		const changedHead = report(
			[openPendingRecord, ...shadow.slice(1)],
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			[openChangedHeadState, ...rest],
		);
		const wrongMergeState = report(
			shadow,
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			currentPRStates(shadow).map(state =>
				state.pullRequest === 1 ? { ...state, status: 'closed' } : state,
			),
		);
		const changedMergedHead = report(
			shadow,
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			currentPRStates(shadow).map(state =>
				state.pullRequest === 1 ? { ...state, headSha: 'd'.repeat(40) } : state,
			),
		);
		const escapedDefect = pilotRecord(21, {
			outcome: {
				status: 'escaped-defect',
				regressionStatus: 'undetermined',
				auditRef: 'event-902',
				recordedAt: '2026-12-31T10:16:00.000Z',
				deterministicReview: { status: 'pending' },
			},
		});
		const wrongAdverseState = report(
			[...shadow, escapedDefect],
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			[...currentPRStates(shadow), ...currentPRStates([escapedDefect])],
		);

		expect(openUnchangedEvaluation.blockers).not.toContain(
			'record is stale for the recorded head, base, or policy',
		);
		expect(openChangedHeadEvaluation.blockers).toContain(
			'record is stale for the recorded head, base, or policy',
		);
		expect(changedHead.shadow.completedPullRequests).toBe(19);
		expect(changedHead.shadow.blockers).toContain(
			'every shadow PR must have current, conclusive, human-labeled evidence',
		);
		expect(wrongMergeState.shadow.completedPullRequests).toBe(19);
		expect(changedMergedHead.shadow.completedPullRequests).toBe(19);
		expect(changedMergedHead.shadow.blockers).toContain(
			'every shadow PR must have current, conclusive, human-labeled evidence',
		);
		expect(wrongAdverseState.pilot.blockers).toContain(
			'PR #21: escaped-defect outcome requires a merged PR #21',
		);
	});

	it('revalidates an existing pilot PR by replacing its ledger record without spending another slot', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const existing = Array.from({ length: 10 }, (_, index) =>
			pilotRecord(index + 21, {
				humanReference: { status: 'pending' },
				outcome: { status: 'pending', auditRef: null },
			}),
		);
		const original = pilotRecord(21, {
			requirementsReview: { ...pilotRecord(21).requirementsReview, headSha: 'd'.repeat(40) },
		});
		const update = upsertPilotRecord([...shadow, original, ...existing.slice(1)], pilotRecord(21));
		const revalidated = update.records;
		const overLimit = upsertPilotRecord([...shadow, ...existing], pilotRecord(31));
		const revalidatedReport = report(revalidated);

		expect(update.isRevalidation).toBe(true);
		expect(update.blockers).toEqual([]);
		expect(update.records.filter(record => record.phase === 'pilot')).toHaveLength(10);
		expect(revalidatedReport.pilot.status).toBe('active');
		expect(overLimit.isRevalidation).toBe(false);
		expect(overLimit.records.filter(record => record.phase === 'pilot')).toHaveLength(11);
	});

	it('rejects changing a pilot PR admission time during revalidation', () => {
		const original = pilotRecord(21, { admittedAt: '2026-12-31T10:18:00.000Z' });

		for (const admittedAt of ['2026-12-31T10:15:00.000Z', '2026-12-31T10:20:00.000Z']) {
			const update = upsertPilotRecord([original], pilotRecord(21, { admittedAt }));

			expect(update.blockers).toContain('pilot PR #21 cannot change its admission time');
			expect(update.records[0]?.admittedAt).toBe(original.admittedAt);
		}
	});

	it('reports pilot false negatives and blocks completion for a critical omission', () => {
		const shadow = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const noncriticalMiss = pilotRecord(21, {
			humanReference: humanReference({
				requirementsResult: 'fail',
				decision: 'request-changes',
				firstDecisionAt: '2026-12-31T10:14:00.000Z',
				reviewedAt: '2026-12-31T10:15:00.000Z',
			}),
			outcome: {
				status: 'not-merged',
				auditRef: null,
				recordedAt: '2026-12-31T10:16:00.000Z',
			},
		});
		const criticalMiss = pilotRecord(22, {
			requirementsReview: {
				...pilotRecord(22).requirementsReview,
				result: 'pass',
			},
			humanReference: humanReference({
				requirementsResult: 'fail',
				requirementsCriticalFindings: 1,
				requirementsCriticalMisses: 1,
				decision: 'request-changes',
				firstDecisionAt: '2026-12-31T10:14:00.000Z',
				reviewedAt: '2026-12-31T10:15:00.000Z',
			}),
			outcome: {
				status: 'not-merged',
				auditRef: null,
				recordedAt: '2026-12-31T10:16:00.000Z',
			},
		});
		const noncriticalOnly = report([
			...shadow,
			noncriticalMiss,
			...Array.from({ length: 9 }, (_, index) => pilotRecord(index + 22)),
		]);
		const withCriticalMiss = report([
			...shadow,
			noncriticalMiss,
			criticalMiss,
			...Array.from({ length: 8 }, (_, index) => pilotRecord(index + 23)),
		]);
		expect(noncriticalOnly.pilot).toMatchObject({
			status: 'complete',
			falseNegatives: 1,
			criticalMisses: 0,
		});
		expect(withCriticalMiss.pilot).toMatchObject({
			status: 'blocked',
			falseNegatives: 2,
			criticalMisses: 1,
		});
		expect(withCriticalMiss.pilot.blockers).toContain(
			'pilot PR #22: critical findings were missed by the agent',
		);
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
				requirementsCriticalMisses: 1,
			}),
		});
		const records = [
			criticalMiss,
			...Array.from({ length: 19 }, (_, index) => reviewRecord(index + 1)),
			reviewRecord(1),
		];
		const report = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			STABLE_EVALUATION,
			STABLE_EVALUATION.caseCatalogSha256,
			currentPRStates(records),
		);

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
		const missing = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			undefined,
			STABLE_EVALUATION.caseCatalogSha256,
			currentPRStates(records),
		);
		const unstable = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			{
				...STABLE_EVALUATION,
				assessment: 'inconclusive',
			},
			STABLE_EVALUATION.caseCatalogSha256,
			currentPRStates(records),
		);
		const staleCatalog = buildShadowPilotReport(
			POLICY,
			POLICY_SHA,
			records,
			STABLE_EVALUATION,
			'5'.repeat(64),
			currentPRStates(records),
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
			currentPRStates(records),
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

	it('fetches current PR metadata and paginated file paths with an absolute gh path', () => {
		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'shadow-review-cli-'));
		const fakeBinDirectory = resolve(tempDirectory, 'bin');
		const fakeGhPath = resolve(fakeBinDirectory, 'gh');
		const repositoryRoot = process.cwd();
		const scriptPath = resolve(repositoryRoot, 'scripts/agent-governance.ts');
		try {
			mkdirSync(fakeBinDirectory, { recursive: true });
			writeFileSync(
				fakeGhPath,
				`#!/bin/sh\ncase "$*" in\n  *"/actions/runs?event=pull_request_target"*)\n    [ "$2" = "--paginate" ] && [ "$3" = "--slurp" ] || exit 48\n    case "$4" in\n      *"created=%3E%3D2026-12-31T09%3A00%3A00.000Z"*) ;;\n      *) exit 50 ;;\n    esac\n    printf '%s' '[{"total_count":2,"workflow_runs":[{"id":9001,"event":"pull_request_target","path":".github/workflows/agent-governance.yaml@refs/heads/main","head_branch":"pr-321","created_at":"2026-12-31T10:03:00.000Z","pull_requests":[{"number":321}]},{"id":9003,"event":"pull_request_target","path":".github/workflows/agent-governance.yaml@refs/heads/main","head_branch":"pr-321","created_at":"2026-12-31T10:04:30.000Z","pull_requests":[{"number":321}]}]}]'\n    ;;\n\n  *"/actions/runs?event=pull_request_review"*)
    [ "$2" = "--paginate" ] && [ "$3" = "--slurp" ] || exit 49
    case "$4" in
      *"created=%3E%3D2026-12-31T09%3A00%3A00.000Z"*) ;;
      *) exit 50 ;;
    esac
    printf '%s' '[{"total_count":0,"workflow_runs":[]}]'
    ;;
  *"--slurp"*"--jq"*|*"--jq"*"--slurp"*|*"--slurp"*"--template"*|*"--template"*"--slurp"*)\n    printf '%s\\n' 'the --slurp option is not supported with --jq or --template' >&2\n    exit 42\n    ;;\n  */actions/runs/9001/approvals*)\n    printf '%s' '[{"state":"pending","environments":[{"name":"agent-governance-review"}]}]'\n    ;;\n  */actions/runs/9003/approvals*)\n    printf '%s' '[{"state":"approved","environments":[{"name":"agent-governance-review"}]}]'\n    ;;\n  */reviews?per_page=100*)\n    [ "$2" = "--paginate" ] && [ "$3" = "--slurp" ] || exit 46\n    case "$4" in\n      *"/pulls/321/reviews?per_page=100") printf '%s\\n' '[[{"state":"COMMENTED","submitted_at":"2026-12-31T10:03:00.000Z","user":null},{"state":"DISMISSED","submitted_at":"2026-12-31T10:04:00.000Z","user":{"type":"User"}},{"state":"APPROVED","submitted_at":"2026-12-31T10:05:00.000Z","user":{"type":"User"}},{"state":"CHANGES_REQUESTED","submitted_at":"2026-12-31T10:06:00.000Z","user":{"type":"Bot"}}]]' ;;\n      *) exit 47 ;;\n    esac\n    ;;\n  */files?per_page=100*)\n    [ "$2" = "--paginate" ] && [ "$3" = "--slurp" ] || exit 43\n    case "$4" in\n      *"/pulls/321/files?per_page=100") printf '%s\\n' '[[{"filename":"docs/guide.md","previous_filename":null}],[{"filename":"docs/new-name.md","previous_filename":"docs/old-name.md"}]]' ;;\n      *"/pulls/322/files?per_page=100") printf '%s\\n' '[[{"filename":"docs/guide.md","previous_filename":null}]]' ;;\n      *) exit 44 ;;\n    esac\n    ;;\n  *"/pulls/321")\n    [ "$2" = "--jq" ] || exit 44\n    printf '%s\\n' '{"state":"closed","merged_at":"2026-12-31T10:08:00.000Z","created_at":"2026-12-31T09:00:00.000Z","head":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","ref":"pr-321"},"base":{"sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"changed_files":2}'\n    ;;\n  *"/pulls/322")\n    [ "$2" = "--jq" ] || exit 44\n    printf '%s\\n' '{"state":"closed","merged_at":"2026-12-31T10:08:00.000Z","created_at":"2026-12-31T09:00:00.000Z","head":{"sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},"base":{"sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},"changed_files":2}'\n    ;;\n  *) exit 45 ;;\nesac\n`,
			);
			chmodSync(fakeGhPath, 0o755);
			const previousGhPath = process.env.AGENT_GOVERNANCE_GH_PATH;
			const previousGitPath = process.env.AGENT_GOVERNANCE_GIT_PATH;
			process.env.AGENT_GOVERNANCE_GH_PATH = fakeGhPath;
			process.env.AGENT_GOVERNANCE_GIT_PATH = fakeGhPath;
			try {
				expect(resolveGitHubCLIPath()).toBe(fakeGhPath);
				expect(resolveGitCLIPath()).toBe(fakeGhPath);
			} finally {
				if (previousGhPath === undefined) delete process.env.AGENT_GOVERNANCE_GH_PATH;
				else process.env.AGENT_GOVERNANCE_GH_PATH = previousGhPath;
				if (previousGitPath === undefined) delete process.env.AGENT_GOVERNANCE_GIT_PATH;
				else process.env.AGENT_GOVERNANCE_GIT_PATH = previousGitPath;
			}
			const configuredGhPath = process.env.AGENT_GOVERNANCE_GH_PATH;
			delete process.env.AGENT_GOVERNANCE_GH_PATH;
			try {
				expect(resolveGitHubCLIPath([resolve(tempDirectory, 'missing-gh'), fakeGhPath])).toBe(
					fakeGhPath,
				);
				expect(() => resolveGitHubCLIPath([])).toThrow(
					'GitHub CLI was not found in a supported absolute location',
				);
				expect(() => resolveGitHubCLIPath(['gh'])).toThrow(
					'GitHub CLI was not found in a supported absolute location',
				);
			} finally {
				if (configuredGhPath === undefined) delete process.env.AGENT_GOVERNANCE_GH_PATH;
				else process.env.AGENT_GOVERNANCE_GH_PATH = configuredGhPath;
			}
			expect(() => resolveGitHubCLIPath([], 'gh')).toThrow(
				'AGENT_GOVERNANCE_GH_PATH must be an absolute path',
			);
			expect(() => resolveGitCLIPath([], 'git')).toThrow(
				'AGENT_GOVERNANCE_GIT_PATH must be an absolute path',
			);
			expect(
				fetchCurrentGitHubPRStates(
					'miguelriosoliveira/pdf2epub',
					[{ pullRequest: 321 }],
					fakeGhPath,
				),
			).toEqual([
				{
					pullRequest: 321,
					status: 'merged',
					createdAt: '2026-12-31T09:00:00.000Z',
					mergedAt: '2026-12-31T10:08:00.000Z',
					firstHumanDecisionAt: '2026-12-31T10:04:00.000Z',
					environmentDecisionTimestampUnknown: false,
					headSha: HEAD_SHA,
					baseSha: BASE_SHA,
					changedPaths: ['docs/guide.md', 'docs/new-name.md', 'docs/old-name.md'],
				},
			]);
			expect(() =>
				fetchCurrentGitHubPRStates(
					'miguelriosoliveira/pdf2epub',
					[{ pullRequest: 322 }],
					fakeGhPath,
				),
			).toThrow('GitHub returned 1 of 2 changed files for PR #322');
			expect(() =>
				fetchCurrentGitHubPRStates('miguelriosoliveira/pdf2epub', [{ pullRequest: 321 }], 'gh'),
			).toThrow('GitHub CLI path must be absolute');
			const result = spawnSync(process.execPath, [scriptPath, '--help'], {
				cwd: repositoryRoot,
				encoding: 'utf8',
			});
			expect(result.status).toBe(0);
			expect(result.stdout).toContain('shadow-report');
			const symlinkedScriptPath = resolve(tempDirectory, 'agent-governance-link.ts');
			symlinkSync(scriptPath, symlinkedScriptPath);
			const symlinkResult = spawnSync(process.execPath, [symlinkedScriptPath, '--help'], {
				cwd: tempDirectory,
				encoding: 'utf8',
			});
			expect(symlinkResult.status).toBe(0);
			expect(symlinkResult.stdout).toContain('shadow-report');
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
	});

	it('runs the command entrypoint from a symlinked repository path', () => {
		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'shadow-review-symlink-'));
		const repositoryRoot = process.cwd();
		const symlinkedRepository = resolve(tempDirectory, 'workspace-link');
		try {
			symlinkSync(repositoryRoot, symlinkedRepository, 'dir');
			const scriptPath = resolve(symlinkedRepository, 'scripts/agent-governance.ts');
			const result = spawnSync(process.execPath, [scriptPath, '--help'], {
				cwd: tempDirectory,
				encoding: 'utf8',
			});
			expect(result.status).toBe(0);
			expect(result.stdout).toContain('shadow-report');
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
	});

	it('checks a pilot update against a valid shadow ledger and blocks missing or malformed ledgers', () => {
		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'shadow-pilot-check-'));
		const recordsPath = resolve(tempDirectory, 'records.json');
		const evidencePath = resolve(tempDirectory, 'evaluation.json');
		const shadowRecords = Array.from({ length: 20 }, (_, index) => reviewRecord(index + 1));
		const candidate = pilotRecord(321);
		const knownRecords = [...shadowRecords, candidate];
		const statesByPullRequest = new Map(
			currentPRStates(knownRecords).map(state => [state.pullRequest, state]),
		);
		const dependencies = {
			fetchCurrentGitHubPRStates: (
				_repository: string,
				requestedRecords: readonly Pick<ShadowReviewRecord, 'pullRequest'>[],
			) =>
				[...new Set(requestedRecords.map(({ pullRequest }) => pullRequest))].flatMap(
					pullRequest => {
						const state = statesByPullRequest.get(pullRequest);
						return state ? [state] : [];
					},
				),
			evaluationCatalogShaForRef: () => STABLE_EVALUATION.caseCatalogSha256,
		};
		const current = { policy: POLICY, state: { policySha256: POLICY_SHA } };
		const options = {
			repository: 'miguelriosoliveira/pdf2epub',
			head: 'HEAD',
			records: recordsPath,
			evaluationEvidence: evidencePath,
		};
		try {
			writeFileSync(recordsPath, JSON.stringify(shadowRecords));
			writeFileSync(evidencePath, JSON.stringify(STABLE_EVALUATION));
			expect(report(shadowRecords).shadow.blockers).toEqual([]);
			const result = evaluatePilotShadowCheck(options, candidate, current, dependencies);
			expect(result.blockers).toEqual([]);
			expect(result.report?.pilot.status).toBe('active');
			expect(
				evaluatePilotShadowCheck(
					{ repository: options.repository, head: options.head },
					candidate,
					current,
					dependencies,
				).blockers,
			).toEqual(['pilot checks require the current record ledger']);
			expect(
				evaluatePilotShadowCheck(options, reviewRecord(500), current, dependencies).blockers,
			).toEqual([]);
			writeFileSync(recordsPath, JSON.stringify({ invalid: true }));
			expect(() => evaluatePilotShadowCheck(options, candidate, current, dependencies)).toThrow(
				'Shadow review records file must contain a JSON array',
			);
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
	});
});
