import { describe, expect, it } from 'vitest';
import {
	parseDeliveryEvidence,
	parseVerificationEvidence,
	type VerificationEvidence,
	type VerificationState,
	verifyEvidenceCurrent,
} from '../../src/agent-governance/evidence.ts';

const EVIDENCE: VerificationEvidence = {
	version: 1,
	headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
	baseSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
	policyVersion: 1,
	policySha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
	risk: 'low',
	checks: [
		{ name: 'pnpm lint:check', status: 'passed' },
		{ name: 'pnpm typecheck', status: 'passed' },
		{ name: 'pnpm test:cov', status: 'passed' },
	],
	findings: [],
	decision: 'eligible-for-shadow',
};

const CURRENT: VerificationState = {
	headSha: EVIDENCE.headSha,
	baseSha: EVIDENCE.baseSha,
	policyVersion: EVIDENCE.policyVersion,
	policySha256: EVIDENCE.policySha256,
	risk: EVIDENCE.risk,
	workingTreeStatus: 'clean',
	checkedOutHeadSha: EVIDENCE.headSha,
};

const DELIVERY_EVIDENCE = {
	version: 2,
	workingTreeStatus: 'clean',
	task: {
		kind: 'feature',
		reference: '#57',
		title: 'Standardize the agent implementation workflow',
	},
	headSha: EVIDENCE.headSha,
	baseSha: EVIDENCE.baseSha,
	policyVersion: EVIDENCE.policyVersion,
	policySha256: EVIDENCE.policySha256,
	risk: 'low',
	checks: EVIDENCE.checks,
	findings: [],
	productVerification: {
		status: 'not-applicable',
		reason: 'The workflow changes do not alter product commands or artifacts.',
	},
	unresolvedRisks: [],
	decision: 'eligible-for-shadow',
	outcome: {
		status: 'completed',
		summary: 'Shared workflow and delivery-evidence contract are ready.',
	},
} as const;

