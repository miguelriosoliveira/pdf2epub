import { describe, expect, it } from 'vitest';
import {
	type AgentRiskPolicy,
	classifyChangedPaths,
	parseAgentChangedPaths,
	parseAgentRiskPolicy,
} from '../../src/agent-governance/policy.ts';

const POLICY: AgentRiskPolicy = {
	version: 1,
	defaultRisk: 'medium',
	rules: [
		{ risk: 'low', paths: ['docs/**', 'README.md'] },
		{ risk: 'medium', paths: ['test/**', 'scripts/**'] },
		{ risk: 'high', paths: ['src/coverage/**', 'src/ocr/**'] },
	],
};

describe('agent risk classification', () => {
	it('selects the highest risk matched by changed paths', () => {
		const result = classifyChangedPaths(POLICY, [
			'docs/agent-quality-plan.md',
			'test/agent-governance/policy.test.ts',
			'src/coverage/publication.ts',
		]);

		expect(result).toEqual({
			risk: 'high',
			paths: [
				{ path: 'docs/agent-quality-plan.md', risk: 'low' },
				{ path: 'test/agent-governance/policy.test.ts', risk: 'medium' },
				{ path: 'src/coverage/publication.ts', risk: 'high' },
			],
			reasons: ['matched high-risk rule "src/coverage/**" for src/coverage/publication.ts'],
		});
	});

	it('falls back to the default risk for an unmatched path', () => {
		expect(classifyChangedPaths(POLICY, ['books/private.pdf'])).toEqual({
			risk: 'medium',
			paths: [{ path: 'books/private.pdf', risk: 'medium' }],
			reasons: ['used default medium risk for books/private.pdf'],
		});
	});

	it('keeps recursive directory matches separate from similarly prefixed files', () => {
		expect(classifyChangedPaths(POLICY, ['docs/guide.md', 'docs-build.ts'])).toEqual({
			risk: 'medium',
			paths: [
				{ path: 'docs/guide.md', risk: 'low' },
				{ path: 'docs-build.ts', risk: 'medium' },
			],
			reasons: ['used default medium risk for docs-build.ts'],
		});
	});

	it('always treats changes to its own policy as high risk', () => {
		const permissivePolicy: AgentRiskPolicy = {
			version: 1,
			defaultRisk: 'low',
			rules: [{ risk: 'low', paths: ['.github/agent-policy.yml'] }],
		};

		expect(classifyChangedPaths(permissivePolicy, ['.github/agent-policy.yml'])).toEqual({
			risk: 'high',
			paths: [{ path: '.github/agent-policy.yml', risk: 'high' }],
			reasons: ['governance path .github/agent-policy.yml is always high risk'],
		});
	});

	it('rejects invalid policy versions and duplicate rules', () => {
		expect(() =>
			parseAgentRiskPolicy({
				...POLICY,
				version: 2,
				rules: [...POLICY.rules, POLICY.rules[0]],
			}),
		).toThrow();
	});

	it('preserves ambiguous Git filenames instead of normalizing them', () => {
		const newlinePath = `${String.fromCharCode(10)}README.md`;
		const paths = parseAgentChangedPaths([newlinePath, ' trailing-space.txt ']);

		expect(paths).toEqual([newlinePath, ' trailing-space.txt ']);
		expect(classifyChangedPaths(POLICY, paths)).toEqual({
			risk: 'medium',
			paths: [
				{ path: newlinePath, risk: 'medium' },
				{ path: ' trailing-space.txt ', risk: 'medium' },
			],
			reasons: [
				`used default medium risk for ${newlinePath}`,
				'used default medium risk for  trailing-space.txt ',
			],
		});
	});
});
