import { createHash } from 'node:crypto';
import type { CheckpointOutputItem, OutputLink } from './matcher.ts';

export type FidelitySampleKind = 'random' | 'difficult';

export type ProseFidelitySegment = {
	id: string;
	sample: FidelitySampleKind;
	referenceText: string;
} & (
	| { disposition: 'text'; outputText: string }
	| { disposition: 'verified-image-fallback' }
	| { disposition: 'missing' }
);

export type ProseFidelityGroupScore = {
	segments: number;
	missingSegments: number;
	referenceCharacters: number;
	textRenderedReferenceCharacters: number;
	verifiedImageFallbackReferenceCharacters: number;
	editDistance: number;
	characterAccuracy: number | null;
	selectableProseCoverage: number | null;
	verifiedImageFallbackShare: number | null;
	zeroTextFailure: boolean;
};

export type ProseFidelityScore = {
	overall: ProseFidelityGroupScore;
	bySample: Record<FidelitySampleKind, ProseFidelityGroupScore>;
};

export type ExactFidelityRegion = {
	id: string;
	sample: FidelitySampleKind;
	kind: 'code' | 'math' | 'table';
	referenceText: string;
	outputText?: string;
	verifiedImageFallback?: boolean;
};

export type ExactFidelityGroupScore = {
	total: number;
	matched: number;
	missing: number;
	changed: number;
	verifiedImageFallbacks: number;
	matchRate: number | null;
	preservationRate: number | null;
};

export type ExactFidelityScore = {
	overall: ExactFidelityGroupScore;
	byKind: Record<'code' | 'math' | 'table', ExactFidelityGroupScore>;
	bySample: Record<FidelitySampleKind, ExactFidelityGroupScore>;
	byKindAndSample: Record<
		'code' | 'math' | 'table',
		Record<FidelitySampleKind, ExactFidelityGroupScore>
	>;
};

export type FidelityCliResult = { exitCode: number; peakRssBytes: number | null };

export type FidelityBuildResult = FidelityCliResult & {
	normalBuildSucceeded: boolean;
	usedDraftForDiagnostics: boolean;
	artifactPath: string;
};

function maxKnownPeakRss(normal: number | null, draft: number | null): number | null {
	if (normal === null) return draft;
	if (draft === null) return normal;
	return Math.max(normal, draft);
}

function characterAccuracy(
	hasReferenceText: boolean,
	zeroTextFailure: boolean,
	scoredReferenceCharacters: number,
	editDistance: number,
): number | null {
	if (!hasReferenceText) return null;
	if (zeroTextFailure) return 0;
	if (scoredReferenceCharacters <= 0) return null;
	return Math.max(0, 1 - editDistance / scoredReferenceCharacters);
}

/** Bind a report to the tracked working diff and the exact untracked implementation files. */
export function fingerprintImplementation(
	trackedDiff: string,
	files: readonly { path: string; contents: string | Uint8Array }[],
): string {
	const hash = createHash('sha256');
	hash.update(trackedDiff);
	for (const file of [...files].sort((left, right) => left.path.localeCompare(right.path))) {
		hash.update('\0');
		hash.update(file.path);
		hash.update('\0');
		hash.update(file.contents);
	}
	return hash.digest('hex');
}

/** Use the ordinary build as the acceptance path; use draft output only for failed-build diagnostics. */
export async function buildFidelityArtifact(
	workspace: string,
	epubPath: string,
	draftEpubPath: string,
	run: (args: readonly string[]) => Promise<FidelityCliResult>,
): Promise<FidelityBuildResult> {
	const normal = await run(['build', workspace, '--out', epubPath]);
	if (normal.exitCode === 0) {
		return {
			...normal,
			normalBuildSucceeded: true,
			usedDraftForDiagnostics: false,
			artifactPath: epubPath,
		};
	}
	const draft = await run(['build', workspace, '--out', draftEpubPath, '--draft']);
	return {
		exitCode: draft.exitCode,
		peakRssBytes: maxKnownPeakRss(normal.peakRssBytes, draft.peakRssBytes),
		normalBuildSucceeded: false,
		usedDraftForDiagnostics: draft.exitCode === 0,
		artifactPath: draftEpubPath,
	};
}

