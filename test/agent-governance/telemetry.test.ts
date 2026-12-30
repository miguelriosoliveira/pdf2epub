import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	createRedactedAgentFailureCase,
	deleteAgentTelemetryEventsBefore,
	parseAgentTelemetryEvent,
	readAgentTelemetryEvents,
	writeAgentTelemetryEvent,
} from '../../src/agent-governance/telemetry.ts';

const reported = (value: string | number, source: string) => ({
	status: 'reported',
	value,
	source,
});

const unavailable = (reason: string) => ({
	status: 'unavailable',
	value: null,
	reason,
});

function telemetryEvent(
	startedAt = '2026-12-29T10:00:00.000Z',
	eventId = 'event-public-test',
	harnessName = 'Codex/T3',
) {
	return {
		version: 1,
		eventId,
		sessionId: reported('session-public-test', 'harness'),
		runId: reported('run-public-test', 'harness'),
		harness: {
			name: harnessName,
			version: unavailable('T3 does not expose the harness build version here.'),
			environment: 'cloud',
			accountScope: 'not-applicable',
		},
		provider: reported('openai', 'provider'),
		model: reported('gpt-test', 'harness'),
		promptRevision: unavailable('The harness does not expose a revision identifier.'),
		skillRevision: unavailable('The harness does not expose skill revision identifiers.'),
		configurationRevision: unavailable('No configuration revision was supplied.'),
		repositorySlug: reported('miguelriosoliveira/pdf2epub', 'git'),
		pullRequestNumber: unavailable('The run is not attached to a pull request.'),
		headSha: reported('a'.repeat(40), 'git'),
		baseSha: reported('b'.repeat(40), 'git'),
		eventType: 'run',
		toolName: unavailable('Run-level event; no individual tool call.'),
		startedAt,
		endedAt: startedAt.replace('10:00:00', '10:00:01'),
		waitDurationMs: reported(200, 'runtime'),
		executionDurationMs: reported(1000, 'runtime'),
		retryCount: unavailable('The harness does not report retries.'),
		exitCode: unavailable('No process exit code applies to this run event.'),
		resultStatus: reported('success', 'harness'),
		resources: {
			cpuUserMs: unavailable('The harness does not expose process CPU time.'),
			cpuSystemMs: unavailable('The harness does not expose process CPU time.'),
			peakMemoryBytes: unavailable('The harness does not expose peak memory.'),
			residentMemoryBytes: unavailable('The harness does not expose resident memory.'),
			concurrency: unavailable('The harness does not expose active concurrency.'),
			subprocessDurationMs: unavailable('Subprocess timing was not collected.'),
		},
		usage: {
			inputTokens: unavailable('Token usage is unavailable for this T3 run.'),
			outputTokens: unavailable('Token usage is unavailable for this T3 run.'),
		},
		costUsd: unavailable('No provider-billed cost was reported.'),
	};
}

function syntheticHarnessEvent(harnessName: string, eventId: string) {
	const unavailableReason = 'No native value is included in this synthetic harness example.';
	const unknown = () => unavailable(unavailableReason);
	return {
		...telemetryEvent('2026-12-30T10:00:00.000Z', eventId, harnessName),
		sessionId: unknown(),
		runId: unknown(),
		harness: {
			name: harnessName,
			version: unknown(),
			environment: 'unknown',
			accountScope: 'unknown',
		},
		provider: unknown(),
		model: unknown(),
		promptRevision: unknown(),
		skillRevision: unknown(),
		configurationRevision: unknown(),
		repositorySlug: unknown(),
		pullRequestNumber: unknown(),
		headSha: unknown(),
		baseSha: unknown(),
		waitDurationMs: unknown(),
		executionDurationMs: unknown(),
		retryCount: unknown(),
		exitCode: unknown(),
		resultStatus: unknown(),
		resources: {
			cpuUserMs: unknown(),
			cpuSystemMs: unknown(),
			peakMemoryBytes: unknown(),
			residentMemoryBytes: unknown(),
			concurrency: unknown(),
			subprocessDurationMs: unknown(),
		},
		usage: { inputTokens: unknown(), outputTokens: unknown() },
		costUsd: unknown(),
	};
}

