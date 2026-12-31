import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { isValidMeasuredBBox, unionMeasuredBBoxes } from '../geometry.ts';
import {
	formatPageFilename,
	loadAllPageDocuments,
	parsePageDocument,
	readBookManifest,
	readPageFile,
} from '../markdown/page-serializer.ts';
import {
	BOOK_COVER_ASSET_PATH,
	figureAssetPathFromMarkdown,
	isBookCoverMarkdown,
	isRasterizedEquationMarkdown,
} from '../nlp/figure-detector.ts';
import type {
	BookManifest,
	LayoutProfile,
	NormalizedBBox,
	OcrEngine,
	OcrLine,
	OcrPageResult,
	PageDocument,
	TextBlock,
} from '../types/domain.ts';
import { CoverageRegionKindSchema, NormalizedBBoxSchema } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { analyzeBookLayout } from './layout-context.ts';
import {
	type CoverageDisposition,
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	type CoverageRegion,
	type SourceInventoryInput,
} from './model.ts';
import {
	fingerprint,
	fingerprintPdf,
	initializeCoverage,
	manifestFingerprint,
	openCoveragePages,
	readCoverageManifest,
	readCoveragePage,
	readSourceInventory,
	writeCoveragePage,
	writeCoveragePages,
} from './store.ts';

export { isValidMeasuredBBox } from '../geometry.ts';

export const COVERAGE_VERIFIER_VERSION = '0.4.0';

function installedPackageVersion(name: string): string {
	try {
		const raw: unknown = createRequire(import.meta.url)(`${name}/package.json`);
		const parsed = z.object({ version: z.string().min(1) }).safeParse(raw);
		return parsed.success ? parsed.data.version : 'unknown';
	} catch {
		return 'unknown';
	}
}

const VISION_ADAPTER_SHA256 = fingerprint(
	readFileSync(new URL('../ocr/vision-provider.ts', import.meta.url)),
);
const TESSERACT_PACKAGE_VERSION = installedPackageVersion('tesseract.js');

export const MARKDOWN_PLACEHOLDER_BBOX: NormalizedBBox = {
	x: 0,
	y: 0,
	width: 1,
	height: 0.05,
};

export type EngineCapabilityKey =
	'block-bounds' | 'line-bounds' | 'secondary-ocr' | 'figure-crops' | 'native-text-layer';

const ALL_CAPABILITIES: readonly EngineCapabilityKey[] = [
	'block-bounds',
	'line-bounds',
	'secondary-ocr',
	'figure-crops',
	'native-text-layer',
];

export interface EngineVerificationCapabilities {
	readonly engine: string;
	readonly integrated: boolean;
	readonly defaultEngineVersion: string;
	readonly supportedCapabilities: readonly EngineCapabilityKey[];
	readonly missingCapabilities: readonly EngineCapabilityKey[];
	readonly secondarySources: readonly string[];
}

export const ENGINE_CAPABILITIES: Readonly<Record<OcrEngine, EngineVerificationCapabilities>> = {
	mineru: {
		engine: 'mineru',
		integrated: true,
		defaultEngineVersion: 'mineru-kit:unknown;checkpoint:unknown',
		supportedCapabilities: ['block-bounds', 'secondary-ocr', 'figure-crops'],
		missingCapabilities: ['line-bounds', 'native-text-layer'],
		secondarySources: ['glm-ocr:model=unknown'],
	},
	'macos-vision': {
		engine: 'macos-vision',
		integrated: true,
		defaultEngineVersion: `macos-vision:unknown;adapter-sha256:${VISION_ADAPTER_SHA256}`,
		supportedCapabilities: ['block-bounds', 'line-bounds', 'figure-crops', 'native-text-layer'],
		missingCapabilities: ['secondary-ocr'],
		secondarySources: ['text-layer'],
	},
	tesseract: {
		engine: 'tesseract',
		integrated: true,
		defaultEngineVersion: `tesseract.js:${TESSERACT_PACKAGE_VERSION};traineddata:unknown`,
		supportedCapabilities: ['block-bounds', 'line-bounds'],
		missingCapabilities: ['secondary-ocr', 'figure-crops', 'native-text-layer'],
		secondarySources: [],
	},
};

export function getEngineCapabilities(engine: string): EngineVerificationCapabilities {
	if (engine === 'mineru' || engine === 'macos-vision' || engine === 'tesseract') {
		return ENGINE_CAPABILITIES[engine];
	}
	return {
		engine,
		integrated: false,
		defaultEngineVersion: `${engine}-unintegrated`,
		supportedCapabilities: [],
		missingCapabilities: [...ALL_CAPABILITIES],
		secondarySources: [],
	};
}

function knownIdentityComponents(identity: string): ReadonlyMap<string, string> {
	const components = new Map<string, string>();
	for (const entry of identity.split(';')) {
		const separator = entry.indexOf(':');
		if (separator < 1) continue;
		const key = entry.slice(0, separator);
		const value = entry.slice(separator + 1);
		if (value.length > 0 && value !== 'unknown') components.set(key, value);
	}
	return components;
}

function knownEngineIdentityChanged(stored: string, current: string): boolean {
	const storedComponents = knownIdentityComponents(stored);
	return [...knownIdentityComponents(current)].some(
		([key, value]) => storedComponents.get(key) !== value,
	);
}

export function isPlaceholderBox(
	bbox: NormalizedBBox | undefined | null,
	measured: boolean,
): boolean {
	if (!measured) return true;
	return !isValidMeasuredBBox(bbox);
}

export interface RecognitionConfigInput {
	engine: OcrEngine;
	language: string;
	dpi?: number | undefined;
	layoutProfile?: LayoutProfile | undefined;
	/** Presentation-only fields are ignored so stylesheet changes never invalidate recognition. */
	stylesheet?: string | undefined;
	title?: string | undefined;
	author?: string | undefined;
}

export function computeRecognitionConfigSha256(config: RecognitionConfigInput): string {
	const canonical = {
		engine: config.engine,
		engineIdentity: ENGINE_CAPABILITIES[config.engine].defaultEngineVersion,
		secondaryIdentities: ENGINE_CAPABILITIES[config.engine].secondarySources,
		language: config.language.trim().toLowerCase(),
		dpi: config.dpi ?? 220,
		...(config.engine === 'mineru' ? {} : { layoutProfile: config.layoutProfile ?? 'auto' }),
	};
	return fingerprint(JSON.stringify(canonical));
}

export interface CapturedObservation {
	source: string;
	version: string;
	bbox: NormalizedBBox;
	bboxMeasured: boolean;
	text: string;
}

export type CapturedSubstitution = {
	blockId: string;
	priorReading: string;
	selectedOutput: string;
	rule: string;
	evidence: string[];
};

export type TransformationPhase = {
	rule: string;
	evidence: string[];
};

export type TextSnapshot = Map<string, string>;

export function snapshotText(documents: readonly PageDocument[]): TextSnapshot {
	const snapshot: TextSnapshot = new Map();
	for (const document of documents) {
		for (const block of document.blocks) {
			snapshot.set(`${document.frontmatter.page}:${block.id}`, block.text);
		}
	}
	return snapshot;
}

export function recordSubstitutions(
	snapshot: TextSnapshot,
	documents: readonly PageDocument[],
	phase: TransformationPhase,
	into: Map<string, CapturedSubstitution[]>,
): void {
	for (const document of documents) {
		for (const block of document.blocks) {
			const prior = snapshot.get(`${document.frontmatter.page}:${block.id}`);
			if (prior === undefined || prior === block.text) continue;
			const entry: CapturedSubstitution = {
				blockId: block.id,
				priorReading: prior,
				selectedOutput: block.text,
				rule: phase.rule,
				evidence: phase.evidence,
			};
			const list = into.get(block.id) ?? [];
			list.push(entry);
			into.set(block.id, list);
		}
	}
}

export interface CapturedBlockProvenance {
	blockId: string;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	bboxMeasured: boolean;
	assetSha256?: string;
	observations: CapturedObservation[];
	/** Verbatim block text produced by OCR at initial extraction time. */
	extractedText: string;
	/** Automated changes to the initial extraction, recorded for local audit. */
	substitutions?: CapturedSubstitution[];
}

export interface CapturedPageProvenance {
	page: number;
	printedLabel?: string | undefined;
	blocks: CapturedBlockProvenance[];
	/** Primary OCR readings retained from measured running margins. */
	originalOcrMarginReadings?: OcrLine[] | undefined;
}

export function blockKindToRegionKind(block: TextBlock): CoverageRegion['kind'] {
	if (block.kind === 'heading') return 'heading';
	if (block.kind === 'code') return 'code';
	if (block.kind === 'table') return 'table';
	if (isRasterizedEquationMarkdown(block.text)) return 'equation';
	if (figureAssetPathFromMarkdown(block.text) || isBookCoverMarkdown(block.text)) return 'figure';
	return 'prose';
}

function bboxOverlaps(a: NormalizedBBox, b: NormalizedBBox, pad = 0.006): boolean {
	const ax0 = Math.max(0, a.x - pad);
	const ay0 = Math.max(0, a.y - pad);
	const ax1 = Math.min(1, a.x + a.width + pad);
	const ay1 = Math.min(1, a.y + a.height + pad);
	const bx0 = b.x;
	const by0 = b.y;
	const bx1 = b.x + b.width;
	const by1 = b.y + b.height;
	return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
}

function matchOverlappingLines(
	lines: readonly OcrLine[] | undefined,
	bbox: NormalizedBBox,
): OcrLine[] {
	if (!lines || lines.length === 0 || !isValidMeasuredBBox(bbox)) return [];
	return lines
		.filter(line => isValidMeasuredBBox(line.bbox) && bboxOverlaps(line.bbox, bbox))
		.sort((a, b) => a.bbox.y - b.bbox.y || a.bbox.x - b.bbox.x);
}

