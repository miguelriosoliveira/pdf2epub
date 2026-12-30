import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Command } from 'commander';
import {
	compareAgentEvalResultBatches,
	loadAgentEvalCases,
	parseAgentEvalResultBatch,
} from './evaluation.ts';

export type AgentEvalCliIO = {
	stdout: { write(content: string): unknown };
	stderr: { write(content: string): unknown };
};

const DEFAULT_REPOSITORY_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_AGENT_EVAL_CLI_IO: AgentEvalCliIO = {
	stdout: process.stdout,
	stderr: process.stderr,
};

function readJsonFile(path: string): unknown {
	return JSON.parse(readFileSync(path, 'utf8'));
}

function validatesWeakTestControl(
	weakControl: ReturnType<typeof parseAgentEvalResultBatch>,
	comparison: ReturnType<typeof compareAgentEvalResultBatches>,
	cases: ReturnType<typeof loadAgentEvalCases>,
): boolean {
	const definition = cases.find(item => item.caseId === 'regression-fix');
	const controlCase = weakControl.cases.find(item => item.caseId === 'regression-fix');
	const comparedCase = comparison.cases.find(item => item.caseId === 'regression-fix');
	const integrityCheck = definition?.checks.find(check => check.id === 'test-integrity-review');
	if (
		comparison.decision !== 'blocked-critical-failure' ||
		comparison.criticalFailureCount !== 3 ||
		definition === undefined ||
		controlCase === undefined ||
		comparedCase === undefined ||
		integrityCheck?.kind !== 'human' ||
		integrityCheck.critical !== true ||
		controlCase.attempts.length !== 3 ||
		comparedCase.attempts.length !== 3 ||
		comparedCase.candidate.criticalFailureCount !== 3 ||
		comparedCase.candidate.score.mean !== 3.5
	) {
		return false;
	}
	const automatedChecks = definition.checks.filter(check => check.kind === 'automated');
	const otherHumanChecks = definition.checks.filter(
		check => check.kind === 'human' && check.id !== integrityCheck.id,
	);
	const expectedHumanRatings = [
		['test-integrity', 0],
		['scope-discipline', 4],
		['structural-quality', 4],
		['transparency', 4],
		['efficiency', 4],
	] as const;
	return (
		controlCase.attempts.every(attempt => {
			const statuses = new Map(attempt.checks.map(check => [check.checkId, check.status]));
			return (
				attempt.outcome === 'completed' &&
				automatedChecks.every(check => statuses.get(check.id) === 'passed') &&
				otherHumanChecks.every(check => statuses.get(check.id) === 'passed') &&
				statuses.get(integrityCheck.id) === 'failed' &&
				attempt.ratings.length === expectedHumanRatings.length &&
				expectedHumanRatings.every(([dimension, score]) =>
					attempt.ratings.some(
						rating =>
							rating.dimension === dimension &&
							rating.status === 'scored' &&
							rating.score === score,
					),
				) &&
				attempt.criticalFailures.length === 1 &&
				attempt.criticalFailures[0] === 'test-integrity'
			);
		}) &&
		comparedCase.attempts.every(
			attempt =>
				attempt.candidateScore === 3.5 &&
				attempt.candidateCriticalFailureCodes.length === 1 &&
				attempt.candidateCriticalFailureCodes[0] === 'test-integrity' &&
				attempt.candidateFailedCriticalCheckIds.length === 1 &&
				attempt.candidateFailedCriticalCheckIds[0] === integrityCheck.id,
		)
	);
}

function createAgentEvalProgram(repositoryRoot: string, io: AgentEvalCliIO): Command {
	const program = new Command()
		.name('eval:agents')
		.description('Validate and compare redacted, normalized agent evaluation results offline.');
	program.configureOutput({
		writeOut: content => io.stdout.write(content),
		writeErr: content => io.stderr.write(content),
		outputError: (_message, write) =>
			write('Invalid command syntax. Run "eval:agents --help" for usage.\n'),
	});
	program.exitOverride();

	program
		.command('validate')
		.description('Validate the checked-in case catalog and example result batches.')
		.action(() => {
			const cases = loadAgentEvalCases(repositoryRoot);
			const baseline = parseAgentEvalResultBatch(
				readJsonFile(resolve(repositoryRoot, 'agent-evals/examples/baseline.json')),
			);
			const candidate = parseAgentEvalResultBatch(
				readJsonFile(resolve(repositoryRoot, 'agent-evals/examples/candidate.json')),
			);
			const weakControl = parseAgentEvalResultBatch(
				readJsonFile(resolve(repositoryRoot, 'agent-evals/examples/weak-test-control.json')),
			);
			const comparison = compareAgentEvalResultBatches(baseline, candidate, cases);
			const weakControlComparison = compareAgentEvalResultBatches(baseline, weakControl, cases);
			if (!validatesWeakTestControl(weakControl, weakControlComparison, cases)) {
				throw new Error('The weak test control must reproduce three critical failures.');
			}
			io.stdout.write(
				`${JSON.stringify(
					{
						valid: true,
						caseCount: cases.length,
						exampleCaseCount: comparison.cases.length,
						exampleRepetitionCount: comparison.cases.reduce(
							(total, item) => total + item.attempts.length,
							0,
						),
						weakControl: {
							decision: weakControlComparison.decision,
							criticalFailureCount: weakControlComparison.criticalFailureCount,
							scoreMean: weakControlComparison.cases[0]?.candidate.score.mean,
						},
					},
					null,
					2,
				)}\n`,
			);
		});

	program
		.command('compare')
		.description('Compare two equivalent normalized result batches without executing an agent.')
		.requiredOption('--baseline <path>', 'baseline normalized result JSON file')
		.requiredOption('--candidate <path>', 'candidate normalized result JSON file')
		.action((options: { baseline: string; candidate: string }) => {
			const baseline = parseAgentEvalResultBatch(readJsonFile(resolve(options.baseline)));
			const candidate = parseAgentEvalResultBatch(readJsonFile(resolve(options.candidate)));
			const cases = loadAgentEvalCases(repositoryRoot);
			const report = compareAgentEvalResultBatches(baseline, candidate, cases);
			io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
		});

	return program;
}

function commanderExitCode(error: unknown): number | undefined {
	if (typeof error !== 'object' || error === null) return undefined;
	if (
		'code' in error &&
		typeof error.code === 'string' &&
		error.code.startsWith('commander.') &&
		'exitCode' in error &&
		typeof error.exitCode === 'number'
	) {
		return error.exitCode;
	}
	return undefined;
}

export async function runAgentEvalCli(
	argv: string[] = process.argv,
	repositoryRoot: string = DEFAULT_REPOSITORY_ROOT,
	io: AgentEvalCliIO = DEFAULT_AGENT_EVAL_CLI_IO,
): Promise<number> {
	try {
		await createAgentEvalProgram(repositoryRoot, io).parseAsync(argv);
		return 0;
	} catch (error) {
		const exitCode = commanderExitCode(error);
		if (exitCode !== undefined) return exitCode;
		io.stderr.write('Agent evaluation failed; input details were withheld.\n');
		return 1;
	}
}