const inventoriedHarnessExamples = [
	{ harnessName: 'Codex through T3', eventId: 'synthetic-codex-t3' },
	{ harnessName: 'GitHub Copilot', eventId: 'synthetic-github-copilot' },
	{ harnessName: 'Google Antigravity', eventId: 'synthetic-google-antigravity' },
	{ harnessName: 'Cursor', eventId: 'synthetic-cursor' },
	{ harnessName: 'OpenCode', eventId: 'synthetic-opencode' },
	{ harnessName: 'Pi', eventId: 'synthetic-pi' },
] as const;

const telemetryWriterWorker = `
const { parentPort, workerData } = require('node:worker_threads');
(async () => {
	const { writeAgentTelemetryEvent } = await import(workerData.telemetryUrl);
	const barrier = new Int32Array(workerData.barrier);
	Atomics.add(barrier, 0, 1);
	Atomics.notify(barrier, 0);
	while (true) {
		const readyWorkers = Atomics.load(barrier, 0);
		if (readyWorkers >= workerData.workerCount) break;
		const waitResult = Atomics.wait(barrier, 0, readyWorkers, 10000);
		if (waitResult === 'timed-out') throw new Error('Timed out waiting for concurrent writers.');
	}
	writeAgentTelemetryEvent(workerData.storeDirectory, workerData.repositoryRoot, workerData.event);
	parentPort.postMessage({ success: true });
})().catch(error => parentPort.postMessage({ success: false, error: error.message }));
`;

const caseInsensitiveFileSystem = (() => {
	try {
		statSync(fileURLToPath(import.meta.url).toUpperCase());
		return true;
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
			return false;
		}
		throw error;
	}
})();

function writeTelemetryFromWorker(
	workerData: Record<string, unknown>,
): Promise<{ success: boolean; error?: string }> {
	return new Promise((resolve, reject) => {
		const worker = new Worker(telemetryWriterWorker, { eval: true, workerData });
		let receivedMessage = false;
		worker.once('message', message => {
			receivedMessage = true;
			resolve(message);
		});
		worker.once('error', reject);
		worker.once('exit', code => {
			if (!receivedMessage) reject(new Error(`Worker exited before a result with code ${code}.`));
		});
	});
}

