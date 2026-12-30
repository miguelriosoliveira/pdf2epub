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

function readJsonFile(path: string): unknown {
	return JSON.parse(readFileSync(path, 'utf8'));
}

function createAgentEvalProgram(repositoryRoot: string, io: AgentEvalCliIO): Command {
	const program = new Command()
		.name('eval:agents')
		.description('Validate and compare redacted, normalized agent evaluation results offline.');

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
			const comparison = compareAgentEvalResultBatches(baseline, candidate, cases);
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

export async function runAgentEvalCli(
	argv: string[] = process.argv,
	repositoryRoot: string = DEFAULT_REPOSITORY_ROOT,
	io: AgentEvalCliIO = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
	try {
		await createAgentEvalProgram(repositoryRoot, io).parseAsync(argv);
		return 0;
	} catch (error) {
		io.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
		return 1;
	}
}
