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
		eventId: 'review-round-two-event',
		sessionId: reported(sessionId, 'harness'),
		runId: reported('run-safe', 'harness'),
		harness: {
			name: 'Google Antigravity',
			version: unavailable('not reported'),
			environment: 'local',
			accountScope: 'personal',
		},
		provider: reported('google', 'provider'),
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

const googleApiKeyShapedValue = `AIza${'0'.repeat(35)}`;

describe('round two telemetry privacy reproductions', () => {
	it('rejects a Google API-key-shaped value in a normalized session identifier', () => {
		const unsafeEvent = failedEvent(googleApiKeyShapedValue);

		expect(() => parseAgentTelemetryEvent(unsafeEvent)).toThrow();
	});

	it('rejects a Google API-key-shaped value in an exported case ID', () => {
		expect(() =>
			createRedactedAgentFailureCase(failedEvent(), {
				caseId: googleApiKeyShapedValue,
				taskSummary: 'A safe abstract task summary.',
				failureCategory: 'test-failure',
				verificationCommand: 'pnpm test',
				expectedBehavior: 'The failure can be checked without private source content.',
			}),
		).toThrow();
	});
});
