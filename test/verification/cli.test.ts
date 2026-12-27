import { describe, expect, it } from 'vitest';
import { defaultBaseRef, runVerificationCli } from '../../src/verification/cli.ts';
import type { ProductVerificationEvidence } from '../../src/verification/product.ts';

const EVIDENCE: ProductVerificationEvidence = {
	version: 1,
	mode: 'deterministic-offline',
	headSha: 'a'.repeat(40),
	baseSha: 'b'.repeat(40),
	startedAt: '2026-01-01T00:00:00.000Z',
	completedAt: '2026-01-01T00:00:01.000Z',
	steps: [
		{ name: 'scan', status: 'passed', durationMs: 1, output: '' },
		{ name: 'status', status: 'passed', durationMs: 1, output: '' },
		{ name: 'review', status: 'passed', durationMs: 1, output: '' },
		{ name: 'build', status: 'passed', durationMs: 1, output: '' },
	],
	epub: {
		packageStatus: 'valid',
		canPublishDraft: true,
		packageErrorCount: 0,
		navigationTargetCount: 1,
		spineFileCount: 2,
		assetCount: 1,
	},
	workspace: {
		path: '/tmp/pdf2epub-test-workspace',
		removed: false,
	},
	workingTree: {
		status: 'clean',
		contentSha256: 'c'.repeat(64),
	},
	artifacts: {
		evidence: '/tmp/evidence.json',
		runLog: '/tmp/run.log',
		reviewHtml: '/tmp/review.html',
		epub: '/tmp/output.epub',
	},
};

describe('product verification CLI', () => {
	it('selects origin/main, local main, or HEAD in checkout order', () => {
		expect(defaultBaseRef(ref => ref === 'refs/remotes/origin/main')).toBe('origin/main');
		expect(defaultBaseRef(ref => ref === 'refs/heads/main')).toBe('main');
		expect(defaultBaseRef(() => false)).toBe('HEAD');
	});

	it('passes deterministic options to the verifier and prints its artifacts', async () => {
		const output: string[] = [];
		let capturedOptions: unknown;
		await runVerificationCli(['node', 'verify-pdf2epub', '--keep-workspace'], {
			getShortHeadSha: () => '123456789abc',
			gitRefExists: ref => ref === 'refs/remotes/origin/main',
			log: message => output.push(message),
			now: () => new Date('2026-01-02T03:04:05.678Z'),
			runVerification: async options => {
				capturedOptions = options;
				return EVIDENCE;
			},
		});

		expect(capturedOptions).toEqual({
			artifactDir: '.cache/verify-pdf2epub/2026-01-02T03-04-05Z-123456789abc',
			baseRef: 'origin/main',
			keepWorkspace: true,
		});
		expect(output).toContain(
			`[pdf2epub] Product verification passed 4 flow(s) at ${EVIDENCE.headSha}.`,
		);
		expect(output).toContain(`[pdf2epub] Evidence: ${EVIDENCE.artifacts.evidence}`);
	});

	it('reports failures and sets a non-zero exit code', async () => {
		const errors: string[] = [];
		const exitCodes: number[] = [];
		await runVerificationCli(['node', 'verify-pdf2epub'], {
			getShortHeadSha: () => '123456789abc',
			gitRefExists: () => false,
			logError: message => errors.push(message),
			now: () => new Date('2026-01-02T03:04:05.000Z'),
			runVerification: async () => {
				throw new Error('fixture failure');
			},
			setExitCode: code => exitCodes.push(code),
		});

		expect(errors).toEqual(['[pdf2epub] Product verification failed: fixture failure']);
		expect(exitCodes).toEqual([1]);
	});
});
