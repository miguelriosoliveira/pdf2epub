import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { z } from 'zod';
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
import { resolveWorkspacePath } from '../workspace-path.ts';
import { analyzeBookLayout } from './layout-context.ts';
import {
	type CoverageDisposition,
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	CoveragePageSchema,
	type CoverageRegion,
	type SourceInventoryInput,
} from './model.ts';
import {
	fingerprint,
	fingerprintPdf,
	initializeCoverage,
	manifestFingerprint,
	readCoverageManifest,
	readCoveragePage,
	readSourceInventory,
	writeCoveragePage,
} from './store.ts';

export const COVERAGE_VERIFIER_VERSION = '0.2.0';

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

export function isValidMeasuredBBox(
	bbox: NormalizedBBox | undefined | null,
): bbox is NormalizedBBox {
	if (!bbox) return false;
	const { x, y, width, height } = bbox;
	if (![x, y, width, height].every(Number.isFinite)) return false;
	if (x < 0 || y < 0 || width <= 0 || height <= 0) return false;
	// Mirror CoveragePageSchema Bounds refinement so subnormal widths never pass here and fail schema parse.
	if (x + width <= x || y + height <= y) return false;
	if (x + width > 1 || y + height > 1) return false;
	return true;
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

export interface CapturedBlockProvenance {
	blockId: string;
	kind: CoverageRegion['kind'];
	bbox: NormalizedBBox;
	bboxMeasured: boolean;
	observations: CapturedObservation[];
	/** Verbatim block text produced by OCR at initial extraction time. */
	extractedText: string;
}

export interface CapturedPageProvenance {
	page: number;
	printedLabel?: string | undefined;
	blocks: CapturedBlockProvenance[];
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

function unionBBoxes(boxes: readonly NormalizedBBox[]): NormalizedBBox | undefined {
	const valid = boxes.filter(isValidMeasuredBBox);
	if (valid.length === 0) return undefined;
	let x0 = 1;
	let y0 = 1;
	let x1 = 0;
	let y1 = 0;
	for (const box of valid) {
		x0 = Math.min(x0, box.x);
		y0 = Math.min(y0, box.y);
		x1 = Math.max(x1, box.x + box.width);
		y1 = Math.max(y1, box.y + box.height);
	}
	const result: NormalizedBBox = {
		x: x0,
		y: y0,
		width: x1 - x0,
		height: y1 - y0,
	};
	return isValidMeasuredBBox(result) ? result : undefined;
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
				const rawText =
					isCover || isFigure
						? block.text
						: overlappingOcrLines.length > 0
							? overlappingOcrLines.map(line => line.text).join('\n')
							: block.text;
				observations.push({
					source: options.engine,
					version,
					bbox: block.bbox,
					bboxMeasured: true,
					text: rawText,
				});

				const textLayerLines = matchOverlappingLines(ocrPage?.textLayerLines, block.bbox);
				if (textLayerLines.length > 0) {
					const layerBox = unionBBoxes(textLayerLines.map(l => l.bbox)) ?? block.bbox;
					observations.push({
						source: 'text-layer',
						version: 'pdf-native-text:format-dependent',
						bbox: layerBox,
						bboxMeasured: true,
						text: textLayerLines.map(l => l.text).join('\n'),
					});
				}
			}

			return {
				blockId: block.id,
				kind,
				bbox: block.bbox,
				bboxMeasured,
				observations,
				extractedText: block.text,
			};
		});

		const printedLabel = cleanPrintedLabel(doc.frontmatter.printedPage);
		return {
			page,
			...(printedLabel ? { printedLabel } : {}),
			blocks: capturedBlocks,
		};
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
});
type RegionOutputState = z.infer<typeof RegionOutputStateSchema>;

const WorkspaceStateSchema = z.strictObject({
	version: z.literal(1),
	manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
	pages: z.record(
		z.string(),
		z.strictObject({
			continuations: ContinuationFlagsSchema,
			regions: z.record(z.string(), RegionOutputStateSchema),
		}),
	),
});
type WorkspaceState = z.infer<typeof WorkspaceStateSchema>;

function workspaceStatePath(bookDir: string): string {
	return resolveWorkspacePath(bookDir, 'coverage', 'workspace-state.json');
}

