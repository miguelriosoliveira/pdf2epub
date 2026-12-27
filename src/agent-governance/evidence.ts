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
	workingTreeStatus: z.enum(['clean', 'dirty']).optional(),
	checkedOutHeadSha: GitShaSchema.optional(),
});

export const CANONICAL_PROJECT_CHECKS = [
	'pnpm lint:check',
	'pnpm typecheck',
	'pnpm test:cov',
] as const;

const EvidenceCheckSchema = z.strictObject({
	name: z.string().trim().min(1),
	status: z.enum(['passed', 'failed', 'skipped', 'not-run']),
});

const EvidenceFindingSchema = z.strictObject({
	source: z.string().trim().min(1),
	severity: z.enum(['info', 'minor', 'major', 'critical']),
	message: z.string().trim().min(1),
	resolved: z.boolean(),
});

const EvidenceBaseSchema = z.strictObject({
	headSha: GitShaSchema,
	baseSha: GitShaSchema,
	policyVersion: z.number().int().positive(),
	policySha256: PolicyShaSchema,
	risk: AgentRiskSchema,
	checks: z.array(EvidenceCheckSchema).min(1),
	findings: z.array(EvidenceFindingSchema),
	decision: z.enum(['eligible-for-shadow', 'human-review', 'blocked']),
});

function validateShadowEligibility(
	evidence: z.infer<typeof EvidenceBaseSchema>,
	context: z.RefinementCtx,
): void {
	if (evidence.decision !== 'eligible-for-shadow') return;
	const missingCanonicalChecks = findMissingCanonicalChecks(evidence);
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
}

function findMissingCanonicalChecks(evidence: z.infer<typeof EvidenceBaseSchema>): string[] {
	return CANONICAL_PROJECT_CHECKS.filter(
		name =>
			evidence.checks.filter(check => check.name === name && check.status === 'passed').length !==
			1,
	);
}

const VerificationEvidenceV1Schema = EvidenceBaseSchema.extend({
	version: z.literal(1),
}).superRefine(validateShadowEligibility);

const ProductVerificationPerformedSchema = z.strictObject({
	status: z.enum(['passed', 'failed']),
	command: z.string().trim().min(1),
	evidence: z.string().trim().min(1),
	summary: z.string().trim().min(1),
});

const ProductVerificationNotPerformedSchema = z.strictObject({
	status: z.enum(['not-run', 'not-applicable']),
	reason: z.string().trim().min(1),
});

const ProductVerificationSchema = z.discriminatedUnion('status', [
	ProductVerificationPerformedSchema.extend({ status: z.literal('passed') }),
	ProductVerificationPerformedSchema.extend({ status: z.literal('failed') }),
	ProductVerificationNotPerformedSchema.extend({ status: z.literal('not-run') }),
	ProductVerificationNotPerformedSchema.extend({ status: z.literal('not-applicable') }),
]);

export const DeliveryEvidenceSchema = EvidenceBaseSchema.extend({
	version: z.literal(2),
	workingTreeStatus: z.literal('clean'),
	task: z.strictObject({
		kind: z.enum(['feature', 'bug', 'issue-refinement', 'documentation', 'maintenance']),
		reference: z.string().trim().min(1),
		title: z.string().trim().min(1),
	}),
	productVerification: ProductVerificationSchema,
	unresolvedRisks: z.array(
		z.strictObject({
			severity: z.enum(['low', 'medium', 'high']),
			message: z.string().trim().min(1),
			nextAction: z.string().trim().min(1),
		}),
	),
	outcome: z.strictObject({
		status: z.enum(['completed', 'blocked', 'needs-user-decision']),
		summary: z.string().trim().min(1),
	}),
})
	.superRefine(validateShadowEligibility)
	.superRefine((evidence, context) => {
		if (evidence.decision !== 'eligible-for-shadow') return;
		const invalid =
			evidence.outcome.status !== 'completed' ||
			!['passed', 'not-applicable'].includes(evidence.productVerification.status) ||
			evidence.unresolvedRisks.length > 0;
		if (!invalid) return;
		context.addIssue({
			code: 'custom',
			message:
				'eligible-for-shadow requires completed delivery, successful or not-applicable product verification, and no unresolved risks',
		});
	})
	.superRefine((evidence, context) => {
		if (evidence.outcome.status !== 'completed') return;
		const invalid =
			evidence.checks.some(check => check.status !== 'passed') ||
			!['passed', 'not-applicable'].includes(evidence.productVerification.status) ||
			evidence.findings.some(finding => !finding.resolved) ||
			findMissingCanonicalChecks(evidence).length > 0;
		if (!invalid) return;
		context.addIssue({
			code: 'custom',
			message:
				'completed delivery requires exactly one passed result for each canonical check, passed or not-applicable product verification, and resolved findings',
		});
	});

export const VerificationEvidenceSchema = z.union([
	VerificationEvidenceV1Schema,
	DeliveryEvidenceSchema,
]);

export type DeliveryEvidence = z.infer<typeof DeliveryEvidenceSchema>;
export type VerificationEvidence = z.infer<typeof VerificationEvidenceSchema>;
export type VerificationState = z.infer<typeof VerificationStateSchema>;

export type EvidenceFreshness = {
	current: boolean;
	reasons: string[];
};

export function parseDeliveryEvidence(value: unknown): DeliveryEvidence {
	return DeliveryEvidenceSchema.parse(value);
}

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
	if (evidence.version === 2) {
		if (!state.checkedOutHeadSha) {
			reasons.push('checked-out HEAD is unavailable for delivery evidence verification');
		} else if (state.checkedOutHeadSha !== state.headSha) {
			reasons.push(
				`checked-out HEAD ${state.checkedOutHeadSha} does not match selected head ${state.headSha}`,
			);
		}
		if (!state.workingTreeStatus) {
			reasons.push('working tree state is unavailable for delivery evidence verification');
		} else if (state.workingTreeStatus !== evidence.workingTreeStatus) {
			reasons.push('working tree changed since delivery verification');
		}
	}

	return { current: reasons.length === 0, reasons };
}
