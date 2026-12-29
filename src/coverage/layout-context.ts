import { readFileSync } from 'node:fs';
import type { NormalizedBBox } from '../types/domain.ts';
import { resolveFilePath } from '../workspace-path.ts';
import {
	buildSourceInventoryFromDocument,
	type InventoryDocument,
	type InventoryOptions,
	type InventoryPage,
	type InventoryRegion,
	type InventoryRelationship,
} from './inventory.ts';
import type { CoverageRegion } from './model.ts';
import { openPdfDocument } from './pdf-inspect.ts';
import { fingerprint } from './store.ts';

export const LAYOUT_CONTEXT_VERSION = '1.1.0';
export const DEFAULT_CONTEXT_SAMPLE_LIMIT = 12;

export type ExclusionCategory =
	'blank-paper' | 'noise' | 'binding-mark' | 'running-header' | 'running-footer' | 'folio';

export type LayoutEvidence = {
	band: 'top-margin' | 'bottom-margin' | 'outer-edge' | 'body';
	supportingPages: number[];
	parity?: 'even' | 'odd' | 'all';
	normalizedText?: string;
	printedLabel?: string;
};

export type RegionLayoutDecision =
	| {
			regionId: string;
			page: number;
			originalKind: CoverageRegion['kind'];
			resolvedKind: CoverageRegion['kind'];
			action: 'keep';
	  }
	| {
			regionId: string;
			page: number;
			originalKind: CoverageRegion['kind'];
			resolvedKind: CoverageRegion['kind'];
			action: 'exclude';
			category: ExclusionCategory;
			reason: string;
			evidence: LayoutEvidence;
	  };

export type LayoutSection = {
	startPage: number;
	endPage: number;
	columnCount: number;
	widthPt: number;
	heightPt: number;
};

export type PrintedPageEntry = {
	pdfPage: number;
	printedLabel: string;
	numericValue: number;
	format: 'arabic' | 'roman';
	sourceRegionId: string;
};

export type OpeningHeadingEntry = {
	page: number;
	regionId: string;
	text: string;
};

export type BookLayoutProfile = {
	typicalBodyFontSize: number;
	typicalBodyLineHeight: number;
	bodyBand: NormalizedBBox;
	sections: LayoutSection[];
	openingHeadings: OpeningHeadingEntry[];
	printedPages: PrintedPageEntry[];
};

export type PageLayoutResult =
	| {
			page: number;
			status: 'ok';
			printedLabel?: string;
			blankPageExclusion?: {
				category: 'blank-paper';
				reason: string;
				supportingRegionIds: string[];
			};
			meaningfulRegions: InventoryRegion[];
			excludedRegions: {
				region: InventoryRegion;
				decision: Extract<RegionLayoutDecision, { action: 'exclude' }>;
			}[];
			decisions: RegionLayoutDecision[];
	  }
	| {
			page: number;
			status: 'error';
			error: string;
			meaningfulRegions: [];
			excludedRegions: [];
			decisions: [];
	  };

export type BookLayoutResult = {
	version: string;
	pdfSha256: string;
	totalPages: number;
	selectedPages: number[];
	contextOnlyPages: number[];
	profile: BookLayoutProfile;
	/** Only the selected pages—context-only pages are never exported or treated as missing. */
	pages: PageLayoutResult[];
};

export type BookLayoutOptions = InventoryOptions & {
	/** Maximum number of additional representative pages inspected locally for range context. */
	contextSampleLimit?: number;
};

const TOP_MARGIN_MAX_Y = 0.14;
const BOTTOM_MARGIN_MIN_Y = 0.86;
const RUNNING_MAX_HEIGHT = 0.065;