export type PackagedRegionTextSource = {
	id: string;
	outputs: readonly OutputLink[];
	verifiedImageFallback: boolean;
};

export type PackagedRegionTextObservation = {
	regionId: string;
	outputText: string | null;
	verifiedImageFallback: boolean;
};

const SAMPLE_KINDS: readonly FidelitySampleKind[] = ['random', 'difficult'];
const EXACT_KINDS = ['code', 'math', 'table'] as const;

/** Normalize only Unicode canonical composition and whitespace reflow in prose. */
export function normalizeProseForScoring(text: string): string {
	return text.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

/** Keep code and math whitespace intact; NFC removes only canonical Unicode differences. */
export function normalizeExactRegionForScoring(text: string): string {
	return text.normalize('NFC');
}

/** Read mapped source text from parsed EPUB blocks, preserving the verifier's output ranges. */
export function collectPackagedRegionText(
	regions: readonly PackagedRegionTextSource[],
	packagedItems: readonly CheckpointOutputItem[],
): PackagedRegionTextObservation[] {
	const itemByLocation = new Map(packagedItems.map(item => [item.location, item]));
	return regions.map(region => {
		const pieces: string[] = [];
		for (const link of region.outputs) {
			const item = itemByLocation.get(link.location);
			if (!item) continue;
			const text = item.text ?? item.lines.join('\n');
			pieces.push(
				link.outputRange ? text.slice(link.outputRange.start, link.outputRange.end) : text,
			);
		}
		return {
			regionId: region.id,
			outputText: pieces.length === 0 ? null : pieces.join('\n'),
			verifiedImageFallback: region.verifiedImageFallback,
		};
	});
}

function codePointEditDistance(leftText: string, rightText: string): number {
	let left = Array.from(leftText);
	let right = Array.from(rightText);

	let prefix = 0;
	while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
		prefix += 1;
	}
	if (prefix > 0) {
		left = left.slice(prefix);
		right = right.slice(prefix);
	}

	let suffix = 0;
	while (
		suffix < left.length &&
		suffix < right.length &&
		left[left.length - suffix - 1] === right[right.length - suffix - 1]
	) {
		suffix += 1;
	}
	if (suffix > 0) {
		left = left.slice(0, left.length - suffix);
		right = right.slice(0, right.length - suffix);
	}

	if (left.length === 0) return right.length;
	if (right.length === 0) return left.length;
	if (left.length > right.length) [left, right] = [right, left];

	let previous = Array.from({ length: left.length + 1 }, (_, index) => index);
	let current = new Array<number>(left.length + 1);

	for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
		current[0] = rightIndex;
		for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
			const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
			current[leftIndex] = Math.min(
				(previous[leftIndex] ?? Number.POSITIVE_INFINITY) + 1,
				(current[leftIndex - 1] ?? Number.POSITIVE_INFINITY) + 1,
				(previous[leftIndex - 1] ?? Number.POSITIVE_INFINITY) + substitutionCost,
			);
		}
		[previous, current] = [current, previous];
	}

	return previous[left.length] ?? Number.POSITIVE_INFINITY;
}

function scoreProseGroup(segments: readonly ProseFidelitySegment[]): ProseFidelityGroupScore {
	let referenceCharacters = 0;
	let textRenderedReferenceCharacters = 0;
	let verifiedImageFallbackReferenceCharacters = 0;
	let editDistance = 0;
	let missingSegments = 0;

	for (const segment of segments) {
		const reference = normalizeProseForScoring(segment.referenceText);
		const referenceLength = Array.from(reference).length;
		referenceCharacters += referenceLength;

		if (segment.disposition === 'verified-image-fallback') {
			verifiedImageFallbackReferenceCharacters += referenceLength;
			continue;
		}

		if (segment.disposition === 'missing') {
			missingSegments += 1;
			editDistance += referenceLength;
			continue;
		}

		const output = normalizeProseForScoring(segment.outputText);
		const outputLength = Array.from(output).length;
		textRenderedReferenceCharacters += Math.min(referenceLength, outputLength);
		editDistance += codePointEditDistance(reference, output);
	}

	const scoredReferenceCharacters = referenceCharacters - verifiedImageFallbackReferenceCharacters;
	const hasReferenceText = referenceCharacters > 0;
	const zeroTextFailure = hasReferenceText && textRenderedReferenceCharacters === 0;

	return {
		segments: segments.length,
		missingSegments,
		referenceCharacters,
		textRenderedReferenceCharacters,
		verifiedImageFallbackReferenceCharacters,
		editDistance,
		characterAccuracy: characterAccuracy(
			hasReferenceText,
			zeroTextFailure,
			scoredReferenceCharacters,
			editDistance,
		),
		selectableProseCoverage: hasReferenceText
			? textRenderedReferenceCharacters / referenceCharacters
			: null,
		verifiedImageFallbackShare: hasReferenceText
			? verifiedImageFallbackReferenceCharacters / referenceCharacters
			: null,
		zeroTextFailure,
	};
}

