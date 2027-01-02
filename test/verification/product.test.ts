import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getRepositoryRoot, getShortHeadSha, gitRefExists } from '../../src/verification/git.ts';
import { runProductVerification } from '../../src/verification/product.ts';

describe('deterministic product verification', () => {
	const directories: string[] = [];

	afterEach(() => {
		for (const directory of directories.splice(0)) {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it('verifies scan, status, review and build with SHA-bound artifacts', async () => {
		const artifactDir = mkdtempSync(join(tmpdir(), 'pdf2epub-verification-artifacts-'));
		directories.push(artifactDir);
		const rootTraineddataExisted = existsSync('eng.traineddata');

		const evidence = await runProductVerification({
			artifactDir,
			baseRef: 'HEAD',
		});
		if (process.platform !== 'darwin' && !rootTraineddataExisted)
			expect(existsSync('eng.traineddata')).toBe(false);

		expect(evidence.version).toBe(1);
		expect(evidence.mode).toBe('deterministic-offline');
		expect(evidence.headSha).toMatch(/^[0-9a-f]{40}$/);
		expect(evidence.baseSha).toMatch(/^[0-9a-f]{40}$/);
		expect(evidence.workingTree.contentSha256).toMatch(/^[0-9a-f]{64}$/);
		expect(evidence.steps.map(step => step.name)).toEqual(['scan', 'status', 'review', 'build']);
		expect(evidence.steps.every(step => step.status === 'passed')).toBe(true);
		expect(evidence.epub).toMatchObject({
			packageStatus: 'valid',
			canPublishDraft: true,
		});
		expect(evidence.epub.spineFileCount).toBeGreaterThan(0);
		expect(evidence.epub.navigationTargetCount).toBeGreaterThan(0);
		expect(evidence.workspace.removed).toBe(true);
		expect(existsSync(evidence.workspace.path)).toBe(false);

		for (const artifactPath of Object.values(evidence.artifacts)) {
			expect(existsSync(artifactPath)).toBe(true);
		}
		expect(readFileSync(evidence.artifacts.reviewHtml, 'utf8')).toContain(
			'pdf2epub Review Inspector',
		);
		expect(JSON.parse(readFileSync(evidence.artifacts.evidence, 'utf8'))).toEqual(evidence);
		await expect(
			runProductVerification({
				artifactDir,
				baseRef: 'HEAD',
			}),
		).rejects.toThrow(/Refusing to overwrite existing verification artifact/);
	});

	it('refuses artifact paths outside its cache and temporary roots', async () => {
		const artifactDir = join(dirname(tmpdir()), 'pdf2epub-verification-outside-roots');
		await expect(
			runProductVerification({
				artifactDir,
				baseRef: 'HEAD',
			}),
		).rejects.toThrow(/must be inside/);
		expect(existsSync(artifactDir)).toBe(false);
	});

	it('keeps a workspace only when explicitly requested', async () => {
		const artifactDir = mkdtempSync(join(tmpdir(), 'pdf2epub-verification-kept-'));
		directories.push(artifactDir);
		const evidence = await runProductVerification({
			artifactDir,
			baseRef: 'HEAD',
			keepWorkspace: true,
		});

		expect(evidence.workspace.removed).toBe(false);
		expect(existsSync(evidence.workspace.path)).toBe(true);
		directories.push(evidence.workspace.path);
	});

	it('resolves bounded Git facts through a fixed executable', () => {
		expect(getRepositoryRoot()).toBe(process.cwd());
		expect(getShortHeadSha()).toMatch(/^[0-9a-f]{12}$/);
		expect(gitRefExists('HEAD')).toBe(true);
		expect(gitRefExists('refs/heads/pdf2epub-definitely-missing')).toBe(false);
		expect(() => gitRefExists('bad..ref')).toThrow(/Invalid Git ref/);
	});

	it('preserves the failed flow in the run log', async () => {
		const artifactDir = mkdtempSync(join(tmpdir(), 'pdf2epub-verification-failure-'));
		directories.push(artifactDir);
		const originalFetch = globalThis.fetch;
		globalThis.fetch = async (input, init) => {
			if (String(input).endsWith('/api/book')) {
				throw new Error('Simulated review route failure');
			}
			return originalFetch(input, init);
		};

		try {
			await expect(
				runProductVerification({
					artifactDir,
					baseRef: 'HEAD',
				}),
			).rejects.toThrow('Simulated review route failure');
		} finally {
			globalThis.fetch = originalFetch;
		}

		const runLog = readFileSync(join(artifactDir, 'run.log'), 'utf8');
		expect(runLog).toContain('[failed] review');
		expect(runLog).toContain('Simulated review route failure');
	});
});