function cleanPrintedLabel(raw: string | undefined): string | undefined {
	const trimmed = raw?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Capture measured provenance observations from Vision or Tesseract batch results
 * alongside the reconstructed PageDocuments before temporary renders disappear.
 */
export function captureOcrBatchProvenance(options: {
	bookDir?: string;
	engine: 'macos-vision' | 'tesseract';
	engineVersion?: string | undefined;
	ocrPages: readonly OcrPageResult[];
	documents: readonly PageDocument[];
}): CapturedPageProvenance[] {
	const capabilities = ENGINE_CAPABILITIES[options.engine];
	const version = options.engineVersion ?? capabilities.defaultEngineVersion;
	const ocrByPage = new Map<number, OcrPageResult>(options.ocrPages.map(p => [p.page, p]));

	return options.documents.map(doc => {
		const page = doc.frontmatter.page;
		const ocrPage = ocrByPage.get(page);
		const marginLabels = new Set(
			[...(doc.frontmatter.runningHeaders ?? []), ...(doc.frontmatter.runningFooters ?? [])]
				.map(text => text.trim())
				.filter(Boolean),
		);
		const originalOcrMarginReadings = (ocrPage?.lines ?? [])
			.filter(
				line =>
					line.source !== 'text-layer' &&
					line.text.trim().length > 0 &&
					isValidMeasuredBBox(line.bbox) &&
					(line.bbox.y < 0.058 || line.bbox.y + line.bbox.height > 0.915) &&
					marginLabels.has(line.text.trim()),
			)
			.map(({ text, confidence, bbox }) => ({ text, confidence, bbox }));
		const capturedBlocks: CapturedBlockProvenance[] = doc.blocks.map(block => {
			const kind = blockKindToRegionKind(block);
			const overlappingOcrLines = matchOverlappingLines(ocrPage?.lines, block.bbox);
			const isCover = page === 1 && isBookCoverMarkdown(block.text);
			const isFigure = kind === 'figure';
			// Confirm the block bbox came from measured OCR lines, a measured figure candidate, or cover.
			const matchesFigureCandidate =
				isFigure &&
				(Boolean(
					ocrPage?.figureCandidates?.some(
						c => isValidMeasuredBBox(c) && bboxOverlaps(c, block.bbox),
					),
				) ||
					overlappingOcrLines.length > 0);
			const bboxMeasured =
				isValidMeasuredBBox(block.bbox) &&
				(isCover || matchesFigureCandidate || overlappingOcrLines.length > 0);

			const observations: CapturedObservation[] = [];
			if (bboxMeasured) {
				let rawText = block.text;
				if (!isCover && !isFigure && overlappingOcrLines.length > 0) {
					rawText = overlappingOcrLines.map(line => line.text).join('\n');
				}
				observations.push({
					source: options.engine,
					version,
					bbox: block.bbox,
					bboxMeasured: true,
					text: rawText,
				});

				const textLayerLines = matchOverlappingLines(ocrPage?.textLayerLines, block.bbox);
				if (textLayerLines.length > 0) {
					const layerBox = unionMeasuredBBoxes(textLayerLines.map(l => l.bbox)) ?? block.bbox;
					observations.push({
						source: 'text-layer',
						version: 'pdf-native-text:format-dependent',
						bbox: layerBox,
						bboxMeasured: true,
						text: textLayerLines.map(l => l.text).join('\n'),
					});
				}
			}

			const assetSha256 = options.bookDir
				? computeBlockAssetSha256(options.bookDir, block.text)
				: null;
			return {
				blockId: block.id,
				kind,
				bbox: block.bbox,
				bboxMeasured,
				...(assetSha256 !== null ? { assetSha256 } : {}),
				observations,
				extractedText: block.text,
			};
		});

		const printedLabel = cleanPrintedLabel(doc.frontmatter.printedPage);
		return {
			page,
			...(printedLabel ? { printedLabel } : {}),
			blocks: capturedBlocks,
			...(originalOcrMarginReadings.length > 0 ? { originalOcrMarginReadings } : {}),
		};
	});
}

function capturedAssetsMatchWorkspace(
	bookDir: string,
	doc: PageDocument | undefined,
	captured: CapturedPageProvenance | undefined,
): boolean {
	if (!doc || !captured) return false;
	return captured.blocks.every(provenance => {
		if (provenance.assetSha256 === undefined) return true;
		const block = doc.blocks.find(candidate => candidate.id === provenance.blockId);
		return (
			block !== undefined && computeBlockAssetSha256(bookDir, block.text) === provenance.assetSha256
		);
	});
}

// Local derived reconciliation state: tracks the last-reconciled Markdown output, asset bytes,
// and continuation frontmatter per region so edit reconciliation detects real edits without
// misinterpreting OCR post-processing or re-invalidating untouched/acknowledged regions.
const ContinuationFlagsSchema = z.strictObject({
	continuesFromPrev: z.boolean(),
	continuesToNext: z.boolean(),
	codeContinuesFromPrev: z.boolean(),
	codeContinuesToNext: z.boolean(),
});
type ContinuationFlags = z.infer<typeof ContinuationFlagsSchema>;

const RegionOutputStateSchema = z.strictObject({
	blockText: z.string().nullable(),
	assetSha256: z.string().nullable(),
	blockIndex: z.number().int().nonnegative().nullable(),
	headingLevel: z.number().int().min(1).max(6).nullable(),
	hasUnacknowledgedEdit: z.boolean().optional(),
});
type RegionOutputState = z.infer<typeof RegionOutputStateSchema>;

const OriginalOcrMarginReadingSchema = z
	.strictObject({
		text: z.string().min(1),
		confidence: z.number().min(0).max(1),
		bbox: NormalizedBBoxSchema.strict(),
	})
	.refine(
		reading => reading.text.trim().length > 0 && isValidMeasuredBBox(reading.bbox),
		'Expected a nonempty OCR reading with measured bounds',
	);

const SubstitutionRecordSchema = z.strictObject({
	page: z.number().int().positive(),
	blockId: z.string().min(1),
	regionId: z.string().min(1).optional(),
	priorReading: z.string(),
	selectedOutput: z.string(),
	rule: z.string().min(1),
	evidence: z.array(z.string().min(1)),
});
type SubstitutionRecord = z.infer<typeof SubstitutionRecordSchema>;

const WorkspaceStateSchema = z.strictObject({
	version: z.literal(1),
	manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
	pages: z.record(
		z.string(),
		z.strictObject({
			continuations: ContinuationFlagsSchema,
			regions: z.record(z.string(), RegionOutputStateSchema),
			originalOcrPageSha256: z
				.string()
				.regex(/^[a-f0-9]{64}$/)
				.optional(),
			originalOcrOutputs: z
				.array(
					z.strictObject({
						blockIndex: z.number().int().nonnegative(),
						bbox: NormalizedBBoxSchema,
						text: z.string(),
						kind: CoverageRegionKindSchema,
					}),
				)
				.optional(),
			originalOcrMarginReadings: z.array(OriginalOcrMarginReadingSchema).optional(),
			substitutions: z.array(SubstitutionRecordSchema).optional(),
		}),
	),
});
type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;

const WorkspaceStateMigrationSchema = z.strictObject({
	version: z.literal(1),
	previousManifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
	updatedManifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
});
type WorkspaceStateMigration = z.infer<typeof WorkspaceStateMigrationSchema>;

function workspaceStatePath(bookDir: string): string {
	return resolveWorkspacePath(bookDir, 'coverage', 'workspace-state.json');
}

function workspaceStateMigrationPath(bookDir: string): string {
	return resolveWorkspacePath(bookDir, 'coverage', 'workspace-state-migration.json');
}

type WorkspaceStateReadResult =
	| { status: 'missing' }
	| { status: 'valid'; state: WorkspaceState }
	| { status: 'invalid' | 'unavailable' };

function readWorkspaceStateResult(bookDir: string): WorkspaceStateReadResult {
	const path = workspaceStatePath(bookDir);
	let contents: string;
	try {
		contents = readFileSync(path, 'utf8');
	} catch (error) {
		const code =
			typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
		return code === 'ENOENT' ? { status: 'missing' } : { status: 'unavailable' };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(contents);
	} catch {
		return { status: 'invalid' };
	}
	const parsed = WorkspaceStateSchema.safeParse(raw);
	return parsed.success ? { status: 'valid', state: parsed.data } : { status: 'invalid' };
}

function readWorkspaceStateValue(bookDir: string): WorkspaceState | undefined {
	const result = readWorkspaceStateResult(bookDir);
	return result.status === 'valid' ? result.state : undefined;
}

function readWorkspaceState(
	bookDir: string,
	expectedManifestSha: string,
): WorkspaceState | undefined {
	const state = readWorkspaceStateValue(bookDir);
	return state?.manifestSha256 === expectedManifestSha ? state : undefined;
}

function writeWorkspaceState(bookDir: string, state: WorkspaceState): void {
	const path = workspaceStatePath(bookDir);
	mkdirSync(dirname(path), { recursive: true });
	const tmp = resolveWorkspacePath(dirname(path), `.${randomUUID()}.tmp`);
	try {
		writeFileSync(tmp, `${JSON.stringify(state, null, '\t')}\n`, { flag: 'wx' });
		renameSync(tmp, path);
	} finally {
		rmSync(tmp, { force: true });
	}
}

export function migrateWorkspaceStateManifestFingerprint(
	bookDir: string,
	previousManifest: CoverageManifest,
	updatedManifest: CoverageManifest,
): void {
	const previousManifestSha256 = manifestFingerprint(previousManifest);
	const updatedManifestSha256 = manifestFingerprint(updatedManifest);
	const stateResult = readWorkspaceStateResult(bookDir);
	if (stateResult.status === 'invalid' || stateResult.status === 'unavailable') return;
	const state = stateResult.status === 'valid' ? stateResult.state : undefined;
	if (state?.manifestSha256 === previousManifestSha256) {
		writeWorkspaceState(bookDir, { ...state, manifestSha256: updatedManifestSha256 });
	}
	const migrationPath = workspaceStateMigrationPath(bookDir);
	let rawMigration: unknown;
	try {
		rawMigration = existsSync(migrationPath)
			? JSON.parse(readFileSync(migrationPath, 'utf8'))
			: undefined;
	} catch {
		return;
	}
	const migration = WorkspaceStateMigrationSchema.safeParse(rawMigration);
	if (
		!migration.success ||
		migration.data.previousManifestSha256 !== previousManifestSha256 ||
		migration.data.updatedManifestSha256 !== updatedManifestSha256 ||
		(state &&
			state.manifestSha256 !== previousManifestSha256 &&
			state.manifestSha256 !== updatedManifestSha256)
	) {
		return;
	}
	rmSync(migrationPath, { force: true });
}

export function beginWorkspaceStateManifestMigration(
	bookDir: string,
	previousManifest: CoverageManifest,
	updatedManifest: CoverageManifest,
): void {
	const path = workspaceStateMigrationPath(bookDir);
	mkdirSync(dirname(path), { recursive: true });
	const tempPath = resolveWorkspacePath(dirname(path), `.${randomUUID()}.tmp`);
	const migration: WorkspaceStateMigration = {
		version: 1,
		previousManifestSha256: manifestFingerprint(previousManifest),
		updatedManifestSha256: manifestFingerprint(updatedManifest),
	};
	try {
		writeFileSync(tempPath, `${JSON.stringify(migration, null, '\t')}\n`, { flag: 'wx' });
		renameSync(tempPath, path);
	} finally {
		rmSync(tempPath, { force: true });
	}
}

export function resumeWorkspaceStateManifestMigration(
	bookDir: string,
	currentManifest: CoverageManifest,
): void {
	const path = workspaceStateMigrationPath(bookDir);
	if (!existsSync(path)) return;
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return;
	}
	const migration = WorkspaceStateMigrationSchema.safeParse(raw);
	if (!migration.success) return;
	const currentManifestSha256 = manifestFingerprint(currentManifest);
	if (currentManifestSha256 !== migration.data.updatedManifestSha256) return;
	const stateResult = readWorkspaceStateResult(bookDir);
	if (stateResult.status === 'invalid' || stateResult.status === 'unavailable') return;
	const state = stateResult.status === 'valid' ? stateResult.state : undefined;
	if (state?.manifestSha256 === migration.data.previousManifestSha256) {
		writeWorkspaceState(bookDir, {
			...state,
			manifestSha256: migration.data.updatedManifestSha256,
		});
	} else if (state && state.manifestSha256 !== migration.data.updatedManifestSha256) {
		return;
	}
	rmSync(path, { force: true });
}

export function getUnacknowledgedEditLocations(
	bookDir: string,
	manifest: CoverageManifest,
): Set<string> {
	const state = readWorkspaceState(bookDir, manifestFingerprint(manifest));
	if (!state) return new Set();
	const digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const locations = new Set<string>();
	for (const page of manifest.selectedPages) {
		const pageState = state.pages[String(page)];
		if (!pageState) continue;
		const stored = readCoveragePage(bookDir, manifest, page, digests);
		if (stored.status !== 'current') continue;
		for (const [regionId, outputState] of Object.entries(pageState.regions)) {
			if (!outputState.hasUnacknowledgedEdit) continue;
			const region = stored.data.regions.find(candidate => candidate.id === regionId);
			for (const output of region?.outputs ?? []) locations.add(output.location);
		}
	}
	return locations;
}

