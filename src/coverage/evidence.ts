import { existsSync, readFileSync } from 'node:fs';
import { createBookMarkdown } from '../markdown/book-markdown.ts';
import {
	loadAllPageDocuments,
	readBookManifest,
	syncManifestStats,
	writePageFile,
} from '../markdown/page-serializer.ts';
import { scoreBlockConfidence } from '../nlp/confidence-scorer.ts';
import { BOOK_COVER_ASSET_PATH, BOOK_COVER_MARKDOWN } from '../nlp/figure-detector.ts';
import { createOcrProvider } from '../ocr/index.ts';
import type { NormalizedBBox, OcrLine, PageDocument, TextBlock } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { SourceImageFallbackHandler } from './image-fallback.ts';
import { bboxIoU } from './inventory.ts';
import { analyzeBookLayout } from './layout-context.ts';
import { LocalOcrRecoveryExecutor } from './local-ocr-recovery.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	persistReconciliationPages,
	reconcileCheckpoint,
	reconciliationPagesFromResult,
	sourceInventoryFromBookLayout,
	transformationInputFromWorkspace,
} from './matcher.ts';
import {
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	type SourceInventoryInput,
} from './model.ts';
import {
	beginWorkspaceStateManifestMigration,
	COVERAGE_VERIFIER_VERSION,
	computeWorkspaceContentDigests,
	getTrustedOcrBounds,
	getTrustedOcrMarginReadings,
	getUnacknowledgedEditLocations,
	getUnchangedLegacySourceImageFallbackLocations,
	inspectWorkspaceCoverage,
	isValidMeasuredBBox,
	migrateWorkspaceStateManifestFingerprint,
	reconcileWorkspaceEdits,
	resumeWorkspaceStateManifestMigration,
	verifyLegacyWorkspaceFromSource,
	type WorkspaceCoverageInspection,
} from './provenance.ts';
import {
	coordinateLocalRecovery,
	type ImageFallbackHandler,
	type LocalStrategyExecutor,
	selectDefaultStrategies,
} from './recovery.ts';
import {
	fingerprint,
	fingerprintPdf,
	initializeCoverage,
	openCoveragePages,
	writeSourceInventory,
} from './store.ts';

const recoveredMarkdown = createBookMarkdown();

export type RefreshWorkspaceEvidenceOptions = {
	sourcePdfOverride?: string;
	dpi?: number;
	verifierVersion?: string;
	recoveryExecutor?: LocalStrategyExecutor;
	fallback?: ImageFallbackHandler | false;
	/** Let publication policy report unresolved page-scoped fallbacks when the source is absent. */
	deferMissingSourceToPublicationPolicy?: boolean;
	/** Reuse a current canonical inventory while still running bounded local recovery. */
	preferPersistedInventory?: boolean;
};

export type RefreshWorkspaceEvidenceResult =
	| {
			ok: true;
			manifest: CoverageManifest;
			inventory: SourceInventoryInput;
			pages: CoveragePage[];
	  }
	| {
			ok: false;
			reason:
				| 'source-unavailable'
				| 'damaged'
				| 'no-scanned-pages'
				| 'source-inspection-failed'
				| 'local-recovery-failed';
			details: string;
	  };

function readExistingManifest(bookDir: string): CoverageManifest {
	const manifestPath = resolveWorkspacePath(bookDir, 'coverage', 'manifest.json');
	const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
	return CoverageManifestSchema.parse(raw);
}

function readCurrentCoveragePages(
	bookDir: string,
	manifest: CoverageManifest,
	digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages),
): CoveragePage[] {
	const pages: CoveragePage[] = [];
	const readPage = openCoveragePages(bookDir, manifest, digests);
	for (const page of manifest.selectedPages) {
		const stored = readPage(page);
		if (stored.status === 'current') pages.push(stored.data);
	}
	return pages;
}

function blockKindForItem(item: CheckpointOutputItem): TextBlock['kind'] {
	switch (item.kind) {
		case 'heading':
			return 'heading';
		case 'code':
			return 'code';
		case 'table':
			return 'table';
		default:
			return 'paragraph';
	}
}

