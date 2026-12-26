import { describe, expect, it } from 'vitest';
import {
	type AgentBaselineTask,
	buildAgentBaselineReport,
} from '../../src/agent-governance/baseline.ts';
import type { AgentRiskPolicy } from '../../src/agent-governance/policy.ts';

const POLICY: AgentRiskPolicy = {
	version: 1,
	defaultRisk: 'medium',
	rules: [
		{ risk: 'low', paths: ['docs/**'] },
		{ risk: 'medium', paths: ['test/**'] },
		{ risk: 'high', paths: ['src/**', '.github/**'] },
	],
};

function task(index: number, changedPaths: string[] = ['src/example.ts']): AgentBaselineTask {
	return {
		id: `task-${index}`,
		title: `Representative task ${index}`,
		kind: index % 2 === 0 ? 'maintenance' : 'regression',
		changedPaths,
		functionalResult: 'passed',
		regressions: 0,
		criticalFindings: 0,
		ciOutcome: 'passed',
		humanInterventions: index % 3,
		elapsedMinutes: index + 1,
		costUsd: index === 0 ? null : 0.25,
		costReason: index === 0 ? 'Historical cost was not instrumented' : null,
		evidenceRef: `baseline/task-${index}`,
	};
}

describe('agent confidence baseline', () => {
	it('distinguishes low-risk shadow candidates from human-only work', () => {
		const tasks = [
			task(0, ['docs/guide.md']),
			...Array.from({ length: 7 }, (_, index) => task(index + 1)),
		];

		const report = buildAgentBaselineReport(POLICY, tasks);

		expect(report.summary).toEqual({
			totalTasks: 8,
			shadowCandidates: 1,
			humanReview: 7,
			humanInterventions: 7,
			elapsedMinutes: 36,
			measuredCostTasks: 7,
			unmeasuredCostTasks: 1,
			recordedCostUsd: 1.75,
		});
		expect(report.tasks[0]).toMatchObject({
			id: 'task-0',
			risk: 'low',
			decision: 'shadow-candidate',
			reasons: [],
		});
		expect(report.tasks[1]).toMatchObject({
			risk: 'high',
			decision: 'human-review',
			reasons: ['high risk'],
		});
	});

	it('requires a baseline between eight and twelve tasks', () => {
		expect(() =>
			buildAgentBaselineReport(
				POLICY,
				Array.from({ length: 7 }, (_, i) => task(i)),
			),
		).toThrow(/between 8 and 12/u);
		expect(() =>
			buildAgentBaselineReport(
				POLICY,
				Array.from({ length: 13 }, (_, i) => task(i)),
			),
		).toThrow(/between 8 and 12/u);
	});

	it('keeps failed or unknown outcomes under human review', () => {
		const tasks = Array.from({ length: 8 }, (_, index) => task(index, ['docs/guide.md']));
		tasks[0] = { ...task(0, ['docs/guide.md']), functionalResult: 'failed' };
		tasks[1] = { ...task(1, ['docs/guide.md']), regressions: null };

		const report = buildAgentBaselineReport(POLICY, tasks);

		expect(report.tasks[0]).toMatchObject({
			decision: 'human-review',
			reasons: ['functional result failed'],
		});
		expect(report.tasks[1]).toMatchObject({
			decision: 'human-review',
			reasons: ['regressions were not measured'],
		});
	});

	it('requires a reason for unmeasured cost', () => {
		const tasks = Array.from({ length: 8 }, (_, index) => task(index, ['docs/guide.md']));
		tasks[0] = { ...task(0, ['docs/guide.md']), costReason: null };

		expect(() => buildAgentBaselineReport(POLICY, tasks)).toThrow(/cost requires a reason/u);
	});
});