function extractContinuationFlags(doc: PageDocument | undefined): ContinuationFlags {
	return {
		continuesFromPrev: Boolean(doc?.frontmatter.continuesFromPrev),
		continuesToNext: Boolean(doc?.frontmatter.continuesToNext),
		codeContinuesFromPrev: Boolean(doc?.frontmatter.codeContinuesFromPrev),
		codeContinuesToNext: Boolean(doc?.frontmatter.codeContinuesToNext),
	};
}

function normalizedHeadingLevel(block: TextBlock | undefined): number | null {
	return block?.kind === 'heading' ? (block.headingLevel ?? 1) : null;
}

function blockAssetPath(blockText: string): string | undefined {
	return (
		figureAssetPathFromMarkdown(blockText) ??
		(isBookCoverMarkdown(blockText) ? BOOK_COVER_ASSET_PATH : undefined)
	);
}

function compareCodeUnits(left: string, right: string): number {
	if (left < right) return -1;
	if (left > right) return 1;
	return 0;
}

function computeBlockAssetSha256(bookDir: string, blockText: string): string | null {
	const assetPath = blockAssetPath(blockText);
	if (!assetPath) return null;
	const fullPath = resolveWorkspacePath(bookDir, 'pages', assetPath);
	if (!existsSync(fullPath)) return 'missing';
	return fingerprint(readFileSync(fullPath));
}

/**
 * Compute a deterministic digest for one page's persisted Markdown file plus any
 * local figure or cover assets it references. External stylesheets and EPUB CSS are excluded.
 */
export function computePageContentDigest(bookDir: string, page: number): string {
	const mdPath = resolveWorkspacePath(bookDir, 'pages', formatPageFilename(page));
	const rawMarkdown = readFileSync(mdPath, 'utf8');
	return digestPageMarkdown(bookDir, rawMarkdown);
}

function digestPageMarkdown(bookDir: string, rawMarkdown: string): string {
	// Both the book cover and every recognized figure use literal image Markdown.
	if (!rawMarkdown.includes('![')) return fingerprint(rawMarkdown);
	let assetPaths: string[] = [];
	try {
		const doc = parsePageDocument(rawMarkdown);
		assetPaths = [
			...new Set(
				doc.blocks.flatMap(block => {
					const path = blockAssetPath(block.text);
					return path ? [path] : [];
				}),
			),
		].sort(compareCodeUnits);
	} catch {
		// Temporarily malformed Markdown still hashes deterministically from raw bytes.
	}

	const parts: Uint8Array[] = [Buffer.from(rawMarkdown, 'utf8')];
	for (const assetPath of assetPaths) {
		const fullPath = resolveWorkspacePath(bookDir, 'pages', assetPath);
		parts.push(Buffer.from(`\0asset:${assetPath}\0`, 'utf8'));
		if (existsSync(fullPath)) {
			parts.push(readFileSync(fullPath));
		} else {
			parts.push(Buffer.from('<missing>', 'utf8'));
		}
	}
	return fingerprint(Buffer.concat(parts));
}

export function computeWorkspaceContentDigests(
	bookDir: string,
	pages: readonly number[],
	capturedMarkdown?: Map<string, string>,
): Map<number, string> {
	const map = new Map<number, string>();
	for (const page of pages) {
		const mdPath = resolveWorkspacePath(bookDir, 'pages', formatPageFilename(page));
		if (!existsSync(mdPath)) continue;
		const raw = readFileSync(mdPath, 'utf8');
		capturedMarkdown?.set(mdPath, raw);
		map.set(page, digestPageMarkdown(bookDir, raw));
	}
	return map;
}

/**
 * Return measured OCR bounds only for pages that are byte-for-byte identical
 * to the page and referenced assets saved at initial OCR persistence.
 */
export type TrustedOcrOutput = {
	bbox: NormalizedBBox;
	text: string;
	kind: CoverageRegion['kind'];
};

export function getTrustedOcrBounds(
	bookDir: string,
	manifest: CoverageManifest,
): Map<string, TrustedOcrOutput> {
	const trusted = new Map<string, TrustedOcrOutput>();
	const state = readWorkspaceState(bookDir, manifestFingerprint(manifest));
	if (!state) return trusted;
	const digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const readPage = openCoveragePages(bookDir, manifest, digests);
	const ambiguous = new Set<string>();
	for (const page of manifest.selectedPages) {
		const pageState = state.pages[String(page)];
		if (!pageState?.originalOcrPageSha256 || digests.get(page) !== pageState.originalOcrPageSha256)
			continue;
		const record = readPage(page);
		if (record.status !== 'current') continue;
		const document = readPageFile(bookDir, page);
		for (const original of pageState.originalOcrOutputs ?? []) {
			const location = blockLocation(page, original.blockIndex);
			if (!isValidMeasuredBBox(original.bbox)) continue;
			const block = document.blocks[original.blockIndex];
			if (
				!block ||
				block.sourceImage ||
				block.text !== original.text ||
				blockKindToRegionKind(block) !== original.kind
			)
				continue;
			if (
				record.data.regions.some(
					region =>
						region.disposition.state === 'user-modified' &&
						region.outputs.some(output => output.location === location),
				)
			)
				continue;
			if (trusted.has(location)) ambiguous.add(location);
			else
				trusted.set(location, {
					bbox: original.bbox,
					text: original.text,
					kind: original.kind,
				});
		}
	}
	for (const location of ambiguous) trusted.delete(location);
	return trusted;
}

/**
 * Return measured primary-OCR margin lines only while the original page and its
 * referenced assets remain byte-for-byte unchanged. These readings can support
 * confidence for an exactly matched recovered heading; they do not prove coverage.
 */
export function getTrustedOcrMarginReadings(
	bookDir: string,
	manifest: CoverageManifest,
): Map<number, OcrLine[]> {
	const trusted = new Map<number, OcrLine[]>();
	const state = readWorkspaceState(bookDir, manifestFingerprint(manifest));
	if (!state) return trusted;
	const digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const readPage = openCoveragePages(bookDir, manifest, digests);
	for (const page of manifest.selectedPages) {
		const pageState = state.pages[String(page)];
		if (
			!pageState?.originalOcrPageSha256 ||
			digests.get(page) !== pageState.originalOcrPageSha256 ||
			!pageState.originalOcrMarginReadings?.length
		)
			continue;
		if (readPage(page).status !== 'current') continue;
		trusted.set(
			page,
			pageState.originalOcrMarginReadings.map(reading => ({ ...reading })),
		);
	}
	return trusted;
}

/**
 * Return locations for legacy source-image fallbacks whose bytes still match the
 * last reconciled workspace state. This lets verifier migration refresh missing
 * fallback metadata without treating a changed crop as trustworthy.
 */
export function getUnchangedLegacySourceImageFallbackLocations(
	bookDir: string,
	manifest: CoverageManifest,
): Set<string> {
	const unchanged = new Set<string>();
	const state = readWorkspaceState(bookDir, manifestFingerprint(manifest));
	if (!state) return unchanged;
	const digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const readPage = openCoveragePages(bookDir, manifest, digests);
	for (const page of manifest.selectedPages) {
		const pageState = state.pages[String(page)];
		if (!pageState) continue;
		const stored = readPage(page);
		if (stored.status !== 'current') continue;
		const document = readPageFile(bookDir, page);
		for (const region of stored.data.regions) {
			const outputState = pageState.regions[region.id];
			if (
				!outputState ||
				outputState.hasUnacknowledgedEdit ||
				outputState.blockIndex === null ||
				outputState.blockText === null ||
				outputState.assetSha256 === null
			) {
				continue;
			}
			const location = blockLocation(page, outputState.blockIndex);
			if (!region.outputs.some(output => output.location === location)) continue;
			const block = document.blocks[outputState.blockIndex];
			if (
				!block?.sourceImage ||
				block.sourceImage.assetSha256 !== undefined ||
				block.text !== outputState.blockText
			) {
				continue;
			}
			if (computeBlockAssetSha256(bookDir, block.text) === outputState.assetSha256) {
				unchanged.add(location);
			}
		}
	}
	return unchanged;
}

function documentMatchesPersistedBlocks(bookDir: string, document: PageDocument): boolean {
	const path = resolveWorkspacePath(
		bookDir,
		'pages',
		formatPageFilename(document.frontmatter.page),
	);
	if (!existsSync(path)) return false;
	const saved = readPageFile(bookDir, document.frontmatter.page);
	return (
		JSON.stringify(saved.frontmatter.runningHeaders ?? []) ===
			JSON.stringify(document.frontmatter.runningHeaders ?? []) &&
		JSON.stringify(saved.frontmatter.runningFooters ?? []) ===
			JSON.stringify(document.frontmatter.runningFooters ?? []) &&
		saved.blocks.length === document.blocks.length &&
		saved.blocks.every((block, index) => {
			const incoming = document.blocks[index];
			return (
				incoming !== undefined &&
				block.text === incoming.text &&
				block.kind === incoming.kind &&
				normalizedHeadingLevel(block) === normalizedHeadingLevel(incoming)
			);
		})
	);
}

function blockLocation(page: number, blockIndex: number): string {
	return `pages/${formatPageFilename(page)}#block-${blockIndex + 1}`;
}

function buildRange(length: number): { start: number; end: number } | undefined {
	return length > 0 ? { start: 0, end: length } : undefined;
}

export interface PersistProvenanceOptions {
	bookDir: string;
	pdfSha256?: string | undefined;
	pdfPath?: string | undefined;
	engine: OcrEngine;
	engineVersion?: string | undefined;
	configSha256: string;
	verifierVersion?: string | undefined;
	selectedPages: readonly number[];
	documents: readonly PageDocument[];
	provenance: readonly CapturedPageProvenance[];
	/** When extending an existing workspace with additional pages, preserve valid records for previously scanned pages. */
	preserveExistingPages?: boolean | undefined;
}

export interface PersistProvenanceResult {
	manifest: CoverageManifest;
	pages: CoveragePage[];
	capabilities: EngineVerificationCapabilities;
	rejectedPlaceholderCount: number;
}

function parseBlockIndexFromLocation(location: string): number | null {
	const match = /#block-(\d+)$/.exec(location);
	if (!match?.[1]) return null;
	const parsed = Number.parseInt(match[1], 10);
	return Number.isInteger(parsed) && parsed >= 1 ? parsed - 1 : null;
}

/**
 * Persist real bounds, stable source IDs, verbatim primary/secondary observations,
 * versions, cross-page continuation links, and output references to `coverage/`.
 * Never promotes placeholder or unmeasured boxes to measured evidence.
 */