/** Score annotated prose, counting missing text as deletions and excluding verified fallbacks from accuracy. */
export function scoreProseSegments(segments: readonly ProseFidelitySegment[]): ProseFidelityScore {
	const bySample = Object.fromEntries(
		SAMPLE_KINDS.map(sample => [
			sample,
			scoreProseGroup(segments.filter(segment => segment.sample === sample)),
		]),
	) as Record<FidelitySampleKind, ProseFidelityGroupScore>;

	return { overall: scoreProseGroup(segments), bySample };
}

function scoreExactGroup(regions: readonly ExactFidelityRegion[]): ExactFidelityGroupScore {
	let matched = 0;
	let missing = 0;
	let changed = 0;
	let verifiedImageFallbacks = 0;

	for (const region of regions) {
		if (region.verifiedImageFallback) {
			verifiedImageFallbacks += 1;
		} else if (region.outputText === undefined) {
			missing += 1;
		} else if (
			normalizeExactRegionForScoring(region.referenceText) ===
			normalizeExactRegionForScoring(region.outputText)
		) {
			matched += 1;
		} else {
			changed += 1;
		}
	}

	const total = regions.length;
	return {
		total,
		matched,
		missing,
		changed,
		verifiedImageFallbacks,
		matchRate: total === 0 ? null : matched / total,
		preservationRate: total === 0 ? null : (matched + verifiedImageFallbacks) / total,
	};
}

/** Compare annotated code, math, and table signatures exactly after NFC normalization. */
export function scoreExactRegions(regions: readonly ExactFidelityRegion[]): ExactFidelityScore {
	const byKind = Object.fromEntries(
		EXACT_KINDS.map(kind => [
			kind,
			scoreExactGroup(regions.filter(region => region.kind === kind)),
		]),
	) as Record<'code' | 'math' | 'table', ExactFidelityGroupScore>;
	const bySample = Object.fromEntries(
		SAMPLE_KINDS.map(sample => [
			sample,
			scoreExactGroup(regions.filter(region => region.sample === sample)),
		]),
	) as Record<FidelitySampleKind, ExactFidelityGroupScore>;
	const byKindAndSample = Object.fromEntries(
		EXACT_KINDS.map(kind => [
			kind,
			Object.fromEntries(
				SAMPLE_KINDS.map(sample => [
					sample,
					scoreExactGroup(
						regions.filter(region => region.kind === kind && region.sample === sample),
					),
				]),
			) as Record<FidelitySampleKind, ExactFidelityGroupScore>,
		]),
	) as ExactFidelityScore['byKindAndSample'];

	return { overall: scoreExactGroup(regions), byKind, bySample, byKindAndSample };
}

/** Deterministically choose the ten source-reviewed random pages from a book's body-page pool. */
export function selectSeededRandomBodyPages(
	randomSeed: string,
	bookId: string,
	candidatePages: readonly number[],
): number[] {
	return [...new Set(candidatePages)]
		.sort((left, right) => {
			const leftHash = createHash('sha256')
				.update(`${randomSeed}\0${bookId}\0${left}`)
				.digest('hex');
			const rightHash = createHash('sha256')
				.update(`${randomSeed}\0${bookId}\0${right}`)
				.digest('hex');
			if (leftHash < rightHash) return -1;
			if (leftHash > rightHash) return 1;
			return left - right;
		})
		.slice(0, 10)
		.sort((left, right) => left - right);
}