function recoveredSourceImage(
	bookDir: string,
	item: CheckpointOutputItem,
): TextBlock['sourceImage'] {
	const asset = item.asset;
	if (!asset?.present || !asset.src?.trim() || !asset.sourceKind || !asset.fallbackReason) {
		return undefined;
	}
	const assetPath = resolveWorkspacePath(bookDir, 'pages', asset.src);
	if (!existsSync(assetPath)) return undefined;
	const assetSha256 = fingerprint(readFileSync(assetPath));
	if (asset.sha256 && asset.sha256 !== assetSha256) return undefined;
	return {
		kind: asset.sourceKind,
		reason: asset.fallbackReason,
		assetSha256,
		...(asset.fallbackRegionIds?.length ? { regionIds: [...asset.fallbackRegionIds] } : {}),
	};
}

function recoveredBBox(
	item: CheckpointOutputItem,
	existing: TextBlock | undefined,
): NormalizedBBox {
	if (item.bbox && isValidMeasuredBBox(item.bbox)) return item.bbox;
	if (existing && isValidMeasuredBBox(existing.bbox)) return existing.bbox;
	throw new Error(`Recovered output "${item.location}" has no valid measured bounds.`);
}

function recoveredHeadingLevel(
	item: CheckpointOutputItem,
	existing: TextBlock | undefined,
): number {
	const level = item.headingLevel;
	if (level !== undefined && Number.isInteger(level) && level >= 1 && level <= 6) {
		return level;
	}
	return existing?.headingLevel ?? 1;
}

function recoveredConfidence(
	sourceImage: TextBlock['sourceImage'],
	existing: TextBlock | undefined,
	attestedConfidence: TextBlock['confidence'] | undefined,
): TextBlock['confidence'] {
	if (sourceImage) {
		return {
			composite: 1,
			ocr: 1,
			dictionary: 1,
			garble: 1,
			flagged: false,
			reasons: [],
		};
	}
	if (existing) return existing.confidence;
	if (attestedConfidence) return attestedConfidence;
	return {
		composite: 0,
		ocr: 0,
		dictionary: 0,
		garble: 0,
		flagged: true,
		reasons: ['local-ocr-recovery:review-required'],
	};
}

function recoveredImageMarkdown(text: string, assetPath: string): string {
	const trimmed = text.trim();
	const tokens = recoveredMarkdown.parse(trimmed, {});
	const inline = tokens[1];
	const child = inline?.children;
	const image =
		tokens.length === 3 &&
		tokens[0]?.type === 'paragraph_open' &&
		inline?.type === 'inline' &&
		tokens[2]?.type === 'paragraph_close' &&
		child?.length === 1 &&
		child[0]?.type === 'image'
			? child[0]
			: undefined;
	const existingSource = image?.attrGet('src');
	const markdownEscape = String.fromCodePoint(92);
	const alt =
		image?.content ??
		trimmed
			.replaceAll(markdownEscape, markdownEscape.repeat(2))
			.replaceAll(']', `${markdownEscape}]`);
	return typeof existingSource === 'string' && existingSource === assetPath
		? trimmed
		: `![${alt}](${assetPath})`;
}

function recoveredBlock(
	bookDir: string,
	item: CheckpointOutputItem,
	existing: TextBlock | undefined,
	page: number,
	index: number,
	attestedConfidence: TextBlock['confidence'] | undefined,
): TextBlock {
	const itemText = item.text ?? item.lines.join('\n');
	const sourceImage = recoveredSourceImage(bookDir, item);
	const imageMarkdown =
		sourceImage && item.asset?.src ? recoveredImageMarkdown(itemText, item.asset.src) : itemText;
	const text = item.hasLeadingRule ? `---\n\n${imageMarkdown}` : imageMarkdown;
	const bbox = recoveredBBox(item, existing);
	const kind = sourceImage ? 'paragraph' : blockKindForItem(item);
	return {
		id: existing?.id ?? `p${page}-recovery-${index + 1}`,
		kind,
		text,
		bbox,
		...(kind === 'heading' ? { headingLevel: recoveredHeadingLevel(item, existing) } : {}),
		confidence: recoveredConfidence(sourceImage, existing, attestedConfidence),
		...(sourceImage ? { sourceImage } : {}),
		...(existing?.repairedByLlm !== undefined ? { repairedByLlm: existing.repairedByLlm } : {}),
		...(existing?.glmOcrSuggestion !== undefined
			? { glmOcrSuggestion: existing.glmOcrSuggestion }
			: {}),
	};
}

