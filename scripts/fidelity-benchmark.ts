#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
	accessSync,
	constants,
	createReadStream,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
	basename,
	delimiter,
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
	sep,
} from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	buildFidelityArtifact,
	fingerprintImplementation,
} from '../src/coverage/fidelity-benchmark.ts';
import {
	bindFidelityFallbacksToAnnotations,
	evaluatePackagedFidelity,
	sourceInventoryFromFidelityBook,
} from '../src/coverage/fidelity-evaluation.ts';
import {
	type FidelityRuntimeLock,
	fidelityRuntimeMismatchFields,
	parseFidelityBenchmarkManifest,
} from '../src/coverage/fidelity-manifest.ts';
import { verifyPackagedEpub } from '../src/coverage/packaging.ts';
import { loadAllPageDocuments } from '../src/markdown/page-serializer.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = resolve(ROOT, 'src/cli/index.ts');
const IMPLEMENTATION_FINGERPRINT_FILES = [
	'package.json',
	'pnpm-lock.yaml',
	'scripts/fidelity-benchmark.ts',
	'src/cli/index.ts',
	'scripts/pdf-ocr.py',
	'src/coverage/fidelity-benchmark.ts',
	'src/coverage/fidelity-evaluation.ts',
	'src/coverage/fidelity-manifest.ts',
	'src/coverage/packaging.ts',
	'src/epub/builder.ts',
	'src/ocr/mineru-provider.ts',
] as const;
const GLM_MODEL = 'mlx-community/GLM-OCR-bf16';
const GLM_REVISION = '24f15402e83baa0a80eeeaecf5480e172abc6f2e';
const OCR_RUNTIME_OVERRIDES = [
	'PDF2EPUB_PYTHON',
	'PDF2EPUB_MINERU',
	'PDF2EPUB_GLM_PYTHON',
	'PDF2EPUB_GLM_MODEL',
	'PYTHONHOME',
	'PYTHONPATH',
] as const;
const SYSTEM_COMMAND_DIRECTORIES = ['/usr/bin', '/bin'] as const;

function fixedSystemExecutable(name: 'git' | 'ps'): string | undefined {
	for (const directory of SYSTEM_COMMAND_DIRECTORIES) {
		const candidate = join(directory, name);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Continue through fixed system directories, never PATH.
		}
	}
	return undefined;
}

const GIT_EXECUTABLE = fixedSystemExecutable('git');
const PS_EXECUTABLE = fixedSystemExecutable('ps');

type FidelityManifest = ReturnType<typeof parseFidelityBenchmarkManifest>;
type FidelityBook = FidelityManifest['books'][number];

type FidelityCliArguments =
	{ mode: 'runtime' } | { mode: 'benchmark'; manifestPath: string; reportPath: string };

function parseArgs(args: readonly string[]): FidelityCliArguments {
	if (args.length === 1 && args[0] === '--print-runtime') return { mode: 'runtime' };
	let manifestPath: string | undefined;
	let reportPath: string | undefined;
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index];
		if (arg === '--manifest') {
			manifestPath = args[index + 1];
			index += 1;
		} else if (arg === '--report') {
			reportPath = args[index + 1];
			index += 1;
		} else if (arg === '--help' || arg === '-h') {
			console.log(
				'Usage: pnpm eval:fidelity --print-runtime | --manifest <private-manifest.json> --report <private-report.json>',
			);
			process.exit(0);
		} else {
			throw new Error('Use only --manifest and --report.');
		}
	}
	if (!manifestPath || !reportPath) {
		throw new Error('Both --manifest and --report are required.');
	}
	return {
		mode: 'benchmark',
		manifestPath: resolve(manifestPath),
		reportPath: resolve(reportPath),
	};
}

function isWithinRoot(path: string): boolean {
	const relativePath = relative(ROOT, resolve(path));
	return (
		relativePath === '' ||
		(relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath))
	);
}

