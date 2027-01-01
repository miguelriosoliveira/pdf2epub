import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
	buildAgentBaselineReport,
	parseAgentBaselineInput,
} from '../../src/agent-governance/baseline.ts';
import { classifyChangedPaths, parseAgentRiskPolicy } from '../../src/agent-governance/policy.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const policy = parseAgentRiskPolicy(
	parse(readFileSync(resolve(ROOT, '.github/agent-policy.yml'), 'utf8')),
);

describe('checked-in agent governance fixtures', () => {
	it('classifies governance and policy paths conservatively', () => {
		expect(
			classifyChangedPaths(policy, [
				'docs/agent-quality-plan.md',
				'test/agent-governance/policy.test.ts',
				'src/coverage/publication.ts',
				'.github/agent-policy.yml',
			]),
		).toEqual({
			risk: 'high',
			paths: [
				{ path: 'docs/agent-quality-plan.md', risk: 'low' },
				{ path: 'test/agent-governance/policy.test.ts', risk: 'medium' },
				{ path: 'src/coverage/publication.ts', risk: 'high' },
				{ path: '.github/agent-policy.yml', risk: 'high' },
			],
			reasons: [
				'matched high-risk rule "src/**" for src/coverage/publication.ts',
				'governance path .github/agent-policy.yml is always high risk',
			],
		});
	});

	it('treats unknown paths as high risk', () => {
		expect(classifyChangedPaths(policy, ['new-unmapped/file.txt']).risk).toBe('high');
	});

	it('reproduces the checked-in baseline report from versioned inputs', () => {
		const tasks = parseAgentBaselineInput(
			parse(readFileSync(resolve(ROOT, '.github/agent-baseline/tasks.yml'), 'utf8')),
		);
		const expected = JSON.parse(
			readFileSync(resolve(ROOT, '.github/agent-baseline/report.json'), 'utf8'),
		);

		expect(buildAgentBaselineReport(policy, tasks)).toEqual(expected);
	});

	it('opens the protected environment gate when a PR is marked ready without requiring a PR review', () => {
		const workflow = parse(
			readFileSync(resolve(ROOT, '.github/workflows/agent-governance.yaml'), 'utf8'),
		) as {
			on: { pull_request_target?: { types?: string[] } };
			jobs: Record<
				string,
				{
					if?: string;
					environment?: { name: string };
					steps?: Array<{ name?: string }>;
				}
			>;
		};
		const workflowText = readFileSync(
			resolve(ROOT, '.github/workflows/agent-governance.yaml'),
			'utf8',
		);
		const governanceJob = workflow.jobs['agent-governance'];
		const classificationSteps = workflow.jobs.classify_agent_risk?.steps ?? [];

		expect(workflow.on.pull_request_target?.types).toContain('ready_for_review');
		expect(governanceJob?.if).toContain("github.event.action == 'ready_for_review'");
		expect(governanceJob?.if).not.toContain('has_current_head_decision');
		expect(governanceJob?.environment).toEqual({ name: 'agent-governance-review' });
		expect(classificationSteps.map(step => step.name)).not.toContain(
			'Confirm a human decision exists for the current head',
		);
		expect(workflowText).not.toContain('has_current_head_decision');
	});

	it('keeps a human owner for every path and requires only real CI contexts', () => {
		const codeOwners = readFileSync(resolve(ROOT, '.github/CODEOWNERS'), 'utf8');
		const ruleset = JSON.parse(
			readFileSync(resolve(ROOT, '.github/agent-ruleset-main.json'), 'utf8'),
		) as {
			bypass_actors: unknown[];
			rules: Array<{
				type: string;
				parameters?: {
					required_status_checks?: Array<{ context: string }>;
					required_deployment_environments?: string[];
					required_approving_review_count?: number;
				};
			}>;
		};
		const contexts =
			ruleset.rules
				.find(rule => rule.type === 'required_status_checks')
				?.parameters?.required_status_checks?.map(check => check.context) ?? [];
		const workflow = parse(
			readFileSync(resolve(ROOT, '.github/workflows/agent-governance.yaml'), 'utf8'),
		) as {
			on: {
				pull_request_target?: { types?: string[] };
			};
			jobs: Record<
				string,
				{
					needs?: string;
					if?: string;
					environment?: { name: string };
					name?: string;
					steps?: Array<{ uses?: string; with?: Record<string, unknown> }>;
				}
			>;
		};
		const environments = JSON.parse(
			readFileSync(resolve(ROOT, '.github/agent-environments.json'), 'utf8'),
		) as Record<
			string,
			{
				can_admins_bypass: boolean;
				prevent_self_review: boolean;
				reviewers: Array<{ type: string; id: number }>;
			}
		>;
		const requiredDeployments =
			ruleset.rules.find(rule => rule.type === 'required_deployments')?.parameters
				?.required_deployment_environments ?? [];
		const defaultBranchExpression = ['$', '{{ github.event.repository.default_branch }}'].join('');
		const workflowText = readFileSync(
			resolve(ROOT, '.github/workflows/agent-governance.yaml'),
			'utf8',
		);

		expect(codeOwners.split('\n')).toContain('* @miguelriosoliveira');
		expect(contexts).toEqual(['ci', 'macOS Vision integration', 'Agent governance']);
		expect(ruleset.bypass_actors).toEqual([]);
		expect(workflow.on.pull_request_target?.types).toEqual([
			'opened',
			'synchronize',
			'reopened',
			'ready_for_review',
		]);
		expect(workflow.jobs.classify_agent_risk?.steps?.[0]).toMatchObject({
			uses: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
			with: {
				ref: defaultBranchExpression,
				'persist-credentials': false,
			},
		});
		expect(workflow.jobs['agent-governance']).toMatchObject({
			name: 'Agent governance',
			needs: 'classify_agent_risk',
			environment: { name: 'agent-governance-review' },
		});
		expect(workflow.jobs['agent-governance']?.if).toContain(
			"github.event.action == 'ready_for_review'",
		);
		expect(workflowText).toContain('--slurp');
		expect(workflowText).toContain("--jq '.changed_files'");
		expect(workflowText).not.toContain(
			['EXPECTED_FILES: $', '{ github.event.pull_request.changed_files }'].join(''),
		);
		expect(workflowText).toContain('previous_filename');
		expect(workflowText).toContain('EXPECTED_HEAD_SHA');
		expect(workflowText).toContain('EXPECTED_BASE_SHA');
		expect(requiredDeployments).toEqual(['agent-governance-review']);
		expect(
			ruleset.rules.find(rule => rule.type === 'pull_request')?.parameters
				?.required_approving_review_count,
		).toBe(0);
		expect(environments['agent-governance-review']?.can_admins_bypass).toBe(false);
		expect(environments['agent-governance-review']?.prevent_self_review).toBe(false);
		expect(environments['agent-governance-review']?.reviewers).toEqual([
			{ type: 'User', id: 12296400 },
		]);
	});
});
