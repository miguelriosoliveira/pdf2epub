import type { NormalizedBBox } from '../types/domain.ts';
import {
	type CheckpointInput,
	type CheckpointOutputItem,
	type CoverageCheckpoint,
	type OutputObservationInput,
	type ReconciledRegion,
	type ReconciliationFinding,
	reconcileCheckpoint,
	type SourceInventoryInput,
	type SourceRegionInput,
} from './matcher.ts';
import type { CoverageManifest, CoveragePage, CoverageRegion } from './model.ts';
import { isValidMeasuredBBox } from './provenance.ts';
import { fingerprint, manifestFingerprint, readCoveragePage, writeCoveragePage } from './store.ts';
import { type VerifiedCheckpointResult, verifyReconciledByKind } from './verifiers.ts';

export const MAX_LOCAL_STRATEGIES_PER_REGION = 3;

export const LOCAL_RECOVERY_STRATEGIES = [
	'native-text',
	'higher-resolution',
	'contrast-deskew',
	'separate-overlaps',
	'wider-context',
	'secondary-reading',
	'geometric-reconstruction',
] as const;

export type LocalRecoveryStrategy = (typeof LOCAL_RECOVERY_STRATEGIES)[number];

export type SystemicErrorCode =
	'MISSING_INPUT' | 'EXHAUSTED_STORAGE' | 'PERMISSION_DENIED' | 'IO_ERROR';

export class SystemicRecoveryError extends Error {
	readonly code: SystemicErrorCode;
	readonly originalCode?: string;

	constructor(code: SystemicErrorCode, message: string, originalCode?: string) {
		super(message);
		this.name = 'SystemicRecoveryError';
		this.code = code;
		if (originalCode !== undefined) {
			this.originalCode = originalCode;
		}
	}
}

export type SystemicErrorReport = {
	code: SystemicErrorCode;
	message: string;
	page: number;
	regionId: string | null;
	checkpoint: CoverageCheckpoint;
	originalCode?: string;
};

export type LocalRecoveryRequest = {
	region: SourceRegionInput;
	checkpoint: CoverageCheckpoint;
	strategy: LocalRecoveryStrategy;
	/** Target bounds: starts at `region.bbox` (smallest affected area), widened only for context. */
	area: NormalizedBBox;
	/** Specific failure reason that triggered this recovery attempt. */
	cause: string;
	/** Prior observations collected for this region so strategies can avoid duplicating work. */
	priorObservations: OutputObservationInput[];
	/** Existing output items currently linked to this region (read-only snapshot). */
	currentOutputItems: CheckpointOutputItem[];
};

export type LocalRecoveryResult = {
	/** Verbatim observations produced by this local strategy. */
	observations: OutputObservationInput[];
	/**
	 * Replacement output item(s) scoped strictly to the target region.
	 * Unrelated items and user-edited neighbors are preserved untouched by the coordinator.
	 */
	replacementItems?: CheckpointOutputItem[];
	/** Optional diagnostic note recorded in logs (never semantic guesswork). */
	note?: string;
};

export interface LocalStrategyExecutor {
	runStrategy(request: LocalRecoveryRequest): Promise<LocalRecoveryResult>;
}

export type FallbackHandoffRequest = {
	regionId: string;
	page: number;
	kind: CoverageRegion['kind'];
	checkpoint: CoverageCheckpoint;
	/** Exact source bounds of the unresolved region. */
	bbox: NormalizedBBox;
	/** Slightly widened context bounds (clamped to `[0, 1]`) for visual framing. */
	contextBBox: NormalizedBBox;
	cause: string;
	attemptedStrategies: LocalRecoveryStrategy[];
	observations: OutputObservationInput[];
	relationships: SourceRegionInput['relationships'];
};

export type FallbackReplacement = {
	asset: {
		src: string;
		present: boolean;
		bytes?: Uint8Array;
		width?: number;
		height?: number;
		svgContent?: string;
	};
	bbox: NormalizedBBox;
	alt?: string;
	location?: string;
};

export interface ImageFallbackHandler {
	requestFallback(request: FallbackHandoffRequest): Promise<FallbackReplacement | null>;
}

export type RecoveryAttemptOutcome =
	'verified' | 'no-new-evidence' | 'verification-failed' | 'neighbor-conflict' | 'strategy-error';

export type RecoveryAttemptRecord = {
	page: number;
	regionId: string;
	area: NormalizedBBox;
	checkpoint: CoverageCheckpoint;
	cause: string;
	strategy: LocalRecoveryStrategy;
	observations: OutputObservationInput[];
	outcome: RecoveryAttemptOutcome;
	nextAction: string;
};

export type FallbackOutcome =
	| { status: 'not-needed' }
	| { status: 'unavailable'; reason: string }
	| { status: 'declined'; reason: string }
	| { status: 'accepted-preserved'; location: string; bbox: NormalizedBBox; evidence: string }
	| { status: 'rejected-invalid'; reason: string };

export type RegionRecoveryReport = {
	regionId: string;
	page: number;
	kind: CoverageRegion['kind'];
	checkpoint: CoverageCheckpoint;
	initialState: CoverageRegion['disposition']['state'];
	finalState: CoverageRegion['disposition']['state'];
	cause: string;
	attemptCount: number;
	totalRecordedAttempts: number;
	attempts: RecoveryAttemptRecord[];
	fallback: FallbackOutcome;
	requiresHumanApproval: boolean;
};

export type RecoveryPersistenceConfig = {
	bookDir: string;
	manifest: CoverageManifest;
	/** Current page content digests (matching `CoveragePage.contributors`). */
	pageDigests: ReadonlyMap<number, string>;
};

export type RecoveryCoordinatorOptions = {
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	input: CheckpointInput;
	executor: LocalStrategyExecutor;
	fallback?: ImageFallbackHandler;
	/**
	 * Output item locations and/or source region IDs edited by a human user.
	 * The coordinator NEVER overwrites or disturbs these items/regions during automated recovery.
	 */
	userModifiedRegionIds?: ReadonlySet<string>;
	userModifiedLocations?: ReadonlySet<string>;
	/** Optional prior persisted attempts per region (merged with persisted coverage pages if configured). */
	priorAttemptsByRegion?: ReadonlyMap<string, CoverageRegion['recovery']>;
	/** Optional coverage store persistence to read prior attempt counts and persist updated history. */
	persistence?: RecoveryPersistenceConfig;
	/** Optional explicit strategy override ordering per region ID (still validated as local & capped at 3). */
	strategyOrderForRegion?: (
		region: SourceRegionInput,
		findings: readonly ReconciliationFinding[],
	) => readonly LocalRecoveryStrategy[];
};

export type RecoveryCoordinationResult = {
	status: 'completed' | 'stopped-systemic';
	checkpoint: CoverageCheckpoint;
	/** Updated checkpoint input containing ONLY verified localized replacements & preserved fallback crops. */
	updatedInput: CheckpointInput;
	/** Final verified checkpoint reconciliation after all accepted recoveries. */
	verified: VerifiedCheckpointResult;
	/** Per-region recovery history, attempt counts, and outcomes. */
	regionReports: RegionRecoveryReport[];
	/** Pages processed (continuing independent pages past localized failures). */
	processedPages: number[];
	/** Pages skipped only if stopped early due to a systemic error. */
	skippedPages: number[];
	/** Present when `status === 'stopped-systemic'`. */
	systemicError?: SystemicErrorReport;
};

type PreservedFallbackMeta = {
	location: string;
	bbox: NormalizedBBox;
	evidence: string;
	originalKind: CoverageRegion['kind'];
	hasSvg: boolean;
};

// ─── Helpers: Bounds, Fingerprinting, Error Classification ───────────────────

