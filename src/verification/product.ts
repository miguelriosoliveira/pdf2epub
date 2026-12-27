import { createHash } from 'node:crypto';
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createCliProgram } from '../cli/index.ts';
import { parsePackagedEpub } from '../coverage/packaging.ts';
import { CoveragePolicyError } from '../coverage/report.ts';
import type { OcrProvider, RenderPageImageOptions } from '../ocr/provider.ts';
import type { OcrBatchOutput, OcrEngine } from '../types/domain.ts';
import { type ReviewServerHandle, startReviewServer } from '../web/server.ts';
import { runGit, runGitBuffer } from './git.ts';

const PNG_1X1 = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
	'base64',
);

export interface ProductVerificationOptions {
	artifactDir: string;
	baseRef?: string;
	keepWorkspace?: boolean;
}

export interface ProductVerificationStep {
	name: 'scan' | 'status' | 'review' | 'build';
	status: 'passed' | 'failed';
	durationMs: number;
	output: string;
}

export interface ProductVerificationEvidence {
	version: 1;
	mode: 'deterministic-offline';
	headSha: string;
	baseSha: string;
	startedAt: string;
	completedAt: string;
	steps: ProductVerificationStep[];
	epub: {
		packageStatus: 'valid' | 'invalid';
		canPublishDraft: boolean;
		packageErrorCount: number;
		navigationTargetCount: number;
		spineFileCount: number;
		assetCount: number;
	};
	workspace: {
		path: string;
		removed: boolean;
	};
	workingTree: {
		status: 'clean' | 'dirty';
		contentSha256: string;
	};
	artifacts: {
		evidence: string;
		runLog: string;
		reviewHtml: string;
		epub: string;
	};
}

class DeterministicFixtureProvider implements OcrProvider {
	readonly engine: OcrEngine = 'tesseract';

	async getPdfPageCount(): Promise<number> {
		return 1;
	}

	async recognizePages(options: {
		onPageProgress?: (completedPages: number, totalTargetPages: number) => void;
	}): Promise<OcrBatchOutput> {
		options.onPageProgress?.(1, 1);
		return {
			totalPages: 1,
			pages: [
				{
					page: 1,
					widthPx: 1200,
					heightPx: 1600,
					lines: [
						{
							text: 'Verification Guide',
							confidence: 1,
							bbox: { x: 0.1, y: 0.08, width: 0.6, height: 0.04 },
						},
						{
							text: 'A deterministic offline paragraph verifies the real command handlers.',
							confidence: 1,
							bbox: { x: 0.1, y: 0.16, width: 0.8, height: 0.04 },
						},
					],
				},
			],
		};
	}

	async renderPageImage(options: RenderPageImageOptions): Promise<string> {
		mkdirSync(dirname(options.outputPath), { recursive: true });
		writeFileSync(options.outputPath, PNG_1X1);
		return options.outputPath;
	}
}

function isPathInside(root: string, candidate: string): boolean {
	const pathFromRoot = relative(root, candidate);
	return (
		pathFromRoot === '' ||
		(!pathFromRoot.startsWith(`..${sep}`) && pathFromRoot !== '..' && !isAbsolute(pathFromRoot))
	);
}

function resolveArtifactDir(rawPath: string): string {
	const artifactDir = resolve(rawPath);
	const repositoryRoot = resolve(runGit(['rev-parse', '--show-toplevel']));
	const allowedRoots = [resolve(repositoryRoot, '.cache', 'verify-pdf2epub'), resolve(tmpdir())];
	const selectedRoot = allowedRoots.find(root => isPathInside(root, artifactDir));
	if (!selectedRoot) {
		throw new Error(
			`Verification artifact directory must be inside ${allowedRoots.join(' or ')}: ${artifactDir}`,
		);
	}
	mkdirSync(artifactDir, { recursive: true });
	const realArtifactDir = realpathSync(artifactDir);
	const realAllowedRoot = realpathSync(selectedRoot);
	if (!isPathInside(realAllowedRoot, realArtifactDir)) {
		throw new Error(
			`Verification artifact directory resolves outside an allowed root: ${artifactDir}`,
		);
	}
	return realArtifactDir;
}