export async function persistOcrProvenance(
	options: PersistProvenanceOptions,
): Promise<PersistProvenanceResult> {
	const capabilities = getEngineCapabilities(options.engine);
	const pdfSha256 =
		options.pdfSha256 ?? (options.pdfPath ? await fingerprintPdf(options.pdfPath) : undefined);
	if (!pdfSha256) {
		throw new Error('persistOcrProvenance requires pdfSha256 or a readable pdfPath');
	}

	const incomingPages = new Set(options.selectedPages);
	const targetEngineVersion = options.engineVersion ?? capabilities.defaultEngineVersion;
	const targetVerifierVersion = options.verifierVersion ?? COVERAGE_VERIFIER_VERSION;
	const preservedStoredPages = new Map<number, CoveragePage>();
	let priorState: WorkspaceState | undefined;

	if (options.preserveExistingPages) {
		const existingManifestPath = resolveWorkspacePath(options.bookDir, 'coverage', 'manifest.json');
		if (existsSync(existingManifestPath)) {
			const rawManifest: unknown = JSON.parse(readFileSync(existingManifestPath, 'utf8'));
			const parsedExisting = CoverageManifestSchema.safeParse(rawManifest);
			if (
				parsedExisting.success &&
				parsedExisting.data.pdfSha256 === pdfSha256 &&
				parsedExisting.data.engine === options.engine &&
				parsedExisting.data.engineVersion === targetEngineVersion &&
				parsedExisting.data.configSha256 === options.configSha256
			) {
				// Reconcile pending edits first. A damaged page can stop whole-workspace
				// reconciliation, so independently retain only records that still match
				// their current Markdown and asset content.
				const preReconcile = reconcileWorkspaceEdits(options.bookDir, parsedExisting.data);
				const reconciliationSucceeded =
					preReconcile.status === 'reconciled' || preReconcile.status === 'unchanged';
				if (reconciliationSucceeded) {
					priorState = readWorkspaceState(
						options.bookDir,
						manifestFingerprint(parsedExisting.data),
					);
				}
				const verifierChanged = parsedExisting.data.verifierVersion !== targetVerifierVersion;
				const readPage = openCoveragePages(
					options.bookDir,
					parsedExisting.data,
					reconciliationSucceeded
						? 'reconcile'
						: computeWorkspaceContentDigests(options.bookDir, parsedExisting.data.selectedPages),
				);
				for (const page of parsedExisting.data.selectedPages) {
					if (incomingPages.has(page)) continue;
					const existingPage = readPage(page);
					if (existingPage.status !== 'current') continue;
					const cloned = structuredClone(existingPage.data);
					if (verifierChanged) {
						// A verifier change invalidates affected checks, not usable recognition data.
						for (const region of cloned.regions) {
							if (
								region.disposition.state === 'verified' ||
								region.disposition.state === 'preserved' ||
								region.disposition.state === 'excluded'
							) {
								region.disposition = { state: 'unverified' };
							}
						}
					}
					preservedStoredPages.set(page, cloned);
				}
			}
		}
	}

	const allSelectedPages = [
		...new Set([...options.selectedPages, ...preservedStoredPages.keys()]),
	].sort((a, b) => a - b);

	const manifest: CoverageManifest = CoverageManifestSchema.parse({
		version: 1,
		pdfSha256,
		selectedPages: allSelectedPages,
		engine: options.engine,
		engineVersion: targetEngineVersion,
		configSha256: options.configSha256,
		verifierVersion: targetVerifierVersion,
	});

	const manifestSha = manifestFingerprint(manifest);
	const contentDigests = computeWorkspaceContentDigests(options.bookDir, manifest.selectedPages);
	const docByPage = new Map<number, PageDocument>(
		options.documents.map(doc => [doc.frontmatter.page, doc]),
	);
	// Load disk PageDocuments for preserved pages so cross-page continuations across scan seams work.
	for (const page of preservedStoredPages.keys()) {
		if (!docByPage.has(page)) {
			const mdPath = join(options.bookDir, 'pages', formatPageFilename(page));
			if (existsSync(mdPath)) {
				docByPage.set(page, readPageFile(options.bookDir, page));
			}
		}
	}
	const provByPage = new Map(options.provenance.map(p => [p.page, p]));

	let rejectedPlaceholderCount = 0;

	const pageRegions = new Map<number, CoverageRegion[]>();
	const pageFindings = new Map<number, CoveragePage['outputFindings']>();
	const pageBlockRegionMap = new Map<number, Map<number, CoverageRegion>>();
	const pagePrintedLabels = new Map<number, string>();
	const nextState: WorkspaceState = {
		version: 1,
		manifestSha256: manifestSha,
		pages: {},
	};

	for (const page of manifest.selectedPages) {
		const doc = docByPage.get(page);
		const blocks = doc?.blocks ?? [];

		if (!incomingPages.has(page) && preservedStoredPages.has(page)) {
			const preserved = preservedStoredPages.get(page);
			if (preserved) {
				// Strip ANY stale cross-page links targeting incoming (re-scanned) pages and invalidate
				// those partner regions since their linked neighbor was replaced.
				for (const region of preserved.regions) {
					const hadLinkToIncoming = region.relationships.some(rel => incomingPages.has(rel.page));
					if (hadLinkToIncoming) {
						region.relationships = region.relationships.filter(rel => !incomingPages.has(rel.page));
						region.disposition = { state: 'unverified' };
					}
				}
				const blockMap = new Map<number, CoverageRegion>();
				for (const region of preserved.regions) {
					const loc = region.outputs[0]?.location;
					const bIdx = loc ? parseBlockIndexFromLocation(loc) : null;
					if (bIdx !== null) blockMap.set(bIdx, region);
				}
				pageRegions.set(page, preserved.regions);
				pageFindings.set(page, preserved.outputFindings);
				pageBlockRegionMap.set(page, blockMap);
				if (preserved.printedLabel) pagePrintedLabels.set(page, preserved.printedLabel);
				const prevPageState = priorState?.pages[String(page)];
				if (prevPageState) {
					nextState.pages[String(page)] = structuredClone(prevPageState);
				} else {
					const stateRegions: Record<string, RegionOutputState> = {};
					for (const region of preserved.regions) {
						const loc = region.outputs[0]?.location;
						const bIdx = loc ? parseBlockIndexFromLocation(loc) : null;
						const block = bIdx !== null ? blocks[bIdx] : undefined;
						stateRegions[region.id] = {
							blockText: block ? block.text : null,
							assetSha256: block ? computeBlockAssetSha256(options.bookDir, block.text) : null,
							blockIndex: bIdx,
							headingLevel: normalizedHeadingLevel(block),
						};
					}
					nextState.pages[String(page)] = {
						continuations: extractContinuationFlags(doc),
						regions: stateRegions,
					};
				}
				continue;
			}
		}

		const captured = provByPage.get(page);
		const regions: CoverageRegion[] = [];
		const findings: CoveragePage['outputFindings'] = [];
		const blockMap = new Map<number, CoverageRegion>();
		const capturedBlocks = captured?.blocks ?? [];
		const stateRegions: Record<string, RegionOutputState> = {};
		const pageSubstitutions: SubstitutionRecord[] = [];
		const originalOcrOutputs: NonNullable<WorkspaceState['pages'][string]['originalOcrOutputs']> =
			[];

		for (let idx = 0; idx < blocks.length; idx++) {
			const block = blocks[idx];
			if (!block) continue;
			// Match strictly by blockId so unmapped blocks cannot cross-wire another block's bbox/observations.
			const prov = capturedBlocks.find(c => c.blockId === block.id);
			const bbox = prov?.bbox ?? block.bbox;
			const measured = prov?.bboxMeasured ?? false;

			if (isPlaceholderBox(bbox, measured)) {
				rejectedPlaceholderCount += 1;
				findings.push({
					location: blockLocation(page, idx),
					candidatePage: page,
					checkpoint: 'extraction',
					reason: 'unmeasured-bbox:placeholder-rejected',
				});
				continue;
			}

			const validObservations = (prov?.observations ?? [])
				.filter(obs => !isPlaceholderBox(obs.bbox, obs.bboxMeasured))
				.map(obs => ({
					source: obs.source,
					version: obs.version,
					bbox: obs.bbox,
					text: obs.text,
				}));

			if (validObservations.length === 0) {
				validObservations.push({
					source: options.engine,
					version: manifest.engineVersion,
					bbox,
					text: prov?.extractedText ?? block.text,
				});
			}

			const regionId = `src-p${page}-r${regions.length + 1}`;
			const sourceRange = buildRange(validObservations[0]?.text.length ?? 0);
			const outputRange = buildRange(block.text.length);
			const region: CoverageRegion = {
				id: regionId,
				bbox,
				order: regions.length,
				kind: prov?.kind ?? blockKindToRegionKind(block),
				relationships: [],
				outputs: [
					{
						location: blockLocation(page, idx),
						...(sourceRange ? { sourceRange } : {}),
						...(outputRange ? { outputRange } : {}),
					},
				],
				observations: validObservations,
				recovery: [],
				disposition: { state: 'unverified' },
			};
			regions.push(region);
			if (
				prov?.bboxMeasured &&
				block.text === prov.extractedText &&
				blockKindToRegionKind(block) === prov.kind &&
				prov.observations.some(
					observation =>
						observation.source === options.engine &&
						!isPlaceholderBox(observation.bbox, observation.bboxMeasured),
				)
			) {
				originalOcrOutputs.push({
					blockIndex: idx,
					bbox,
					text: block.text,
					kind: blockKindToRegionKind(block),
				});
			}
			blockMap.set(idx, region);
			stateRegions[regionId] = {
				blockText: block.text,
				assetSha256: computeBlockAssetSha256(options.bookDir, block.text),
				blockIndex: idx,
				headingLevel: normalizedHeadingLevel(block),
			};
			for (const substitution of prov?.substitutions ?? []) {
				pageSubstitutions.push({
					page,
					blockId: substitution.blockId,
					regionId,
					priorReading: substitution.priorReading,
					selectedOutput: substitution.selectedOutput,
					rule: substitution.rule,
					evidence: substitution.evidence,
				});
			}
		}

		pageRegions.set(page, regions);
		pageFindings.set(page, findings);
		pageBlockRegionMap.set(page, blockMap);
		const printedLabel = cleanPrintedLabel(captured?.printedLabel ?? doc?.frontmatter.printedPage);
		const capturedAssetsMatch = capturedAssetsMatchWorkspace(options.bookDir, doc, captured);
		const originalOcrMarginReadings = (captured?.originalOcrMarginReadings ?? []).filter(
			reading =>
				doc !== undefined &&
				isValidMeasuredBBox(reading.bbox) &&
				(reading.bbox.y < 0.058 || reading.bbox.y + reading.bbox.height > 0.915) &&
				[...(doc.frontmatter.runningHeaders ?? []), ...(doc.frontmatter.runningFooters ?? [])].some(
					label => label.trim() === reading.text.trim(),
				),
		);
		if (printedLabel) pagePrintedLabels.set(page, printedLabel);
		nextState.pages[String(page)] = {
			continuations: extractContinuationFlags(doc),
			regions: stateRegions,
			...(pageSubstitutions.length > 0 ? { substitutions: pageSubstitutions } : {}),
			...(doc &&
			captured &&
			capturedAssetsMatch &&
			documentMatchesPersistedBlocks(options.bookDir, doc) &&
			contentDigests.get(page)
				? {
						originalOcrPageSha256: contentDigests.get(page),
						originalOcrOutputs,
						...(originalOcrMarginReadings.length > 0 ? { originalOcrMarginReadings } : {}),
					}
				: {}),
		};
	}

	const addRelationUnique = (
		region: CoverageRegion,
		rel: { relation: string; page: number; regionId: string },
	) => {
		const exists = region.relationships.some(
			r => r.relation === rel.relation && r.page === rel.page && r.regionId === rel.regionId,
		);
		if (!exists) region.relationships.push(rel);
	};
	const linkContinuation = (
		lastRegion: CoverageRegion | undefined,
		firstRegion: CoverageRegion | undefined,
		kind: 'code' | 'prose',
		page: number,
		nextPage: number,
	) => {
		if (lastRegion?.kind !== kind || firstRegion?.kind !== kind) return;
		addRelationUnique(lastRegion, {
			relation: 'continues-to',
			page: nextPage,
			regionId: firstRegion.id,
		});
		addRelationUnique(firstRegion, {
			relation: 'continues-from',
			page,
			regionId: lastRegion.id,
		});
		if (!incomingPages.has(page) && incomingPages.has(nextPage)) {
			lastRegion.disposition = { state: 'unverified' };
		}
		if (incomingPages.has(page) && !incomingPages.has(nextPage)) {
			firstRegion.disposition = { state: 'unverified' };
		}
	};

	// Build symmetric cross-page continuation links (prose & split code listings)
	// and same-page caption links across all selected pages.
	const sortedPages = [...manifest.selectedPages].sort((a, b) => a - b);
	for (let i = 0; i < sortedPages.length; i++) {
		const page = sortedPages[i];
		if (page === undefined) continue;
		const regions = pageRegions.get(page) ?? [];

		if (incomingPages.has(page)) {
			for (let rIdx = 0; rIdx < regions.length; rIdx++) {
				const current = regions[rIdx];
				if (current?.kind !== 'caption') continue;
				const prev = regions[rIdx - 1];
				const next = regions[rIdx + 1];
				const isCaptionHost = (r: CoverageRegion | undefined) =>
					r?.kind === 'figure' || r?.kind === 'table';
				let target: CoverageRegion | undefined;
				if (isCaptionHost(prev)) target = prev;
				else if (isCaptionHost(next)) target = next;
				if (target) {
					addRelationUnique(current, { relation: 'caption-for', page, regionId: target.id });
					addRelationUnique(target, { relation: 'has-caption', page, regionId: current.id });
				}
			}
		}

		const nextPage = sortedPages[i + 1];
		if (nextPage !== page + 1) continue;
		const currDoc = docByPage.get(page);
		const nextDoc = docByPage.get(nextPage);
		if (!currDoc || !nextDoc) continue;
		const currBlockMap = pageBlockRegionMap.get(page);
		const nextBlockMap = pageBlockRegionMap.get(nextPage);
		if (!currBlockMap || !nextBlockMap) continue;

		// Split code listing continuation across consecutive pages
		if (
			currDoc.frontmatter.codeContinuesToNext === true &&
			nextDoc.frontmatter.codeContinuesFromPrev === true
		) {
			const lastIdx = currDoc.blocks.length - 1;
			const lastRegion = currBlockMap.get(lastIdx);
			const firstRegion = nextBlockMap.get(0);
			linkContinuation(lastRegion, firstRegion, 'code', page, nextPage);
		}

		// Split prose paragraph continuation across consecutive pages
		if (currDoc.frontmatter.continuesToNext || nextDoc.frontmatter.continuesFromPrev) {
			const lastIdx = currDoc.blocks.length - 1;
			const lastRegion = currBlockMap.get(lastIdx);
			const firstRegion = nextBlockMap.get(0);
			linkContinuation(lastRegion, firstRegion, 'prose', page, nextPage);
		}
	}

	// Prepare the complete selection with full contributor fingerprints.
	const writtenPages: CoveragePage[] = [];
	for (const page of sortedPages) {
		const regions = pageRegions.get(page) ?? [];
		const findings = pageFindings.get(page) ?? [];
		const printedLabel = pagePrintedLabels.get(page);
		const preserved = preservedStoredPages.get(page);
		const contributorPages = new Set<number>([page]);
		for (const region of regions) {
			for (const rel of region.relationships) {
				contributorPages.add(rel.page);
			}
		}
		const contributors = [...contributorPages]
			.sort((a, b) => a - b)
			.map(p => ({
				page: p,
				contentSha256: contentDigests.get(p) ?? fingerprint(''),
			}));

		writtenPages.push({
			version: 1,
			manifestSha256: manifestSha,
			page,
			...(printedLabel ? { printedLabel } : {}),
			checkpoint: !incomingPages.has(page) && preserved ? preserved.checkpoint : 'extraction',
			contributors,
			regions,
			outputFindings: findings,
		});
	}

	const pages = initializeCoverage(options.bookDir, manifest, writtenPages);
	writeWorkspaceState(options.bookDir, nextState);

	return {
		manifest,
		pages,
		capabilities,
		rejectedPlaceholderCount,
	};
}