const LOCAL_STRATEGY_SET: ReadonlySet<string> = new Set(LOCAL_RECOVERY_STRATEGIES);

function clamp01(n: number): number {
	return Math.max(0, Math.min(1, n));
}

/**
 * Widen a normalized bounding box by `padX` / `padY` for context while staying inside `[0, 1]`.
 */
export function widenBoundsForContext(
	bbox: NormalizedBBox,
	padX = 0.03,
	padY = 0.025,
): NormalizedBBox {
	const x1 = clamp01(bbox.x - padX);
	const y1 = clamp01(bbox.y - padY);
	const x2 = clamp01(bbox.x + bbox.width + padX);
	const y2 = clamp01(bbox.y + bbox.height + padY);
	return {
		x: x1,
		y: y1,
		width: Math.max(0.0001, x2 - x1),
		height: Math.max(0.0001, y2 - y1),
	};
}

function bboxArea(b: NormalizedBBox): number {
	return Math.max(0, b.width) * Math.max(0, b.height);
}

function bboxOverlapArea(a: NormalizedBBox, b: NormalizedBBox): number {
	const x1 = Math.max(a.x, b.x);
	const y1 = Math.max(a.y, b.y);
	const x2 = Math.min(a.x + a.width, b.x + b.width);
	const y2 = Math.min(a.y + a.height, b.y + b.height);
	if (x2 <= x1 || y2 <= y1) return 0;
	return (x2 - x1) * (y2 - y1);
}

function bboxContainment(inner: NormalizedBBox, outer: NormalizedBBox): number {
	const area = bboxArea(inner);
	if (area <= 0) return 0;
	return bboxOverlapArea(inner, outer) / area;
}

/**
 * Content-only digest of a protected output item (excludes mutable global `order` so inserting
 * a recovered missing region earlier in the document never falsely invalidates protected items).
 */
function itemContentDigest(item: CheckpointOutputItem): string {
	return fingerprint(
		JSON.stringify({
			location: item.location,
			page: item.page ?? null,
			kind: item.kind,
			text: item.text ?? item.lines.join('\n'),
			lines: item.lines,
			bbox: item.bbox ?? null,
			marks: item.marks ?? null,
			tableSpans: item.tableSpans ?? null,
			headingLevel: item.headingLevel ?? null,
			sectionHref: item.sectionHref ?? null,
			figureLabels: item.figureLabels ?? null,
			hasLeadingRule: item.hasLeadingRule ?? null,
			continuesFromPrev: item.continuesFromPrev ?? null,
			continuesToNext: item.continuesToNext ?? null,
			codeContinuesFromPrev: item.codeContinuesFromPrev ?? null,
			codeContinuesToNext: item.codeContinuesToNext ?? null,
			asset: item.asset
				? {
						src: item.asset.src,
						present: item.asset.present,
						svgContent: item.asset.svgContent ?? null,
					}
				: null,
		}),
	);
}

/**
 * Verbatim observation fingerprint (preserves whitespace/indentation/blank lines so code & layout
 * improvements are recognized as genuinely new evidence).
 */
function observationEvidenceKey(obs: OutputObservationInput): string {
	return fingerprint(
		JSON.stringify({
			bbox: {
				x: Number(obs.bbox.x.toFixed(4)),
				y: Number(obs.bbox.y.toFixed(4)),
				width: Number(obs.bbox.width.toFixed(4)),
				height: Number(obs.bbox.height.toFixed(4)),
			},
			text: obs.text,
		}),
	);
}

function itemEvidenceKey(item: CheckpointOutputItem): string {
	return fingerprint(
		JSON.stringify({
			kind: item.kind,
			text: item.text ?? item.lines.join('\n'),
			lines: item.lines,
			bbox: item.bbox
				? {
						x: Number(item.bbox.x.toFixed(4)),
						y: Number(item.bbox.y.toFixed(4)),
						width: Number(item.bbox.width.toFixed(4)),
						height: Number(item.bbox.height.toFixed(4)),
					}
				: null,
			marks: (item.marks ?? []).map(m => m.kind).sort(),
			tableSpans: item.tableSpans ?? null,
			headingLevel: item.headingLevel ?? null,
			sectionHref: item.sectionHref ?? null,
			figureLabels: item.figureLabels ?? null,
			hasLeadingRule: item.hasLeadingRule ?? null,
			continuesFromPrev: item.continuesFromPrev ?? null,
			continuesToNext: item.continuesToNext ?? null,
			codeContinuesFromPrev: item.codeContinuesFromPrev ?? null,
			codeContinuesToNext: item.codeContinuesToNext ?? null,
			assetSrc: item.asset?.src ?? null,
			svgContent: item.asset?.svgContent ?? null,
			assetPresent: item.asset?.present ?? null,
		}),
	);
}

/**
 * Classify whether an exception represents a systemic environment failure (missing source input,
 * exhausted disk/quota, permission error) that must stop processing immediately rather than
 * continuing to other pages.
 */