function groupCheckpointItemsByPage(input: CheckpointInput): Map<number, CheckpointOutputItem[]> {
	const itemsByPage = new Map<number, CheckpointOutputItem[]>();
	const locationPattern = /^pages\/page-(\d+)\.md#block-(\d+)$/;
	for (const item of input.items) {
		const locationPage = locationPattern.exec(item.location)?.[1];
		const page = item.page ?? (locationPage ? Number(locationPage) : undefined);
		if (page === undefined) continue;
		const list = itemsByPage.get(page) ?? [];
		list.push(item);
		itemsByPage.set(page, list);
	}
	return itemsByPage;
}

function applyRecoveredPage(
	bookDir: string,
	page: PageDocument,
	items: readonly CheckpointOutputItem[],
	attestedConfidenceByLocation: ReadonlyMap<string, TextBlock['confidence']>,
): boolean {
	if (items.length === 0) return false;
	const pageNumber = page.frontmatter.page;
	const byLocation = new Map(
		page.blocks.map((block, index) => [
			`pages/page-${String(pageNumber).padStart(4, '0')}.md#block-${index + 1}`,
			block,
		]),
	);
	const blocks = [...items]
		.sort((a, b) => a.order - b.order)
		.map((item, index) =>
			recoveredBlock(
				bookDir,
				item,
				byLocation.get(item.location),
				pageNumber,
				index,
				attestedConfidenceByLocation.get(item.location),
			),
		);
	if (JSON.stringify(blocks) === JSON.stringify(page.blocks)) return false;
	const flaggedBlocks = blocks.filter(block => block.confidence.flagged).length;
	const next: PageDocument = {
		...page,
		frontmatter: {
			...page.frontmatter,
			flaggedBlocks,
			confidence:
				blocks.length > 0 ? Math.min(...blocks.map(block => block.confidence.composite)) : 1,
			status: flaggedBlocks > 0 ? 'needs-review' : 'clean',
		},
		blocks,
	};
	writePageFile(bookDir, next);
	return true;
}

export function applyRecoveredCheckpointToWorkspace(
	bookDir: string,
	input: CheckpointInput,
	expectedInput: CheckpointInput,
	selectedPages: readonly number[],
	attestedConfidenceByLocation: ReadonlyMap<string, TextBlock['confidence']> = new Map(),
): number[] {
	const currentInput = transformationInputFromWorkspace(bookDir, selectedPages);
	if (JSON.stringify(currentInput) !== JSON.stringify(expectedInput)) {
		throw new Error(
			'Workspace changed while local recovery was running; refusing to overwrite concurrent edits.',
		);
	}
	const docs = loadAllPageDocuments(bookDir);
	const itemsByPage = groupCheckpointItemsByPage(input);

	const changedPages: number[] = [];
	for (const page of docs) {
		if (
			applyRecoveredPage(
				bookDir,
				page,
				itemsByPage.get(page.frontmatter.page) ?? [],
				attestedConfidenceByLocation,
			)
		) {
			changedPages.push(page.frontmatter.page);
		}
	}
	if (changedPages.length > 0 && existsSync(resolveWorkspacePath(bookDir, 'book.json'))) {
		syncManifestStats(bookDir);
	}
	return changedPages;
}

type RefreshEvidenceFailure = Extract<RefreshWorkspaceEvidenceResult, { ok: false }>;

async function prepareEvidenceRefresh(
	bookDir: string,
	options: RefreshWorkspaceEvidenceOptions,
): Promise<
	| {
			ok: true;
			inspection: WorkspaceCoverageInspection;
			manifest: CoverageManifest;
	  }
	| RefreshEvidenceFailure
> {
	const manifestPath = resolveWorkspacePath(bookDir, 'coverage', 'manifest.json');
	if (existsSync(manifestPath)) {
		try {
			resumeWorkspaceStateManifestMigration(bookDir, readExistingManifest(bookDir));
		} catch {
			// The inspection below reports malformed manifests without changing recovery state.
		}
	}
	const initialInspection = inspectWorkspaceCoverage(bookDir);
	const missingInventoryMigration =
		initialInspection.status === 'damaged' &&
		(initialInspection.details.startsWith('Canonical source inventory is missing;') ||
			initialInspection.details.startsWith('Canonical source inventory is stale;'));
	if (initialInspection.status === 'damaged' && !missingInventoryMigration) {
		return {
			ok: false,
			reason: 'damaged',
			details: `Coverage store is damaged (${initialInspection.details}).`,
		};
	}

	if (initialInspection.status === 'legacy') {
		const initialized = await verifyLegacyWorkspaceFromSource(bookDir, options);
		if (!initialized.ok) {
			return {
				ok: false,
				reason: initialized.reason === 'not-legacy' ? 'damaged' : initialized.reason,
				details: initialized.details,
			};
		}
	}

	const inspection =
		initialInspection.status === 'legacy' ? inspectWorkspaceCoverage(bookDir) : initialInspection;
	const manifest =
		inspection.status === 'current' ? inspection.manifest : readExistingManifest(bookDir);
	return { ok: true, inspection, manifest };
}