function readTelemetryFromChild(
	storeDirectory: string,
	repositoryRoot: string,
): Promise<{ status: 'completed' | 'timed-out'; output: string }> {
	return new Promise((resolve, reject) => {
		const telemetryUrl = new URL('../../src/agent-governance/telemetry.ts', import.meta.url).href;
		const script = `
			const { readAgentTelemetryEvents } = await import(${JSON.stringify(telemetryUrl)});
			try {
				readAgentTelemetryEvents(${JSON.stringify(storeDirectory)}, ${JSON.stringify(repositoryRoot)});
				process.stdout.write('returned');
			} catch (error) {
				process.stdout.write('rejected:' + error.message);
			}
		`;
		const child = spawn(process.execPath, ['--eval', script], {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let output = '';
		let settled = false;
		const timeout = setTimeout(() => {
			settled = true;
			child.kill('SIGKILL');
			resolve({ status: 'timed-out', output });
		}, 5000);
		child.stdout.setEncoding('utf8');
		child.stdout.on('data', chunk => {
			output += chunk;
		});
		child.once('error', error => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			reject(error);
		});
		child.once('close', () => {
			if (settled) return;
			settled = true;
			clearTimeout(timeout);
			resolve({ status: 'completed', output });
		});
	});
}

describe('agent execution telemetry', () => {
	let temporaryRoot: string;
	let repositoryRoot: string;
	let storeDirectory: string;

	beforeEach(() => {
		temporaryRoot = mkdtempSync(join(tmpdir(), 'pdf2epub-agent-telemetry-'));
		repositoryRoot = join(temporaryRoot, 'checkout');
		storeDirectory = join(temporaryRoot, 'private-store');
		mkdirSync(repositoryRoot);
	});

	afterEach(() => {
		rmSync(temporaryRoot, { recursive: true, force: true });
	});

	it('accepts a normalized record when unavailable values have reasons', () => {
		expect(parseAgentTelemetryEvent(telemetryEvent())).toEqual(telemetryEvent());
	});

	it.skipIf(process.platform === 'win32')(
		'records and reads a synthetic normalized event for each inventoried harness without inventing telemetry',
		() => {
			const events = inventoriedHarnessExamples.map(({ harnessName, eventId }) =>
				syntheticHarnessEvent(harnessName, eventId),
			);
			const telemetryCli = join(import.meta.dirname, '../../scripts/agent-telemetry.ts');
			const cliOptions = ['--store-dir', storeDirectory, '--repository-root', repositoryRoot];

			for (const event of events) {
				const recorded = execFileSync(process.execPath, [telemetryCli, 'record', ...cliOptions], {
					input: JSON.stringify(event),
					encoding: 'utf8',
				});
				expect(JSON.parse(recorded)).toEqual({ recorded: true, eventId: event.eventId });
			}

			const listed = execFileSync(process.execPath, [telemetryCli, 'list', ...cliOptions], {
				encoding: 'utf8',
			});
			const storedEvents = JSON.parse(listed) as ReturnType<typeof syntheticHarnessEvent>[];
			expect(storedEvents).toHaveLength(inventoriedHarnessExamples.length);
			for (const event of events) expect(storedEvents).toContainEqual(event);
			for (const event of storedEvents) {
				expect(event.usage.inputTokens).toEqual(
					unavailable('No native value is included in this synthetic harness example.'),
				);
				expect(event.costUsd).toEqual(
					unavailable('No native value is included in this synthetic harness example.'),
				);
				expect(event.resources.peakMemoryBytes).toEqual(
					unavailable('No native value is included in this synthetic harness example.'),
				);
			}
		},
	);

	it('accepts a non-secret task revision containing the letters sk', () => {
		const event = {
			...telemetryEvent(),
			promptRevision: reported('task-implementation-workflow', 'git'),
		};

		expect(() => parseAgentTelemetryEvent(event)).not.toThrow();
	});

	it.each(['prompt', 'messages', 'toolArguments', 'toolOutput'])('rejects raw %s fields', field => {
		const unsafeEvent = { ...telemetryEvent(), [field]: 'private transcript content' };

		expect(() => parseAgentTelemetryEvent(unsafeEvent)).toThrow();
	});

	it('rejects cost values that do not come from a provider-billed source', () => {
		const estimatedCost = {
			...telemetryEvent(),
			costUsd: { status: 'reported', value: 0.02, source: 'catalog-estimate' },
		};

		expect(() => parseAgentTelemetryEvent(estimatedCost)).toThrow();
	});

	it('rejects token counts unless the provider reported them', () => {
		const harnessEstimate = {
			...telemetryEvent(),
			usage: {
				inputTokens: reported(100, 'harness'),
				outputTokens: unavailable('The provider did not report output tokens.'),
			},
		};

		expect(() => parseAgentTelemetryEvent(harnessEstimate)).toThrow();
	});

	it('accepts provider-reported token counts and blocks sensitive metadata', () => {
		const providerUsage = {
			...telemetryEvent(),
			usage: {
				inputTokens: reported(100, 'provider'),
				outputTokens: reported(50, 'provider'),
			},
		};
		const privateHarnessName = {
			...telemetryEvent(),
			harness: { ...telemetryEvent().harness, name: 'maintainer@example.com' },
		};

		expect(parseAgentTelemetryEvent(providerUsage)).toEqual(providerUsage);
		expect(() => parseAgentTelemetryEvent(privateHarnessName)).toThrow();
	});

	it('rejects unavailable metrics without an explicit reason', () => {
		const missingReason = {
			...telemetryEvent(),
			usage: {
				inputTokens: { status: 'unavailable', value: null, reason: '' },
				outputTokens: unavailable('The provider did not report output tokens.'),
			},
		};

		expect(() => parseAgentTelemetryEvent(missingReason)).toThrow();
	});

	it('rejects invalid time ranges and tool calls without a tool name', () => {
		const invalidTimeRange = {
			...telemetryEvent(),
			endedAt: '2026-12-29T09:59:59.000Z',
		};
		const unnamedToolCall = {
			...telemetryEvent(),
			eventType: 'tool-call',
		};

		expect(() => parseAgentTelemetryEvent(invalidTimeRange)).toThrow();
		expect(() => parseAgentTelemetryEvent(unnamedToolCall)).toThrow();
	});

	it.skipIf(process.platform === 'win32')(
		'stores and reads normalized records with private POSIX permissions',
		async () => {
			const event = telemetryEvent();
			await writeAgentTelemetryEvent(storeDirectory, repositoryRoot, event);

			expect(await readAgentTelemetryEvents(storeDirectory, repositoryRoot)).toEqual([event]);
			if (process.platform !== 'win32') {
				expect(statSync(storeDirectory).mode & 0o077).toBe(0);
				expect(statSync(join(storeDirectory, 'events')).mode & 0o077).toBe(0);
				expect(
					statSync(join(storeDirectory, 'events', 'event-public-test.json')).mode & 0o077,
				).toBe(0);
			}
		},
	);

	it.skipIf(process.platform === 'win32')(
		'refuses to create telemetry storage inside the repository',
		async () => {
			const unsafeStore = join(repositoryRoot, '.agent-telemetry');

			expect(() => writeAgentTelemetryEvent(unsafeStore, repositoryRoot, telemetryEvent())).toThrow(
				'outside the repository',
			);
			expect(() => statSync(unsafeStore)).toThrow();
		},
	);

	it.runIf(process.platform !== 'win32' && caseInsensitiveFileSystem)(
		'refuses a case-aliased store path inside the repository',
		() => {
			const caseAliasedRepositoryRoot = join(temporaryRoot, 'CHECKOUT');
			const unsafeStore = join(caseAliasedRepositoryRoot, 'private-store');

			expect(() => writeAgentTelemetryEvent(unsafeStore, repositoryRoot, telemetryEvent())).toThrow(
				'outside the repository',
			);
			expect(() => statSync(unsafeStore)).toThrow();
		},
	);

	it.skipIf(process.platform === 'win32')(
		'refuses a symlink as the telemetry store directory',
		() => {
			const actualStore = join(temporaryRoot, 'actual-store');
			const symlinkedStore = join(temporaryRoot, 'store-link');
			mkdirSync(actualStore);
			symlinkSync(actualStore, symlinkedStore);

			expect(() =>
				writeAgentTelemetryEvent(symlinkedStore, repositoryRoot, telemetryEvent()),
			).toThrow('not a symlink');
		},
	);

	it.skipIf(process.platform === 'win32')(
		'deletes only records older than the requested cutoff',
		async () => {
			const oldEvent = telemetryEvent('2026-12-01T10:00:00.000Z', 'event-public-old');
			const recentEvent = telemetryEvent('2026-12-20T10:00:00.000Z', 'event-public-recent');
			await writeAgentTelemetryEvent(storeDirectory, repositoryRoot, oldEvent);
			await writeAgentTelemetryEvent(storeDirectory, repositoryRoot, recentEvent);

			const result = await deleteAgentTelemetryEventsBefore(
				storeDirectory,
				repositoryRoot,
				'2026-12-15T00:00:00.000Z',
			);

			expect(result).toEqual({ deleted: 1, retained: 1 });
			expect(await readAgentTelemetryEvents(storeDirectory, repositoryRoot)).toEqual([recentEvent]);
		},
	);

	it.skipIf(process.platform === 'win32')(
		'handles concurrent first writes to a new private store',
		async () => {
			const workerCount = 8;
			const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
			const telemetryUrl = new URL('../../src/agent-governance/telemetry.ts', import.meta.url).href;
			const events = Array.from({ length: workerCount }, (_, index) =>
				telemetryEvent(
					`2026-12-29T10:00:${String(index).padStart(2, '0')}.000Z`,
					`event-public-concurrent-${index}`,
				),
			);
			const results = await Promise.all(
				events.map(event =>
					writeTelemetryFromWorker({
						barrier,
						workerCount,
						telemetryUrl,
						storeDirectory,
						repositoryRoot,
						event,
					}),
				),
			);

			expect(results).toEqual(events.map(() => ({ success: true })));
			expect(readAgentTelemetryEvents(storeDirectory, repositoryRoot)).toHaveLength(workerCount);
		},
	);

	it.skipIf(process.platform === 'win32')(
		'publishes complete event files and preserves an existing event ID',
		() => {
			const originalEvent = telemetryEvent();
			const conflictingEvent = {
				...telemetryEvent('2026-12-29T11:00:00.000Z'),
				model: reported('different-model', 'harness'),
			};
			writeAgentTelemetryEvent(storeDirectory, repositoryRoot, originalEvent);

			expect(() =>
				writeAgentTelemetryEvent(storeDirectory, repositoryRoot, conflictingEvent),
			).toThrow();
			expect(readAgentTelemetryEvents(storeDirectory, repositoryRoot)).toEqual([originalEvent]);
			expect(readdirSync(storeDirectory)).toEqual(['events']);
		},
	);

	it.skipIf(process.platform === 'win32')(
		'rejects a FIFO event entry without blocking',
		async () => {
			await writeAgentTelemetryEvent(storeDirectory, repositoryRoot, telemetryEvent());
			const fifoPath = join(storeDirectory, 'events', 'stalled.json');
			execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' });
			chmodSync(fifoPath, 0o600);

			const result = await readTelemetryFromChild(storeDirectory, repositoryRoot);

			expect(result).toMatchObject({ status: 'completed' });
			expect(result.output).toContain('rejected:');
			expect(result.output).toContain('not a regular file');
		},
	);

	it.runIf(process.platform === 'win32')('fails closed on Windows storage access', () => {
		expect(() =>
			writeAgentTelemetryEvent(storeDirectory, repositoryRoot, telemetryEvent()),
		).toThrow('Agent telemetry storage is disabled on Windows');
	});

	it('exports a redacted failure case without the source run ID or transcript', () => {
		const failedEvent = {
			...telemetryEvent(),
			runId: reported('private-run-identifier', 'harness'),
			resultStatus: reported('failure', 'harness'),
		};
		const evalCase = createRedactedAgentFailureCase(failedEvent, {
			caseId: 'workflow-review-gate',
			taskSummary: 'Add the independent review gate to the shared workflow.',
			failureCategory: 'required-workflow-section-missing',
			verificationCommand: 'pnpm exec vitest run test/agent-governance/workflow.test.ts',
			expectedBehavior: 'The shared workflow documents independent review and pre-push checks.',
		});

		const exported = JSON.stringify(evalCase);
		expect(evalCase).toMatchObject({
			sourceEventType: 'run',
			sourceEventStatus: 'failure',
			overallRunOutcome: 'failure',
		});
		expect(evalCase.redacted).toBe(true);
		expect(exported).not.toContain('private-run-identifier');
		expect(exported).not.toContain('private transcript content');
		expect(exported).not.toContain('prompt');
	});

	it('exports a redacted local shell tool failure case', () => {
		const failedEvent = {
			...telemetryEvent(),
			sessionId: unavailable('The native session identifier was not exported.'),
			runId: reported('private-run-identifier', 'harness'),
			harness: {
				...telemetryEvent().harness,
				name: 'GitHub Copilot CLI',
				environment: 'local',
				accountScope: 'unknown',
			},
			provider: unavailable('Provider attribution was not recorded for this subprocess event.'),
			model: unavailable('A model identifier was not recorded for this subprocess event.'),
			pullRequestNumber: unavailable('Source pull request metadata is omitted from the case.'),
			headSha: unavailable('Source commit metadata is omitted from the case.'),
			baseSha: unavailable('Base commit metadata is omitted from the case.'),
			eventType: 'tool-call',
			toolName: reported('shell', 'harness'),
			exitCode: reported(128, 'runtime'),
			resultStatus: reported('failure', 'runtime'),
		};
		const expectedCase = JSON.parse(
			readFileSync(
				join(import.meta.dirname, '../../agent-evals/cases/local-copilot-shell-tool-exit-128.json'),
				'utf8',
			),
		);
		const evalCase = createRedactedAgentFailureCase(failedEvent, {
			caseId: expectedCase.caseId,
			taskSummary: expectedCase.taskSummary,
			failureCategory: expectedCase.failureCategory,
			verificationCommand: expectedCase.verificationCommand,
			expectedBehavior: expectedCase.expectedBehavior,
		});

		expect(evalCase).toEqual(expectedCase);
		expect(JSON.stringify(evalCase)).not.toContain('private-run-identifier');
	});

	it.skipIf(process.platform === 'win32')(
		'replays a redacted shell tool failure through the telemetry CLI',
		() => {
			const controlledProcess = spawnSync(process.execPath, ['--eval', 'process.exit(128)'], {
				stdio: 'ignore',
			});
			if (controlledProcess.error || controlledProcess.status !== 128) {
				throw new Error('The controlled child process did not return exit code 128.');
			}
			mkdirSync(storeDirectory, { mode: 0o700 });

			const expectedCase = JSON.parse(
				readFileSync(
					join(
						import.meta.dirname,
						'../../agent-evals/cases/local-copilot-shell-tool-exit-128.json',
					),
					'utf8',
				),
			);
			const sourceEvent = {
				...telemetryEvent(),
				eventId: 'private-source-event',
				sessionId: reported('private-source-session', 'harness'),
				runId: reported('private-source-run', 'harness'),
				harness: {
					...telemetryEvent().harness,
					name: 'GitHub Copilot CLI',
					environment: 'local',
					accountScope: 'unknown',
				},
				headSha: unavailable('The controlled subprocess replay has no source commit.'),
				eventType: 'tool-call',
				toolName: reported('shell', 'harness'),
				exitCode: reported(controlledProcess.status, 'runtime'),
				resultStatus: reported('failure', 'runtime'),
			};
			const telemetryCli = join(import.meta.dirname, '../../scripts/agent-telemetry.ts');
			const cliOptions = ['--store-dir', storeDirectory, '--repository-root', repositoryRoot];

			execFileSync(process.execPath, [telemetryCli, 'record', ...cliOptions], {
				input: JSON.stringify(sourceEvent),
				encoding: 'utf8',
			});
			const exportedCase = execFileSync(
				process.execPath,
				[
					telemetryCli,
					'export-failure',
					...cliOptions,
					'--event-id',
					sourceEvent.eventId,
					'--case-id',
					expectedCase.caseId,
					'--task-summary',
					expectedCase.taskSummary,
					'--failure-category',
					expectedCase.failureCategory,
					'--verification-command',
					expectedCase.verificationCommand,
					'--expected-behavior',
					expectedCase.expectedBehavior,
				],
				{ encoding: 'utf8' },
			);

			expect(JSON.parse(exportedCase)).toEqual(expectedCase);
			expect(exportedCase).not.toContain('private-source-event');
			expect(exportedCase).not.toContain('private-source-session');
			expect(exportedCase).not.toContain('private-source-run');
		},
	);

	it('preserves tool-call failure scope without asserting a failed overall run', () => {
		const failedEvent = {
			...telemetryEvent(),
			eventType: 'tool-call',
			toolName: reported('shell', 'harness'),
			exitCode: reported(128, 'runtime'),
			resultStatus: reported('failure', 'runtime'),
		};
		const evalCase = createRedactedAgentFailureCase(failedEvent, {
			caseId: 'tool-call-failure-scope',
			taskSummary: 'A shell subprocess could not start.',
			failureCategory: 'subprocess-resource-exhaustion',
			verificationCommand: 'pnpm test',
			expectedBehavior: 'Keep the tool failure distinct from the overall run outcome.',
		});

		expect(evalCase).toHaveProperty('sourceEventType', 'tool-call');
		expect(evalCase).toHaveProperty('overallRunOutcome', 'unknown');
	});

	it('rejects credentials and personal paths in an exported failure case', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'private-source-rejected',
				taskSummary: 'Fix a failure using token sk-secret-looking-value-1234567890',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain a credential.',
			}),
		).toThrow('credential, email address, or personal path');
	});

	it('rejects Linux root-home paths in exported failure text', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'root-home-path-rejected',
				taskSummary: 'Cannot read /root/.ssh/id_ed25519 after the tool failure.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain a private filesystem path.',
			}),
		).toThrow('credential, email address, or personal path');
	});

	it('rejects home-directory shorthand in exported failure text', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		for (const privatePath of ['~/.ssh/id_ed25519', '~maintainer/.ssh/id_ed25519']) {
			expect(() =>
				createRedactedAgentFailureCase(failedEvent, {
					caseId: 'home-shorthand-rejected',
					taskSummary: `Could not read ${privatePath} after the tool failure.`,
					failureCategory: 'test-failure',
					verificationCommand: 'pnpm test',
					expectedBehavior: 'The case should not retain a private filesystem path.',
				}),
			).toThrow('credential, email address, or personal path');
		}
	});

	it('redacts session identifiers from unavailable source exit-code reasons', () => {
		const sourceSessionId = 'private-session-id';
		const failedEvent = {
			...telemetryEvent(),
			sessionId: reported(sourceSessionId, 'harness'),
			exitCode: unavailable(`No exit code was collected for ${sourceSessionId}.`),
			resultStatus: reported('failure', 'harness'),
		};
		const evalCase = createRedactedAgentFailureCase(failedEvent, {
			caseId: 'unavailable-exit-code-reason',
			taskSummary: 'The run failed before a process exit code was available.',
			failureCategory: 'test-failure',
			verificationCommand: 'pnpm test',
			expectedBehavior: 'Preserve failure status while keeping private identifiers out.',
		});

		expect(evalCase.sourceExitCode).toEqual(unavailable('The source exit code was unavailable.'));
		expect(JSON.stringify(evalCase)).not.toContain(sourceSessionId);
	});

	it.each([
		`ghp_${'A'.repeat(36)}`,
		`github_pat_${'A'.repeat(40)}`,
		`gho_${'A'.repeat(36)}`,
		`ghu_${'A'.repeat(36)}`,
		`ghs_${'A'.repeat(36)}`,
		`ghr_${'A'.repeat(36)}`,
	])('rejects GitHub access token prefixes in failure text', token => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'private-token-rejected',
				taskSummary: `Investigate the provided credential ${token}`,
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain a credential.',
			}),
		).toThrow('credential, email address, or personal path');
	});

	it('accepts version-pinned package commands in failure cases', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'pinned-package-command',
				taskSummary: 'Verify the reported test failure.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm dlx vitest@3.2.1',
				expectedBehavior: 'The failure can be reproduced with the pinned test runner.',
			}),
		).not.toThrow();
	});

	it('rejects email addresses with quoted local parts in failure text', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'quoted-email-rejected',
				taskSummary: 'Contact "maintainer"@example.com about the failure.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain personal information.',
			}),
		).toThrow('credential, email address, or personal path');
	});

	it.each(['Contact "maintainer@example.com".', 'git log --author="maintainer@example.com"'])(
		'rejects email addresses wrapped in quotes: %s',
		taskSummary => {
			const failedEvent = {
				...telemetryEvent(),
				resultStatus: reported('failure', 'harness'),
			};

			expect(() =>
				createRedactedAgentFailureCase(failedEvent, {
					caseId: 'quoted-email-rejected',
					taskSummary,
					failureCategory: 'test-failure',
					verificationCommand: 'pnpm test',
					expectedBehavior: 'The case should not retain personal information.',
				}),
			).toThrow('credential, email address, or personal path');
		},
	);

	it('rejects multiple email addresses in failure text', () => {
		const failedEvent = {
			...telemetryEvent(),
			resultStatus: reported('failure', 'harness'),
		};

		expect(() =>
			createRedactedAgentFailureCase(failedEvent, {
				caseId: 'private-emails-rejected',
				taskSummary: 'Compare alice@example.com with bob@example.org.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain personal information.',
			}),
		).toThrow('credential, email address, or personal path');
	});

	it.each(['taskSummary', 'verificationCommand'])(
		'rejects an email address followed by punctuation in %s',
		field => {
			const failedEvent = {
				...telemetryEvent(),
				resultStatus: reported('failure', 'harness'),
			};
			const caseInput = {
				caseId: 'private-email-rejected',
				taskSummary: 'Review the submitted case.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The case should not retain personal information.',
				[field]: 'Contact maintainer@example.com.',
			};

			expect(() => createRedactedAgentFailureCase(failedEvent, caseInput)).toThrow(
				'credential, email address, or personal path',
			);
		},
	);

	it('rejects email addresses with trailing punctuation in unavailable reasons', () => {
		const unsafeEvent = {
			...telemetryEvent(),
			configurationRevision: unavailable('Contact maintainer@example.com.'),
		};

		expect(() => parseAgentTelemetryEvent(unsafeEvent)).toThrow(
			'credential, email address, or personal path',
		);
	});

	it('documents the known harnesses, MCP source, gaps, and six-month policy', () => {
		const documentation = readFileSync(
			join(import.meta.dirname, '../../docs/agent-execution-history.md'),
			'utf8',
		);

		for (const item of [
			'Codex through T3',
			'GitHub Copilot, personal and company scopes',
			'Google Antigravity (`agy`)',
			'Cursor, company account scope',
			'OpenCode',
			'Pi',
			'LiteLLM to Bedrock',
			'ai-memory MCP in this environment',
			'183 days',
			'only active maintainer',
			'identified a candidate from a local Copilot CLI session',
			'agent-evals/cases/local-copilot-shell-tool-exit-128.json',
			'controlled CLI replay',
			'unavailable exit codes',
			'The #64 exportable-case criterion is verified.',
			'The exact historical cause is',
		]) {
			expect(documentation).toContain(item);
		}
	});
});
