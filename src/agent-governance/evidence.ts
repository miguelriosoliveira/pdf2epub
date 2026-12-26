import { z } from 'zod';
import { AgentRiskSchema } from './policy.ts';

const GitShaSchema = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const PolicyShaSchema = z.string().regex(/^[a-f0-9]{64}$/u);

const VerificationStateSchema = z.strictObject({
	headSha: GitShaSchema,
	baseSha: GitShaSchema,
	policyVersion: z.number().int().positive(),
	policySha256: PolicyShaSchema,
	risk: AgentRiskSchema,
});

export const CANONICAL_PROJECT_CHECKS = [
	'pnpm lint:check',
	'pnpm typecheck',
	'pnpm test:cov',
] as const;

export const VerificationEvidenceSchema = z
	.strictObject({
		version: z.literal(1),
		headSha: GitShaSchema,
		baseSha: GitShaSchema,
		policyVersion: z.number().int().positive(),
		policySha256: PolicyShaSchema,
		risk: AgentRiskSchema,
		checks: z
			.array(
				z.strictObject({
					name: z.string().trim().min(1),
					status: z.enum(['passed', 'failed', 'skipped', 'not-run']),
				}),
			)
			.min(1),
		findings: z.array(
			z.strictObject({
				source: z.string().trim().min(1),
				severity: z.enum(['info', 'minor', 'major', 'critical']),
				message: z.string().trim().min(1),
				resolved: z.boolean(),
			}),
		),
		decision: z.enum(['eligible-for-shadow', 'human-review', 'blocked']),
	})
	.superRefine((evidence, context) => {
		if (evidence.decision !== 'eligible-for-shadow') return;
		const missingCanonicalChecks = CANONICAL_PROJECT_CHECKS.filter(
			name =>
				evidence.checks.filter(check => check.name === name && check.status === 'passed').length !==
				1,
		);
		const invalid =
			evidence.risk === 'high' ||
			evidence.checks.some(check => check.status !== 'passed') ||
			evidence.findings.some(finding => !finding.resolved) ||
			missingCanonicalChecks.length > 0;
		if (invalid) {
			context.addIssue({
				code: 'custom',
				message: `eligible-for-shadow requires low or medium risk, resolved findings, and exactly one passed canonical check for ${CANONICAL_PROJECT_CHECKS.join(', ')}`,
			});
		}
	});

export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;
export type VerificationState = z.infer<typeof VerificationStateSchema>;

export type EvidenceFreshness = {
	current: boolean;
	reasons: string[];
};

export function parseVerificationEvidence(value: unknown): VerificationEvidence {
	return VerificationEvidenceSchema.parse(value);
}

export function verifyEvidenceCurrent(
	inputEvidence: VerificationEvidence,
	inputState: VerificationState,
): EvidenceFreshness {
	const evidence = parseVerificationEvidence(inputEvidence);
	const state = VerificationStateSchema.parse(inputState);
	const reasons: string[] = [];

	if (evidence.headSha !== state.headSha) {
		reasons.push(`head SHA changed from ${evidence.headSha} to ${state.headSha}`);
	}
	if (evidence.baseSha !== state.baseSha) {
		reasons.push(`base SHA changed from ${evidence.baseSha} to ${state.baseSha}`);
	}
	if (
		evidence.policyVersion !== state.policyVersion ||
		evidence.policySha256 !== state.policySha256
	) {
		reasons.push('policy version or content changed since verification');
	}
	if (evidence.risk !== state.risk) {
		reasons.push(
			`evidence risk ${evidence.risk} does not match the recomputed ${state.risk} risk for the changed paths`,
		);
	}

	return { current: reasons.length === 0, reasons };
}