function assertOutsideCheckout(path: string, label: string): void {
	if (isWithinRoot(path)) {
		throw new Error(`${label} must be outside the repository checkout.`);
	}
}

function resolvePrivateTempRoot(): string {
	try {
		const canonicalRoot = realpathSync(tmpdir());
		assertOutsideCheckout(canonicalRoot, 'The temporary workspace root');
		return canonicalRoot;
	} catch (error) {
		if (error instanceof Error && error.message.includes('outside the repository')) throw error;
		throw new Error(
			'The temporary workspace root must be a readable directory outside the checkout.',
		);
	}
}

function resolvePrivateManifestPath(path: string): string {
	try {
		const canonicalPath = realpathSync(path);
		assertOutsideCheckout(canonicalPath, 'The manifest');
		if (extname(canonicalPath).toLowerCase() !== '.json') {
			throw new Error('The manifest must be a JSON file.');
		}
		return canonicalPath;
	} catch (error) {
		if (error instanceof Error && error.message.includes('outside the repository')) throw error;
		if (error instanceof Error && error.message.includes('JSON file')) throw error;
		throw new Error('The private manifest file is not readable.');
	}
}

function assertPrivateReportPath(path: string): string {
	assertOutsideCheckout(path, 'The report');
	mkdirSync(dirname(path), { recursive: true });
	const canonicalParent = realpathSync(dirname(path));
	const canonicalReport = join(canonicalParent, basename(path));
	assertOutsideCheckout(canonicalReport, 'The report');
	if (existsSync(canonicalReport)) {
		throw new Error('The report path already exists; choose a new path to preserve prior results.');
	}
	return canonicalReport;
}

async function sha256File(path: string): Promise<string> {
	const hash = createHash('sha256');
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest('hex');
}

function validateCorpusPaths(manifest: FidelityManifest): void {
	for (const book of manifest.books) {
		const pdfPath = resolve(book.pdfPath);
		assertOutsideCheckout(pdfPath, `PDF for book ${book.id}`);
		if (!existsSync(pdfPath) || extname(pdfPath).toLowerCase() !== '.pdf') {
			throw new Error(`PDF for book ${book.id} is missing or is not a PDF file.`);
		}
		const canonicalPdfPath = realpathSync(pdfPath);
		assertOutsideCheckout(canonicalPdfPath, `PDF for book ${book.id}`);
	}
}

async function validateCorpusHashes(manifest: FidelityManifest): Promise<void> {
	for (const book of manifest.books) {
		const canonicalPdfPath = realpathSync(resolve(book.pdfPath));
		const actualHash = await sha256File(canonicalPdfPath);
		if (actualHash !== book.pdfSha256) {
			throw new Error(`PDF hash does not match the frozen manifest for book ${book.id}.`);
		}
	}
}

function cleanOcrOverrides(workspace: string): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of OCR_RUNTIME_OVERRIDES) delete env[key];
	env.TMPDIR = workspace;
	env.TMP = workspace;
	env.TEMP = workspace;
	return env;
}

function sampleProcessTreeRss(rootPid: number): number | null {
	if (!PS_EXECUTABLE) return null;
	try {
		const output = execFileSync(PS_EXECUTABLE, ['-axo', 'pid=,ppid=,rss='], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
			timeout: 2_000,
		});
		const records = output
			.split('\n')
			.map(line => line.trim().split(/\s+/u).map(Number))
			.filter(record => record.length === 3 && record.every(Number.isFinite))
			.map(record => ({ pid: record[0] ?? 0, parentPid: record[1] ?? 0, rssKb: record[2] ?? 0 }));
		const selected = new Set<number>([rootPid]);
		let changed = true;
		while (changed) {
			changed = false;
			for (const record of records) {
				if (selected.has(record.parentPid) && !selected.has(record.pid)) {
					selected.add(record.pid);
					changed = true;
				}
			}
		}
		const totalKb = records.reduce(
			(total, record) => total + (selected.has(record.pid) ? record.rssKb : 0),
			0,
		);
		return totalKb > 0 ? totalKb * 1024 : null;
	} catch {
		return null;
	}
}