function normalizeForMatch(text: string): string {
	return text
		.replaceAll('\r\n', '\n')
		.replace(/[ \t]+/g, ' ')
		.trim();
}

function normalizeLooseProse(text: string): string {
	return text.replace(/\s+/g, ' ').trim();
}

function tokenize(text: string): Set<string> {
	const tokens = normalizeForMatch(text)
		.toLowerCase()
		.split(/[^a-z0-9_]+/)
		.filter(Boolean);
	return new Set(tokens);
}

function similarityScore(a: string, b: string): number {
	const na = normalizeForMatch(a);
	const nb = normalizeForMatch(b);
	if (na === nb) return 1;
	if (!na || !nb) return 0;
	const ta = tokenize(na);
	const tb = tokenize(nb);
	if (ta.size === 0 || tb.size === 0) return 0;
	let intersection = 0;
	for (const token of ta) {
		if (tb.has(token)) intersection += 1;
	}
	const union = ta.size + tb.size - intersection;
	const jaccard = union > 0 ? intersection / union : 0;

	const linesA = new Set(
		na
			.split('\n')
			.map(l => l.trim())
			.filter(Boolean),
	);
	const linesB = new Set(
		nb
			.split('\n')
			.map(l => l.trim())
			.filter(Boolean),
	);
	let sharedLines = 0;
	for (const l of linesA) {
		if (linesB.has(l)) sharedLines += 1;
	}
	const lineUnion = linesA.size + linesB.size - sharedLines;
	const lineScore = lineUnion > 0 ? sharedLines / lineUnion : 0;

	return Math.max(jaccard, lineScore);
}

function kindsCompatible(regionKind: CoverageRegion['kind'], block: TextBlock): boolean {
	const blockRegionKind = blockKindToRegionKind(block);
	if (regionKind === blockRegionKind) return true;
	if (
		(regionKind === 'caption' || regionKind === 'footnote' || regionKind === 'annotation') &&
		blockRegionKind === 'prose'
	) {
		return true;
	}
	if (regionKind === 'equation' && (blockRegionKind === 'prose' || blockRegionKind === 'code')) {
		return true;
	}
	return false;
}

export interface ReconcileWorkspaceEditsResult {
	status: 'reconciled' | 'unchanged' | 'legacy' | 'damaged' | 'manifest-stale';
	invalidatedRegions: { page: number; regionId: string; reason: string }[];
	insertedOutputs: { page: number; location: string }[];
	updatedPages: number[];
}

function isDependencyRelation(relation: string): boolean {
	return (
		relation === 'continues-to' ||
		relation === 'continues-from' ||
		relation === 'continues' ||
		relation === 'caption-for' ||
		relation === 'has-caption' ||
		relation === 'caption'
	);
}

/**
 * Reconcile workspace Markdown edits and figure asset changes against persisted coverage
 * records without modifying any Markdown file or discarding original OCR observations.
 *
 * - Preserves stable source region IDs across insertions, deletions, and reorders.
 * - Compares against each region's last-reconciled output state (text, asset bytes,
 *   relative order, and continuation frontmatter) so untouched/acknowledged regions
 *   are not falsely invalidated and edits matching secondary OCR are still detected.
 * - Propagates invalidation across dependent links, including cross-page continuations.
 * - Never promotes a cleared review flag to `user-modified` or `verified`.
 */