function readWorkspaceState(
	bookDir: string,
	expectedManifestSha: string,
): WorkspaceState | undefined {
	const path = workspaceStatePath(bookDir);
	if (!existsSync(path)) return undefined;
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
		const parsed = WorkspaceStateSchema.safeParse(raw);
		if (!parsed.success || parsed.data.manifestSha256 !== expectedManifestSha) return undefined;
		return parsed.data;
	} catch {
		return undefined;
	}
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
): Map<number, string> {
	const map = new Map<number, string>();
	for (const page of pages) {
		const mdPath = resolveWorkspacePath(bookDir, 'pages', formatPageFilename(page));
		if (existsSync(mdPath)) {
			map.set(page, computePageContentDigest(bookDir, page));
		}
	}
	return map;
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
				// Reconcile any pending on-disk edits on existing pages BEFORE preserving them
				// so un-reconciled edits are never silently re-stamped as verified/current.
				// Only preserve existing pages if reconciliation succeeded cleanly.
				const preReconcile = reconcileWorkspaceEdits(options.bookDir, parsedExisting.data);
				if (preReconcile.status === 'reconciled' || preReconcile.status === 'unchanged') {
					const verifierChanged = parsedExisting.data.verifierVersion !== targetVerifierVersion;
					priorState = readWorkspaceState(
						options.bookDir,
						manifestFingerprint(parsedExisting.data),
					);
					for (const page of parsedExisting.data.selectedPages) {
						if (incomingPages.has(page)) continue;
						const existingPage = readRawCoveragePage(options.bookDir, page);
						if (existingPage.ok) {
							const cloned = structuredClone(existingPage.data);
							if (verifierChanged) {
								// A verifier change invalidates affected checks, not usable recognition data.
								for (const region of cloned.regions) {
									if (
										region.disposition.state === 'verified' ||
										region.disposition.state === 'preserved'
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

	initializeCoverage(options.bookDir, manifest);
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
			blockMap.set(idx, region);
			stateRegions[regionId] = {
				blockText: block.text,
				assetSha256: computeBlockAssetSha256(options.bookDir, block.text),
				blockIndex: idx,
				headingLevel: normalizedHeadingLevel(block),
			};
		}

		pageRegions.set(page, regions);
		pageFindings.set(page, findings);
		pageBlockRegionMap.set(page, blockMap);
		const printedLabel = cleanPrintedLabel(captured?.printedLabel ?? doc?.frontmatter.printedPage);
		if (printedLabel) pagePrintedLabels.set(page, printedLabel);
		nextState.pages[String(page)] = {
			continuations: extractContinuationFlags(doc),
			regions: stateRegions,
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
				const target = isCaptionHost(prev) ? prev : isCaptionHost(next) ? next : undefined;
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
			if (lastRegion?.kind === 'code' && firstRegion?.kind === 'code') {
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
				// If one side was preserved and the other was newly scanned, invalidate the preserved seam partner.
				if (!incomingPages.has(page) && incomingPages.has(nextPage)) {
					lastRegion.disposition = { state: 'unverified' };
				}
				if (incomingPages.has(page) && !incomingPages.has(nextPage)) {
					firstRegion.disposition = { state: 'unverified' };
				}
			}
		}

		// Split prose paragraph continuation across consecutive pages
		if (currDoc.frontmatter.continuesToNext || nextDoc.frontmatter.continuesFromPrev) {
			const lastIdx = currDoc.blocks.length - 1;
			const lastRegion = currBlockMap.get(lastIdx);
			const firstRegion = nextBlockMap.get(0);
			if (lastRegion?.kind === 'prose' && firstRegion?.kind === 'prose') {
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
			}
		}
	}

	// Write each coverage page atomically with full contributor fingerprints.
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

		const coveragePage: CoveragePage = CoveragePageSchema.parse({
			version: 1,
			manifestSha256: manifestSha,
			page,
			...(printedLabel ? { printedLabel } : {}),
			checkpoint: !incomingPages.has(page) && preserved ? preserved.checkpoint : 'extraction',
			contributors,
			regions,
			outputFindings: findings,
		});
		writeCoveragePage(options.bookDir, manifest, coveragePage);
		writtenPages.push(coveragePage);
	}

	writeWorkspaceState(options.bookDir, nextState);

	return {
		manifest,
		pages: writtenPages,
		capabilities,
		rejectedPlaceholderCount,
	};
}

function normalizeForMatch(text: string): string {
	return text
		.replace(/\r\n/g, '\n')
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

function readRawCoveragePage(
	bookDir: string,
	page: number,
): { ok: true; data: CoveragePage } | { ok: false; reason: 'missing' | 'invalid' } {
	const path = resolveWorkspacePath(
		bookDir,
		'coverage',
		`page-${String(page).padStart(4, '0')}.json`,
	);
	if (!existsSync(path)) return { ok: false, reason: 'missing' };
	try {
		const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
		const parsed = CoveragePageSchema.safeParse(raw);
		if (!parsed.success || parsed.data.page !== page) {
			return { ok: false, reason: 'invalid' };
		}
		return { ok: true, data: parsed.data };
	} catch {
		return { ok: false, reason: 'invalid' };
	}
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
	for (const page of selectedPages) {
		const raw = readRawCoveragePage(bookDir, page);
		if (!raw.ok) {
			return { status: 'damaged', invalidatedRegions: [], insertedOutputs: [], updatedPages: [] };
		}
		if (raw.data.manifestSha256 !== expectedManifestSha) {
			return {
				status: 'manifest-stale',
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
					baseline.replace(/\r\n/g, '\n').trimEnd() === blockText.replace(/\r\n/g, '\n').trimEnd()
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

			nextPageRegionsState[region.id] = {
				blockText,
				assetSha256: currentAssetSha,
				blockIndex: match.blockIndex,
				headingLevel: currentHeadingLevel,
			};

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

	for (const page of updatedPages) {
		const record = updatedPageMap.get(page);
		if (!record) continue;
		record.contributors = record.contributors.map(contrib => ({
			page: contrib.page,
			contentSha256: currentDigests.get(contrib.page) ?? contrib.contentSha256,
		}));
		writeCoveragePage(bookDir, expectedManifest, record);
	}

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
	const currentDigests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const existing = readCoveragePage(bookDir, manifest, input.page, currentDigests);
	if (existing.status !== 'current') {
		throw new Error(
			`Cannot record retry on page ${input.page}: coverage evidence is ${existing.reason}`,
		);
	}

	const pageRecord = structuredClone(existing.data);
	const region = pageRecord.regions.find(r => r.id === input.regionId);
	if (!region) {
		throw new Error(`Region "${input.regionId}" not found on page ${input.page}`);
	}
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
	const currentDigests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const existing = readCoveragePage(bookDir, manifest, input.page, currentDigests);
	if (existing.status !== 'current') {
		throw new Error(
			`Cannot acknowledge modification on page ${input.page}: coverage evidence is ${existing.reason}`,
		);
	}
	const pageRecord = structuredClone(existing.data);
	const region = pageRecord.regions.find(r => r.id === input.regionId);
	if (!region) {
		throw new Error(`Region "${input.regionId}" not found on page ${input.page}`);
	}
	region.disposition = {
		state: 'user-modified',
		acknowledged: true,
		reason: input.reason,
	};
	writeCoveragePage(bookDir, manifest, pageRecord);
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
	  }
	| {
			status: 'stale';
			isLegacy: false;
			unverified: true;
			reason: 'stale';
			manifestStale: boolean;
			stalePages: number[];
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
	const storedDigests = computeWorkspaceContentDigests(bookDir, storedManifest.selectedPages);
	const stalePages: number[] = [];
	const currentPages: CoveragePage[] = [];

	for (const page of storedManifest.selectedPages) {
		const rawPage = readRawCoveragePage(bookDir, page);
		if (!rawPage.ok) {
			return {
				status: 'damaged',
				isLegacy: false,
				unverified: true,
				reason: rawPage.reason,
				details: `Coverage record for page ${page} is ${rawPage.reason}.`,
			};
		}
		const checked = readCoveragePage(bookDir, storedManifest, page, storedDigests);
		if (checked.status === 'current') {
			currentPages.push(checked.data);
		} else if (checked.reason === 'stale') {
			stalePages.push(page);
		} else {
			return {
				status: 'damaged',
				isLegacy: false,
				unverified: true,
				reason: checked.reason === 'missing' ? 'missing' : 'invalid',
				details: `Coverage record for page ${page} is ${checked.reason}.`,
			};
		}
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

	initializeCoverage(bookDir, manifest);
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
				const inverseRelation =
					rel.relation === 'continues-to'
						? 'continues-from'
						: rel.relation === 'has-caption'
							? 'caption-for'
							: undefined;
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
		const coveragePage: CoveragePage = CoveragePageSchema.parse({
			version: 1,
			manifestSha256: manifestSha,
			page,
			...(printedLabel ? { printedLabel } : {}),
			checkpoint: 'extraction',
			contributors,
			regions,
			outputFindings: [],
		});
		writeCoveragePage(bookDir, manifest, coveragePage);
		writtenPages.push(coveragePage);
	}

	writeWorkspaceState(bookDir, state);

	return {
		ok: true,
		manifest,
		pages: writtenPages,
		capabilities,
	};
}
