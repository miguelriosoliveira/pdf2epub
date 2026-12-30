import { describe, expect, it } from 'vitest';
import {
	createRedactedAgentFailureCase,
	parseAgentTelemetryEvent,
} from '../../src/agent-governance/telemetry.ts';

const reported = (value: string, source: string) => ({ status: 'reported', value, source });
const unavailable = (reason: string) => ({ status: 'unavailable', value: null, reason });

function failedEvent(sessionId = 'session-safe') {
	const timestamp = '2026-12-29T10:00:00.000Z';
	return {
		version: 1,
		eventId: 'review-repro-event',
		sessionId: reported(sessionId, 'harness'),
		runId: reported('run-safe', 'harness'),
		harness: {
			name: 'Codex/T3',
			version: unavailable('not reported'),
			environment: 'cloud',
			accountScope: 'not-applicable',
		},
		provider: reported('openai', 'provider'),
		model: reported('model-safe', 'harness'),
		promptRevision: unavailable('not reported'),
		skillRevision: unavailable('not reported'),
		configurationRevision: unavailable('not reported'),
		repositorySlug: reported('owner/repo', 'git'),
		pullRequestNumber: unavailable('not a pull request'),
		headSha: reported('a'.repeat(40), 'git'),
		baseSha: unavailable('not reported'),
		eventType: 'run',
		toolName: unavailable('run event'),
		startedAt: timestamp,
		endedAt: timestamp,
		waitDurationMs: unavailable('not measured'),
		executionDurationMs: unavailable('not measured'),
		retryCount: unavailable('not reported'),
		exitCode: unavailable('not applicable'),
		resultStatus: reported('failure', 'harness'),
		resources: {
			cpuUserMs: unavailable('not measured'),
			cpuSystemMs: unavailable('not measured'),
			peakMemoryBytes: unavailable('not measured'),
			residentMemoryBytes: unavailable('not measured'),
			concurrency: unavailable('not measured'),
			subprocessDurationMs: unavailable('not measured'),
		},
		usage: {
			inputTokens: unavailable('not reported'),
			outputTokens: unavailable('not reported'),
		},
		costUsd: unavailable('not reported'),
	};
}

describe('review regression reproductions', () => {
	it('rejects credential-like values in identifier fields', () => {
		const unsafeEvent = failedEvent('sk-abcdefghijklmnopqrs');

		expect(() => parseAgentTelemetryEvent(unsafeEvent)).toThrow();
	});

	it('rejects credential-like case IDs from redacted failure exports', () => {
		expect(() =>
			createRedactedAgentFailureCase(failedEvent(), {
				caseId: 'sk-abcdefghijklmnopqrs',
				taskSummary: 'A safe abstract task summary.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The expected behavior is preserved.',
			}),
		).toThrow();
	});

	it.each([
		['eventId', 'sk-abcdefghijklmnopqrs'],
		['runId', reported('sk-abcdefghijklmnopqrs', 'harness')],
		['promptRevision', reported('sk-abcdefghijklmnopqrs', 'git')],
		['repositorySlug', reported('sk-abcdefghijklmnopqrs/repo', 'git')],
	] as const)('rejects credential-like %s values', (field, unsafeValue) => {
		const event = failedEvent();
		const unsafeEvent =
			field === 'eventId' ? { ...event, eventId: unsafeValue } : { ...event, [field]: unsafeValue };

		expect(() => parseAgentTelemetryEvent(unsafeEvent)).toThrow();
	});

	it('rejects credential-like tool names', () => {
		const unsafeToolCall = {
			...failedEvent(),
			eventType: 'tool-call',
			toolName: reported('sk-abcdefghijklmnopqrs', 'harness'),
		};

		expect(() => parseAgentTelemetryEvent(unsafeToolCall)).toThrow();
	});

	it('rejects credential-like failure categories', () => {
		expect(() =>
			createRedactedAgentFailureCase(failedEvent(), {
				caseId: 'safe-case',
				taskSummary: 'A safe abstract task summary.',
				failureCategory: 'sk-abcdefghijklmnopqrs',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The expected behavior is preserved.',
			}),
		).toThrow();
	});
});