async function loadRefreshedInventory(
	sourcePdf: string,
	selectedPages: readonly number[],
	inspection: WorkspaceCoverageInspection,
	manifest: CoverageManifest,
	options: RefreshWorkspaceEvidenceOptions,
): Promise<{ ok: true; inventory: SourceInventoryInput } | RefreshEvidenceFailure> {
	if (
		options.preferPersistedInventory &&
		inspection.status === 'current' &&
		inspection.inventory !== undefined
	) {
		return { ok: true, inventory: inspection.inventory };
	}
	try {
		const layout = await analyzeBookLayout(sourcePdf, {
			pages: [...selectedPages],
			...(options.dpi !== undefined ? { dpi: options.dpi } : {}),
		});
		if (layout.pdfSha256 !== manifest.pdfSha256) {
			return {
				ok: false,
				reason: 'source-inspection-failed',
				details: `Source PDF fingerprint does not match the existing coverage manifest.`,
			};
		}
		return { ok: true, inventory: sourceInventoryFromBookLayout(layout) };
	} catch (error) {
		return {
			ok: false,
			reason: 'source-inspection-failed',
			details: `Could not inspect source PDF: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
}

async function validateRefreshSource(
	sourcePdf: string,
	manifest: CoverageManifest,
	canReusePersistedInventory: boolean,
): Promise<RefreshEvidenceFailure | null> {
	if (!existsSync(sourcePdf) && !canReusePersistedInventory) {
		return {
			ok: false,
			reason: 'source-unavailable',
			details: `Source PDF is not available at ${sourcePdf}.`,
		};
	}
	if (!canReusePersistedInventory || !existsSync(sourcePdf)) return null;
	const sourceFingerprint = await fingerprintPdf(sourcePdf);
	return sourceFingerprint === manifest.pdfSha256
		? null
		: {
				ok: false,
				reason: 'source-inspection-failed',
				details: 'Source PDF fingerprint does not match the existing coverage manifest.',
			};
}

type RecoveryRefreshOptions = {
	bookDir: string;
	manifest: CoverageManifest;
	inventory: SourceInventoryInput;
	transformation: CheckpointInput;
	originalTransformation: CheckpointInput;
	reconciled: ReturnType<typeof reconcileCheckpoint>;
	initialPriorPages: CoveragePage[];
	selectedPages: readonly number[];
	sourcePdf: string;
	bookLanguage: string;
	bookThreshold: number;
	ocrEngine: Parameters<typeof createOcrProvider>[0];
	options: RefreshWorkspaceEvidenceOptions;
	protectedLocations?: ReadonlySet<string>;
	deferInventory?: boolean;
	trustedOcrBounds?: ReturnType<typeof getTrustedOcrBounds>;
	trustedOcrMarginReadings?: ReturnType<typeof getTrustedOcrMarginReadings>;
};

type VerifiedCoverageRegion = Awaited<
	ReturnType<typeof coordinateLocalRecovery>
>['verified']['regions'][number];

type AttestedHeadingConfidenceOptions = {
	inventory: SourceInventoryInput;
	verified: Awaited<ReturnType<typeof coordinateLocalRecovery>>['verified'];
	input: CheckpointInput;
	originalInput: CheckpointInput;
	marginReadings: ReadonlyMap<number, readonly OcrLine[]>;
	threshold: number;
};

function indexCheckpointItemsByLocation(
	items: readonly CheckpointOutputItem[],
): Map<string, CheckpointOutputItem[]> {
	const itemsByLocation = new Map<string, CheckpointOutputItem[]>();
	for (const item of items) {
		const itemsAtLocation = itemsByLocation.get(item.location) ?? [];
		itemsAtLocation.push(item);
		itemsByLocation.set(item.location, itemsAtLocation);
	}
	return itemsByLocation;
}

function indexVerifiedRegionsByLocation(
	regions: readonly VerifiedCoverageRegion[],
): Map<string, VerifiedCoverageRegion[]> {
	const regionsByLocation = new Map<string, VerifiedCoverageRegion[]>();
	for (const region of regions) {
		for (const output of region.outputs) {
			const regionsAtLocation = regionsByLocation.get(output.location) ?? [];
			regionsAtLocation.push(region);
			regionsByLocation.set(output.location, regionsAtLocation);
		}
	}
	return regionsByLocation;
}

function verifiedNativeHeadingText(
	region: VerifiedCoverageRegion,
	inventoryById: ReadonlyMap<string, SourceInventoryInput['regions'][number]>,
): string | undefined {
	if (region.kind !== 'heading' || region.disposition.state !== 'verified') return;
	const source = inventoryById.get(region.id);
	if (source?.page !== region.page || source?.kind !== 'heading') return;
	if (source.lines.length === 0 || source.lines.some(line => line.nativeText === undefined)) return;
	const nativeLines = source.lines.map(line => line.nativeText?.trim() ?? '');
	if (nativeLines.some(line => line.length === 0)) return;
	return nativeLines.join('\n');
}

function recoveredHeadingBBox(
	location: string,
	region: VerifiedCoverageRegion,
	nativeText: string,
	itemsByLocation: ReadonlyMap<string, readonly CheckpointOutputItem[]>,
): NormalizedBBox | undefined {
	const itemsAtLocation = itemsByLocation.get(location);
	if (itemsAtLocation?.length !== 1) return;
	const item = itemsAtLocation[0];
	if (
		item?.kind !== 'heading' ||
		(item.page !== undefined && item.page !== region.page) ||
		item.bboxMeasured !== true ||
		!item.bbox ||
		(item.text ?? item.lines.join('\n')).trim() !== nativeText ||
		!isValidMeasuredBBox(item.bbox)
	)
		return;
	return item.bbox;
}

function uniqueMatchingMarginReading(
	page: number,
	nativeText: string,
	bbox: NormalizedBBox,
	marginReadings: ReadonlyMap<number, readonly OcrLine[]>,
): OcrLine | undefined {
	const matchingReadings = (marginReadings.get(page) ?? []).filter(
		reading => reading.text.trim() === nativeText && bboxIoU(reading.bbox, bbox) >= 0.5,
	);
	return matchingReadings.length === 1 ? matchingReadings[0] : undefined;
}

function attestedRecoveredHeadingConfidences(
	options: AttestedHeadingConfidenceOptions,
): Map<string, TextBlock['confidence']> {
	const confidenceByLocation = new Map<string, TextBlock['confidence']>();
	const originalLocations = new Set(options.originalInput.items.map(item => item.location));
	const itemsByLocation = indexCheckpointItemsByLocation(options.input.items);
	const regionsByLocation = indexVerifiedRegionsByLocation(options.verified.regions);
	const inventoryById = new Map(options.inventory.regions.map(region => [region.id, region]));

	for (const [location, regions] of regionsByLocation) {
		if (originalLocations.has(location) || regions.length !== 1) continue;
		const region = regions[0];
		if (!region) continue;
		const nativeText = verifiedNativeHeadingText(region, inventoryById);
		if (nativeText === undefined) continue;
		const itemBBox = recoveredHeadingBBox(location, region, nativeText, itemsByLocation);
		if (!itemBBox) continue;
		const reading = uniqueMatchingMarginReading(
			region.page,
			nativeText,
			itemBBox,
			options.marginReadings,
		);
		if (!reading) continue;
		confidenceByLocation.set(
			location,
			scoreBlockConfidence(
				{
					id: `p${region.page}-attested-${region.id}`,
					kind: 'heading',
					text: nativeText,
					bbox: itemBBox,
					lines: [reading],
				},
				{ threshold: options.threshold, verifyTechnicalContent: true },
			),
		);
	}
	return confidenceByLocation;
}

function persistBaselineReconciliation(options: RecoveryRefreshOptions): Map<number, string> {
	persistReconciliationPages({
		bookDir: options.bookDir,
		manifest: options.manifest,
		result: options.reconciled,
		...(options.inventory.printedLabels ? { printedLabels: options.inventory.printedLabels } : {}),
		...(options.initialPriorPages.length > 0 ? { priorPages: options.initialPriorPages } : {}),
	});
	if (!options.deferInventory) {
		writeSourceInventory(options.bookDir, options.manifest, options.inventory);
	}
	return computeWorkspaceContentDigests(options.bookDir, options.manifest.selectedPages);
}

function restoreBaselineReconciliation(
	options: RecoveryRefreshOptions,
	pageDigests: ReadonlyMap<number, string>,
): void {
	persistReconciliationPages({
		bookDir: options.bookDir,
		manifest: options.manifest,
		result: options.reconciled,
		pageContentDigests: pageDigests,
		...(options.inventory.printedLabels ? { printedLabels: options.inventory.printedLabels } : {}),
		...(options.initialPriorPages.length > 0 ? { priorPages: options.initialPriorPages } : {}),
	});
}

function recoveryExecutorForRefresh(options: RecoveryRefreshOptions): LocalStrategyExecutor {
	return (
		options.options.recoveryExecutor ??
		new LocalOcrRecoveryExecutor({
			sourcePdf: options.sourcePdf,
			...(options.options.dpi !== undefined ? { dpi: options.options.dpi } : {}),
			language: options.bookLanguage,
		})
	);
}

function imageFallbackForRefresh(
	options: RecoveryRefreshOptions,
): ImageFallbackHandler | undefined {
	const configured = options.options.fallback;
	if (configured === false) return undefined;
	if (configured) return configured;
	if (!existsSync(options.sourcePdf)) return undefined;
	return new SourceImageFallbackHandler({
		bookDir: options.bookDir,
		sourcePdf: options.sourcePdf,
		useRenderSession: true,
		...(options.options.dpi !== undefined ? { dpi: options.options.dpi } : {}),
		provider: createOcrProvider(options.ocrEngine),
	});
}

async function runRecoveryRefresh(
	options: RecoveryRefreshOptions,
): Promise<{ ok: true; pages: CoveragePage[] } | RefreshEvidenceFailure> {
	const pageDigests = persistBaselineReconciliation(options);
	const executor = recoveryExecutorForRefresh(options);
	const fallback = imageFallbackForRefresh(options);
	let recovery: Awaited<ReturnType<typeof coordinateLocalRecovery>>;
	try {
		recovery = await coordinateLocalRecovery({
			checkpoint: 'transformation',
			inventory: options.inventory,
			input: options.transformation,
			executor,
			...(options.protectedLocations ? { userModifiedLocations: options.protectedLocations } : {}),
			...(options.trustedOcrBounds ? { trustedOcrBounds: options.trustedOcrBounds } : {}),
			...(fallback ? { fallback } : {}),
			persistence: {
				bookDir: options.bookDir,
				manifest: options.manifest,
				pageDigests,
			},
			...(options.options.preferPersistedInventory
				? {
						strategyOrderForRegion: (region, findings) =>
							selectDefaultStrategies(region, findings).filter(
								strategy => strategy !== 'native-text',
							),
					}
				: {}),
		});
	} finally {
		if (options.options.fallback === undefined && fallback instanceof SourceImageFallbackHandler) {
			await fallback.close();
		}
	}
	if (recovery.status === 'stopped-systemic') {
		restoreBaselineReconciliation(options, pageDigests);
		return {
			ok: false,
			reason: 'local-recovery-failed',
			details: recovery.systemicError?.message ?? 'Local OCR recovery stopped before completion.',
		};
	}
	const unresolvedWithoutSource = !existsSync(options.sourcePdf)
		? recovery.regionReports.filter(report => report.requiresHumanApproval)
		: [];
	if (
		unresolvedWithoutSource.length > 0 &&
		!options.options.deferMissingSourceToPublicationPolicy
	) {
		const pages = [...new Set(unresolvedWithoutSource.map(report => report.page))].sort(
			(a, b) => a - b,
		);
		const affectedPages = pages.join(', ');
		return {
			ok: false,
			reason: 'source-unavailable',
			details: `Source PDF is unavailable; page${pages.length === 1 ? '' : 's'} ${affectedPages} cannot be rendered for source-image fallback.`,
		};
	}
	const currentDigests = computeWorkspaceContentDigests(
		options.bookDir,
		options.manifest.selectedPages,
	);
	if (
		currentDigests.size !== pageDigests.size ||
		[...pageDigests].some(([page, digest]) => currentDigests.get(page) !== digest)
	) {
		restoreBaselineReconciliation(options, pageDigests);
		return {
			ok: false,
			reason: 'local-recovery-failed',
			details: 'Workspace pages or referenced assets changed during local recovery.',
		};
	}
	const pages = readCurrentCoveragePages(options.bookDir, options.manifest, currentDigests);
	if (JSON.stringify(recovery.updatedInput) !== JSON.stringify(options.originalTransformation)) {
		try {
			const attestedConfidenceByLocation = attestedRecoveredHeadingConfidences({
				inventory: options.inventory,
				verified: recovery.verified,
				input: recovery.updatedInput,
				originalInput: options.originalTransformation,
				marginReadings: options.trustedOcrMarginReadings ?? new Map(),
				threshold: options.bookThreshold,
			});
			applyRecoveredCheckpointToWorkspace(
				options.bookDir,
				recovery.updatedInput,
				options.originalTransformation,
				options.selectedPages,
				attestedConfidenceByLocation,
			);
		} catch (error) {
			restoreBaselineReconciliation(options, pageDigests);
			return {
				ok: false,
				reason: 'local-recovery-failed',
				details: error instanceof Error ? error.message : String(error),
			};
		}
	}
	return { ok: true, pages };
}

function updateVerifierManifest(options: {
	bookDir: string;
	manifest: CoverageManifest;
	targetVersion: string;
	selectedPages: readonly number[];
	priorPages: CoveragePage[];
	reconciled: ReturnType<typeof reconcileCheckpoint>;
	inventory: SourceInventoryInput;
}): CoverageManifest | null {
	const { manifest, targetVersion, selectedPages, priorPages } = options;
	if (manifest.verifierVersion === targetVersion) return manifest;
	if (
		priorPages.length !== manifest.selectedPages.length ||
		selectedPages.length !== manifest.selectedPages.length ||
		selectedPages.some((page, index) => page !== manifest.selectedPages[index])
	)
		return null;
	const updatedManifest = { ...manifest, verifierVersion: targetVersion };
	const updatedPages = reconciliationPagesFromResult({
		bookDir: options.bookDir,
		manifest: updatedManifest,
		result: options.reconciled,
		...(options.inventory.printedLabels ? { printedLabels: options.inventory.printedLabels } : {}),
		priorPages,
	});
	beginWorkspaceStateManifestMigration(options.bookDir, manifest, updatedManifest);
	initializeCoverage(options.bookDir, updatedManifest, updatedPages);
	migrateWorkspaceStateManifestFingerprint(options.bookDir, manifest, updatedManifest);
	return updatedManifest;
}

export async function refreshWorkspaceEvidenceFromSource(
	bookDir: string,
	options: RefreshWorkspaceEvidenceOptions = {},
): Promise<RefreshWorkspaceEvidenceResult> {
	const prepared = await prepareEvidenceRefresh(bookDir, options);
	if (!prepared.ok) return prepared;
	const { inspection } = prepared;
	let { manifest } = prepared;
	const bookManifest = readBookManifest(bookDir);
	const sourcePdf = options.sourcePdfOverride ?? bookManifest.sourcePdf;
	const canReusePersistedInventory = Boolean(
		options.preferPersistedInventory &&
			inspection.status === 'current' &&
			inspection.inventory !== undefined,
	);
	const sourceFailure = await validateRefreshSource(
		sourcePdf,
		manifest,
		canReusePersistedInventory,
	);
	if (sourceFailure) return sourceFailure;
	const pages = loadAllPageDocuments(bookDir);
	const selectedPages = pages.map(page => page.frontmatter.page).sort((a, b) => a - b);
	if (selectedPages.length === 0) {
		return {
			ok: false,
			reason: 'no-scanned-pages',
			details: 'Workspace contains no scanned pages to verify.',
		};
	}

	const loadedInventory = await loadRefreshedInventory(
		sourcePdf,
		selectedPages,
		inspection,
		manifest,
		options,
	);
	if (!loadedInventory.ok) return loadedInventory;
	const { inventory } = loadedInventory;
	const trustedOcrBounds = getTrustedOcrBounds(bookDir, manifest);
	const trustedOcrMarginReadings = getTrustedOcrMarginReadings(bookDir, manifest);
	const unchangedLegacyFallbacks = getUnchangedLegacySourceImageFallbackLocations(
		bookDir,
		manifest,
	);
	const targetVerifierVersion = options.verifierVersion ?? COVERAGE_VERIFIER_VERSION;
	const editReconciliation =
		manifest.verifierVersion !== targetVerifierVersion || inspection.status === 'stale'
			? reconcileWorkspaceEdits(bookDir, manifest)
			: undefined;
	if (editReconciliation && !['reconciled', 'unchanged'].includes(editReconciliation.status)) {
		return {
			ok: false,
			reason: 'damaged',
			details: 'Cannot update verifier evidence while workspace records are damaged.',
		};
	}
	const originalTransformation = transformationInputFromWorkspace(bookDir, selectedPages);
	const firstPageItems = originalTransformation.items.filter(item => item.page === 1);
	const cover = firstPageItems[0];
	const originalCover = cover && trustedOcrBounds.get(cover.location);
	const coverRegions = inventory.regions.filter(region => region.page === 1 && !region.excluded);
	const sourceRenderedCover =
		(manifest.engine === 'macos-vision' || manifest.engine === 'tesseract') &&
		existsSync(sourcePdf) &&
		pages.find(page => page.frontmatter.page === 1)?.blocks.length === 1 &&
		firstPageItems.length === 1 &&
		cover?.text === BOOK_COVER_MARKDOWN &&
		cover.asset?.present === true &&
		cover.asset.fallbackMetadataStale !== true &&
		cover.asset.src === BOOK_COVER_ASSET_PATH &&
		originalCover?.text === BOOK_COVER_MARKDOWN &&
		originalCover.kind === 'figure' &&
		originalCover.bbox.x === 0 &&
		originalCover.bbox.y === 0 &&
		originalCover.bbox.width === 1 &&
		originalCover.bbox.height === 1 &&
		coverRegions.length > 0;
	const transformation: CheckpointInput = sourceRenderedCover
		? {
				...originalTransformation,
				items: originalTransformation.items.map(item =>
					item === cover
						? {
								...item,
								bbox: originalCover.bbox,
								bboxMeasured: true,
								asset: {
									...cover.asset,
									present: true,
									sourceKind: 'figure',
									fallbackReason: 'Original first page rendered as the book cover',
									fallbackRegionIds: coverRegions.map(region => region.id),
								},
							}
						: item,
				),
			}
		: originalTransformation;
	const reconciled = reconcileCheckpoint('transformation', inventory, transformation);
	const initialPriorPages =
		inspection.status === 'current' && !editReconciliation
			? inspection.pages
			: readCurrentCoveragePages(bookDir, manifest);
	const deferInventory =
		manifest.verifierVersion !== targetVerifierVersion ||
		inspection.status === 'damaged' ||
		inspection.status === 'stale';
	const protectedLocations = new Set([
		...(deferInventory
			? transformation.items
					.filter(
						item =>
							!trustedOcrBounds.has(item.location) && !unchangedLegacyFallbacks.has(item.location),
					)
					.map(item => item.location)
			: []),
		...getUnacknowledgedEditLocations(bookDir, manifest),
	]);
	const updatedManifest = updateVerifierManifest({
		bookDir,
		manifest,
		targetVersion: targetVerifierVersion,
		selectedPages,
		priorPages: initialPriorPages,
		reconciled,
		inventory,
	});
	if (!updatedManifest) {
		return {
			ok: false,
			reason: 'damaged',
			details: 'Cannot update verifier evidence without current records for every selected page.',
		};
	}
	manifest = updatedManifest;
	const recovery = await runRecoveryRefresh({
		bookDir,
		manifest,
		inventory,
		transformation,
		originalTransformation,
		reconciled,
		initialPriorPages,
		selectedPages,
		sourcePdf,
		bookLanguage: bookManifest.language,
		bookThreshold: bookManifest.threshold,
		ocrEngine: bookManifest.ocrEngine,
		options,
		protectedLocations,
		deferInventory,
		trustedOcrBounds,
		trustedOcrMarginReadings,
	});
	if (!recovery.ok) return recovery;

	const refreshedTransformation = transformationInputFromWorkspace(bookDir, selectedPages);
	const refreshedReconciliation = reconcileCheckpoint(
		'transformation',
		inventory,
		refreshedTransformation,
	);
	const reconciledPages = persistReconciliationPages({
		bookDir,
		manifest,
		result: refreshedReconciliation,
		...(inventory.printedLabels ? { printedLabels: inventory.printedLabels } : {}),
		priorPages: recovery.pages,
	});
	if (deferInventory) writeSourceInventory(bookDir, manifest, inventory);

	return {
		ok: true,
		manifest,
		inventory,
		pages: reconciledPages,
	};
}