async function runCli(
	args: readonly string[],
	workspace: string,
): Promise<{ exitCode: number; peakRssBytes: number | null }> {
	const child = spawn(process.execPath, [CLI_PATH, ...args], {
		cwd: ROOT,
		env: cleanOcrOverrides(workspace),
		stdio: 'ignore',
	});
	let peakRssBytes: number | null = child.pid ? sampleProcessTreeRss(child.pid) : null;
	const sampleTimer = setInterval(() => {
		if (!child.pid) return;
		const sample = sampleProcessTreeRss(child.pid);
		if (sample !== null && (peakRssBytes === null || sample > peakRssBytes)) peakRssBytes = sample;
	}, 500);
	try {
		const code = await new Promise<number>((resolveExit, reject) => {
			child.once('error', reject);
			child.once('close', (exitCode, signal) => {
				if (exitCode !== null) resolveExit(exitCode);
				else reject(new Error(signal ? `child exited by signal ${signal}` : 'child exited'));
			});
		});
		if (child.pid) {
			const lastSample = sampleProcessTreeRss(child.pid);
			if (lastSample !== null && (peakRssBytes === null || lastSample > peakRssBytes)) {
				peakRssBytes = lastSample;
			}
		}
		return { exitCode: code, peakRssBytes };
	} finally {
		clearInterval(sampleTimer);
	}
}

function collectSourceRevision() {
	try {
		if (!GIT_EXECUTABLE) throw new Error('Git executable is unavailable in fixed system paths.');
		const git = (args: string[]) =>
			execFileSync(GIT_EXECUTABLE, ['-c', 'core.fsmonitor=false', ...args], {
				cwd: ROOT,
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
			});
		const head = git(['rev-parse', 'HEAD']).trim();
		const status = git(['status', '--porcelain', '--untracked-files=all']);
		const trackedDiff = git(['diff', '--binary', 'HEAD']);
		const implementationFiles = IMPLEMENTATION_FINGERPRINT_FILES.flatMap(path => {
			const absolutePath = join(ROOT, path);
			if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) return [];
			return [{ path, contents: readFileSync(absolutePath) }];
		});
		return {
			gitHead: head,
			workingTreeDirty: status.trim().length > 0,
			implementationSha256: fingerprintImplementation(trackedDiff, implementationFiles),
		};
	} catch {
		return { gitHead: null, workingTreeDirty: null, implementationSha256: null };
	}
}

type MineruExecutableSource = 'project-local' | 'PATH' | 'unavailable';

function findMineruExecutable(): {
	executable: string;
	source: Exclude<MineruExecutableSource, 'unavailable'>;
} | null {
	const local = join(ROOT, '.cache', 'mineru', 'bin', 'mineru-kit');
	if (existsSync(local)) return { executable: local, source: 'project-local' };
	const executable = executableFromPath('mineru-kit');
	return executable ? { executable, source: 'PATH' } : null;
}

function queryMineruVersion(executable: string): string | null {
	for (const args of [['--version'], ['-V'], ['version', '--json'], ['version']]) {
		try {
			const output = execFileSync(executable, args, {
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
				timeout: 5_000,
				maxBuffer: 16 * 1024,
			}).trim();
			if (output) return output.slice(0, 500);
		} catch {
			// Older MinerU CLIs may implement only one of the documented version forms.
		}
	}
	return null;
}

function mineruRuntimeIdentity(): {
	executableSource: MineruExecutableSource;
	version: string | null;
} {
	const selected = findMineruExecutable();
	if (!selected) return { executableSource: 'unavailable', version: null };
	return { executableSource: selected.source, version: queryMineruVersion(selected.executable) };
}