export function reconcileWorkspaceEdits(
	bookDir: string,
	manifest: CoverageManifest,
): ReconcileWorkspaceEditsResult {
	const manifestCheck = readCoverageManifest(bookDir, manifest);
	if (manifestCheck.status === 'unverified') {
		if (manifestCheck.reason === 'legacy') {
			return { status: 'legacy', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
		}
		if (manifestCheck.reason === 'stale') {
			return {
				status: 'manifest-stale',
				invalidatedRegions: [],
				insertedOutputs: [],
				updatedPages: [],
			};
		}
		return { status: 'damaged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
	}

	const expectedManifest = manifestCheck.data;
	const expectedManifestSha = manifestFingerprint(expectedManifest);
	const selectedPages = expectedManifest.selectedPages;
	const currentDigests = computeWorkspaceContentDigests(bookDir, selectedPages);

	// Load raw stored pages and verify integrity before mutating anything.
	const storedPages = new Map<number, CoveragePage>();
	const readPage = openCoveragePages(bookDir, expectedManifest, 'reconcile');
	for (const page of selectedPages) {
		const raw = readPage(page);
		if (raw.status !== 'current') {
			return {
				status: raw.reason === 'stale' ? 'manifest-stale' : 'damaged',
				invalidatedRegions: [],
				insertedOutputs: [],
				updatedPages: [],
			};
		}
		storedPages.set(page, raw.data);
	}

	const changedPages = new Set<number>();
	const pagesWithStaleContributors = new Set<number>();
	for (const page of selectedPages) {
		const stored = storedPages.get(page);
		if (!stored) continue;
		const selfContrib = stored.contributors.find(c => c.page === page);
		const currentHash = currentDigests.get(page);
		if (!selfContrib || selfContrib.contentSha256 !== currentHash) {
			changedPages.add(page);
		}
		if (stored.contributors.some(c => currentDigests.get(c.page) !== c.contentSha256)) {
			pagesWithStaleContributors.add(page);
		}
	}

	if (changedPages.size === 0 && pagesWithStaleContributors.size === 0) {
		return { status: 'unchanged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
	}

	const priorState: WorkspaceState = readWorkspaceState(bookDir, expectedManifestSha) ?? {
		version: 1,
		manifestSha256: expectedManifestSha,
		pages: {},
	};
	const nextState: WorkspaceState = structuredClone(priorState);

	const invalidatedKeyReasons = new Map<string, string>();
	const insertedOutputs: { page: number; location: string }[] = [];
	const updatedPageMap = new Map<number, CoveragePage>();

	for (const [page, record] of storedPages) {
		updatedPageMap.set(page, structuredClone(record));
	}

	for (const page of changedPages) {
		const record = updatedPageMap.get(page);
		if (!record) continue;
		const mdPath = resolveWorkspacePath(bookDir, 'pages', formatPageFilename(page));
		const doc = existsSync(mdPath) ? readPageFile(bookDir, page) : undefined;
		const blocks = doc?.blocks ?? [];
		const prevPageState = priorState.pages[String(page)];
		const currentContinuations = extractContinuationFlags(doc);
		const prevContinuations = prevPageState?.continuations;

		const matchedRegionToBlock = new Map<string, { blockIndex: number; textChanged: boolean }>();
		const claimedBlocks = new Set<number>();

		const baselineTextForRegion = (region: CoverageRegion): string | null => {
			const recorded = prevPageState?.regions[region.id];
			if (recorded !== undefined) return recorded.blockText;
			return region.observations[0]?.text ?? null;
		};

		const identityReferenceTexts = (region: CoverageRegion): string[] => {
			const texts: string[] = [];
			const baseline = baselineTextForRegion(region);
			if (baseline !== null) texts.push(baseline);
			for (const obs of region.observations) texts.push(obs.text);
			return [...new Set(texts)];
		};

		const exactMatchesBaseline = (
			region: CoverageRegion,
			baseline: string | null,
			blockText: string,
		): boolean => {
			if (baseline === null) return false;
			if (region.kind === 'code') {
				return (
					baseline.replaceAll('\r\n', '\n').trimEnd() ===
					blockText.replaceAll('\r\n', '\n').trimEnd()
				);
			}
			return normalizeForMatch(baseline) === normalizeForMatch(blockText);
		};

		// Pass 1: exact match against each region's LAST-RECONCILED baseline text.
		// Ensures untouched post-processed/user-modified blocks match with textChanged = false,
		// while edits that happen to match a secondary OCR observation do NOT pass here!
		for (const region of record.regions) {
			if (region.disposition.state === 'excluded') continue;
			const baseline = baselineTextForRegion(region);
			if (baseline === null) continue;
			const prevIdx = prevPageState?.regions[region.id]?.blockIndex ?? region.order;
			let bestIdx = -1;
			let bestDist = Number.POSITIVE_INFINITY;
			for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
				if (claimedBlocks.has(bIdx)) continue;
				const block = blocks[bIdx];
				if (!block || !kindsCompatible(region.kind, block)) continue;
				const matched =
					exactMatchesBaseline(region, baseline, block.text) ||
					(!prevPageState &&
						region.kind !== 'code' &&
						normalizeLooseProse(baseline) === normalizeLooseProse(block.text));
				if (matched) {
					const dist = Math.abs(bIdx - prevIdx);
					if (dist < bestDist) {
						bestDist = dist;
						bestIdx = bIdx;
					}
				}
			}
			if (bestIdx >= 0) {
				matchedRegionToBlock.set(region.id, { blockIndex: bestIdx, textChanged: false });
				claimedBlocks.add(bestIdx);
			}
		}

		// Pass 2: match edited blocks back to their stable region IDs using baseline + all observations
		// (always marking textChanged: true since Pass 1 against baseline did not match!).
		const unmatchedRegions = record.regions.filter(
			r => r.disposition.state !== 'excluded' && !matchedRegionToBlock.has(r.id),
		);
		const candidates: { region: CoverageRegion; blockIndex: number; score: number }[] = [];
		for (const region of unmatchedRegions) {
			const refs = identityReferenceTexts(region);
			for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
				if (claimedBlocks.has(bIdx)) continue;
				const block = blocks[bIdx];
				if (!block || !kindsCompatible(region.kind, block)) continue;
				const score = Math.max(0, ...refs.map(ref => similarityScore(ref, block.text)));
				if (score >= 0.35) {
					candidates.push({ region, blockIndex: bIdx, score });
				}
			}
		}
		candidates.sort(
			(a, b) =>
				b.score - a.score ||
				Math.abs(a.blockIndex - a.region.order) - Math.abs(b.blockIndex - b.region.order),
		);
		for (const cand of candidates) {
			if (matchedRegionToBlock.has(cand.region.id) || claimedBlocks.has(cand.blockIndex)) continue;
			matchedRegionToBlock.set(cand.region.id, { blockIndex: cand.blockIndex, textChanged: true });
			claimedBlocks.add(cand.blockIndex);
		}

		// Pass 2b: single remaining unmatched region + single remaining block of the exact same kind
		// (handles heavily edited split listings or single code/table blocks on a page).
		// Skip regions that were already removed & acknowledged in the prior baseline.
		const stillUnmatchedRegions = unmatchedRegions.filter(
			r =>
				!matchedRegionToBlock.has(r.id) &&
				!(r.disposition.state === 'user-modified' && r.outputs.length === 0),
		);
		const stillUnmatchedBlocks = blocks
			.map((block, idx) => ({ block, idx }))
			.filter(item => !claimedBlocks.has(item.idx));
		for (const region of stillUnmatchedRegions) {
			const sameKindRegions = stillUnmatchedRegions.filter(r => r.kind === region.kind);
			const sameKindBlocks = stillUnmatchedBlocks.filter(
				item => !claimedBlocks.has(item.idx) && blockKindToRegionKind(item.block) === region.kind,
			);
			if (sameKindRegions.length === 1 && sameKindBlocks.length === 1 && sameKindBlocks[0]) {
				matchedRegionToBlock.set(region.id, {
					blockIndex: sameKindBlocks[0].idx,
					textChanged: true,
				});
				claimedBlocks.add(sameKindBlocks[0].idx);
			}
		}

		// Detect NEW reading-order inversions relative to the previous reconciled block order
		// (so an already-acknowledged reorder isn't re-invalidated on a later unrelated edit).
		const matchedList = record.regions.filter(r => matchedRegionToBlock.has(r.id));
		const newlyInvertedRegionIds = new Set<string>();
		for (let i = 0; i < matchedList.length; i++) {
			const rA = matchedList[i];
			if (!rA) continue;
			const mA = matchedRegionToBlock.get(rA.id);
			if (!mA) continue;
			const prevIdxA = prevPageState?.regions[rA.id]?.blockIndex ?? rA.order;
			for (let j = i + 1; j < matchedList.length; j++) {
				const rB = matchedList[j];
				if (!rB) continue;
				const mB = matchedRegionToBlock.get(rB.id);
				if (!mB) continue;
				const prevIdxB = prevPageState?.regions[rB.id]?.blockIndex ?? rB.order;
				const wasABeforeB = prevIdxA < prevIdxB;
				const isABeforeB = mA.blockIndex < mB.blockIndex;
				if (wasABeforeB !== isABeforeB) {
					newlyInvertedRegionIds.add(rA.id);
					newlyInvertedRegionIds.add(rB.id);
				}
			}
		}

		const nextPageRegionsState: Record<string, RegionOutputState> = {};

		for (const region of record.regions) {
			if (region.disposition.state === 'excluded') continue;
			const match = matchedRegionToBlock.get(region.id);
			const prevRegionState = prevPageState?.regions[region.id];

			if (!match) {
				const wasAlreadyRemovedAndAcknowledged =
					region.disposition.state === 'user-modified' &&
					region.outputs.length === 0 &&
					prevRegionState?.blockIndex === null;
				region.outputs = [];
				nextPageRegionsState[region.id] = {
					blockText: null,
					assetSha256: null,
					blockIndex: null,
					headingLevel: null,
				};
				if (!wasAlreadyRemovedAndAcknowledged) {
					region.disposition = { state: 'unverified' };
					invalidatedKeyReasons.set(`${page}:${region.id}`, 'region-removed');
				}
				continue;
			}

			const block = blocks[match.blockIndex];
			const blockText = block?.text ?? '';
			const currentAssetSha = computeBlockAssetSha256(bookDir, blockText);
			const currentHeadingLevel = normalizedHeadingLevel(block);
			const baselineMissing = prevPageState === undefined || prevRegionState === undefined;
			const assetChanged =
				prevRegionState !== undefined &&
				prevRegionState.assetSha256 !== null &&
				currentAssetSha !== prevRegionState.assetSha256;
			const headingLevelChanged =
				prevRegionState !== undefined && prevRegionState.headingLevel !== currentHeadingLevel;

			const sourceRange = buildRange(region.observations[0]?.text.length ?? 0);
			const outputRange = buildRange(blockText.length);
			region.outputs = [
				{
					location: blockLocation(page, match.blockIndex),
					...(sourceRange ? { sourceRange } : {}),
					...(outputRange ? { outputRange } : {}),
				},
			];

			const nextOutputState: RegionOutputState = {
				blockText,
				assetSha256: currentAssetSha,
				blockIndex: match.blockIndex,
				headingLevel: currentHeadingLevel,
			};
			nextPageRegionsState[region.id] = nextOutputState;

			const hasContinuesFrom = region.relationships.some(r => r.relation === 'continues-from');
			const hasContinuesTo = region.relationships.some(r => r.relation === 'continues-to');
			const prevContFrom =
				region.kind === 'code'
					? prevContinuations?.codeContinuesFromPrev
					: prevContinuations?.continuesFromPrev;
			const currContFrom =
				region.kind === 'code'
					? currentContinuations.codeContinuesFromPrev
					: currentContinuations.continuesFromPrev;
			const prevContTo =
				region.kind === 'code'
					? prevContinuations?.codeContinuesToNext
					: prevContinuations?.continuesToNext;
			const currContTo =
				region.kind === 'code'
					? currentContinuations.codeContinuesToNext
					: currentContinuations.continuesToNext;

			const continuationFlagChanged =
				(hasContinuesFrom && prevContFrom !== undefined && prevContFrom !== currContFrom) ||
				(hasContinuesTo && prevContTo !== undefined && prevContTo !== currContTo) ||
				(match.blockIndex === 0 && prevContFrom !== undefined && prevContFrom !== currContFrom) ||
				(match.blockIndex === blocks.length - 1 &&
					prevContTo !== undefined &&
					prevContTo !== currContTo);

			const boundaryMoved =
				(hasContinuesFrom && match.blockIndex !== 0) ||
				(hasContinuesTo && match.blockIndex !== blocks.length - 1);
			if (
				prevRegionState?.hasUnacknowledgedEdit ||
				match.textChanged ||
				assetChanged ||
				headingLevelChanged ||
				newlyInvertedRegionIds.has(region.id) ||
				continuationFlagChanged ||
				boundaryMoved
			) {
				nextOutputState.hasUnacknowledgedEdit = true;
			}

			if (match.textChanged) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'text-edited');
			} else if (baselineMissing) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'baseline-missing');
			} else if (headingLevelChanged) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'heading-level-changed');
			} else if (assetChanged) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'asset-changed');
			} else if (newlyInvertedRegionIds.has(region.id)) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'order-changed');
			} else if (continuationFlagChanged || boundaryMoved) {
				region.disposition = { state: 'unverified' };
				invalidatedKeyReasons.set(`${page}:${region.id}`, 'continuation-boundary-changed');
			}
		}

		nextState.pages[String(page)] = {
			continuations: currentContinuations,
			regions: nextPageRegionsState,
			...(prevPageState?.originalOcrPageSha256
				? { originalOcrPageSha256: prevPageState.originalOcrPageSha256 }
				: {}),
			...(prevPageState?.originalOcrOutputs
				? { originalOcrOutputs: prevPageState.originalOcrOutputs }
				: {}),
			...(prevPageState?.originalOcrMarginReadings
				? { originalOcrMarginReadings: prevPageState.originalOcrMarginReadings }
				: {}),
			...(prevPageState?.substitutions ? { substitutions: prevPageState.substitutions } : {}),
		};

		// Preserve extraction-level unmeasured findings and record newly inserted unmatched blocks.
		const retainedFindings = record.outputFindings.filter(
			finding => finding.checkpoint === 'extraction',
		);
		for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
			if (claimedBlocks.has(bIdx)) continue;
			const location = blockLocation(page, bIdx);
			retainedFindings.push({
				location,
				candidatePage: page,
				checkpoint: 'transformation',
				reason: 'unmatched-output:inserted-block',
			});
			insertedOutputs.push({ page, location });
		}
		record.outputFindings = retainedFindings;
		record.checkpoint = 'transformation';
	}

	// Propagate invalidation across semantic dependent links (continuations & captions),
	// never across same-page reading-order `precedes` links.
	const touchedNeighborPages = new Set<number>();
	let propagated = true;
	while (propagated) {
		propagated = false;
		for (const [page, record] of updatedPageMap) {
			for (const region of record.regions) {
				const selfKey = `${page}:${region.id}`;
				if (invalidatedKeyReasons.has(selfKey)) continue;
				const dependsOnInvalidated = region.relationships.some(
					rel =>
						isDependencyRelation(rel.relation) &&
						invalidatedKeyReasons.has(`${rel.page}:${rel.regionId}`),
				);
				if (dependsOnInvalidated) {
					region.disposition = { state: 'unverified' };
					invalidatedKeyReasons.set(selfKey, 'dependent-link-invalidated');
					touchedNeighborPages.add(page);
					propagated = true;
				}
			}
		}
	}

	const pagesToWrite = new Set<number>([
		...changedPages,
		...touchedNeighborPages,
		...pagesWithStaleContributors,
	]);
	const updatedPages = [...pagesToWrite].sort((a, b) => a - b);

	const updates: CoveragePage[] = [];
	for (const page of updatedPages) {
		const record = updatedPageMap.get(page);
		if (!record) continue;
		record.contributors = record.contributors.map(contrib => ({
			page: contrib.page,
			contentSha256: currentDigests.get(contrib.page) ?? contrib.contentSha256,
		}));
		updates.push(record);
	}

	writeCoveragePages(bookDir, expectedManifest, updates);
	writeWorkspaceState(bookDir, nextState);

	const invalidatedRegions = [...invalidatedKeyReasons.entries()]
		.map(([key, reason]) => {
			const colon = key.indexOf(':');
			return {
				page: Number.parseInt(key.slice(0, colon), 10),
				regionId: key.slice(colon + 1),
				reason,
			};
		})
		.sort((a, b) => a.page - b.page || a.regionId.localeCompare(b.regionId));

	return {
		status: 'reconciled',
		invalidatedRegions,
		insertedOutputs,
		updatedPages,
	};
}

