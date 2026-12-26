import { describe, expect, it } from 'vitest';
import {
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
};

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
});