function executableFromPath(name: string): string | undefined {
	for (const directory of (process.env.PATH ?? '').split(delimiter)) {
		if (!directory) continue;
		const candidate = join(directory, name);
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {
			// Continue searching PATH in the same order used by process spawning.
		}
	}
	return undefined;
}

function glmRuntimeIdentity(): {
	executableSource: 'project-local-glm' | 'project-local-mineru' | 'PATH';
	pythonVersion: string;
	mlxVlmVersion: string;
} {
	const localGlmPython = join(ROOT, '.cache', 'glm-ocr', 'bin', 'python');
	const localMineruPython = join(ROOT, '.cache', 'mineru', 'bin', 'python');
	let executable: string | undefined;
	let executableSource: 'project-local-glm' | 'project-local-mineru' | 'PATH';
	if (existsSync(localGlmPython)) {
		executable = localGlmPython;
		executableSource = 'project-local-glm';
	} else if (existsSync(localMineruPython)) {
		executable = localMineruPython;
		executableSource = 'project-local-mineru';
	} else {
		executable = executableFromPath('python3');
		executableSource = 'PATH';
	}
	if (!executable) {
		throw new Error('The default GLM Python runtime could not be determined.');
	}
	try {
		const output = execFileSync(
			executable,
			[
				'-c',
				'import importlib.metadata as m, json, platform; print(json.dumps({"pythonVersion": platform.python_version(), "mlxVlmVersion": m.version("mlx-vlm")}))',
			],
			{
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'ignore'],
				timeout: 5_000,
				maxBuffer: 16 * 1024,
				env: { ...process.env, PYTHONHOME: '', PYTHONPATH: '' },
			},
		).trim();
		const identity = JSON.parse(output) as { pythonVersion?: unknown; mlxVlmVersion?: unknown };
		if (typeof identity.pythonVersion !== 'string' || typeof identity.mlxVlmVersion !== 'string') {
			throw new TypeError('Python runtime identity response is incomplete.');
		}
		return {
			executableSource,
			pythonVersion: identity.pythonVersion,
			mlxVlmVersion: identity.mlxVlmVersion,
		};
	} catch {
		throw new Error('The default GLM Python version or mlx-vlm version could not be determined.');
	}
}

function collectFrozenRuntime(): {
	lock: FidelityRuntimeLock;
	sourceRevision: ReturnType<typeof collectSourceRevision>;
} {
	const sourceRevision = collectSourceRevision();
	const mineru = mineruRuntimeIdentity();
	const glm = glmRuntimeIdentity();
	if (!sourceRevision.gitHead || !sourceRevision.implementationSha256) {
		throw new Error('The benchmark implementation fingerprint could not be determined.');
	}
	if (mineru.executableSource === 'unavailable' || mineru.version === null) {
		throw new Error('The default MinerU executable or its version could not be determined.');
	}
	let pdf2epubVersion = '';
	try {
		const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
			version?: unknown;
		};
		if (typeof packageJson.version === 'string') pdf2epubVersion = packageJson.version;
	} catch {
		throw new Error('The pdf2epub package version could not be determined.');
	}
	if (!pdf2epubVersion) throw new Error('The pdf2epub package version could not be determined.');
	return {
		lock: {
			pdf2epubVersion,
			pdf2epubGitHead: sourceRevision.gitHead,
			implementationSha256: sourceRevision.implementationSha256,
			nodeVersion: process.version,
			platform: process.platform,
			architecture: process.arch,
			mineruExecutableSource: mineru.executableSource,
			mineruVersion: mineru.version,
			glmPythonExecutableSource: glm.executableSource,
			glmPythonVersion: glm.pythonVersion,
			mlxVlmVersion: glm.mlxVlmVersion,
			glmModel: GLM_MODEL,
			glmRevision: GLM_REVISION,
		},
		sourceRevision,
	};
}