export function classifySystemicError(error: unknown): {
	code: SystemicErrorCode;
	message: string;
	originalCode?: string;
} | null {
	if (error instanceof SystemicRecoveryError) {
		return {
			code: error.code,
			message: error.message,
			...(error.originalCode ? { originalCode: error.originalCode } : {}),
		};
	}
	if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
		const rawCode = error.code;
		if (rawCode === 'ENOSPC' || rawCode === 'EDQUOT' || rawCode === 'EROFS') {
			return { code: 'EXHAUSTED_STORAGE', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'ENOENT' || rawCode === 'ENOTDIR' || rawCode === 'EISDIR') {
			return { code: 'MISSING_INPUT', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'EACCES' || rawCode === 'EPERM') {
			return { code: 'PERMISSION_DENIED', message: error.message, originalCode: rawCode };
		}
		if (rawCode === 'EIO') {
			return { code: 'IO_ERROR', message: error.message, originalCode: rawCode };
		}
	}
	return null;
}

/**
 * Select up to 3 distinct local strategies ordered from smallest/cheapest local evidence to
 * wider-context / alternate local recognition, tailored to region kind and failure category.
 * Always starts with the smallest affected area (`region.bbox`); widens only on `wider-context`.
 */
export function selectDefaultStrategies(
	region: SourceRegionInput,
	findings: readonly ReconciliationFinding[],
): LocalRecoveryStrategy[] {
	const hasNativeText = region.lines.some(l => (l.nativeText ?? '').trim().length > 0);
	const categories = new Set(findings.map(f => f.category));

	if (categories.has('clipped')) {
		return ['higher-resolution', 'wider-context', 'separate-overlaps'];
	}
	if (categories.has('order') || categories.has('continuity')) {
		return ['separate-overlaps', 'wider-context', 'secondary-reading'];
	}
	if (categories.has('mark')) {
		if (region.kind === 'table' || region.kind === 'code') {
			return ['geometric-reconstruction', 'higher-resolution', 'contrast-deskew'];
		}
		return ['higher-resolution', 'contrast-deskew', 'secondary-reading'];
	}
	if (region.kind === 'table' || region.kind === 'equation' || region.kind === 'code') {
		return hasNativeText
			? ['geometric-reconstruction', 'native-text', 'higher-resolution']
			: ['geometric-reconstruction', 'higher-resolution', 'secondary-reading'];
	}
	if (region.kind === 'figure') {
		return ['higher-resolution', 'wider-context', 'contrast-deskew'];
	}
	if (hasNativeText) {
		return ['native-text', 'higher-resolution', 'secondary-reading'];
	}
	return ['higher-resolution', 'contrast-deskew', 'secondary-reading'];
}

function areaForStrategy(bbox: NormalizedBBox, strategy: LocalRecoveryStrategy): NormalizedBBox {
	// Always start at the smallest affected area (`bbox`); widen ONLY for `wider-context`.
	return strategy === 'wider-context' ? widenBoundsForContext(bbox) : { ...bbox };
}

function cloneCheckpointInput(input: CheckpointInput): CheckpointInput {
	return {
		items: input.items.map(it => ({
			...it,
			lines: [...it.lines],
			...(it.bbox ? { bbox: { ...it.bbox } } : {}),
			...(it.marks
				? { marks: it.marks.map(m => ({ ...m, ...(m.bbox ? { bbox: { ...m.bbox } } : {}) })) }
				: {}),
			...(it.tableSpans ? { tableSpans: it.tableSpans.map(s => ({ ...s })) } : {}),
			...(it.figureLabels ? { figureLabels: [...it.figureLabels] } : {}),
			...(it.asset ? { asset: { ...it.asset } } : {}),
		})),
		...(input.exclusions ? { exclusions: input.exclusions.map(e => ({ ...e })) } : {}),
		...(input.navigationTargets
			? { navigationTargets: input.navigationTargets.map(t => ({ ...t })) }
			: {}),
	};
}

/**
 * Run reconciliation + kind verification while keeping accepted non-figure fallback image crops
 * matchable as `figure` during matching so their reading order, links, and surrounding relations
 * continue to be verified cleanly on every subsequent region and page!
 */
function runVerification(
	checkpoint: CoverageCheckpoint,
	inventory: SourceInventoryInput,
	input: CheckpointInput,
	preservedFallbacks: ReadonlyMap<string, PreservedFallbackMeta>,
): VerifiedCheckpointResult {
	let effectiveInventory = inventory;
	if (preservedFallbacks.size > 0) {
		effectiveInventory = {
			...inventory,
			regions: inventory.regions.map(r => {
				const fb = preservedFallbacks.get(r.id);
				if (!fb) return r;
				// Clear `uncertainClassification` on verified preserved crops so uncertain regions can resolve cleanly.
				const { uncertainClassification: _uncertain, ...withoutUncertain } = r;
				if (r.kind === 'figure') {
					if (fb.hasSvg) {
						// Keep labels & arrow/connector marks active for SVG fallbacks so SVG checks still run!
						return withoutUncertain;
					}
					// Raster crop fallback: preserve bounds, asset presence & caption links without requiring vector marks.
					const { marks: _droppedMarks, ...restFig } = withoutUncertain;
					return { ...restFig, lines: [] };
				}
				// Non-figure region preserved as verified fallback crop: match geometrically as figure
				// while retaining its exact id, page, order, bbox, and relationships for full link checking!
				const { marks: _droppedMarks, ...rest } = withoutUncertain;
				return {
					...rest,
					kind: 'figure',
					lines: [],
				};
			}),
		};
	}

	const base = reconcileCheckpoint(checkpoint, effectiveInventory, input);
	const verified = verifyReconciledByKind({
		checkpoint,
		inventory: effectiveInventory,
		input,
		reconciled: base,
	});

	if (preservedFallbacks.size === 0) return verified;

	// Restore true source `kind` and `preserved` disposition ONLY for preserved fallback regions
	// that passed reconciliation & relationship/figure checks with zero findings!
	const findingRegionIds = new Set(
		verified.findings.map(f => f.regionId).filter((id): id is string => id !== null),
	);
	const restoredRegions = verified.regions.map(r => {
		const fb = preservedFallbacks.get(r.id);
		if (!fb) return r;
		const hasFault = findingRegionIds.has(r.id) || r.outputs.length === 0;
		return {
			...r,
			kind: fb.originalKind,
			disposition: hasFault
				? r.disposition
				: ({ state: 'preserved', evidence: fb.evidence } as const),
		};
	});

	return {
		...verified,
		regions: restoredRegions,
	};
}

function collectAffectedRelationIds(
	inventory: SourceInventoryInput,
	regionId: string,
): Set<string> {
	const ids = new Set<string>([regionId]);
	for (const r of inventory.regions) {
		if (r.id === regionId) {
			for (const rel of r.relationships) ids.add(rel.targetRegionId);
		} else if (r.relationships.some(rel => rel.targetRegionId === regionId)) {
			ids.add(r.id);
		}
	}
	return ids;
}

/**
 * Splice replacement item(s) strictly for `targetRegion` into a cloned `CheckpointInput` while:
 * - refusing to overwrite any protected/user-edited or shared location,
 * - preserving exact relative order and content of all unrelated items, and
 * - placing newly recovered missing regions at the exact `(page, regionOrder)` slot derived
 *   from matched regions (never confusing per-page `region.order` with global `item.order`).
 */
function spliceLocalizedReplacement(options: {
	currentInput: CheckpointInput;
	currentVerified: VerifiedCheckpointResult;
	targetRegion: SourceRegionInput;
	currentRec: ReconciledRegion;
	replacementItems: readonly CheckpointOutputItem[];
	protectedLocations: ReadonlySet<string>;
	protectedItemDigests: ReadonlyMap<string, string>;
}):
	| { ok: true; candidate: CheckpointInput }
	| { ok: false; outcome: 'verification-failed' | 'neighbor-conflict'; reason: string } {
	const {
		currentInput,
		currentVerified,
		targetRegion,
		currentRec,
		replacementItems,
		protectedLocations,
		protectedItemDigests,
	} = options;

	if (replacementItems.length === 0) {
		return {
			ok: false,
			outcome: 'verification-failed',
			reason: 'Strategy produced no replacement output items',
		};
	}

	const ownedLocations = new Set(currentRec.outputs.map(o => o.location));

	// Track locations used by any OTHER region so shared/joined output blocks are never deleted!
	const locationsUsedByOthers = new Set<string>();
	for (const other of currentVerified.regions) {
		if (other.id === targetRegion.id) continue;
		for (const o of other.outputs) locationsUsedByOthers.add(o.location);
	}

	for (const loc of ownedLocations) {
		if (protectedLocations.has(loc)) {
			return {
				ok: false,
				outcome: 'neighbor-conflict',
				reason: `Target region shares protected user-edited location "${loc}"`,
			};
		}
		if (locationsUsedByOthers.has(loc)) {
			return {
				ok: false,
				outcome: 'neighbor-conflict',
				reason: `Target region shares output location "${loc}" with another region`,
			};
		}
	}

	for (const rep of replacementItems) {
		if (protectedLocations.has(rep.location)) {
			return {
				ok: false,
				outcome: 'neighbor-conflict',
				reason: `Replacement attempted to overwrite protected user-edited location "${rep.location}"`,
			};
		}
		if (
			!ownedLocations.has(rep.location) &&
			currentInput.items.some(existing => existing.location === rep.location)
		) {
			return {
				ok: false,
				outcome: 'neighbor-conflict',
				reason: `Replacement attempted to overwrite unrelated existing location "${rep.location}"`,
			};
		}
	}

	const candidate = cloneCheckpointInput(currentInput);
	// Sort by existing `order` first so unsorted inputs never get inverted on reindex!
	candidate.items.sort((a, b) => a.order - b.order);

	const keptOrderBefore = candidate.items
		.filter(it => !ownedLocations.has(it.location))
		.map(it => it.location);

	if (ownedLocations.size > 0) {
		let insertIdx = candidate.items.findIndex(it => ownedLocations.has(it.location));
		if (insertIdx === -1) insertIdx = candidate.items.length;
		const kept = candidate.items.filter(it => !ownedLocations.has(it.location));
		const before = kept.slice(0, Math.min(insertIdx, kept.length));
		const after = kept.slice(Math.min(insertIdx, kept.length));
		candidate.items = [...before, ...replacementItems.map(it => ({ ...it })), ...after];
	} else {
		// Derive each existing item's true `(page, regionOrder)` from matched regions so multi-page
		// and pageless transformation items insert at the exact right reading-order slot!
		const locationSourcePos = new Map<string, { page: number; regionOrder: number }>();
		for (const r of currentVerified.regions) {
			for (const o of r.outputs) {
				if (!locationSourcePos.has(o.location)) {
					locationSourcePos.set(o.location, { page: r.page, regionOrder: r.order });
				}
			}
		}

		let insertIdx = candidate.items.length;
		for (let i = 0; i < candidate.items.length; i++) {
			const it = candidate.items[i];
			if (!it) continue;
			const mapped = locationSourcePos.get(it.location);
			const itemPage = mapped?.page ?? it.page;
			if (itemPage === undefined) continue;
			if (itemPage > targetRegion.page) {
				insertIdx = i;
				break;
			}
			if (
				itemPage === targetRegion.page &&
				mapped !== undefined &&
				mapped.regionOrder >= targetRegion.order
			) {
				insertIdx = i;
				break;
			}
		}
		candidate.items.splice(insertIdx, 0, ...replacementItems.map(it => ({ ...it })));
	}

	const reindexed = candidate.items.map((it, idx) => ({ ...it, order: idx }));

	// Verify protected user-edited items are byte-for-byte intact (content) & relative order preserved!
	for (const [loc, expectedDigest] of protectedItemDigests) {
		const found = reindexed.find(it => it.location === loc);
		if (!found || itemContentDigest(found) !== expectedDigest) {
			return {
				ok: false,
				outcome: 'neighbor-conflict',
				reason: `Protected user-edited item "${loc}" would be altered`,
			};
		}
	}
	const replacementLocs = new Set(replacementItems.map(it => it.location));
	const keptOrderAfter = reindexed
		.filter(it => !replacementLocs.has(it.location))
		.map(it => it.location);
	if (
		keptOrderAfter.length !== keptOrderBefore.length ||
		!keptOrderBefore.every((loc, i) => keptOrderAfter[i] === loc)
	) {
		return {
			ok: false,
			outcome: 'neighbor-conflict',
			reason: 'Replacement altered relative order of unrelated items',
		};
	}

	candidate.items = reindexed;
	return { ok: true, candidate };
}

function findingSignature(f: ReconciliationFinding): string {
	const detail = (f as { detailKind?: string }).detailKind ?? '';
	return `${f.category}:${detail}:${f.reason}`;
}

function findingsByRegion(
	verified: VerifiedCheckpointResult,
): Map<string, ReconciliationFinding[]> {
	const map = new Map<string, ReconciliationFinding[]>();
	for (const f of verified.findings) {
		if (f.regionId === null) continue;
		let list = map.get(f.regionId);
		if (!list) {
			list = [];
			map.set(f.regionId, list);
		}
		list.push(f);
	}
	return map;
}

const DISPOSITION_RANK: Record<CoverageRegion['disposition']['state'], number> = {
	verified: 4,
	preserved: 4,
	excluded: 4,
	'user-modified': 4,
	uncertain: 2,
	unverified: 1,
	conflicting: 0,
	missing: 0,
};

function checkNeighborRegressions(options: {
	before: VerifiedCheckpointResult;
	after: VerifiedCheckpointResult;
	targetRegionId: string;
	affectedIds: ReadonlySet<string>;
	protectedRegionIds: ReadonlySet<string>;
}): string | null {
	const { before, after, targetRegionId, affectedIds, protectedRegionIds } = options;

	// 1) Check no new unsupported output items were introduced!
	const beforeUnsupportedSigs = new Set(
		before.findings
			.filter(f => f.regionId === null)
			.map(f => `${f.page}:${f.outputLocation ?? ''}:${f.category}`),
	);
	for (const f of after.findings) {
		if (f.regionId !== null) continue;
		const sig = `${f.page}:${f.outputLocation ?? ''}:${f.category}`;
		if (!beforeUnsupportedSigs.has(sig)) {
			return `Replacement introduced unsupported output (${f.outputLocation ?? f.reason})`;
		}
	}

	// 2) Compare per-region finding signatures, output link count, and disposition rank!
	const beforeByRegion = findingsByRegion(before);
	const afterByRegion = findingsByRegion(after);
	const beforeRegMap = new Map(before.regions.map(r => [r.id, r]));

	for (const afterReg of after.regions) {
		if (afterReg.id === targetRegionId) continue;
		const beforeReg = beforeRegMap.get(afterReg.id);
		const label = protectedRegionIds.has(afterReg.id)
			? 'user-edited neighbor'
			: affectedIds.has(afterReg.id)
				? 'related region'
				: 'unrelated region';

		if (beforeReg) {
			if (afterReg.outputs.length < beforeReg.outputs.length) {
				return `Replacement stripped output link from ${label} ${afterReg.id}`;
			}
			if (
				DISPOSITION_RANK[afterReg.disposition.state] < DISPOSITION_RANK[beforeReg.disposition.state]
			) {
				return `Replacement worsened disposition of ${label} ${afterReg.id} (${beforeReg.disposition.state} -> ${afterReg.disposition.state})`;
			}
		}

		const beforeSigs = new Set((beforeByRegion.get(afterReg.id) ?? []).map(findingSignature));
		for (const af of afterByRegion.get(afterReg.id) ?? []) {
			if (!beforeSigs.has(findingSignature(af))) {
				return `Replacement introduced regression on ${label} ${afterReg.id}: ${af.reason}`;
			}
		}
	}

	return null;
}

/**
 * Verify a candidate checkpoint replacement:
 * 1. Target region is now clean (`verified`/`preserved` with zero findings).
 * 2. No unrelated region, affected relation neighbor, or user-edited neighbor gained a new finding,
 *    lost an output link, or worsened disposition; no new unsupported output appeared.
 */
function verifyCandidateReplacement(options: {
	before: VerifiedCheckpointResult;
	after: VerifiedCheckpointResult;
	targetRegionId: string;
	affectedIds: ReadonlySet<string>;
	protectedRegionIds: ReadonlySet<string>;
}):
	| { ok: true }
	| { ok: false; outcome: 'verification-failed' | 'neighbor-conflict'; reason: string } {
	const { before, after, targetRegionId, affectedIds, protectedRegionIds } = options;

	const targetAfter = after.regions.find(r => r.id === targetRegionId);
	const targetFindings = after.findings.filter(f => f.regionId === targetRegionId);

	if (
		!targetAfter ||
		targetFindings.length > 0 ||
		(targetAfter.disposition.state !== 'verified' && targetAfter.disposition.state !== 'preserved')
	) {
		const reason =
			targetFindings[0]?.reason ??
			`Target region ${targetRegionId} stayed in state "${targetAfter?.disposition.state ?? 'unknown'}"`;
		return { ok: false, outcome: 'verification-failed', reason };
	}

	const regression = checkNeighborRegressions({
		before,
		after,
		targetRegionId,
		affectedIds,
		protectedRegionIds,
	});
	if (regression) {
		return { ok: false, outcome: 'neighbor-conflict', reason: regression };
	}

	return { ok: true };
}

/**
 * Validate a fallback image crop returned by `ImageFallbackHandler` before accepting it.
 */
export function verifyFallbackCrop(options: {
	source: SourceRegionInput;
	replacement: FallbackReplacement;
	inventory: SourceInventoryInput;
	userModifiedRegionIds: ReadonlySet<string>;
}): { ok: true; evidence: string } | { ok: false; reason: string } {
	const { source, replacement, inventory, userModifiedRegionIds } = options;

	if (!replacement.asset.present) {
		return { ok: false, reason: 'Fallback crop asset is marked not present' };
	}
	if (!replacement.asset.src || replacement.asset.src.trim().length === 0) {
		return { ok: false, reason: 'Fallback crop asset is missing a valid src path' };
	}
	if (replacement.asset.bytes !== undefined && replacement.asset.bytes.byteLength === 0) {
		return { ok: false, reason: 'Fallback crop asset bytes are empty (0 bytes)' };
	}
	if (
		(replacement.asset.width !== undefined &&
			(!Number.isFinite(replacement.asset.width) || replacement.asset.width <= 0)) ||
		(replacement.asset.height !== undefined &&
			(!Number.isFinite(replacement.asset.height) || replacement.asset.height <= 0))
	) {
		return { ok: false, reason: 'Fallback crop image dimensions must be finite positive numbers' };
	}
	if (!isValidMeasuredBBox(replacement.bbox)) {
		return { ok: false, reason: 'Fallback crop bbox is invalid or outside [0, 1] page bounds' };
	}

	// Ensure the fallback crop covers at least 85% of the unresolved source region's area!
	const containment = bboxContainment(source.bbox, replacement.bbox);
	if (containment < 0.85) {
		return {
			ok: false,
			reason: `Fallback crop covers only ${(containment * 100).toFixed(0)}% of source region bounds (minimum 85%)`,
		};
	}

	// Reject arbitrarily oversized crops (e.g. full-page screenshot for a small paragraph)
	const maxAllowedArea = Math.max(
		bboxArea(widenBoundsForContext(source.bbox, 0.08, 0.08)),
		bboxArea(source.bbox) * 3,
	);
	if (bboxArea(replacement.bbox) > maxAllowedArea + 1e-6) {
		return {
			ok: false,
			reason: `Fallback crop area (${bboxArea(replacement.bbox).toFixed(3)}) is excessively oversized for source region (${bboxArea(source.bbox).toFixed(3)})`,
		};
	}

	// Ensure the fallback crop does not excessively encroach on a non-overlapping neighbor region!
	for (const other of inventory.regions) {
		if (other.id === source.id || other.page !== source.page || other.excluded !== undefined) {
			continue;
		}
		const sourceAlreadyOverlapped = bboxContainment(other.bbox, source.bbox);
		if (sourceAlreadyOverlapped > 0.25) continue;
		const overlapOnNeighbor = bboxContainment(other.bbox, replacement.bbox);
		if (overlapOnNeighbor > 0.25) {
			const kindLabel = userModifiedRegionIds.has(other.id)
				? 'user-edited neighbor'
				: 'neighbor region';
			return {
				ok: false,
				reason: `Fallback crop overlaps ${(overlapOnNeighbor * 100).toFixed(0)}% of ${kindLabel} ${other.id}`,
			};
		}
	}

	return {
		ok: true,
		evidence: `Verified fallback image crop "${replacement.asset.src}" covering ${(containment * 100).toFixed(0)}% of region ${source.id}`,
	};
}

function toPersistedObservation(
	obs: OutputObservationInput,
	fallbackBBox: NormalizedBBox,
): CoverageRegion['observations'][number] {
	const bbox = isValidMeasuredBBox(obs.bbox) ? obs.bbox : fallbackBBox;
	return {
		source: obs.source.trim().length > 0 ? obs.source : 'local-recovery',
		version: obs.version.trim().length > 0 ? obs.version : '1',
		bbox,
		text: obs.text,
	};
}

function toPersistedAttempt(
	attempt: RecoveryAttemptRecord,
	fallbackBBox: NormalizedBBox,
): CoverageRegion['recovery'][number] {
	return {
		checkpoint: attempt.checkpoint,
		strategy: attempt.strategy,
		reason: attempt.cause.trim().length > 0 ? attempt.cause : 'Coverage failure',
		observations: attempt.observations.map(o => toPersistedObservation(o, fallbackBBox)),
		outcome: attempt.outcome,
		nextAction: attempt.nextAction,
	};
}

function mergeUniqueObservations(
	lists: ReadonlyArray<ReadonlyArray<OutputObservationInput>>,
	fallbackBBox: NormalizedBBox,
): CoverageRegion['observations'] {
	const seen = new Set<string>();
	const merged: CoverageRegion['observations'] = [];
	for (const list of lists) {
		for (const obs of list) {
			const key = observationEvidenceKey(obs);
			if (seen.has(key)) continue;
			seen.add(key);
			merged.push(toPersistedObservation(obs, fallbackBBox));
		}
	}
	return merged;
}

function persistPageCoverage(options: {
	persistence: RecoveryPersistenceConfig;
	page: number;
	checkpoint: CoverageCheckpoint;
	inventory: SourceInventoryInput;
	verified: VerifiedCheckpointResult;
	persistedAttemptsByRegion: ReadonlyMap<string, CoverageRegion['recovery']>;
	collectedObservationsByRegion: ReadonlyMap<string, OutputObservationInput[]>;
	userModifiedRegionIds: ReadonlySet<string>;
	preservedFallbacks: ReadonlyMap<string, PreservedFallbackMeta>;
}): void {
	const {
		persistence,
		page,
		checkpoint,
		inventory,
		verified,
		persistedAttemptsByRegion,
		collectedObservationsByRegion,
		userModifiedRegionIds,
		preservedFallbacks,
	} = options;

	const manifestSha256 = manifestFingerprint(persistence.manifest);
	const sortedSelected = [...persistence.manifest.selectedPages].sort((a, b) => a - b);
	const selectedPages = new Set(sortedSelected);
	const firstSelectedPage = sortedSelected[0] ?? page;
	const pageRegions = verified.regions
		.filter(r => r.page === page)
		.sort((a, b) => a.order - b.order);

	// Symmetrize cross-page `continues-to` / `has-caption` incoming links so downstream pages
	// record upstream pages in `contributors` (matching `persistReconciliationPages`).
	const incomingCrossPageRels = new Map<
		string,
		Array<{ relation: string; page: number; regionId: string }>
	>();
	for (const other of verified.regions) {
		if (!selectedPages.has(other.page)) continue;
		for (const rel of other.relationships) {
			if (rel.page !== page || other.page === page) continue;
			if (rel.relation !== 'continues-to' && rel.relation !== 'has-caption') continue;
			const inverse = rel.relation === 'continues-to' ? 'continues-from' : 'caption-for';
			let list = incomingCrossPageRels.get(rel.regionId);
			if (!list) {
				list = [];
				incomingCrossPageRels.set(rel.regionId, list);
			}
			list.push({ relation: inverse, page: other.page, regionId: other.id });
		}
	}

	const contributorPages = new Set<number>([page]);
	for (const r of pageRegions) {
		for (const rel of r.relationships) {
			// Only include linked pages within the manifest's selected page range (partial-range safety).
			if (selectedPages.has(rel.page)) {
				contributorPages.add(rel.page);
			}
		}
		for (const inv of incomingCrossPageRels.get(r.id) ?? []) {
			if (selectedPages.has(inv.page)) {
				contributorPages.add(inv.page);
			}
		}
	}

	const contributors = [...contributorPages]
		.sort((a, b) => a - b)
		.map(p => ({
			page: p,
			contentSha256: persistence.pageDigests.get(p) ?? fingerprint(`page:${p}`),
		}));

	const regions: CoverageRegion[] = pageRegions.map(r => {
		const fallbackPreserved = preservedFallbacks.get(r.id);
		const isUserMod = userModifiedRegionIds.has(r.id);
		const srcReg = inventory.regions.find(sr => sr.id === r.id);
		const safeBBox = isValidMeasuredBBox(r.bbox)
			? r.bbox
			: (srcReg?.bbox ?? { x: 0, y: 0, width: 1, height: 1 });

		let outputs = r.outputs.map(o => ({
			location: o.location,
			...(o.sourceRange ? { sourceRange: o.sourceRange } : {}),
			...(o.outputRange ? { outputRange: o.outputRange } : {}),
		}));
		let disposition: CoverageRegion['disposition'] = r.disposition;

		if (isUserMod) {
			disposition = {
				state: 'user-modified',
				acknowledged: true,
				reason: 'Preserved explicit user edit',
			};
		} else if (fallbackPreserved && disposition.state === 'preserved') {
			if (outputs.length === 0) {
				outputs = [{ location: fallbackPreserved.location }];
			}
		}

		// Ensure schema invariant: represented regions require at least one output link.
		if (
			(disposition.state === 'verified' || disposition.state === 'preserved') &&
			outputs.length === 0
		) {
			disposition = { state: 'missing', reason: 'Missing output link' };
		}

		const mergedObservations = mergeUniqueObservations(
			[collectedObservationsByRegion.get(r.id) ?? [], r.observations],
			safeBBox,
		);

		const rels: Array<{ relation: string; page: number; regionId: string }> = [];
		const seenRelKeys = new Set<string>();
		for (const rel of [...r.relationships, ...(incomingCrossPageRels.get(r.id) ?? [])]) {
			if (!selectedPages.has(rel.page)) continue;
			const key = `${rel.relation}:${rel.page}:${rel.regionId}`;
			if (seenRelKeys.has(key)) continue;
			seenRelKeys.add(key);
			rels.push({ relation: rel.relation, page: rel.page, regionId: rel.regionId });
		}

		return {
			id: r.id,
			bbox: safeBBox,
			order: r.order,
			kind: r.kind,
			relationships: rels,
			outputs,
			observations: mergedObservations,
			recovery: (persistedAttemptsByRegion.get(r.id) ?? []).slice(
				0,
				MAX_LOCAL_STRATEGIES_PER_REGION,
			),
			disposition,
		};
	});

	// Preserve ALL `verified.outputFindings` (including duplicate output findings and pageless/out-of-range
	// findings assigned to `firstSelectedPage`), matching `persistReconciliationPages`.
	const outputFindings = verified.outputFindings
		.filter(f => {
			const ownerPage =
				f.candidatePage !== undefined && selectedPages.has(f.candidatePage)
					? f.candidatePage
					: firstSelectedPage;
			return ownerPage === page;
		})
		.map(f => ({
			location: f.location,
			...(f.candidatePage !== undefined ? { candidatePage: f.candidatePage } : {}),
			checkpoint: f.checkpoint,
			reason: f.reason,
		}));

	const coveragePage: CoveragePage = {
		version: 1,
		manifestSha256,
		page,
		checkpoint,
		contributors,
		regions,
		outputFindings,
	};

	writeCoveragePage(persistence.bookDir, persistence.manifest, coveragePage);
}

// ─── Main Recovery Coordinator ───────────────────────────────────────────────

/**
 * Coordinate bounded local retries (`<= 3` distinct local strategies per region, smallest area first,
 * stopping on verified success or when no new evidence is available) and hand off remaining
 * unresolved regions to a testable image-fallback interface, verifying every replacement while
 * preserving unrelated content and user edits.
 *
 * - Never performs cloud calls, semantic guesswork, or modal prompts.
 * - Continues independent pages on localized failures.
 * - Stops immediately and clearly on systemic errors (missing input, exhausted storage, etc.).
 */
export async function coordinateLocalRecovery(
	options: RecoveryCoordinatorOptions,
): Promise<RecoveryCoordinationResult> {
	const { checkpoint, inventory, executor, fallback, persistence, strategyOrderForRegion } =
		options;

	const userModifiedRegionIds = new Set(options.userModifiedRegionIds ?? []);
	const userModifiedLocations = new Set(options.userModifiedLocations ?? []);
	const persistedAttemptsByRegion = new Map<string, CoverageRegion['recovery']>();
	const priorObservationsByRegion = new Map<string, OutputObservationInput[]>();
	const preservedFallbacks = new Map<string, PreservedFallbackMeta>();

	if (options.priorAttemptsByRegion) {
		for (const [id, list] of options.priorAttemptsByRegion) {
			persistedAttemptsByRegion.set(id, [...list]);
		}
	}

	const pages = [...new Set(inventory.selectedPages)].sort((a, b) => a - b);

	// Load prior persisted recovery attempts, observations, AND acknowledged `user-modified` regions!
	if (persistence) {
		for (let pIdx = 0; pIdx < pages.length; pIdx++) {
			const page = pages[pIdx];
			if (page === undefined) continue;
			try {
				const stored = readCoveragePage(
					persistence.bookDir,
					persistence.manifest,
					page,
					persistence.pageDigests,
				);
				if (stored.status === 'current') {
					for (const reg of stored.data.regions) {
						if (reg.recovery.length > 0 && !persistedAttemptsByRegion.has(reg.id)) {
							persistedAttemptsByRegion.set(reg.id, [...reg.recovery]);
						}
						if (reg.observations.length > 0) {
							priorObservationsByRegion.set(reg.id, [...reg.observations]);
						}
						if (reg.disposition.state === 'user-modified') {
							userModifiedRegionIds.add(reg.id);
							for (const o of reg.outputs) {
								userModifiedLocations.add(o.location);
							}
						} else if (
							reg.disposition.state === 'preserved' &&
							(reg.kind !== 'figure' ||
								reg.disposition.evidence.startsWith('Verified fallback image crop '))
						) {
							// Rehydrate persisted fallback crop ONLY for actual fallback crops (never ordinary
							// preserved figures) AND only when its figure output item & asset are still present!
							const linked = options.input.items.find(it =>
								reg.outputs.some(o => o.location === it.location),
							);
							if (
								linked &&
								linked.kind === 'figure' &&
								linked.asset?.present === true &&
								linked.bbox &&
								isValidMeasuredBBox(linked.bbox)
							) {
								preservedFallbacks.set(reg.id, {
									location: linked.location,
									bbox: linked.bbox,
									evidence: reg.disposition.evidence,
									originalKind: reg.kind,
									hasSvg: linked.asset.svgContent !== undefined,
								});
							}
						}
					}
				}
			} catch (err) {
				const systemic = classifySystemicError(err);
				if (systemic) {
					const initialInput = cloneCheckpointInput(options.input);
					return {
						status: 'stopped-systemic',
						checkpoint,
						updatedInput: initialInput,
						verified: runVerification(checkpoint, inventory, initialInput, preservedFallbacks),
						regionReports: [],
						processedPages: [],
						skippedPages: pages.slice(pIdx),
						systemicError: {
							...systemic,
							page,
							regionId: null,
							checkpoint,
						},
					};
				}
				throw err;
			}
		}
	}

	let currentInput = cloneCheckpointInput(options.input);
	let currentVerified = runVerification(checkpoint, inventory, currentInput, preservedFallbacks);

	// Protect every output item currently linked to a user-modified region as well!
	for (const rec of currentVerified.regions) {
		if (userModifiedRegionIds.has(rec.id) || rec.disposition.state === 'user-modified') {
			userModifiedRegionIds.add(rec.id);
			for (const o of rec.outputs) {
				userModifiedLocations.add(o.location);
			}
		}
	}

	// Snapshot content digests of every protected item (excluding mutable global `order`)!
	const protectedItemDigests = new Map<string, string>();
	for (const it of currentInput.items) {
		if (userModifiedLocations.has(it.location)) {
			protectedItemDigests.set(it.location, itemContentDigest(it));
		}
	}

	const regionReports: RegionRecoveryReport[] = [];
	const collectedObservationsByRegion = new Map<string, OutputObservationInput[]>(
		priorObservationsByRegion,
	);
	const processedPages: number[] = [];
	const pagesNeedingRePersist = new Set<number>();

	let systemicError: SystemicErrorReport | undefined;

	for (let pIdx = 0; pIdx < pages.length; pIdx++) {
		const page = pages[pIdx];
		if (page === undefined) continue;

		const pageSources = inventory.regions
			.filter(r => r.page === page && r.excluded === undefined)
			.sort((a, b) => a.order - b.order);

		let pageStoppedSystemic = false;

		for (const source of pageSources) {
			if (userModifiedRegionIds.has(source.id)) continue;

			const rec = currentVerified.regions.find(r => r.id === source.id);
			if (!rec) continue;
			const regFindings = currentVerified.findings.filter(f => f.regionId === source.id);

			const needsRecovery =
				regFindings.length > 0 ||
				rec.disposition.state === 'missing' ||
				rec.disposition.state === 'conflicting' ||
				rec.disposition.state === 'uncertain' ||
				rec.disposition.state === 'unverified';
			if (!needsRecovery) continue;

			const initialState = rec.disposition.state;
			const cause = regFindings[0]?.reason ?? `Region ${source.id} disposition is ${initialState}`;
			const affectedIds = collectAffectedRelationIds(inventory, source.id);

			const priorAttempts = persistedAttemptsByRegion.get(source.id) ?? [];
			const triedStrategies = new Set<string>(priorAttempts.map(a => a.strategy));
			const remainingBudget = Math.max(0, MAX_LOCAL_STRATEGIES_PER_REGION - priorAttempts.length);

			const rawCandidates = strategyOrderForRegion
				? strategyOrderForRegion(source, regFindings)
				: selectDefaultStrategies(source, regFindings);

			const plannedStrategies: LocalRecoveryStrategy[] = [];
			for (const strat of rawCandidates) {
				if (plannedStrategies.length >= remainingBudget) break;
				if (!LOCAL_STRATEGY_SET.has(strat)) {
					throw new Error(
						`Strategy "${strat}" is not an allowed local recovery strategy (no cloud or semantic rewrites permitted)`,
					);
				}
				if (triedStrategies.has(strat) || plannedStrategies.includes(strat)) continue;
				plannedStrategies.push(strat);
			}

			// Seed known evidence set from persisted observations, prior retry observations, current observations & items!
			const seenEvidence = new Set<string>();
			const collectedObservations: OutputObservationInput[] = [];
			const addKnownObs = (obsList: readonly OutputObservationInput[]) => {
				for (const obs of obsList) {
					const k = observationEvidenceKey(obs);
					if (!seenEvidence.has(k)) {
						seenEvidence.add(k);
						collectedObservations.push(obs);
					}
				}
			};
			addKnownObs(collectedObservationsByRegion.get(source.id) ?? []);
			for (const pa of priorAttempts) addKnownObs(pa.observations);
			addKnownObs(rec.observations);

			const currentOwnedItems = currentInput.items.filter(it =>
				rec.outputs.some(o => o.location === it.location),
			);
			for (const it of currentOwnedItems) {
				seenEvidence.add(itemEvidenceKey(it));
			}

			const newAttempts: RecoveryAttemptRecord[] = [];
			let resolvedLocally = false;
			let stoppedForNoNewEvidence = false;

			for (const strategy of plannedStrategies) {
				const area = areaForStrategy(source.bbox, strategy);
				const currentRecNow = currentVerified.regions.find(r => r.id === source.id) ?? rec;
				const currentItemsNow = currentInput.items.filter(it =>
					currentRecNow.outputs.some(o => o.location === it.location),
				);

				let strategyResult: LocalRecoveryResult;
				try {
					strategyResult = await executor.runStrategy({
						region: source,
						checkpoint,
						strategy,
						area,
						cause,
						priorObservations: [...collectedObservations],
						currentOutputItems: currentItemsNow,
					});
				} catch (err) {
					const systemic = classifySystemicError(err);
					if (systemic) {
						systemicError = {
							...systemic,
							page,
							regionId: source.id,
							checkpoint,
						};
						pageStoppedSystemic = true;
						break;
					}
					const errMsg = err instanceof Error ? err.message : String(err);
					newAttempts.push({
						page,
						regionId: source.id,
						area,
						checkpoint,
						cause: `${cause} (${errMsg})`,
						strategy,
						observations: [],
						outcome: 'strategy-error',
						nextAction: 'try-next-strategy-or-handoff',
					});
					continue;
				}

				let hasNewEvidence = false;
				for (const obs of strategyResult.observations) {
					const k = observationEvidenceKey(obs);
					if (!seenEvidence.has(k)) {
						seenEvidence.add(k);
						hasNewEvidence = true;
					}
					collectedObservations.push(obs);
				}
				for (const rep of strategyResult.replacementItems ?? []) {
					const k = itemEvidenceKey(rep);
					if (!seenEvidence.has(k)) {
						seenEvidence.add(k);
						hasNewEvidence = true;
					}
				}

				if (!hasNewEvidence) {
					newAttempts.push({
						page,
						regionId: source.id,
						area,
						checkpoint,
						cause,
						strategy,
						observations: strategyResult.observations,
						outcome: 'no-new-evidence',
						nextAction: fallback ? 'handoff-fallback' : 'leave-unresolved',
					});
					stoppedForNoNewEvidence = true;
					break;
				}

				const spliced = spliceLocalizedReplacement({
					currentInput,
					currentVerified,
					targetRegion: source,
					currentRec: currentRecNow,
					replacementItems: strategyResult.replacementItems ?? [],
					protectedLocations: userModifiedLocations,
					protectedItemDigests,
				});

				if (!spliced.ok) {
					newAttempts.push({
						page,
						regionId: source.id,
						area,
						checkpoint,
						cause: `${cause} (${spliced.reason})`,
						strategy,
						observations: strategyResult.observations,
						outcome: spliced.outcome,
						nextAction: 'try-next-strategy-or-handoff',
					});
					continue;
				}

				const candidateVerified = runVerification(
					checkpoint,
					inventory,
					spliced.candidate,
					preservedFallbacks,
				);
				const check = verifyCandidateReplacement({
					before: currentVerified,
					after: candidateVerified,
					targetRegionId: source.id,
					affectedIds,
					protectedRegionIds: userModifiedRegionIds,
				});

				if (check.ok) {
					currentInput = spliced.candidate;
					currentVerified = candidateVerified;
					for (const relId of affectedIds) {
						const relReg = inventory.regions.find(r => r.id === relId);
						if (relReg && relReg.page < page) pagesNeedingRePersist.add(relReg.page);
					}
					newAttempts.push({
						page,
						regionId: source.id,
						area,
						checkpoint,
						cause,
						strategy,
						observations: strategyResult.observations,
						outcome: 'verified',
						nextAction: 'accept-verified-recovery',
					});
					resolvedLocally = true;
					break;
				}

				newAttempts.push({
					page,
					regionId: source.id,
					area,
					checkpoint,
					cause: `${cause} (${check.reason})`,
					strategy,
					observations: strategyResult.observations,
					outcome: check.outcome,
					nextAction: 'try-next-strategy-or-handoff',
				});
			}

			if (pageStoppedSystemic) break;

			collectedObservationsByRegion.set(source.id, collectedObservations);
			const updatedHistory = [
				...priorAttempts,
				...newAttempts.map(a => toPersistedAttempt(a, source.bbox)),
			].slice(0, MAX_LOCAL_STRATEGIES_PER_REGION);
			persistedAttemptsByRegion.set(source.id, updatedHistory);

			// Hand off unresolved regions to the testable image-fallback interface and verify any replacement!
			let fallbackOutcome: FallbackOutcome = { status: 'not-needed' };
			if (!resolvedLocally) {
				if (!fallback) {
					fallbackOutcome = {
						status: 'unavailable',
						reason: stoppedForNoNewEvidence
							? 'Stopped on no new evidence; no image fallback handler configured'
							: 'Local retries exhausted; no image fallback handler configured',
					};
				} else {
					let replacement: FallbackReplacement | null = null;
					try {
						replacement = await fallback.requestFallback({
							regionId: source.id,
							page,
							kind: source.kind,
							checkpoint,
							bbox: { ...source.bbox },
							contextBBox: widenBoundsForContext(source.bbox),
							cause,
							attemptedStrategies: [
								...priorAttempts.map(a => a.strategy as LocalRecoveryStrategy),
								...newAttempts.map(a => a.strategy),
							],
							observations: collectedObservations,
							relationships: source.relationships,
						});
					} catch (err) {
						const systemic = classifySystemicError(err);
						if (systemic) {
							systemicError = {
								...systemic,
								page,
								regionId: source.id,
								checkpoint,
							};
							pageStoppedSystemic = true;
							break;
						}
						const errMsg = err instanceof Error ? err.message : String(err);
						fallbackOutcome = {
							status: 'rejected-invalid',
							reason: `Fallback handler failed locally: ${errMsg}`,
						};
					}

					if (fallbackOutcome.status === 'not-needed') {
						if (replacement === null) {
							fallbackOutcome = {
								status: 'declined',
								reason: 'Fallback handler returned no replacement crop',
							};
						} else {
							const cropCheck = verifyFallbackCrop({
								source,
								replacement,
								inventory,
								userModifiedRegionIds,
							});
							if (!cropCheck.ok) {
								fallbackOutcome = {
									status: 'rejected-invalid',
									reason: cropCheck.reason,
								};
							} else {
								const currentRecNow = currentVerified.regions.find(r => r.id === source.id) ?? rec;
								const fallbackLoc =
									replacement.location ?? `fallback:${checkpoint}:p${page}:${source.id}`;
								const fallbackItem: CheckpointOutputItem = {
									location: fallbackLoc,
									page,
									order: source.order,
									kind: 'figure',
									bbox: replacement.bbox,
									bboxMeasured: true,
									lines: replacement.alt ? [replacement.alt] : [],
									text: replacement.alt ?? '',
									asset: {
										src: replacement.asset.src,
										present: replacement.asset.present,
										...(replacement.asset.svgContent !== undefined
											? { svgContent: replacement.asset.svgContent }
											: {}),
									},
								};

								const spliced = spliceLocalizedReplacement({
									currentInput,
									currentVerified,
									targetRegion: source,
									currentRec: currentRecNow,
									replacementItems: [fallbackItem],
									protectedLocations: userModifiedLocations,
									protectedItemDigests,
								});
								if (!spliced.ok) {
									fallbackOutcome = {
										status: 'rejected-invalid',
										reason: spliced.reason,
									};
								} else {
									// Run REAL verification with candidate fallback registered so figure checks,
									// reading order, and all surrounding relationships are verified cleanly!
									const fbMeta: PreservedFallbackMeta = {
										location: fallbackLoc,
										bbox: replacement.bbox,
										evidence: cropCheck.evidence,
										originalKind: source.kind,
										hasSvg: replacement.asset.svgContent !== undefined,
									};
									const candidateFallbacks = new Map(preservedFallbacks);
									candidateFallbacks.set(source.id, fbMeta);
									const candidateVerified = runVerification(
										checkpoint,
										inventory,
										spliced.candidate,
										candidateFallbacks,
									);
									const check = verifyCandidateReplacement({
										before: currentVerified,
										after: candidateVerified,
										targetRegionId: source.id,
										affectedIds,
										protectedRegionIds: userModifiedRegionIds,
									});

									if (!check.ok) {
										fallbackOutcome = {
											status: 'rejected-invalid',
											reason: check.reason,
										};
									} else {
										currentInput = spliced.candidate;
										preservedFallbacks.set(source.id, fbMeta);
										currentVerified = candidateVerified;
										for (const relId of affectedIds) {
											const relReg = inventory.regions.find(r => r.id === relId);
											if (relReg && relReg.page < page) pagesNeedingRePersist.add(relReg.page);
										}
										fallbackOutcome = {
											status: 'accepted-preserved',
											location: fallbackLoc,
											bbox: replacement.bbox,
											evidence: cropCheck.evidence,
										};
									}
								}
							}
						}
					}
				}
			}

			const finalRec = currentVerified.regions.find(r => r.id === source.id);
			const finalState = finalRec?.disposition.state ?? initialState;
			const resolved = finalState === 'verified' || finalState === 'preserved';

			regionReports.push({
				regionId: source.id,
				page,
				kind: source.kind,
				checkpoint,
				initialState,
				finalState,
				cause,
				attemptCount: newAttempts.length,
				totalRecordedAttempts: updatedHistory.length,
				attempts: newAttempts,
				fallback: fallbackOutcome,
				// Verified recoveries and verified preserved fallback crops require NO human approval!
				requiresHumanApproval: !resolved,
			});
		}

		if (pageStoppedSystemic) {
			return {
				status: 'stopped-systemic',
				checkpoint,
				updatedInput: currentInput,
				verified: currentVerified,
				regionReports,
				processedPages,
				skippedPages: pages.slice(pIdx),
				...(systemicError ? { systemicError } : {}),
			};
		}

		if (persistence) {
			try {
				persistPageCoverage({
					persistence,
					page,
					checkpoint,
					inventory,
					verified: currentVerified,
					persistedAttemptsByRegion,
					collectedObservationsByRegion,
					userModifiedRegionIds,
					preservedFallbacks,
				});
			} catch (err) {
				const systemic = classifySystemicError(err);
				if (systemic) {
					return {
						status: 'stopped-systemic',
						checkpoint,
						updatedInput: currentInput,
						verified: currentVerified,
						regionReports,
						processedPages,
						skippedPages: pages.slice(pIdx),
						systemicError: {
							...systemic,
							page,
							regionId: null,
							checkpoint,
						},
					};
				}
				throw err;
			}
		}

		processedPages.push(page);
	}

	// Re-persist any earlier page whose cross-page relationship state changed due to a later page's recovery!
	if (persistence && pagesNeedingRePersist.size > 0) {
		for (const earlierPage of [...pagesNeedingRePersist].sort((a, b) => a - b)) {
			try {
				persistPageCoverage({
					persistence,
					page: earlierPage,
					checkpoint,
					inventory,
					verified: currentVerified,
					persistedAttemptsByRegion,
					collectedObservationsByRegion,
					userModifiedRegionIds,
					preservedFallbacks,
				});
			} catch (err) {
				const systemic = classifySystemicError(err);
				if (systemic) {
					return {
						status: 'stopped-systemic',
						checkpoint,
						updatedInput: currentInput,
						verified: currentVerified,
						regionReports,
						processedPages,
						skippedPages: [],
						systemicError: {
							...systemic,
							page: earlierPage,
							regionId: null,
							checkpoint,
						},
					};
				}
				throw err;
			}
		}
	}

	return {
		status: 'completed',
		checkpoint,
		updatedInput: currentInput,
		verified: currentVerified,
		regionReports,
		processedPages,
		skippedPages: [],
	};
}