describe('agent verification evidence', () => {
	it('accepts evidence bound to the current head, base and policy hash', () => {
		expect(verifyEvidenceCurrent(EVIDENCE, CURRENT)).toEqual({
			current: true,
			reasons: [],
		});
	});

	it.each([
		['head', { ...CURRENT, headSha: 'dddddddddddddddddddddddddddddddddddddddd' }],
		['base', { ...CURRENT, baseSha: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' }],
		[
			'policy hash',
			{
				...CURRENT,
				policySha256: 'ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
			},
		],
		['policy version', { ...CURRENT, policyVersion: 2 }],
	])('rejects stale %s evidence', (_label, state) => {
		const result = verifyEvidenceCurrent(EVIDENCE, state);

		expect(result.current).toBe(false);
		expect(result.reasons).not.toHaveLength(0);
	});

	it('rejects version 2 delivery evidence after the working tree changes', () => {
		const result = verifyEvidenceCurrent(parseDeliveryEvidence(DELIVERY_EVIDENCE), {
			...CURRENT,
			workingTreeStatus: 'dirty',
		});

		expect(result).toEqual({
			current: false,
			reasons: ['working tree changed since delivery verification'],
		});
	});

	it('rejects version 2 delivery evidence when another head is checked out', () => {
		const result = verifyEvidenceCurrent(parseDeliveryEvidence(DELIVERY_EVIDENCE), {
			...CURRENT,
			checkedOutHeadSha: 'ffffffffffffffffffffffffffffffffffffffff',
		});

		expect(result).toEqual({
			current: false,
			reasons: [
				`checked-out HEAD ffffffffffffffffffffffffffffffffffffffff does not match selected head ${CURRENT.headSha}`,
			],
		});
	});

	it('requires explicit failed checks and unresolved critical findings to block eligibility', () => {
		expect(() =>
			parseVerificationEvidence({
				...EVIDENCE,
				checks: [...EVIDENCE.checks, { name: 'additional-review', status: 'failed' }],
			}),
		).toThrow(/eligible-for-shadow/u);

		expect(() =>
			parseVerificationEvidence({
				...EVIDENCE,
				findings: [
					{
						source: 'review',
						severity: 'critical',
						message: 'Unresolved publication bypass',
						resolved: false,
					},
				],
			}),
		).toThrow(/eligible-for-shadow/u);
	});

	it('requires every canonical project check for shadow eligibility', () => {
		expect(() =>
			parseVerificationEvidence({
				...EVIDENCE,
				checks: [{ name: 'pnpm lint:check', status: 'passed' }],
			}),
		).toThrow(/canonical check/u);
	});

	it('rejects an eligibility decision whose risk differs from the actual diff', () => {
		const result = verifyEvidenceCurrent(EVIDENCE, { ...CURRENT, risk: 'high' });

		expect(result).toEqual({
			current: false,
			reasons: ['evidence risk low does not match the recomputed high risk for the changed paths'],
		});
	});

	it('accepts the version 2 delivery evidence format', () => {
		const evidence = parseDeliveryEvidence(DELIVERY_EVIDENCE);

		expect(evidence).toEqual(DELIVERY_EVIDENCE);
		expect(parseVerificationEvidence(DELIVERY_EVIDENCE)).toEqual(evidence);
		expect(verifyEvidenceCurrent(evidence, CURRENT)).toEqual({
			current: true,
			reasons: [],
		});
	});

	it.each(['feature', 'bug', 'issue-refinement', 'documentation'] as const)(
		'records representative %s delivery evidence',
		kind => {
			const productVerification =
				kind === 'feature' || kind === 'bug'
					? {
							status: 'passed' as const,
							command: 'pnpm verify:pdf2epub',
							evidence: '.cache/verify-pdf2epub/latest/evidence.json',
							summary: 'The observable product flow passed.',
						}
					: {
							status: 'not-applicable' as const,
							reason: 'The change does not alter product behavior.',
						};

			expect(
				parseDeliveryEvidence({
					...DELIVERY_EVIDENCE,
					task: { ...DELIVERY_EVIDENCE.task, kind },
					productVerification,
				}),
			).toMatchObject({ task: { kind }, productVerification });
		},
	);

	it('requires completed evidence to have passed applicable checks and product verification', () => {
		expect(() =>
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				checks: [...DELIVERY_EVIDENCE.checks, { name: 'targeted-tests', status: 'failed' }],
			}),
		).toThrow(/completed delivery/u);

		expect(() =>
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				productVerification: {
					status: 'not-run',
					reason: 'Waiting for a product verification opportunity.',
				},
			}),
		).toThrow(/completed delivery/u);
	});

	it('requires canonical checks for completed human-review delivery', () => {
		expect(() =>
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				risk: 'high',
				decision: 'human-review',
				checks: [{ name: 'targeted-tests', status: 'passed' }],
			}),
		).toThrow(/completed delivery.*canonical check/u);
	});

	it('rejects shadow eligibility for failed or unresolved delivery', () => {
		expect(() =>
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				productVerification: {
					status: 'failed',
					command: 'pnpm verify:pdf2epub',
					evidence: '.cache/verify-pdf2epub/latest/evidence.json',
					summary: 'The product flow failed.',
				},
				outcome: {
					status: 'blocked',
					summary: 'The product verification failed.',
				},
				unresolvedRisks: [
					{
						severity: 'high',
						message: 'The product flow is broken.',
						nextAction: 'Fix the flow and rerun verification.',
					},
				],
			}),
		).toThrow(/eligible-for-shadow.*completed delivery/u);
	});

	it('rejects shadow eligibility when only an unresolved risk remains', () => {
		expect(() =>
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				unresolvedRisks: [
					{
						severity: 'medium',
						message: 'A manual compatibility check remains.',
						nextAction: 'Complete the compatibility check.',
					},
				],
			}),
		).toThrow(/eligible-for-shadow.*completed delivery/u);
	});

	it('allows blocked delivery to preserve failed checks and unresolved risks', () => {
		expect(
			parseDeliveryEvidence({
				...DELIVERY_EVIDENCE,
				decision: 'blocked',
				checks: [{ name: 'pnpm test:cov', status: 'failed' }],
				productVerification: {
					status: 'failed',
					command: 'pnpm verify:pdf2epub',
					evidence: '.cache/verify-pdf2epub/latest/evidence.json',
					summary: 'Build failed package integrity inspection.',
				},
				unresolvedRisks: [
					{
						severity: 'high',
						message: 'Packaged EPUB cannot be published.',
						nextAction: 'Fix package generation and rerun the verifier.',
					},
				],
				outcome: {
					status: 'blocked',
					summary: 'The package fix remains incomplete.',
				},
			}),
		).toMatchObject({ outcome: { status: 'blocked' } });
	});
});