function readWorkingTreeState(repositoryRoot: string): ProductVerificationEvidence['workingTree'] {
	const trackedDiff = runGitBuffer(['diff', '--binary', '--no-ext-diff', 'HEAD', '--']);
	const untrackedPaths = runGitBuffer(['ls-files', '--others', '--exclude-standard', '-z'])
		.toString('utf8')
		.split('\0')
		.filter(Boolean);
	const hash = createHash('sha256');
	hash.update('tracked-diff\0');
	hash.update(trackedDiff);
	for (const path of untrackedPaths) {
		const absolutePath = resolve(repositoryRoot, path);
		if (!isPathInside(repositoryRoot, absolutePath)) {
			throw new Error(`Refusing to fingerprint path outside repository: ${path}`);
		}
		const stats = lstatSync(absolutePath);
		const content = stats.isSymbolicLink()
			? Buffer.from(readlinkSync(absolutePath, 'utf8'))
			: readFileSync(absolutePath);
		hash.update('untracked\0');
		hash.update(path);
		hash.update(stats.isSymbolicLink() ? 'symlink\0' : 'file\0');
		hash.update(content);
	}
	return {
		status: trackedDiff.byteLength === 0 && untrackedPaths.length === 0 ? 'clean' : 'dirty',
		contentSha256: hash.digest('hex'),
	};
}

function formatConsoleArguments(args: unknown[]): string {
	return args.map(value => (typeof value === 'string' ? value : JSON.stringify(value))).join(' ');
}

async function captureOutput(
	action: () => Promise<void>,
): Promise<
	{ status: 'passed'; output: string } | { status: 'failed'; output: string; error: unknown }
> {
	const output: string[] = [];
	const originalLog = console.log;
	const originalError = console.error;
	let failed = false;
	let error: unknown;
	console.log = (...args: unknown[]) => output.push(formatConsoleArguments(args));
	console.error = (...args: unknown[]) => output.push(formatConsoleArguments(args));
	try {
		await action();
	} catch (caught) {
		failed = true;
		error = caught;
		output.push(`Error: ${caught instanceof Error ? caught.message : String(caught)}`);
	} finally {
		console.log = originalLog;
		console.error = originalError;
	}
	return failed
		? { status: 'failed', output: output.join('\n'), error }
		: { status: 'passed', output: output.join('\n') };
}

function writeRunLog(path: string, steps: readonly ProductVerificationStep[]): void {
	writeFileSync(
		path,
		steps
			.map(step => `[${step.status}] ${step.name} (${step.durationMs}ms)\n${step.output}`)
			.join('\n\n'),
	);
}

async function recordStep(
	steps: ProductVerificationStep[],
	name: ProductVerificationStep['name'],
	runLogPath: string,
	action: () => Promise<void>,
): Promise<void> {
	const started = performance.now();
	const result = await captureOutput(action);
	steps.push({
		name,
		status: result.status,
		durationMs: Math.round(performance.now() - started),
		output: result.output,
	});
	writeRunLog(runLogPath, steps);
	if (result.status === 'failed') throw result.error;
}

function fixtureProgram(reviewHandle: {
	value?: ReviewServerHandle;
}): ReturnType<typeof createCliProgram> {
	const provider = new DeterministicFixtureProvider();
	return createCliProgram({
		createOcrProvider: () => provider,
		startReviewServer: async options => {
			const handle = await startReviewServer(options);
			reviewHandle.value = handle;
			return handle;
		},
	});
}

async function assertResponse(response: Response, expected: string): Promise<string> {
	if (!response.ok) {
		throw new Error(`${expected} failed with HTTP ${response.status}: ${await response.text()}`);
	}
	return response.text();
}