function regionText(region: InventoryRegion): string {
	return region.lines
		.map(l => l.nativeText ?? '')
		.join(' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function rawRegionText(region: InventoryRegion): string {
	return region.lines
		.map(l => l.nativeText ?? '')
		.join(' ')
		.trim();
}

function regionMaxFontSize(region: InventoryRegion): number | undefined {
	const sizes = region.lines
		.map(l => l.fontSize)
		.filter((s): s is number => s !== undefined && Number.isFinite(s));
	return sizes.length > 0 ? Math.max(...sizes) : undefined;
}

function regionMaxLineHeight(region: InventoryRegion): number | undefined {
	if (region.lines.length === 0) return undefined;
	return Math.max(...region.lines.map(l => l.bbox.height));
}

function parseRomanNumeral(raw: string): number | undefined {
	const s = raw.trim().toLowerCase();
	if (!/^[ivxlcdm]+$/.test(s) || s.length > 10) return undefined;
	const vals: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
	let total = 0;
	for (let i = 0; i < s.length; i++) {
		const cur = vals[s[i] ?? ''] ?? 0;
		const next = vals[s[i + 1] ?? ''] ?? 0;
		total += cur < next ? -cur : cur;
	}
	if (total <= 0 || total > 3999) return undefined;
	const pairs: [number, string][] = [
		[1000, 'm'],
		[900, 'cm'],
		[500, 'd'],
		[400, 'cd'],
		[100, 'c'],
		[90, 'xc'],
		[50, 'l'],
		[40, 'xl'],
		[10, 'x'],
		[9, 'ix'],
		[5, 'v'],
		[4, 'iv'],
		[1, 'i'],
	];
	let rem = total;
	let canonical = '';
	for (const [n, sym] of pairs) {
		while (rem >= n) {
			canonical += sym;
			rem -= n;
		}
	}
	return canonical === s ? total : undefined;
}

function parseFolioToken(
	token: string,
): { label: string; numericValue: number; format: 'arabic' | 'roman' } | undefined {
	let start = 0;
	let end = token.length;
	while (start < end && (/\s/.test(token[start] ?? '') || '–—-'.includes(token[start] ?? '')))
		start++;
	while (end > start && (/\s/.test(token[end - 1] ?? '') || '–—-'.includes(token[end - 1] ?? '')))
		end--;
	const cleaned = token.slice(start, end);
	if (!cleaned) return undefined;
	if (/^\d{1,5}$/.test(cleaned)) {
		const n = Number.parseInt(cleaned, 10);
		if (n > 0) return { label: cleaned, numericValue: n, format: 'arabic' };
	}
	const roman = parseRomanNumeral(cleaned);
	if (roman !== undefined) {
		return { label: cleaned, numericValue: roman, format: 'roman' };
	}
	return undefined;
}

/**
 * Extract an edge folio embedded inside a running header/footer ONLY when
 * visually separated from the header title by a wider gap (2+ spaces / delimiter),
 * so prose phrases like "See Appendix 1" are never treated as embedded folios.
 */
function parseEmbeddedEdgeFolio(raw: string):
	| {
			folio: { label: string; numericValue: number; format: 'arabic' | 'roman' };
			titleText: string;
	  }
	| undefined {
	const trimmed = raw.trim();
	for (const match of trimmed.matchAll(/\s+/g)) {
		const parsed = parseEmbeddedEdgeFolioAt(trimmed, match.index, match[0].length);
		if (parsed) return parsed;
	}
	return undefined;
}

function parseEmbeddedEdgeFolioAt(
	text: string,
	separatorStart: number,
	separatorLength: number,
):
	| {
			folio: { label: string; numericValue: number; format: 'arabic' | 'roman' };
			titleText: string;
	  }
	| undefined {
	let separatorEnd = separatorStart + separatorLength;
	const delimiter = text[separatorEnd] ?? '';
	if (separatorLength === 1 && '—–|·'.includes(delimiter)) {
		separatorEnd++;
		const afterDelimiter = separatorEnd;
		while (separatorEnd < text.length && /\s/.test(text[separatorEnd] ?? '')) separatorEnd++;
		if (separatorEnd === afterDelimiter) return undefined;
	} else if (separatorLength < 2) {
		return undefined;
	}
	const left = text.slice(0, separatorStart).trim();
	const right = text.slice(separatorEnd).trim();
	const leading = parseFolioToken(left);
	if (leading && /^[A-Za-z0-9]+$/.test(left) && right) {
		return { folio: leading, titleText: right.replace(/\s+/g, ' ').trim() };
	}
	const trailing = parseFolioToken(right);
	if (trailing && /^[A-Za-z0-9]+$/.test(right) && left) {
		return { folio: trailing, titleText: left.replace(/\s+/g, ' ').trim() };
	}
	return undefined;
}

function horizontalSlot(bbox: NormalizedBBox): 'left' | 'center' | 'right' {
	const center = bbox.x + bbox.width * 0.5;
	if (center < 0.36) return 'left';
	if (center > 0.64) return 'right';
	return 'center';
}

function inTopMargin(bbox: NormalizedBBox, maxY = TOP_MARGIN_MAX_Y): boolean {
	return bbox.y + bbox.height <= maxY && bbox.height <= RUNNING_MAX_HEIGHT;
}

function inBottomMargin(bbox: NormalizedBBox, minY = BOTTOM_MARGIN_MIN_Y): boolean {
	return bbox.y >= minY && bbox.height <= RUNNING_MAX_HEIGHT;
}

function isOuterEdgeBindingMark(region: InventoryRegion): boolean {
	if (region.source !== 'pixel' || region.marks.length > 0) return false;
	if (region.lines.length > 1 || region.lines.some(l => Boolean(l.nativeText))) return false;
	const { x, y, width, height } = region.bbox;
	const aspect = Math.max(width / height, height / width);
	if (aspect < 12) return false;
	const hugsLeftOrRight = (x <= 0.02 || x + width >= 0.98) && width <= 0.03 && height >= 0.25;
	const hugsTopOrBottom = (y <= 0.015 || y + height >= 0.985) && height <= 0.02 && width >= 0.25;
	return hugsLeftOrRight || hugsTopOrBottom;
}

function computeBodyMetrics(okPages: readonly Extract<InventoryPage, { status: 'ok' }>[]): {
	typicalBodyFontSize: number;
	typicalBodyLineHeight: number;
	bodyBand: NormalizedBBox;
} {
	const fontSizes: number[] = [];
	const lineHeights: number[] = [];
	const bodyBoxes: NormalizedBBox[] = [];

	// Strictly sample non-margin body regions so running headers/folios cannot skew
	// body font size or line height downward.
	for (const page of okPages) {
		for (const region of page.regions) {
			if (region.kind === 'noise' || region.kind === 'figure') continue;
			if (inTopMargin(region.bbox) || inBottomMargin(region.bbox)) continue;
			bodyBoxes.push(region.bbox);
			if (region.kind === 'prose') {
				for (const line of region.lines) {
					if (line.fontSize !== undefined) fontSizes.push(line.fontSize);
					lineHeights.push(line.bbox.height);
				}
			}
		}
	}

	if (fontSizes.length === 0) {
		for (const page of okPages) {
			for (const region of page.regions) {
				if (region.kind === 'noise' || inTopMargin(region.bbox) || inBottomMargin(region.bbox)) {
					continue;
				}
				for (const line of region.lines) {
					if (line.fontSize !== undefined) fontSizes.push(line.fontSize);
					lineHeights.push(line.bbox.height);
				}
			}
		}
	}

	fontSizes.sort((a, b) => a - b);
	lineHeights.sort((a, b) => a - b);
	const typicalBodyFontSize =
		fontSizes.length > 0 ? (fontSizes[Math.floor((fontSizes.length - 1) / 2)] ?? 10) : 10;
	const typicalBodyLineHeight =
		lineHeights.length > 0 ? (lineHeights[Math.floor((lineHeights.length - 1) / 2)] ?? 0.03) : 0.03;

	let bodyBand: NormalizedBBox = { x: 0.05, y: TOP_MARGIN_MAX_Y, width: 0.9, height: 0.72 };
	if (bodyBoxes.length > 0) {
		const minX = Math.min(...bodyBoxes.map(b => b.x));
		const minY = Math.min(...bodyBoxes.map(b => b.y));
		const maxX = Math.max(...bodyBoxes.map(b => b.x + b.width));
		const maxY = Math.max(...bodyBoxes.map(b => b.y + b.height));
		bodyBand = {
			x: minX,
			y: minY,
			width: Math.max(1e-6, maxX - minX),
			height: Math.max(1e-6, maxY - minY),
		};
	}

	return { typicalBodyFontSize, typicalBodyLineHeight, bodyBand };
}

function isDisplayOnlyCoverPage(
	page: Extract<InventoryPage, { status: 'ok' }>,
	typicalBodyFontSize: number,
): boolean {
	const bodyRegions = page.regions.filter(
		r => r.kind !== 'noise' && !inTopMargin(r.bbox) && !inBottomMargin(r.bbox),
	);
	if (bodyRegions.length === 0) return false;
	const hasStructuralBodyContent = bodyRegions.some(
		r =>
			r.kind === 'table' ||
			r.kind === 'code' ||
			r.kind === 'equation' ||
			r.kind === 'footnote' ||
			r.kind === 'caption' ||
			(r.kind === 'prose' &&
				(r.lines.length >= 2 ||
					((regionMaxFontSize(r) ?? typicalBodyFontSize) <= typicalBodyFontSize * 1.15 &&
						regionText(r).split(/\s+/).length >= 5))),
	);
	if (hasStructuralBodyContent) return false;
	return bodyRegions.some(r => {
		const font = regionMaxFontSize(r);
		return r.kind === 'heading' || (font !== undefined && font >= typicalBodyFontSize * 1.35);
	});
}

function isMarginBandForBook(
	bbox: NormalizedBBox,
	bodyBand: NormalizedBBox,
): 'top-margin' | 'bottom-margin' | undefined {
	// Derive effective header/footer limits from the inferred body band while
	// respecting sensible page-edge bounds.
	const topLimit = Math.min(TOP_MARGIN_MAX_Y, Math.max(0.08, bodyBand.y - 0.005));
	const bottomLimit = Math.max(
		BOTTOM_MARGIN_MIN_Y,
		Math.min(0.92, bodyBand.y + bodyBand.height + 0.005),
	);
	if (inTopMargin(bbox, topLimit)) return 'top-margin';
	if (inBottomMargin(bbox, bottomLimit)) return 'bottom-margin';
	return undefined;
}

/**
 * Cluster items by vertical proximity (within `yTol`) and per-parity horizontal
 * slot consistency so a single outlier cannot poison an otherwise consistent
 * recurring cluster.
 */
function findConsistentClusters<
	T extends { page: number; y: number; slot: 'left' | 'center' | 'right' },
>(items: readonly T[], yTol: number): T[][] {
	const sorted = [...items].sort((a, b) => a.y - b.y || a.page - b.page);
	const yClusters: T[][] = [];
	for (const item of sorted) {
		const target = yClusters.find(c => {
			const minY = Math.min(...c.map(x => x.y));
			const maxY = Math.max(...c.map(x => x.y));
			return Math.max(maxY, item.y) - Math.min(minY, item.y) <= yTol;
		});
		if (target) target.push(item);
		else yClusters.push([item]);
	}

	const valid: T[][] = [];
	for (const cluster of yClusters) {
		// Within a vertical band, enforce one dominant slot per page parity (even/odd).
		const pickDominantByParity = (parityItems: T[]): T[] => {
			const bySlot = new Map<string, T[]>();
			for (const it of parityItems) {
				const arr = bySlot.get(it.slot) ?? [];
				arr.push(it);
				bySlot.set(it.slot, arr);
			}
			let best: T[] = [];
			for (const arr of bySlot.values()) {
				const uniqueP = new Set(arr.map(x => x.page)).size;
				const bestP = new Set(best.map(x => x.page)).size;
				if (uniqueP > bestP) best = arr;
			}
			return best;
		};
		const evens = pickDominantByParity(cluster.filter(x => x.page % 2 === 0));
		const odds = pickDominantByParity(cluster.filter(x => x.page % 2 === 1));
		const combined = [...evens, ...odds];
		if (new Set(combined.map(x => x.page)).size >= 2) {
			valid.push(combined);
		}
	}
	return valid;
}

function detectPrintedFolios(
	okPages: readonly Extract<InventoryPage, { status: 'ok' }>[],
	typicalBodyFontSize: number,
	bodyBand: NormalizedBBox,
): {
	folioRegionIds: Map<
		string,
		{ entry: PrintedPageEntry; supportingPages: number[]; band: 'top-margin' | 'bottom-margin' }
	>;
	embeddedFolioByRegionId: Map<string, { label: string; titleText: string }>;
	printedByPdfPage: Map<number, PrintedPageEntry>;
} {
	type Candidate = {
		page: number;
		region: InventoryRegion;
		band: 'top-margin' | 'bottom-margin';
		y: number;
		slot: 'left' | 'center' | 'right';
		label: string;
		numericValue: number;
		format: 'arabic' | 'roman';
		standalone: boolean;
		titleText?: string;
	};

	const candidates: Candidate[] = [];
	for (const page of okPages) {
		for (const region of page.regions) {
			if (region.kind === 'noise' || region.kind === 'footnote' || region.kind === 'table') {
				continue;
			}
			if (region.marks.length > 0 || region.lines.length !== 1) continue;
			const band = isMarginBandForBook(region.bbox, bodyBand);
			if (!band) continue;
			const font = regionMaxFontSize(region);
			if (font !== undefined && font >= typicalBodyFontSize * 1.25) continue;

			const raw = rawRegionText(region);
			const standalone = parseFolioToken(raw);
			if (standalone) {
				candidates.push({
					page: page.page,
					region,
					band,
					y: region.bbox.y,
					slot: horizontalSlot(region.bbox),
					...standalone,
					standalone: true,
				});
			} else {
				const embedded = parseEmbeddedEdgeFolio(raw);
				if (embedded) {
					candidates.push({
						page: page.page,
						region,
						band,
						y: region.bbox.y,
						slot: horizontalSlot(region.bbox),
						...embedded.folio,
						standalone: false,
						titleText: embedded.titleText,
					});
				}
			}
		}
	}

	// Group by (band, format, offset = numericValue - pdfPage), cluster by
	// vertical & per-parity slot consistency, and rank by highest page support.
	type Progression = {
		band: 'top-margin' | 'bottom-margin';
		format: 'arabic' | 'roman';
		offset: number;
		items: Candidate[];
		supportingPages: number[];
	};
	const byKey = new Map<string, Candidate[]>();
	for (const cand of candidates) {
		const offset = cand.numericValue - cand.page;
		const key = `${cand.band}:${cand.format}:${offset}`;
		const list = byKey.get(key) ?? [];
		list.push(cand);
		byKey.set(key, list);
	}

	const progressions: Progression[] = [];
	for (const group of byKey.values()) {
		for (const cluster of findConsistentClusters(group, 0.04)) {
			const supportingPages = [...new Set(cluster.map(c => c.page))].sort((a, b) => a - b);
			const first = cluster[0];
			if (!first) continue;
			progressions.push({
				band: first.band,
				format: first.format,
				offset: first.numericValue - first.page,
				items: cluster,
				supportingPages,
			});
		}
	}

	// Highest support wins conflicts when two offset hypotheses touch the same page.
	progressions.sort((a, b) => b.supportingPages.length - a.supportingPages.length);

	const folioRegionIds = new Map<
		string,
		{ entry: PrintedPageEntry; supportingPages: number[]; band: 'top-margin' | 'bottom-margin' }
	>();
	const embeddedFolioByRegionId = new Map<string, { label: string; titleText: string }>();
	const printedByPdfPage = new Map<number, PrintedPageEntry>();
	const establishedOffsets: {
		format: 'arabic' | 'roman';
		offset: number;
		supportingPages: number[];
	}[] = [];

	for (const prog of progressions) {
		const unclaimedItems = prog.items.filter(item => !printedByPdfPage.has(item.page));
		const unclaimedPages = [...new Set(unclaimedItems.map(i => i.page))].sort((a, b) => a - b);
		if (unclaimedPages.length < 2) continue;

		establishedOffsets.push({
			format: prog.format,
			offset: prog.offset,
			supportingPages: unclaimedPages,
		});
		for (const item of unclaimedItems) {
			// Enforce at most ONE winning folio per PDF page.
			if (printedByPdfPage.has(item.page)) continue;
			const entry: PrintedPageEntry = {
				pdfPage: item.page,
				printedLabel: item.label,
				numericValue: item.numericValue,
				format: item.format,
				sourceRegionId: item.region.id,
			};
			printedByPdfPage.set(item.page, entry);
			if (item.standalone) {
				folioRegionIds.set(item.region.id, {
					entry,
					supportingPages: unclaimedPages,
					band: item.band,
				});
			} else if (item.titleText) {
				embeddedFolioByRegionId.set(item.region.id, {
					label: item.label,
					titleText: item.titleText,
				});
			}
		}
	}

	// Allow a single-page folio shifted to the opposite margin on a chapter-opening
	// page (e.g. bottom folio on opening page while body pages use top folios)
	// when it uniquely matches an already-proven (format, offset) progression.
	for (const cand of candidates) {
		if (!cand.standalone || printedByPdfPage.has(cand.page)) continue;
		const offset = cand.numericValue - cand.page;
		const match = establishedOffsets.find(
			est => est.format === cand.format && est.offset === offset,
		);
		if (!match) continue;
		const entry: PrintedPageEntry = {
			pdfPage: cand.page,
			printedLabel: cand.label,
			numericValue: cand.numericValue,
			format: cand.format,
			sourceRegionId: cand.region.id,
		};
		printedByPdfPage.set(cand.page, entry);
		folioRegionIds.set(cand.region.id, {
			entry,
			supportingPages: [...new Set([...match.supportingPages, cand.page])].sort((a, b) => a - b),
			band: cand.band,
		});
	}

	return { folioRegionIds, embeddedFolioByRegionId, printedByPdfPage };
}

type RunningMatterClassification = {
	category: 'running-header' | 'running-footer';
	reason: string;
	evidence: LayoutEvidence;
};

function detectRunningMatter(
	okPages: readonly Extract<InventoryPage, { status: 'ok' }>[],
	typicalBodyFontSize: number,
	bodyBand: NormalizedBBox,
	folioRegionIds: ReadonlySet<string>,
	embeddedFolioByRegionId: ReadonlyMap<string, { label: string; titleText: string }>,
): Map<string, RunningMatterClassification> {
	type RunningCandidate = {
		page: number;
		region: InventoryRegion;
		band: 'top-margin' | 'bottom-margin';
		normalizedText: string;
		y: number;
		slot: 'left' | 'center' | 'right';
	};

	const candidates: RunningCandidate[] = [];
	for (const page of okPages) {
		if (isDisplayOnlyCoverPage(page, typicalBodyFontSize)) continue;

		for (const region of page.regions) {
			if (folioRegionIds.has(region.id)) continue;
			if (
				region.kind === 'noise' ||
				region.kind === 'footnote' ||
				region.kind === 'table' ||
				region.kind === 'figure' ||
				region.kind === 'equation' ||
				region.kind === 'code' ||
				region.kind === 'caption' ||
				region.kind === 'heading'
			) {
				continue;
			}
			const maxFont = regionMaxFontSize(region);
			if (maxFont !== undefined && maxFont >= typicalBodyFontSize * 1.2) continue;
			if (region.marks.length > 0 || region.lines.length !== 1) continue;

			const band = isMarginBandForBook(region.bbox, bodyBand);
			if (!band) continue;

			// Use proven embedded-folio title text if this region carried a verified
			// edge folio; otherwise use exact normalized text without stripping numbers
			// so distinct notes like "See Appendix 1" / "See Appendix 2" stay distinct!
			const embedded = embeddedFolioByRegionId.get(region.id);
			const baseText = embedded ? embedded.titleText : regionText(region);
			const normalizedText = baseText.replace(/\s+/g, ' ').trim().toLowerCase();
			if (!normalizedText || normalizedText.length > 100) continue;

			candidates.push({
				page: page.page,
				region,
				band,
				normalizedText,
				y: region.bbox.y,
				slot: horizontalSlot(region.bbox),
			});
		}
	}

	const grouped = new Map<string, RunningCandidate[]>();
	for (const cand of candidates) {
		const key = `${cand.band}:${cand.normalizedText}`;
		const list = grouped.get(key) ?? [];
		list.push(cand);
		grouped.set(key, list);
	}

	const excluded = new Map<
		string,
		{
			category: 'running-header' | 'running-footer';
			reason: string;
			evidence: LayoutEvidence;
		}
	>();

	for (const group of grouped.values()) {
		for (const cluster of findConsistentClusters(group, 0.03)) {
			const uniquePages = [...new Set(cluster.map(c => c.page))].sort((a, b) => a - b);
			const allEven = uniquePages.every(p => p % 2 === 0);
			const allOdd = uniquePages.every(p => p % 2 === 1);
			let parity: 'even' | 'odd' | 'all' = 'all';
			if (allEven) parity = 'even';
			else if (allOdd) parity = 'odd';

			const first = cluster[0];
			if (!first) continue;
			const category = first.band === 'top-margin' ? 'running-header' : 'running-footer';
			let parityLabel = '';
			if (parity === 'even') parityLabel = 'alternating verso ';
			else if (parity === 'odd') parityLabel = 'alternating recto ';
			const roleLabel = category === 'running-header' ? 'running header' : 'running footer';

			for (const item of cluster) {
				excluded.set(item.region.id, {
					category,
					reason: `Proven ${parityLabel}${roleLabel} recurring at consistent ${item.band} across pages ${uniquePages.join(', ')}`,
					evidence: {
						band: item.band,
						supportingPages: uniquePages,
						parity,
						normalizedText: item.normalizedText,
					},
				});
			}
		}
	}

	return excluded;
}

/**
 * Count effective horizontal body columns from kept meaningful regions only
 * (never counting side-by-side excluded margin furniture as a second column).
 */
function countBodyColumns(meaningfulRegions: readonly InventoryRegion[]): number {
	const bodyRegions = meaningfulRegions.filter(
		r => !inTopMargin(r.bbox) && !inBottomMargin(r.bbox),
	);
	if (bodyRegions.length < 2) return 1;

	let maxCols = 1;
	for (const region of bodyRegions) {
		const y0 = region.bbox.y;
		const y1 = region.bbox.y + region.bbox.height;
		const overlapping = bodyRegions
			.filter(other => {
				const oy0 = other.bbox.y;
				const oy1 = other.bbox.y + other.bbox.height;
				return Math.min(y1, oy1) - Math.max(y0, oy0) > 0.005;
			})
			.sort((a, b) => a.bbox.x - b.bbox.x);

		let cols = 0;
		let curEnd = -1;
		for (const item of overlapping) {
			if (cols === 0 || item.bbox.x > curEnd + 0.04) {
				cols++;
				curEnd = item.bbox.x + item.bbox.width;
			} else {
				curEnd = Math.max(curEnd, item.bbox.x + item.bbox.width);
			}
		}
		if (cols > maxCols) maxCols = cols;
	}
	return maxCols;
}

/**
 * Rebuild relationships over kept meaningful regions scoped strictly to
 * `selectedPages`, preventing dangling links to excluded or context-only items.
 */
function rebuildSelectedRelationships(
	pages: PageLayoutResult[],
	runningMatter: ReadonlyMap<string, RunningMatterClassification>,
): void {
	const okPages = pages.filter(
		(p): p is Extract<PageLayoutResult, { status: 'ok' }> => p.status === 'ok',
	);
	const keptIdSet = new Set(okPages.flatMap(p => p.meaningfulRegions.map(r => r.id)));
	const topHeadingCounts = new Map<string, number>();
	for (const page of okPages) {
		for (const region of page.meaningfulRegions) {
			if (region.kind !== 'heading' || region.bbox.y > 0.45) continue;
			const key = regionText(region).replace(/\s+/g, ' ').trim().toLowerCase();
			if (key) topHeadingCounts.set(key, (topHeadingCounts.get(key) ?? 0) + 1);
		}
	}
	const isSectionOpeningHeading = (region: InventoryRegion): boolean => {
		if (region.kind !== 'heading' || region.bbox.y > 0.45) return false;
		const key = regionText(region).replace(/\s+/g, ' ').trim().toLowerCase();
		return (topHeadingCounts.get(key) ?? 0) < 2;
	};
	const isProvenRunningMatter = (region: InventoryRegion): boolean => runningMatter.has(region.id);

	for (const page of okPages) {
		const regions = page.meaningfulRegions;
		for (let i = 0; i < regions.length; i++) {
			const region = regions[i];
			if (!region) continue;
			// Retain valid non-precedes relationships (e.g. footnote, same-page caption)
			// that target a kept region on a selected page.
			const preserved: InventoryRelationship[] = region.relationships.filter(
				rel =>
					rel.relation !== 'precedes' &&
					rel.relation !== 'continues' &&
					keptIdSet.has(rel.targetRegionId),
			);
			const next = regions[i + 1];
			if (next) {
				preserved.push({
					relation: 'precedes',
					targetPage: page.page,
					targetRegionId: next.id,
				});
			}
			region.relationships = preserved;
		}
	}

	// Recompute cross-page caption and continuation links over meaningful regions
	// of consecutive selected pages. Retained margin text stays in the inventory;
	// proven recurring margins do not interrupt body-code continuation.
	for (let i = 0; i < okPages.length - 1; i++) {
		const prev = okPages[i];
		const next = okPages[i + 1];
		if (!prev || !next || next.page !== prev.page + 1) continue;
		let continuationPrev: InventoryRegion | undefined;
		for (let regionIndex = prev.meaningfulRegions.length - 1; regionIndex >= 0; regionIndex--) {
			const region = prev.meaningfulRegions[regionIndex];
			if (region && !isProvenRunningMatter(region)) {
				continuationPrev = region;
				break;
			}
		}
		const continuationCandidates = next.meaningfulRegions.filter(
			region => !isProvenRunningMatter(region),
		);
		const captionNext = continuationCandidates[0];
		const continuationIndex = continuationCandidates.findIndex(
			region => !isSectionOpeningHeading(region),
		);
		const continuationNext = continuationCandidates[continuationIndex];
		const openingHeadingBeforeCode =
			continuationIndex > 0 &&
			continuationCandidates.slice(0, continuationIndex).some(isSectionOpeningHeading);
		if (
			(continuationPrev?.kind === 'figure' || continuationPrev?.kind === 'table') &&
			captionNext?.kind === 'caption' &&
			!continuationPrev.relationships.some(r => r.relation === 'caption')
		) {
			continuationPrev.relationships.push({
				relation: 'caption',
				targetPage: next.page,
				targetRegionId: captionNext.id,
			});
		}

		if (continuationPrev?.kind === 'code' && continuationNext?.kind === 'code') {
			const startsIndented = (continuationNext.lines[0]?.leadingSpaces ?? 0) > 0;
			const nearBoundary =
				continuationPrev.bbox.y + continuationPrev.bbox.height >= 0.7 ||
				continuationNext.bbox.y <= 0.25;
			const lastCodeLine = continuationPrev.lines.at(-1)?.nativeText?.trim() ?? '';
			const previousCodeIsExplicitlyIncomplete =
				/[=,+*/%&|^.([{:]$/.test(lastCodeLine) ||
				/^(?:if|for|while|switch|catch|with)\b.*\)\s*$/.test(lastCodeLine);
			const strongContinuation = startsIndented && previousCodeIsExplicitlyIncomplete;
			if (openingHeadingBeforeCode ? strongContinuation : startsIndented || nearBoundary) {
				continuationPrev.relationships.push({
					relation: 'continues',
					targetPage: next.page,
					targetRegionId: continuationNext.id,
				});
			}
		}
	}
}

/**
 * Select lightweight representative context pages around a partial page selection
 * without requiring whole-book OCR. Distributes neighbor probes fairly across
 * non-contiguous selections and returns `[]` for an empty selection.
 */
export function selectRepresentativeContextPages(
	totalPages: number,
	selectedPages: readonly number[],
	limit = DEFAULT_CONTEXT_SAMPLE_LIMIT,
): number[] {
	if (totalPages <= 0 || limit <= 0 || selectedPages.length === 0) return [];
	const validSelected = selectedPages.filter(p => Number.isInteger(p) && p >= 1 && p <= totalPages);
	if (validSelected.length === 0) return [];

	const context: number[] = [];
	const seen = new Set<number>(validSelected);

	const tryAdd = (p: number): void => {
		if (context.length >= limit) return;
		if (p >= 1 && p <= totalPages && !seen.has(p)) {
			seen.add(p);
			context.push(p);
		}
	};

	// Outer loop over delta so every selected page gets immediate same-parity and
	// opposite-parity neighbors even in non-contiguous selections.
	for (const delta of [-2, 2, -1, 1, -4, 4]) {
		for (const p of validSelected) {
			tryAdd(p + delta);
		}
	}

	if (context.length < limit) {
		const step = Math.max(1, Math.floor(totalPages / (limit + 1)));
		for (let p = 1; p <= totalPages && context.length < limit; p += step) {
			tryAdd(p);
		}
	}

	return context.sort((a, b) => a - b);
}

/**
 * Classify recurring page furniture, folios, opening headings, noise, and blank
 * pages across an already-built source inventory, returning decisions strictly
 * for `selectedPages`.
 */
export function classifyBookLayout(
	inventory: InventoryDocument,
	selectedPages?: readonly number[],
): BookLayoutResult {
	const targetSelected =
		selectedPages === undefined
			? [...inventory.selectedPages]
			: [...new Set(selectedPages)].sort((a, b) => a - b);
	const selectedSet = new Set(targetSelected);
	const contextOnlyPages = inventory.selectedPages.filter(p => !selectedSet.has(p));

	const okPages = inventory.pages.filter(
		(p): p is Extract<InventoryPage, { status: 'ok' }> => p.status === 'ok',
	);

	const { typicalBodyFontSize, typicalBodyLineHeight, bodyBand } = computeBodyMetrics(okPages);
	const { folioRegionIds, embeddedFolioByRegionId, printedByPdfPage } = detectPrintedFolios(
		okPages,
		typicalBodyFontSize,
		bodyBand,
	);
	const runningMatter = detectRunningMatter(
		okPages,
		typicalBodyFontSize,
		bodyBand,
		new Set(folioRegionIds.keys()),
		embeddedFolioByRegionId,
	);

	const pageByNumber = new Map(inventory.pages.map(p => [p.page, p]));
	const pages: PageLayoutResult[] = [];
	const openingHeadings: OpeningHeadingEntry[] = [];
	const sections: LayoutSection[] = [];

	for (const pageNumber of targetSelected) {
		const invPage = pageByNumber.get(pageNumber);
		if (!invPage || invPage.status === 'error') {
			pages.push({
				page: pageNumber,
				status: 'error',
				error: invPage?.status === 'error' ? invPage.error : `Page ${pageNumber} was not inspected`,
				meaningfulRegions: [],
				excludedRegions: [],
				decisions: [],
			});
			continue;
		}

		const meaningfulRegions: InventoryRegion[] = [];
		let hasFirstNonRunningMeaningful = false;
		const excludedRegions: Extract<PageLayoutResult, { status: 'ok' }>['excludedRegions'] = [];
		const decisions: RegionLayoutDecision[] = [];

		for (const region of invPage.regions) {
			if (region.kind === 'noise') {
				const decision: Extract<RegionLayoutDecision, { action: 'exclude' }> = {
					regionId: region.id,
					page: pageNumber,
					originalKind: region.kind,
					resolvedKind: 'noise',
					action: 'exclude',
					category: 'noise',
					reason: 'Isolated scanner speck with no neighboring text or structure',
					evidence: { band: 'body', supportingPages: [pageNumber] },
				};
				decisions.push(decision);
				excludedRegions.push({ region, decision });
				continue;
			}

			if (isOuterEdgeBindingMark(region)) {
				const decision: Extract<RegionLayoutDecision, { action: 'exclude' }> = {
					regionId: region.id,
					page: pageNumber,
					originalKind: region.kind,
					resolvedKind: 'noise',
					action: 'exclude',
					category: 'binding-mark',
					reason: 'High-aspect pixel strip pressed against the outer physical page edge',
					evidence: { band: 'outer-edge', supportingPages: [pageNumber] },
				};
				decisions.push(decision);
				excludedRegions.push({ region: { ...region, kind: 'noise' }, decision });
				continue;
			}

			const folio = folioRegionIds.get(region.id);
			if (folio) {
				const decision: Extract<RegionLayoutDecision, { action: 'exclude' }> = {
					regionId: region.id,
					page: pageNumber,
					originalKind: region.kind,
					resolvedKind: 'folio',
					action: 'exclude',
					category: 'folio',
					reason: `Separated printed folio "${folio.entry.printedLabel}" progressing monotonically across pages ${folio.supportingPages.join(', ')}`,
					evidence: {
						band: folio.band,
						supportingPages: folio.supportingPages,
						printedLabel: folio.entry.printedLabel,
					},
				};
				decisions.push(decision);
				excludedRegions.push({ region: { ...region, kind: 'folio' }, decision });
				continue;
			}

			const running = runningMatter.get(region.id);
			if (running) {
				// Repetition and position establish a candidate, not that the
				// source text is disposable. Keep it until independently justified.
				const keptRegion: InventoryRegion = {
					...region,
					ambiguous: true,
					order: meaningfulRegions.length,
					relationships: [...region.relationships],
				};
				decisions.push({
					regionId: keptRegion.id,
					page: pageNumber,
					originalKind: region.kind,
					resolvedKind: region.kind,
					action: 'keep',
				});
				meaningfulRegions.push(keptRegion);
				continue;
			}

			// Detect and promote opening headings using book-wide body typography.
			let resolvedKind = region.kind;
			const isFirstNonRunningMeaningful = !hasFirstNonRunningMeaningful;
			hasFirstNonRunningMeaningful = true;
			const text = regionText(region);
			const font = regionMaxFontSize(region);
			const lineHeight = regionMaxLineHeight(region);
			const largerThanBookBody =
				(font !== undefined && font >= typicalBodyFontSize * 1.2) ||
				(font === undefined &&
					lineHeight !== undefined &&
					lineHeight >= typicalBodyLineHeight * 1.35);

			if (
				resolvedKind === 'prose' &&
				isFirstNonRunningMeaningful &&
				region.bbox.y <= 0.35 &&
				region.lines.length === 1 &&
				largerThanBookBody &&
				text.length <= 90 &&
				!/[.!?]$/.test(text)
			) {
				resolvedKind = 'heading';
			}

			const keptRegion: InventoryRegion = {
				...region,
				kind: resolvedKind,
				order: meaningfulRegions.length,
				relationships: [...region.relationships],
			};

			if (resolvedKind === 'heading' && isFirstNonRunningMeaningful && region.bbox.y <= 0.45) {
				openingHeadings.push({ page: pageNumber, regionId: keptRegion.id, text });
			}

			decisions.push({
				regionId: keptRegion.id,
				page: pageNumber,
				originalKind: region.kind,
				resolvedKind,
				action: 'keep',
			});
			meaningfulRegions.push(keptRegion);
		}

		// Record layout section over post-exclusion body columns, never merging
		// across uninspected page gaps.
		const colCount = countBodyColumns(meaningfulRegions);
		const prevSec = sections.at(-1);
		const contiguousSameLayout =
			prevSec !== undefined &&
			pageNumber === prevSec.endPage + 1 &&
			prevSec.columnCount === colCount &&
			Math.abs(prevSec.widthPt - invPage.widthPt) <= 2 &&
			Math.abs(prevSec.heightPt - invPage.heightPt) <= 2;
		if (contiguousSameLayout && prevSec) {
			prevSec.endPage = pageNumber;
		} else {
			sections.push({
				startPage: pageNumber,
				endPage: pageNumber,
				columnCount: colCount,
				widthPt: invPage.widthPt,
				heightPt: invPage.heightPt,
			});
		}

		const printedEntry = printedByPdfPage.get(pageNumber);
		const blankPageExclusion =
			meaningfulRegions.length === 0
				? {
						category: 'blank-paper' as const,
						reason:
							excludedRegions.length > 0
								? 'Blank paper containing only excluded scanner noise or page furniture'
								: 'Blank paper with no visible ink regions',
						supportingRegionIds: excludedRegions.map(e => e.region.id),
					}
				: undefined;

		pages.push({
			page: pageNumber,
			status: 'ok',
			...(printedEntry !== undefined ? { printedLabel: printedEntry.printedLabel } : {}),
			...(blankPageExclusion !== undefined ? { blankPageExclusion } : {}),
			meaningfulRegions,
			excludedRegions,
			decisions,
		});
	}

	rebuildSelectedRelationships(pages, runningMatter);

	// Export printedPages scoped strictly to selectedPages so context-only
	// region IDs are never leaked.
	const printedPages = [...printedByPdfPage.values()]
		.filter(entry => selectedSet.has(entry.pdfPage))
		.sort((a, b) => a.pdfPage - b.pdfPage);

	return {
		version: LAYOUT_CONTEXT_VERSION,
		pdfSha256: inventory.pdfSha256,
		totalPages: inventory.totalPages,
		selectedPages: targetSelected,
		contextOnlyPages,
		profile: {
			typicalBodyFontSize,
			typicalBodyLineHeight,
			bodyBand,
			sections,
			openingHeadings,
			printedPages,
		},
		pages,
	};
}

/**
 * Inspect selected PDF pages alongside lightweight representative context pages
 * (when scanning a partial range) to classify book-wide furniture vs. meaningful
 * content without whole-book OCR.
 */
export async function analyzeBookLayout(
	pdfInput: string | Buffer,
	options: BookLayoutOptions = {},
): Promise<BookLayoutResult> {
	const pdf = typeof pdfInput === 'string' ? readFileSync(resolveFilePath(pdfInput)) : pdfInput;
	const pdfSha256 = fingerprint(pdf);
	const doc = openPdfDocument(pdf);
	const totalPages = doc.pages.length;

	const selectedPages =
		options.pages === undefined || options.pages === 'all'
			? Array.from({ length: totalPages }, (_, idx) => idx + 1)
			: [...new Set(options.pages)].sort((a, b) => a - b);

	const contextPages =
		selectedPages.length > 0 && selectedPages.length < totalPages
			? selectRepresentativeContextPages(
					totalPages,
					selectedPages,
					options.contextSampleLimit ?? DEFAULT_CONTEXT_SAMPLE_LIMIT,
				)
			: [];

	const pagesToInspect = [...new Set([...selectedPages, ...contextPages])].sort((a, b) => a - b);
	const inventory = await buildSourceInventoryFromDocument(doc, pdfSha256, {
		...options,
		pages: pagesToInspect,
	});

	return classifyBookLayout(inventory, selectedPages);
}
