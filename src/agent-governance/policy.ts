import { z } from 'zod';

export const AGENT_RISK_POLICY_PATH = '.github/agent-policy.yml';

export const AgentRiskSchema = z.enum(['low', 'medium', 'high']);
const PathPatternSchema = z
	.string()
	.trim()
	.min(1)
	.refine(pattern => !pattern.startsWith('/') && !pattern.includes('..'));

const RiskRuleSchema = z.strictObject({
	risk: AgentRiskSchema,
	paths: z.array(PathPatternSchema).min(1),
});

export const AgentRiskPolicySchema = z
	.strictObject({
		version: z.literal(1),
		defaultRisk: AgentRiskSchema,
		rules: z.array(RiskRuleSchema).min(1),
	})
	.superRefine((policy, context) => {
		const patterns = new Set<string>();
		for (const [index, rule] of policy.rules.entries()) {
			const uniquePatterns = new Set(rule.paths);
			if (uniquePatterns.size !== rule.paths.length) {
				context.addIssue({
					code: 'custom',
					message: 'Duplicate path pattern in risk rule',
					path: ['rules', index, 'paths'],
				});
			}
			for (const pattern of rule.paths) {
				if (patterns.has(pattern)) {
					context.addIssue({
						code: 'custom',
						message: `Path pattern "${pattern}" appears in more than one rule`,
						path: ['rules', index, 'paths'],
					});
				}
				patterns.add(pattern);
			}
		}
	});

export type AgentRisk = z.infer<typeof AgentRiskSchema>;
export type AgentRiskPolicy = z.infer<typeof AgentRiskPolicySchema>;
type AgentRiskRule = z.infer<typeof RiskRuleSchema>;

const AgentChangedPathsSchema = z.array(z.string().min(1));

export type PathRisk = {
	path: string;
	risk: AgentRisk;
};

export type RiskClassification = {
	risk: AgentRisk;
	paths: PathRisk[];
	reasons: string[];
};

const RISK_LEVEL: Record<AgentRisk, number> = {
	low: 0,
	medium: 1,
	high: 2,
};

const ALWAYS_HIGH_PATHS = new Set([AGENT_RISK_POLICY_PATH, '.github/CODEOWNERS', 'AGENTS.md']);

export function parseAgentRiskPolicy(value: unknown): AgentRiskPolicy {
	return AgentRiskPolicySchema.parse(value);
}

export function parseAgentChangedPaths(value: unknown): string[] {
	return AgentChangedPathsSchema.parse(value);
}

function pathMatchesPattern(path: string, pattern: string): boolean {
	if (pattern.endsWith('/**')) {
		return path.startsWith(pattern.slice(0, -3));
	}
	if (pattern.endsWith('/*')) {
		const prefix = pattern.slice(0, -1);
		return path.startsWith(prefix) && !path.slice(prefix.length).includes('/');
	}
	return path === pattern;
}

function classifyPath(policy: AgentRiskPolicy, path: string): { risk: AgentRisk; reason: string } {
	if (ALWAYS_HIGH_PATHS.has(path)) {
		return {
			risk: 'high',
			reason: `governance path ${path} is always high risk`,
		};
	}

	let risk: AgentRisk | undefined;
	let matchingRule: AgentRiskRule | undefined;
	let matchingPattern: string | undefined;
	for (const rule of policy.rules) {
		for (const pattern of rule.paths) {
			if (
				pathMatchesPattern(path, pattern) &&
				(risk === undefined || RISK_LEVEL[rule.risk] > RISK_LEVEL[risk])
			) {
				risk = rule.risk;
				matchingRule = rule;
				matchingPattern = pattern;
			}
		}
	}

	return matchingRule && matchingPattern && risk
		? {
				risk,
				reason: `matched ${risk}-risk rule "${matchingPattern}" for ${path}`,
			}
		: {
				risk: policy.defaultRisk,
				reason: `used default ${policy.defaultRisk} risk for ${path}`,
			};
}

export function classifyChangedPaths(
	inputPolicy: AgentRiskPolicy,
	changedPaths: readonly string[],
): RiskClassification {
	const policy = parseAgentRiskPolicy(inputPolicy);
	const paths = parseAgentChangedPaths(changedPaths);
	const classifications = paths.map(path => ({
		...classifyPath(policy, path),
		path,
	}));
	const highest = classifications.reduce<AgentRisk>(
		(current, classification) =>
			RISK_LEVEL[classification.risk] > RISK_LEVEL[current] ? classification.risk : current,
		classifications[0]?.risk ?? policy.defaultRisk,
	);

	return {
		risk: highest,
		paths: classifications.map(({ path, risk }) => ({ path, risk })),
		reasons: classifications
			.filter(classification => classification.risk === highest)
			.map(classification => classification.reason),
	};
}