export async function runProductVerification(
	options: ProductVerificationOptions,
): Promise<ProductVerificationEvidence> {
	const artifactDir = resolveArtifactDir(options.artifactDir);
	const epubPath = join(artifactDir, 'output.epub');
	const reviewHtmlPath = join(artifactDir, 'review.html');
	const runLogPath = join(artifactDir, 'run.log');
	const evidencePath = join(artifactDir, 'evidence.json');
	for (const artifactPath of [epubPath, reviewHtmlPath, runLogPath, evidencePath]) {
		if (existsSync(artifactPath)) {
			throw new Error(`Refusing to overwrite existing verification artifact: ${artifactPath}`);
		}
	}

	const initialHeadSha = runGit(['rev-parse', 'HEAD']);
	const initialBaseSha = runGit(['merge-base', '--', options.baseRef ?? 'origin/main', 'HEAD']);
	const repositoryRoot = resolve(runGit(['rev-parse', '--show-toplevel']));
	const initialWorkingTree = readWorkingTreeState(repositoryRoot);
	const workspaceRoot = mkdtempSync(join(tmpdir(), 'pdf2epub-verify-'));
	if (options.keepWorkspace) {
		console.log(`[pdf2epub] Debug workspace preserved at: ${workspaceRoot}`);
	}
	const bookDir = join(workspaceRoot, 'book');
	const sourcePdf = join(workspaceRoot, 'synthetic-offline-source.pdf');
	const steps: ProductVerificationStep[] = [];
	const startedAt = new Date().toISOString();
	const reviewHandle: { value?: ReviewServerHandle } = {};

	try {
		await recordStep(steps, 'scan', runLogPath, async () => {
			await fixtureProgram(reviewHandle).parseAsync(
				[
					'scan',
					sourcePdf,
					'-o',
					bookDir,
					'--engine',
					'tesseract',
					'--threshold',
					'0.1',
					'--title',
					'Verification Guide',
					'--author',
					'pdf2epub',
				],
				{ from: 'user' },
			);
		});

		await recordStep(steps, 'status', runLogPath, async () => {
			await fixtureProgram(reviewHandle).parseAsync(['status', bookDir], { from: 'user' });
		});

		const cachedPageImage = join(bookDir, '.cache', 'pages', 'page-0001.png');
		mkdirSync(dirname(cachedPageImage), { recursive: true });
		writeFileSync(cachedPageImage, PNG_1X1);

		await recordStep(steps, 'review', runLogPath, async () => {
			await fixtureProgram(reviewHandle).parseAsync(['review', bookDir, '--port', '0'], {
				from: 'user',
			});
			const handle = reviewHandle.value;
			if (!handle) {
				throw new Error('The review command did not start a server.');
			}
			const reviewHtml = await assertResponse(await fetch(handle.url), 'Review page');
			writeFileSync(reviewHtmlPath, reviewHtml);
			const overviewText = await assertResponse(
				await fetch(`${handle.url}/api/book`),
				'Review book overview',
			);
			const overview = JSON.parse(overviewText) as { pages?: unknown[] };
			if (overview.pages?.length !== 1) {
				throw new Error('The review overview did not expose exactly one scanned page.');
			}
			await assertResponse(await fetch(`${handle.url}/api/pages/1`), 'Review page data');
			await assertResponse(
				await fetch(`${handle.url}/api/preview`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ markdown: '# Preview check' }),
				}),
				'Review preview',
			);
			await assertResponse(await fetch(`${handle.url}/api/pages/1/image`), 'Review source image');
		});
		await reviewHandle.value?.close();
		delete reviewHandle.value;

		await recordStep(steps, 'build', runLogPath, async () => {
			try {
				await fixtureProgram(reviewHandle).parseAsync(['build', bookDir, '-o', epubPath], {
					from: 'user',
				});
			} catch (error) {
				if (error instanceof CoveragePolicyError) {
					const details = error.evaluation.report.sections.packageErrors
						.map(issue => `${issue.outputLocation ?? 'package'}: ${issue.reason}`)
						.join('; ');
					const detailMessage = details ? `\nPackage details: ${details}` : '';
					throw new Error(error.message + detailMessage);
				}
				throw error;
			}
		});

		const packaged = await parsePackagedEpub(epubPath);
		if (packaged.packageStatus !== 'valid' || packaged.packageErrors.length > 0) {
			throw new Error(
				`EPUB package verification failed: ${packaged.packageErrors
					.map(error => `${error.code} ${error.location}: ${error.message}`)
					.join('; ')}`,
			);
		}

		const finalHeadSha = runGit(['rev-parse', 'HEAD']);
		const finalBaseSha = runGit(['merge-base', '--', options.baseRef ?? 'origin/main', 'HEAD']);
		const finalWorkingTree = readWorkingTreeState(repositoryRoot);
		if (
			finalHeadSha !== initialHeadSha ||
			finalBaseSha !== initialBaseSha ||
			finalWorkingTree.contentSha256 !== initialWorkingTree.contentSha256
		) {
			throw new Error('Repository revision or working tree changed during product verification.');
		}
		if (!options.keepWorkspace) {
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
		const evidence: ProductVerificationEvidence = {
			version: 1,
			mode: 'deterministic-offline',
			headSha: initialHeadSha,
			baseSha: initialBaseSha,
			startedAt,
			completedAt: new Date().toISOString(),
			steps,
			epub: {
				packageStatus: packaged.packageStatus,
				canPublishDraft: packaged.canPublishDraft,
				packageErrorCount: packaged.packageErrors.length,
				navigationTargetCount: packaged.navigationTargets.length,
				spineFileCount: packaged.spineFiles.length,
				assetCount: packaged.assets.length,
			},
			workspace: {
				path: workspaceRoot,
				removed: !existsSync(workspaceRoot),
			},
			workingTree: initialWorkingTree,
			artifacts: {
				evidence: evidencePath,
				runLog: runLogPath,
				reviewHtml: reviewHtmlPath,
				epub: epubPath,
			},
		};
		writeFileSync(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`);
		return evidence;
	} finally {
		await reviewHandle.value?.close();
		if (!options.keepWorkspace && existsSync(workspaceRoot)) {
			rmSync(workspaceRoot, { recursive: true, force: true });
		}
	}
}
