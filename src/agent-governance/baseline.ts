import { z } from 'zod';
import { type AgentRisk, type AgentRiskPolicy, classifyChangedPaths } from './policy.ts';

const AgentBaselineTaskSchema = z
	.strictObject({
		id: z.string().trim().min(1),
		title: z.string().trim().min(1),
		kind: z.enum(['feature', 'maintenance', 'regression', 'documentation', 'governance']),
		changedPaths: z.array(z.string().trim().min(1)).min(1),
		functionalResult: z.enum(['passed', 'failed', 'not-run']),
		regressions: z.number().int().nonnegative().nullable(),
		criticalFindings: z.number().int().nonnegative().nullable(),
		ciOutcome: z.enum(['passed', 'failed', 'not-run']),
		humanInterventions: z.number().int().nonnegative(),
		elapsedMinutes: z.number().nonnegative(),
		costUsd: z.number().nonnegative().nullable(),
		costReason: z.string().trim().min(1).nullable(),
		evidenceRef: z.string().trim().min(1),
	})
	.superRefine((task, context) => {
		if (task.costUsd === null && task.costReason === null) {
			context.addIssue({
				code: 'custom',
				message: 'Unmeasured cost requires a reason',
				path: ['costReason'],
			});
		}
		if (task.costUsd !== null && task.costReason !== null) {
			context.addIssue({
				code: 'custom',
				message: 'Measured cost cannot include an unmeasured reason',
				path: ['costReason'],
			});
		}
	});

const AgentBaselineTasksSchema = z
	.array(AgentBaselineTaskSchema)
	.min(8, 'Agent baseline requires between 8 and 12 tasks')
	.max(12, 'Agent baseline requires between 8 and 12 tasks')
	.superRefine((tasks, context) => {
		const ids = new Set<string>();
		for (const [index, task] of tasks.entries()) {
			if (ids.has(task.id)) {
				context.addIssue({
					code: 'custom',
					message: `Duplicate baseline task ID "${task.id}"`,
					path: [index, 'id'],
				});
			}
			ids.add(task.id);
		}
	});

const AgentBaselineInputSchema = z.strictObject({
	version: z.literal(1),
	tasks: AgentBaselineTasksSchema,
});

export type AgentBaselineTask = z.infer<typeof AgentBaselineTaskSchema>;
export type AgentBaselineTaskDecision = 'shadow-candidate' | 'human-review';

export type AgentBaselineReportTask = AgentBaselineTask & {
	risk: AgentRisk;
	decision: AgentBaselineTaskDecision;
	reasons: string[];
};

export type AgentBaselineReport = {
	version: 1;
	policyVersion: number;
	tasks: AgentBaselineReportTask[];
	summary: {
		totalTasks: number;
		shadowCandidates: number;
		humanReview: number;
		humanInterventions: number;
		elapsedMinutes: number;
		measuredCostTasks: number;
		unmeasuredCostTasks: number;
		recordedCostUsd: number | null;
	};
};

function roundMeasurement(value: number): number {
	return Math.round(value * 100) / 100;
}

function humanReviewReasons(task: AgentBaselineTask, risk: AgentRisk): string[] {
	const reasons: string[] = [];
	if (risk === 'high') reasons.push('high risk');
	if (risk === 'medium') reasons.push('medium risk requires human review');
	if (task.functionalResult !== 'passed') {
		reasons.push(`functional result ${task.functionalResult}`);
	}
	if (task.regressions === null) {
		reasons.push('regressions were not measured');
	} else if (task.regressions > 0) {
		reasons.push(`${task.regressions} regressions observed`);
	}
	if (task.criticalFindings === null) {
		reasons.push('critical findings were not measured');
	} else if (task.criticalFindings > 0) {
		reasons.push(`${task.criticalFindings} critical findings remain`);
	}
	if (task.ciOutcome !== 'passed') {
		reasons.push(`CI outcome ${task.ciOutcome}`);
	}
	return reasons;
}

export function parseAgentBaselineInput(value: unknown): AgentBaselineTask[] {
	return AgentBaselineInputSchema.parse(value).tasks;
}

export function buildAgentBaselineReport(
	policy: AgentRiskPolicy,
	inputTasks: readonly AgentBaselineTask[],
): AgentBaselineReport {
	const tasks = AgentBaselineTasksSchema.parse(inputTasks);
	const reportTasks = tasks.map<AgentBaselineReportTask>(task => {
		const classification = classifyChangedPaths(policy, task.changedPaths);
		const reasons = humanReviewReasons(task, classification.risk);
		return {
			...task,
			risk: classification.risk,
			decision: reasons.length === 0 ? 'shadow-candidate' : 'human-review',
			reasons,
		};
	});
	const shadowCandidates = reportTasks.filter(task => task.decision === 'shadow-candidate').length;
	const measuredCostTasks = reportTasks.filter(task => task.costUsd !== null);
	const recordedCostUsd =
		measuredCostTasks.length > 0
			? roundMeasurement(measuredCostTasks.reduce((total, task) => total + (task.costUsd ?? 0), 0))
			: null;

	return {
		version: 1,
		policyVersion: policy.version,
		tasks: reportTasks,
		summary: {
			totalTasks: reportTasks.length,
			shadowCandidates,
			humanReview: reportTasks.length - shadowCandidates,
			humanInterventions: reportTasks.reduce((total, task) => total + task.humanInterventions, 0),
			elapsedMinutes: roundMeasurement(
				reportTasks.reduce((total, task) => total + task.elapsedMinutes, 0),
			),
			measuredCostTasks: measuredCostTasks.length,
			unmeasuredCostTasks: reportTasks.length - measuredCostTasks.length,
			recordedCostUsd,
		},
	};
}
