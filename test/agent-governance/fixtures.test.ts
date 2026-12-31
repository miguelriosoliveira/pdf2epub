import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

	it('requires a decisive human review on the current head with a timestamp', () => {
		const workflow = parse(
			readFileSync(resolve(ROOT, '.github/workflows/agent-governance.yaml'), 'utf8'),
		) as {
			jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
		};
		const gateRun = workflow.jobs.classify_agent_risk?.steps?.find(
			step => step.name === 'Confirm a human decision exists for the current head',
		)?.run;
		const scriptMatch = gateRun?.match(/node <<'NODE'\n([\s\S]*?)\nNODE/);
		expect(scriptMatch).not.toBeNull();
		const script = scriptMatch?.[1];
		if (script === undefined) throw new Error('Review gate Node script was not found');

		const tempDirectory = mkdtempSync(resolve(tmpdir(), 'agent-review-gate-'));
		const reviewPagesPath = resolve(tempDirectory, 'agent-review-pages.json');
		const outputPath = resolve(tempDirectory, 'github-output.txt');
		const currentHeadSha = 'a'.repeat(40);
		const baseReview = {
			state: 'APPROVED',
			user: { type: 'User' },
			commit_id: currentHeadSha,
			submitted_at: '2026-12-31T10:00:00.000Z',
		};
		const runGate = (reviews: unknown[]) => {
			writeFileSync(reviewPagesPath, JSON.stringify([reviews]));
			writeFileSync(outputPath, '');
			const result = spawnSync(process.execPath, ['-e', script], {
				cwd: tempDirectory,
				env: {
					...process.env,
					EXPECTED_HEAD_SHA: currentHeadSha,
					GITHUB_OUTPUT: outputPath,
				},
				encoding: 'utf8',
			});
			expect(result.status, result.stderr).toBe(0);
			return readFileSync(outputPath, 'utf8');
		};
		try {
			expect(runGate([baseReview])).toBe('has_current_head_decision=true\n');
			expect(runGate([{ ...baseReview, user: { type: 'Bot' } }])).toBe(
				'has_current_head_decision=false\n',
			);
			expect(runGate([{ ...baseReview, commit_id: 'b'.repeat(40) }])).toBe(
				'has_current_head_decision=false\n',
			);
			expect(runGate([{ ...baseReview, submitted_at: null }])).toBe(
				'has_current_head_decision=false\n',
			);
			expect(runGate([{ ...baseReview, state: 'COMMENTED' }])).toBe(
				'has_current_head_decision=false\n',
			);
		} finally {
			rmSync(tempDirectory, { recursive: true, force: true });
		}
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
			'review_requested',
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
			"github.event.action == 'review_requested'",
		);
		expect(workflow.jobs['agent-governance']?.if).toContain(
			"needs.classify_agent_risk.outputs.has_current_head_decision == 'true'",
		);
		expect(workflowText).toContain('--slurp');
		expect(workflowText).toContain("--jq '.changed_files'");
		expect(workflowText).not.toContain(
			['EXPECTED_FILES: $', '{ github.event.pull_request.changed_files }'].join(''),
		);
		expect(workflowText).toContain("node <<'NODE'");
		expect(workflowText).toContain('previous_filename');
		expect(workflowText).toContain('EXPECTED_HEAD_SHA');
		expect(workflowText).toContain('EXPECTED_BASE_SHA');
		expect(requiredDeployments).toEqual(['agent-governance-review']);
		expect(environments['agent-governance-review']?.can_admins_bypass).toBe(false);
		expect(environments['agent-governance-review']?.reviewers).toEqual([
			{ type: 'User', id: 12296400 },
		]);
	});
});