function failedBookResult(
	book: FidelityBook,
	failureStage: string,
	startedAt: string,
	peakRssBytes: number | null,
	wallTimeMs: number,
) {
	return {
		id: book.id,
		role: book.role,
		...(book.holdoutKind ? { holdoutKind: book.holdoutKind } : {}),
		language: book.language,
		features: book.features,
		codeLanguages: book.codeLanguages,
		pdfSha256: book.pdfSha256,
		totalPages: book.totalPages,
		reviewMinutes: book.reviewMinutes,
		status: 'failed' as const,
		failureStage,
		startedAt,
		wallTimeMs,
		peakProcessTreeRssBytes: peakRssBytes,
		evaluation: null,
		releaseChecks: {
			ordinaryBuildSucceeded: false,
			proseCharacterAccuracy: false,
			selectableProseCoverage: false,
			noStructuralFindings: false,
			exactCodeMathAndTables: false,
			figuresPreserved: false,
			visualMarksPreserved: false,
			allChapterNavigationPresent: false,
			validEpub: false,
		},
	};
}

async function runBook(book: FidelityBook, tempRoot: string) {
	const startedAt = new Date().toISOString();
	const start = performance.now();
	let stage = 'scan';
	let peakRssBytes: number | null = null;
	const workspace = await mkdtemp(join(tempRoot, `pdf2epub-fidelity-${book.id}-`));
	const epubPath = join(workspace, 'book.epub');
	const diagnosticDraftPath = join(workspace, 'book-draft-diagnostics.epub');
	try {
		assertOutsideCheckout(realpathSync(workspace), 'The temporary workspace');
		const scan = await runCli(
			['scan', book.pdfPath, '--out', workspace, '--lang', book.language],
			workspace,
		);
		peakRssBytes = scan.peakRssBytes;
		if (scan.exitCode !== 0) {
			return failedBookResult(
				book,
				stage,
				startedAt,
				peakRssBytes,
				Math.round(performance.now() - start),
			);
		}
		stage = 'ordinary-build';
		const build = await buildFidelityArtifact(workspace, epubPath, diagnosticDraftPath, args =>
			runCli(args, workspace),
		);
		if (build.exitCode !== 0) {
			return failedBookResult(
				book,
				stage,
				startedAt,
				peakRssBytes,
				Math.round(performance.now() - start),
			);
		}
		const artifactPath = build.artifactPath;
		if (build.peakRssBytes !== null) {
			peakRssBytes =
				peakRssBytes === null ? build.peakRssBytes : Math.max(peakRssBytes, build.peakRssBytes);
		}
		stage = 'packaged-epub-verification';
		const workspacePages = bindFidelityFallbacksToAnnotations(
			loadAllPageDocuments(workspace),
			book.annotations,
		);
		const verification = await verifyPackagedEpub({
			epub: artifactPath,
			inventory: sourceInventoryFromFidelityBook(book),
			workspacePages,
			includeTrace: true,
		});
		const evaluation = evaluatePackagedFidelity(book, verification, workspacePages);
		return {
			id: book.id,
			role: book.role,
			...(book.holdoutKind ? { holdoutKind: book.holdoutKind } : {}),
			language: book.language,
			features: book.features,
			codeLanguages: book.codeLanguages,
			pdfSha256: book.pdfSha256,
			totalPages: book.totalPages,
			reviewMinutes: book.reviewMinutes,
			status: 'completed' as const,
			startedAt,
			wallTimeMs: Math.round(performance.now() - start),
			peakProcessTreeRssBytes: peakRssBytes,
			evaluation,
			releaseChecks: {
				...evaluation.releaseChecks,
				ordinaryBuildSucceeded: build.normalBuildSucceeded,
			},
		};
	} catch {
		return failedBookResult(
			book,
			stage,
			startedAt,
			peakRssBytes,
			Math.round(performance.now() - start),
		);
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
}

async function runBenchmark(manifestPath: string, reportPath: string) {
	const tempRoot = resolvePrivateTempRoot();
	const privateManifestPath = resolvePrivateManifestPath(manifestPath);
	const privateReportPath = assertPrivateReportPath(reportPath);
	let rawManifest: unknown;
	try {
		rawManifest = JSON.parse(await readFile(privateManifestPath, 'utf8'));
	} catch {
		throw new Error('The private manifest is not valid readable JSON.');
	}
	const manifest = parseFidelityBenchmarkManifest(rawManifest);
	const startedAt = new Date().toISOString();
	if (Date.parse(manifest.frozenAt) > Date.parse(startedAt)) {
		throw new Error('The corpus split must be frozen before scoring starts.');
	}
	validateCorpusPaths(manifest);
	const runtimeSnapshot = collectFrozenRuntime();
	const runtimeMismatches = fidelityRuntimeMismatchFields(
		manifest.runtimeLock,
		runtimeSnapshot.lock,
	);
	if (runtimeMismatches.length > 0) {
		throw new Error(`Frozen runtime mismatch: ${runtimeMismatches.join(', ')}.`);
	}
	await validateCorpusHashes(manifest);

	const books = [];
	for (const book of manifest.books) books.push(await runBook(book, tempRoot));
	const holdouts = books.filter(book => book.role === 'holdout');
	const holdoutsPassed = holdouts.filter(
		book => book.status === 'completed' && Object.values(book.releaseChecks).every(Boolean),
	).length;
	const report = {
		schemaVersion: 1,
		runId: randomUUID(),
		splitId: manifest.splitId,
		randomSeed: manifest.randomSeed,
		frozenAt: manifest.frozenAt,
		startedAt,
		finishedAt: new Date().toISOString(),
		sourceRevision: runtimeSnapshot.sourceRevision,
		runtime: {
			...runtimeSnapshot.lock,
			overridesCleared: [...OCR_RUNTIME_OVERRIDES],
			ocrEngine: 'mineru',
			inferenceLocation: 'local',
			memoryMeasurement:
				'peak sampled sum of process-tree RSS; null when ps sampling was unavailable',
		},
		scoring: {
			proseNormalization: 'NFC plus whitespace reflow',
			codeMathTableNormalization: 'NFC only; exact whitespace for code, math, and table cells',
			minimumHoldoutProseCharacterAccuracy: 0.999,
			minimumHoldoutSelectableProseCoverage: 0.95,
			verifiedImageFallbacks: 'reported separately; excluded from exact text match counts',
			exportMode:
				'fresh workspace; default scan; ordinary build; draft build used only for diagnostics after an ordinary-build failure; no OCR repair',
		},
		summary: {
			books: books.length,
			holdoutBooks: holdouts.length,
			holdoutsPassed,
			holdoutsFailed: holdouts.length - holdoutsPassed,
		},
		books,
	};
	writeFileSync(privateReportPath, `${JSON.stringify(report, null, 2)}\n`, {
		flag: 'wx',
		mode: 0o600,
	});
	return { report, reportPath: privateReportPath };
}

async function main() {
	try {
		const args = parseArgs(process.argv.slice(2));
		if (args.mode === 'runtime') {
			console.log(JSON.stringify(collectFrozenRuntime().lock, null, 2));
			return;
		}
		const { manifestPath, reportPath } = args;
		const { report, reportPath: outputPath } = await runBenchmark(manifestPath, reportPath);
		console.log(
			`[fidelity-benchmark] Report written outside the checkout: ${basename(outputPath)}`,
		);
		console.log(
			`[fidelity-benchmark] Holdouts passed: ${report.summary.holdoutsPassed}/${report.summary.holdoutBooks}`,
		);
		if (report.summary.holdoutsFailed > 0) process.exitCode = 1;
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Benchmark failed.';
		console.error(`[fidelity-benchmark] ${message}`);
		process.exitCode = 1;
	}
}

if (resolve(process.argv[1] ?? '') === resolve(fileURLToPath(import.meta.url))) {
	await main();
}
