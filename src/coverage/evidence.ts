import { existsSync, readFileSync } from 'node:fs';
import {
	loadAllPageDocuments,
	readBookManifest,
	syncManifestStats,
	writePageFile,
} from '../markdown/page-serializer.ts';
import { createOcrProvider } from '../ocr/index.ts';
import type { NormalizedBBox, PageDocument, TextBlock } from '../types/domain.ts';
import { resolveWorkspacePath } from '../workspace-path.ts';
import { SourceImageFallbackHandler } from './image-fallback.ts';
import { analyzeBookLayout } from './layout-context.ts';
import { LocalOcrRecoveryExecutor } from './local-ocr-recovery.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	persistReconciliationPages,
	reconcileCheckpoint,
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
	computeWorkspaceContentDigests,
	inspectWorkspaceCoverage,
	isValidMeasuredBBox,
	verifyLegacyWorkspaceFromSource,
	type WorkspaceCoverageInspection,
} from './provenance.ts';
import {
	coordinateLocalRecovery,
	type ImageFallbackHandler,
	type LocalStrategyExecutor,
	selectDefaultStrategies,
} from './recovery.ts';
import { fingerprintPdf, readCoveragePage, writeSourceInventory } from './store.ts';

export type RefreshWorkspaceEvidenceOptions = {
	sourcePdfOverride?: string;
	dpi?: number;
	verifierVersion?: string;
	recoveryExecutor?: LocalStrategyExecutor;
	fallback?: ImageFallbackHandler | false;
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

function readCurrentCoveragePages(bookDir: string, manifest: CoverageManifest): CoveragePage[] {
	const digests = computeWorkspaceContentDigests(bookDir, manifest.selectedPages);
	const pages: CoveragePage[] = [];
	for (const page of manifest.selectedPages) {
		const stored = readCoveragePage(bookDir, manifest, page, digests);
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

function recoveredBlock(
	item: CheckpointOutputItem,
	existing: TextBlock | undefined,
	page: number,
	index: number,
): TextBlock {
	const itemText = item.text ?? item.lines.join('\n');
	const sourceImage =
		item.asset?.present && item.asset.sourceKind && item.asset.fallbackReason
			? {
					kind: item.asset.sourceKind,
					reason: item.asset.fallbackReason,
					...(item.asset.fallbackRegionIds?.length
						? { regionIds: [...item.asset.fallbackRegionIds] }
						: {}),
				}
			: undefined;
	const imageMarkdown =
		sourceImage && item.asset?.src ? `![${itemText}](${item.asset.src})` : itemText;
	const text = item.hasLeadingRule ? `---\n\n${imageMarkdown}` : imageMarkdown;
	let bbox: NormalizedBBox | undefined;
	if (item.bbox && isValidMeasuredBBox(item.bbox)) {
		bbox = item.bbox;
	} else if (existing && isValidMeasuredBBox(existing.bbox)) {
		bbox = existing.bbox;
	}
	if (!bbox) {
		throw new Error(`Recovered output "${item.location}" has no valid measured bounds.`);
	}
	const kind = blockKindForItem(item);
	const sourceImageConfidence =
		sourceImage !== undefined
			? {
					composite: 1,
					ocr: 1,
					dictionary: 1,
					garble: 1,
					flagged: false,
					reasons: [],
				}
			: undefined;
	return {
		id: existing?.id ?? `p${page}-recovery-${index + 1}`,
		kind,
		text,
		bbox,
		...(kind === 'heading'
			? {
					headingLevel:
						item.headingLevel !== undefined &&
						Number.isInteger(item.headingLevel) &&
						item.headingLevel >= 1 &&
						item.headingLevel <= 6
							? item.headingLevel
							: (existing?.headingLevel ?? 1),
				}
			: {}),
		confidence: sourceImageConfidence ??
			existing?.confidence ?? {
				composite: 0,
				ocr: 0,
				dictionary: 0,
				garble: 0,
				flagged: true,
				reasons: ['local-ocr-recovery:review-required'],
			},
		...(sourceImage ? { sourceImage } : {}),
		...(existing?.repairedByLlm !== undefined ? { repairedByLlm: existing.repairedByLlm } : {}),
		...(existing?.glmOcrSuggestion !== undefined
			? { glmOcrSuggestion: existing.glmOcrSuggestion }
			: {}),
	};
}

export function applyRecoveredCheckpointToWorkspace(
	bookDir: string,
	input: CheckpointInput,
	expectedInput: CheckpointInput,
	selectedPages: readonly number[],
): number[] {
	const currentInput = transformationInputFromWorkspace(bookDir, selectedPages);
	if (JSON.stringify(currentInput) !== JSON.stringify(expectedInput)) {
		throw new Error(
			'Workspace changed while local recovery was running; refusing to overwrite concurrent edits.',
		);
	}
	const docs = loadAllPageDocuments(bookDir);
	const locationPattern = /^pages\/page-(\d+)\.md#block-(\d+)$/;
	const itemsByPage = new Map<number, CheckpointOutputItem[]>();
	for (const item of input.items) {
		const locationPage = locationPattern.exec(item.location);
		const page = item.page ?? (locationPage?.[1] ? Number(locationPage[1]) : undefined);
		if (page === undefined) continue;
		const list = itemsByPage.get(page) ?? [];
		list.push(item);
		itemsByPage.set(page, list);
	}

	const changedPages: number[] = [];
	for (const page of docs) {
		const items = (itemsByPage.get(page.frontmatter.page) ?? []).sort((a, b) => a.order - b.order);
		if (items.length === 0) continue;
		const byLocation = new Map(
			page.blocks.map((block, index) => [
				`pages/page-${String(page.frontmatter.page).padStart(4, '0')}.md#block-${index + 1}`,
				block,
			]),
		);
		const blocks = items.map((item, index) =>
			recoveredBlock(item, byLocation.get(item.location), page.frontmatter.page, index),
		);
		if (JSON.stringify(blocks) === JSON.stringify(page.blocks)) continue;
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
		changedPages.push(page.frontmatter.page);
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
	const initialInspection = inspectWorkspaceCoverage(bookDir);
	const missingInventoryMigration =
		initialInspection.status === 'damaged' &&
		initialInspection.reason === 'missing' &&
		initialInspection.details.startsWith('Canonical source inventory is ');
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

	const inspection = inspectWorkspaceCoverage(bookDir);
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
	reconciled: ReturnType<typeof reconcileCheckpoint>;
	initialPriorPages: CoveragePage[];
	selectedPages: readonly number[];
	sourcePdf: string;
	bookLanguage: string;
	ocrEngine: Parameters<typeof createOcrProvider>[0];
	options: RefreshWorkspaceEvidenceOptions;
};

function persistBaselineReconciliation(options: RecoveryRefreshOptions): Map<number, string> {
	persistReconciliationPages({
		bookDir: options.bookDir,
		manifest: options.manifest,
		result: options.reconciled,
		...(options.inventory.printedLabels ? { printedLabels: options.inventory.printedLabels } : {}),
		...(options.initialPriorPages.length > 0 ? { priorPages: options.initialPriorPages } : {}),
	});
	writeSourceInventory(options.bookDir, options.manifest, options.inventory);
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

async function runRecoveryRefresh(
	options: RecoveryRefreshOptions,
): Promise<{ ok: true; pages: CoveragePage[] } | RefreshEvidenceFailure> {
	const pageDigests = persistBaselineReconciliation(options);
	const executor =
		options.options.recoveryExecutor ??
		new LocalOcrRecoveryExecutor({
			sourcePdf: options.sourcePdf,
			...(options.options.dpi !== undefined ? { dpi: options.options.dpi } : {}),
			language: options.bookLanguage,
		});
	const fallback =
		options.options.fallback === false
			? undefined
			: (options.options.fallback ??
				(existsSync(options.sourcePdf)
					? new SourceImageFallbackHandler({
							bookDir: options.bookDir,
							sourcePdf: options.sourcePdf,
							...(options.options.dpi !== undefined ? { dpi: options.options.dpi } : {}),
							provider: createOcrProvider(options.ocrEngine),
						})
					: undefined));
	const recovery = await coordinateLocalRecovery({
		checkpoint: 'transformation',
		inventory: options.inventory,
		input: options.transformation,
		executor,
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
	if (unresolvedWithoutSource.length > 0) {
		const affectedPages = [...new Set(unresolvedWithoutSource.map(report => report.page))].join(
			', ',
		);
		return {
			ok: false,
			reason: 'source-unavailable',
			details: `Source PDF is unavailable; page${unresolvedWithoutSource.length === 1 ? '' : 's'} ${affectedPages} cannot be rendered for source-image fallback.`,
		};
	}
	const pages = readCurrentCoveragePages(options.bookDir, options.manifest);
	if (JSON.stringify(recovery.updatedInput) !== JSON.stringify(options.transformation)) {
		try {
			applyRecoveredCheckpointToWorkspace(
				options.bookDir,
				recovery.updatedInput,
				options.transformation,
				options.selectedPages,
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

export async function refreshWorkspaceEvidenceFromSource(
	bookDir: string,
	options: RefreshWorkspaceEvidenceOptions = {},
): Promise<RefreshWorkspaceEvidenceResult> {
	const prepared = await prepareEvidenceRefresh(bookDir, options);
	if (!prepared.ok) return prepared;
	const { inspection, manifest } = prepared;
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
	const transformation = transformationInputFromWorkspace(bookDir, selectedPages);
	const reconciled = reconcileCheckpoint('transformation', inventory, transformation);
	const initialPriorPages =
		inspection.status === 'current'
			? inspection.pages
			: readCurrentCoveragePages(bookDir, manifest);
	const recovery = await runRecoveryRefresh({
		bookDir,
		manifest,
		inventory,
		transformation,
		reconciled,
		initialPriorPages,
		selectedPages,
		sourcePdf,
		bookLanguage: bookManifest.language,
		ocrEngine: bookManifest.ocrEngine,
		options,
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

	return {
		ok: true,
		manifest,
		inventory,
		pages: reconciledPages,
	};
}