/**
 * Convenience helper for workspace edit endpoints (e.g., review server saves / accepts):
 * if a valid coverage manifest exists on disk, reconcile edits against it without failing on legacy workspaces.
 */
export function syncWorkspaceCoverageAfterEdit(bookDir: string): ReconcileWorkspaceEditsResult {
	const manifestPath = resolveWorkspacePath(bookDir, 'coverage', 'manifest.json');
	const markerPath = resolveWorkspacePath(bookDir, '.coverage-enabled');
	if (!existsSync(manifestPath)) {
		if (!existsSync(resolveWorkspacePath(bookDir, 'coverage')) && !existsSync(markerPath)) {
			return { status: 'legacy', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
		}
		return { status: 'damaged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
	}
	try {
		const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
		const parsed = CoverageManifestSchema.safeParse(raw);
		if (!parsed.success) {
			return { status: 'damaged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
		}
		return reconcileWorkspaceEdits(bookDir, parsed.data);
	} catch {
		return { status: 'damaged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
	}
}

export interface RetryAttemptInput {
	page: number;
	regionId: string;
	checkpoint: 'extraction' | 'transformation' | 'packaging';
	strategy: string;
	reason: string;
	observations: CapturedObservation[];
	outcome: string;
	nextAction: string;
	newDisposition?: CoverageDisposition | undefined;
}

function readCurrentRegionForMutation(
	bookDir: string,
	manifest: CoverageManifest,
	page: number,
	regionId: string,
): { pageRecord: CoveragePage; region: CoveragePage['regions'][number] } {
	const currentDigests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const existing = readCoveragePage(bookDir, manifest, page, currentDigests);
	if (existing.status !== 'current') {
		throw new Error(
			`Cannot mutate region on page ${page}: coverage evidence is ${existing.reason}`,
		);
	}
	const pageRecord = structuredClone(existing.data);
	const region = pageRecord.regions.find(candidate => candidate.id === regionId);
	if (!region) {
		throw new Error(`Region "${regionId}" not found on page ${page}`);
	}
	return { pageRecord, region };
}

/**
 * Record a bounded retry attempt on a single region while preserving:
 * - all original observations,
 * - all unrelated regions and mappings,
 * - all user edits in `pages/page-NNNN.md`.
 * Rejects any placeholder / unmeasured boxes in retry observations.
 */
export function recordRegionRetry(
	bookDir: string,
	manifest: CoverageManifest,
	input: RetryAttemptInput,
): CoveragePage {
	const { pageRecord, region } = readCurrentRegionForMutation(
		bookDir,
		manifest,
		input.page,
		input.regionId,
	);
	if (region.recovery.length >= 3) {
		throw new Error(`Region "${input.regionId}" already reached the maximum of 3 retry attempts`);
	}

	const measuredObservations = input.observations
		.filter(obs => !isPlaceholderBox(obs.bbox, obs.bboxMeasured))
		.map(obs => ({
			source: obs.source,
			version: obs.version,
			bbox: obs.bbox,
			text: obs.text,
		}));

	if (input.observations.length > 0 && measuredObservations.length !== input.observations.length) {
		throw new Error('Retry observation contains an unmeasured or placeholder bounding box');
	}

	region.recovery.push({
		checkpoint: input.checkpoint,
		strategy: input.strategy,
		reason: input.reason,
		observations: measuredObservations,
		outcome: input.outcome,
		nextAction: input.nextAction,
	});

	for (const obs of measuredObservations) {
		const duplicate = region.observations.some(
			existingObs =>
				existingObs.source === obs.source &&
				existingObs.version === obs.version &&
				existingObs.text === obs.text &&
				existingObs.bbox.x === obs.bbox.x &&
				existingObs.bbox.y === obs.bbox.y &&
				existingObs.bbox.width === obs.bbox.width &&
				existingObs.bbox.height === obs.bbox.height,
		);
		if (!duplicate) {
			region.observations.push(obs);
		}
	}

	if (input.newDisposition) {
		region.disposition = input.newDisposition;
	}

	writeCoveragePage(bookDir, manifest, pageRecord);
	return pageRecord;
}

/**
 * Explicitly acknowledge an intentional user modification or removal.
 * Clearing a review flag or saving Markdown never invokes this implicitly.
 */
export function acknowledgeUserModification(
	bookDir: string,
	manifest: CoverageManifest,
	input: { page: number; regionId: string; reason: string },
): CoveragePage {
	const { pageRecord, region } = readCurrentRegionForMutation(
		bookDir,
		manifest,
		input.page,
		input.regionId,
	);
	region.disposition = {
		state: 'user-modified',
		acknowledged: true,
		reason: input.reason,
	};
	writeCoveragePage(bookDir, manifest, pageRecord);
	const state = readWorkspaceState(bookDir, manifestFingerprint(manifest));
	const pageState = state?.pages[String(input.page)];
	const outputState = pageState?.regions[input.regionId];
	if (state && pageState && outputState?.hasUnacknowledgedEdit) {
		writeWorkspaceState(bookDir, {
			...state,
			pages: {
				...state.pages,
				[String(input.page)]: {
					...pageState,
					regions: {
						...pageState.regions,
						[input.regionId]: { ...outputState, hasUnacknowledgedEdit: false },
					},
				},
			},
		});
	}
	return pageRecord;
}

export type WorkspaceCoverageInspection =
	| {
			status: 'legacy';
			isLegacy: true;
			unverified: true;
			canVerifyFromSource: boolean;
			sourcePdf?: string | undefined;
			reason: 'legacy';
	  }
	| {
			status: 'damaged';
			isLegacy: false;
			unverified: true;
			reason: 'missing' | 'invalid';
			details: string;
			usablePages?: number[] | undefined;
			pagesNeedingRepair?: number[] | undefined;
			stalePages?: number[] | undefined;
	  }
	| {
			status: 'stale';
			isLegacy: false;
			unverified: true;
			reason: 'stale';
			manifestStale: boolean;
			stalePages: number[];
			usablePages?: number[] | undefined;
	  }
	| {
			status: 'current';
			isLegacy: false;
			unverified: boolean;
			manifest: CoverageManifest;
			capabilities: EngineVerificationCapabilities;
			pages: CoveragePage[];
			inventory?: SourceInventoryInput;
	  };

/**
 * Inspect a workspace's coverage store, strictly distinguishing legacy workspaces
 * (created before coverage existed) from damaged coverage-enabled stores and stale stores.
 */
export function inspectWorkspaceCoverage(
	bookDir: string,
	expectedManifest?: CoverageManifest | undefined,
	capturedMarkdown?: Map<string, string>,
): WorkspaceCoverageInspection {
	const coverageDir = resolveWorkspacePath(bookDir, 'coverage');
	const markerPath = resolveWorkspacePath(bookDir, '.coverage-enabled');
	const manifestPath = resolveWorkspacePath(coverageDir, 'manifest.json');
	const bookManifestPath = resolveWorkspacePath(bookDir, 'book.json');
	const bookManifest: BookManifest | undefined = existsSync(bookManifestPath)
		? readBookManifest(bookDir)
		: undefined;

	if (!existsSync(manifestPath)) {
		if (!existsSync(coverageDir) && !existsSync(markerPath)) {
			const sourcePdf = bookManifest?.sourcePdf;
			return {
				status: 'legacy',
				isLegacy: true,
				unverified: true,
				canVerifyFromSource: Boolean(sourcePdf && existsSync(sourcePdf)),
				...(sourcePdf ? { sourcePdf } : {}),
				reason: 'legacy',
			};
		}
		return {
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: 'missing',
			details: 'Coverage was enabled for this workspace, but coverage/manifest.json is missing.',
		};
	}

	let storedManifest: CoverageManifest;
	try {
		const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
		const parsed = CoverageManifestSchema.safeParse(raw);
		if (!parsed.success) {
			return {
				status: 'damaged',
				isLegacy: false,
				unverified: true,
				reason: 'invalid',
				details: 'coverage/manifest.json failed schema validation.',
			};
		}
		storedManifest = parsed.data;
	} catch {
		return {
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: 'invalid',
			details: 'coverage/manifest.json is not valid JSON.',
		};
	}

	// First verify stored pages against storedManifest for structural integrity (damage detection).
	const storedDigests = computeWorkspaceContentDigests(
		bookDir,
		storedManifest.selectedPages,
		capturedMarkdown,
	);
	const stalePages: number[] = [];
	const currentPages: CoveragePage[] = [];
	const damagedPages: Array<{ page: number; reason: 'missing' | 'invalid' }> = [];

	const readPage = openCoveragePages(bookDir, storedManifest, storedDigests);
	for (const page of storedManifest.selectedPages) {
		const checked = readPage(page);
		if (checked.status === 'current') {
			currentPages.push(checked.data);
		} else if (checked.reason === 'stale') {
			stalePages.push(page);
		} else {
			damagedPages.push({
				page,
				reason: checked.reason === 'missing' ? 'missing' : 'invalid',
			});
		}
	}
	if (damagedPages.length > 0) {
		const usablePages = currentPages.map(page => page.page).sort((a, b) => a - b);
		const pagesNeedingRepair = damagedPages.map(({ page }) => page).sort((a, b) => a - b);
		const reportedStalePages = [...new Set(stalePages)].sort((a, b) => a - b);
		const damagedSummary = damagedPages
			.map(({ page, reason }) => `page ${page} is ${reason}`)
			.join(', ');
		const staleSummary = reportedStalePages.length
			? ` Stale pages also need review: ${reportedStalePages.join(', ')}.`
			: '';
		const usableSummary = usablePages.length ? usablePages.join(', ') : 'none';
		const firstDamaged = damagedPages[0];
		if (!firstDamaged) throw new Error('Expected at least one damaged coverage page');
		return {
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: firstDamaged.reason,
			details: `Coverage records need repair: ${damagedSummary}.${staleSummary} Current page evidence remains usable for pages ${usableSummary}. Rescan affected pages before publication.`,
			usablePages,
			pagesNeedingRepair,
			...(reportedStalePages.length > 0 ? { stalePages: reportedStalePages } : {}),
		};
	}

	// Check manifest staleness (explicit expectedManifest mismatch or unscanned pages in book.json).
	const manifestStaleByExpected =
		expectedManifest !== undefined &&
		manifestFingerprint(storedManifest) !== manifestFingerprint(expectedManifest);
	const storedPageSet = new Set(storedManifest.selectedPages);
	const bookPagesMissingCoverage =
		expectedManifest === undefined && bookManifest
			? bookManifest.scannedPages.filter(p => !storedPageSet.has(p))
			: [];
	const capabilities = getEngineCapabilities(storedManifest.engine);
	const engineIdentityStale = knownEngineIdentityChanged(
		storedManifest.engineVersion,
		capabilities.defaultEngineVersion,
	);
	const verifierIdentityStale = storedManifest.verifierVersion !== COVERAGE_VERIFIER_VERSION;
	const manifestStale =
		manifestStaleByExpected ||
		bookPagesMissingCoverage.length > 0 ||
		engineIdentityStale ||
		verifierIdentityStale;

	if (manifestStale || stalePages.length > 0) {
		const allStalePages = [
			...new Set([
				...stalePages,
				...bookPagesMissingCoverage,
				...(expectedManifest
					? expectedManifest.selectedPages.filter(p => !storedPageSet.has(p))
					: []),
			]),
		].sort((a, b) => a - b);
		return {
			status: 'stale',
			isLegacy: false,
			unverified: true,
			reason: 'stale',
			manifestStale,
			stalePages: allStalePages,
			usablePages: currentPages.map(page => page.page).sort((a, b) => a - b),
		};
	}

	const storedInventory = readSourceInventory(bookDir, storedManifest);
	if (storedInventory.status !== 'current') {
		const inventoryReason = storedInventory.reason === 'missing' ? 'missing' : 'invalid';
		return {
			status: 'damaged',
			isLegacy: false,
			unverified: true,
			reason: inventoryReason,
			details: `Canonical source inventory is ${storedInventory.reason}; run an explicit source verification migration before publication.`,
		};
	}
	const hasUnverifiedRegion = currentPages.some(p =>
		p.regions.some(
			r =>
				r.disposition.state !== 'verified' &&
				r.disposition.state !== 'preserved' &&
				r.disposition.state !== 'excluded' &&
				r.disposition.state !== 'user-modified',
		),
	);
	const hasOutputFindings = currentPages.some(p => p.outputFindings.length > 0);

	return {
		status: 'current',
		isLegacy: false,
		unverified: !capabilities.integrated || hasUnverifiedRegion || hasOutputFindings,
		manifest: storedManifest,
		capabilities,
		pages: currentPages,
		...(storedInventory.status === 'current' ? { inventory: storedInventory.data } : {}),
	};
}

export type LegacyVerificationResult =
	| {
			ok: true;
			manifest: CoverageManifest;
			pages: CoveragePage[];
			capabilities: EngineVerificationCapabilities;
	  }
	| {
			ok: false;
			reason: 'source-unavailable' | 'not-legacy' | 'no-scanned-pages' | 'source-inspection-failed';
			details: string;
	  };

/**
 * Offer non-destructive verification for a legacy workspace from its available source PDF.
 * Reads the source PDF and existing Markdown without modifying `book.json`, `pages/*.md`,
 * or `pages/figures/*`. Uses independent PDF layout analysis so Markdown placeholder boxes
 * are never promoted to measured evidence. Fails closed if any selected page fails inspection.
 */
export async function verifyLegacyWorkspaceFromSource(
	bookDir: string,
	options: {
		sourcePdfOverride?: string | undefined;
		dpi?: number | undefined;
		verifierVersion?: string | undefined;
	} = {},
): Promise<LegacyVerificationResult> {
	const inspection = inspectWorkspaceCoverage(bookDir);
	if (inspection.status !== 'legacy') {
		return {
			ok: false,
			reason: 'not-legacy',
			details: `Workspace is not legacy (status: ${inspection.status}).`,
		};
	}

	const bookManifest = readBookManifest(bookDir);
	const sourcePdf = options.sourcePdfOverride ?? bookManifest.sourcePdf;
	if (!existsSync(sourcePdf)) {
		return {
			ok: false,
			reason: 'source-unavailable',
			details: `Source PDF is not available at ${sourcePdf}.`,
		};
	}

	const docs = loadAllPageDocuments(bookDir);
	const selectedPages =
		docs.length > 0
			? docs.map(d => d.frontmatter.page).sort((a, b) => a - b)
			: [...bookManifest.scannedPages].sort((a, b) => a - b);
	if (selectedPages.length === 0) {
		return {
			ok: false,
			reason: 'no-scanned-pages',
			details: 'Workspace contains no scanned pages to verify.',
		};
	}

	const layout = await analyzeBookLayout(sourcePdf, { pages: selectedPages });
	const failedPages = layout.pages.filter(p => p.status === 'error');
	if (failedPages.length > 0 || layout.pages.length !== selectedPages.length) {
		const failedSummary = failedPages
			.map(p => `page ${p.page}: ${p.status === 'error' ? p.error : 'missing'}`)
			.join('; ');
		return {
			ok: false,
			reason: 'source-inspection-failed',
			details: `Could not inspect all selected pages in source PDF (${failedSummary || 'page count mismatch'}).`,
		};
	}

	const pdfSha256 = await fingerprintPdf(sourcePdf);
	const configSha256 = computeRecognitionConfigSha256({
		engine: bookManifest.ocrEngine,
		language: bookManifest.language,
		dpi: options.dpi ?? 220,
		layoutProfile: bookManifest.layoutProfile,
	});
	const capabilities = getEngineCapabilities(bookManifest.ocrEngine);
	const manifest: CoverageManifest = CoverageManifestSchema.parse({
		version: 1,
		pdfSha256,
		selectedPages,
		engine: bookManifest.ocrEngine,
		engineVersion: capabilities.defaultEngineVersion,
		configSha256,
		verifierVersion: options.verifierVersion ?? COVERAGE_VERIFIER_VERSION,
	});

	const manifestSha = manifestFingerprint(manifest);
	const contentDigests = computeWorkspaceContentDigests(bookDir, selectedPages);
	const docByPage = new Map(docs.map(d => [d.frontmatter.page, d]));

	const regionsByPage = new Map<number, CoverageRegion[]>();
	const printedByPage = new Map<number, string>();
	const state: WorkspaceState = {
		version: 1,
		manifestSha256: manifestSha,
		pages: {},
	};

	for (const layoutPage of layout.pages) {
		if (layoutPage.status !== 'ok') continue;
		const page = layoutPage.page;
		const doc = docByPage.get(page);
		const blocks = doc?.blocks ?? [];
		const regions: CoverageRegion[] = [];
		const claimedBlocks = new Set<number>();
		const pageStateRegions: Record<string, RegionOutputState> = {};

		for (const srcRegion of layoutPage.meaningfulRegions) {
			if (!isValidMeasuredBBox(srcRegion.bbox)) continue;
			const nativeText = srcRegion.lines
				.map(line => line.nativeText ?? '')
				.join('\n')
				.trim();

			let bestBlockIdx = -1;
			let bestScore = 0;
			if (nativeText) {
				for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
					if (claimedBlocks.has(bIdx)) continue;
					const block = blocks[bIdx];
					if (!block) continue;
					const score = similarityScore(nativeText, block.text);
					if (score > bestScore && score >= 0.4) {
						bestScore = score;
						bestBlockIdx = bIdx;
					}
				}
			}
			const outputs: CoverageRegion['outputs'] = [];
			if (bestBlockIdx >= 0) {
				claimedBlocks.add(bestBlockIdx);
				const matchedBlock = blocks[bestBlockIdx];
				const sourceRange = buildRange(nativeText.length);
				const outputRange = buildRange(matchedBlock?.text.length ?? 0);
				outputs.push({
					location: blockLocation(page, bestBlockIdx),
					...(sourceRange ? { sourceRange } : {}),
					...(outputRange ? { outputRange } : {}),
				});
				pageStateRegions[srcRegion.id] = {
					blockText: matchedBlock?.text ?? null,
					assetSha256: matchedBlock ? computeBlockAssetSha256(bookDir, matchedBlock.text) : null,
					blockIndex: bestBlockIdx,
					headingLevel: normalizedHeadingLevel(matchedBlock),
				};
			} else {
				pageStateRegions[srcRegion.id] = {
					blockText: null,
					assetSha256: null,
					blockIndex: null,
					headingLevel: null,
				};
			}

			// Retain only semantic dependency links (filter out same-page `precedes` order edges).
			// In inventory/layout-context, `relation: 'caption'` is attached to figure/table pointing to caption.
			const semanticRels = srcRegion.relationships
				.filter(rel => rel.relation === 'continues' || rel.relation === 'caption')
				.map(rel => ({
					relation: rel.relation === 'continues' ? 'continues-to' : 'has-caption',
					page: rel.targetPage,
					regionId: rel.targetRegionId,
				}));

			regions.push({
				id: srcRegion.id,
				bbox: srcRegion.bbox,
				order: regions.length,
				kind: srcRegion.kind,
				relationships: semanticRels,
				outputs,
				observations: [
					{
						source: 'independent-inventory',
						version: manifest.verifierVersion,
						bbox: srcRegion.bbox,
						text: nativeText,
					},
				],
				recovery: [],
				disposition: { state: 'unverified' },
			});
		}

		for (const excluded of layoutPage.excludedRegions) {
			if (!isValidMeasuredBBox(excluded.region.bbox)) continue;
			const nativeText = excluded.region.lines
				.map(line => line.nativeText ?? '')
				.join('\n')
				.trim();
			regions.push({
				id: excluded.region.id,
				bbox: excluded.region.bbox,
				order: regions.length,
				kind: excluded.decision.resolvedKind,
				relationships: [],
				outputs: [],
				observations: [
					{
						source: 'independent-inventory',
						version: manifest.verifierVersion,
						bbox: excluded.region.bbox,
						text: nativeText,
					},
				],
				recovery: [],
				disposition: { state: 'excluded', reason: excluded.decision.reason },
			});
		}

		regionsByPage.set(page, regions);
		const printed = cleanPrintedLabel(layoutPage.printedLabel);
		if (printed) printedByPage.set(page, printed);
		state.pages[String(page)] = {
			continuations: extractContinuationFlags(doc),
			regions: pageStateRegions,
		};
	}

	// Symmetrize cross-page/caption dependency links so editing either end invalidates both.
	for (const [page, regions] of regionsByPage) {
		for (const region of regions) {
			for (const rel of region.relationships) {
				const targetPageRegions = regionsByPage.get(rel.page);
				const target = targetPageRegions?.find(r => r.id === rel.regionId);
				if (!target) continue;
				let inverseRelation: string | undefined;
				if (rel.relation === 'continues-to') inverseRelation = 'continues-from';
				else if (rel.relation === 'has-caption') inverseRelation = 'caption-for';
				if (!inverseRelation) continue;
				const hasInverse = target.relationships.some(
					r => r.relation === inverseRelation && r.page === page && r.regionId === region.id,
				);
				if (!hasInverse) {
					target.relationships.push({
						relation: inverseRelation,
						page,
						regionId: region.id,
					});
				}
			}
		}
	}

	const writtenPages: CoveragePage[] = [];
	for (const page of selectedPages) {
		const regions = regionsByPage.get(page) ?? [];
		const contributorPages = new Set<number>([page]);
		for (const region of regions) {
			for (const rel of region.relationships) {
				contributorPages.add(rel.page);
			}
		}
		const contributors = [...contributorPages]
			.sort((a, b) => a - b)
			.map(p => ({
				page: p,
				contentSha256: contentDigests.get(p) ?? fingerprint(''),
			}));

		const printedLabel = printedByPage.get(page);
		writtenPages.push({
			version: 1,
			manifestSha256: manifestSha,
			page,
			...(printedLabel ? { printedLabel } : {}),
			checkpoint: 'extraction',
			contributors,
			regions,
			outputFindings: [],
		});
	}

	const pages = initializeCoverage(bookDir, manifest, writtenPages);
	writeWorkspaceState(bookDir, state);

	return {
		ok: true,
		manifest,
		pages,
		capabilities,
	};
}
