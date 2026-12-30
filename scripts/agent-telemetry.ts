import { readFileSync } from 'node:fs';
import { Command } from 'commander';
import {
	createRedactedAgentFailureCase,
	deleteAgentTelemetryEventsBefore,
	parseAgentTelemetryEvent,
	readAgentTelemetryEvents,
	writeAgentTelemetryEvent,
} from '../src/agent-governance/telemetry.ts';

const program = new Command()
	.name('agent-telemetry')
	.description('Store selected privacy-safe agent execution metadata outside the repository.');

function addStoreOptions(command: Command): Command {
	return command
		.requiredOption(
			'--store-dir <absolute-path>',
			'private telemetry directory outside the repository',
		)
		.requiredOption(
			'--repository-root <path>',
			'repository root to protect from accidental storage',
		);
}

addStoreOptions(
	program.command('record').description('Validate and store one JSON event read from stdin.'),
).action((options: { storeDir: string; repositoryRoot: string }) => {
	const event = parseAgentTelemetryEvent(JSON.parse(readFileSync(0, 'utf8')));
	writeAgentTelemetryEvent(options.storeDir, options.repositoryRoot, event);
	process.stdout.write(`${JSON.stringify({ recorded: true, eventId: event.eventId })}\n`);
});

addStoreOptions(
	program.command('list').description('List validated normalized events as JSON.'),
).action((options: { storeDir: string; repositoryRoot: string }) => {
	process.stdout.write(
		`${JSON.stringify(readAgentTelemetryEvents(options.storeDir, options.repositoryRoot), null, 2)}\n`,
	);
});

addStoreOptions(
	program
		.command('delete-before')
		.description('Delete events whose start time is earlier than the supplied UTC timestamp.')
		.requiredOption(
			'--before <utc-timestamp>',
			'exclusive UTC cutoff, for example 2026-06-29T00:00:00.000Z',
		),
).action((options: { storeDir: string; repositoryRoot: string; before: string }) => {
	const result = deleteAgentTelemetryEventsBefore(
		options.storeDir,
		options.repositoryRoot,
		options.before,
	);
	process.stdout.write(`${JSON.stringify(result)}\n`);
});

addStoreOptions(
	program
		.command('export-failure')
		.description('Export an abstracted, redacted case from one failed event.')
		.requiredOption('--event-id <id>', 'event ID in the private store')
		.requiredOption('--case-id <id>', 'stable evaluation case ID')
		.requiredOption(
			'--task-summary <text>',
			'short abstract description with no private source content',
		)
		.requiredOption('--failure-category <slug>', 'lowercase category slug')
		.requiredOption(
			'--verification-command <command>',
			'safe command for manual or evaluation verification',
		)
		.requiredOption(
			'--expected-behavior <text>',
			'expected behavior, without prompt or output text',
		),
).action(
	(options: {
		storeDir: string;
		repositoryRoot: string;
		eventId: string;
		caseId: string;
		taskSummary: string;
		failureCategory: string;
		verificationCommand: string;
		expectedBehavior: string;
	}) => {
		const event = readAgentTelemetryEvents(options.storeDir, options.repositoryRoot).find(
			candidate => candidate.eventId === options.eventId,
		);
		if (!event) throw new Error(`No telemetry event found for ID ${options.eventId}.`);
		const failureCase = createRedactedAgentFailureCase(event, {
			caseId: options.caseId,
			taskSummary: options.taskSummary,
			failureCategory: options.failureCategory,
			verificationCommand: options.verificationCommand,
			expectedBehavior: options.expectedBehavior,
		});
		process.stdout.write(`${JSON.stringify(failureCase, null, 2)}\n`);
	},
);

await program.parseAsync(process.argv);
