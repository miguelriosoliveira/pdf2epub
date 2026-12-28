import { existsSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadAllPageDocuments, readBookManifest } from '../markdown/page-serializer.ts';
import type { BookManifest, PageDocument } from '../types/domain.ts';
import { refreshWorkspaceEvidenceFromSource } from './evidence.ts';
import type { SourceInventoryInput } from './matcher.ts';
import { parsePackagedEpub, verifyPackagedEpub } from './packaging.ts';
import { inspectWorkspaceCoverage, type WorkspaceCoverageInspection } from './provenance.ts';
import {
	type DraftNoticeEntry,
	evaluatePublicationPolicy,
	type PublicationPolicyEvaluation,
} from './report.ts';
import { fingerprintPdf } from './store.ts';

export type EpubPublicationArtifact = {
	buffer: Uint8Array | Buffer;
	expectedAssets: ReadonlyMap<string, Uint8Array>;
	chapterCount: number;
	stitchedCrossPageParagraphs: number;
};

export type RenderEpubPublicationArtifact = (input: {
	inspection: WorkspaceCoverageInspection;
	draftNotices: readonly DraftNoticeEntry[];
	manifest: BookManifest;
	pages: readonly PageDocument[];
}) => Promise<EpubPublicationArtifact>;

export type EpubPublicationPhase = 'epubRender' | 'packagedEpubVerification';
export type EpubPublicationPhaseTimingObserver = (
	phase: EpubPublicationPhase,
	durationMs: number,
	verifiedPageCount?: number,
) => void;

export type DecideEpubPublicationOptions = {
	bookDir: string;
	allowUnreviewed: boolean;
	draft: boolean;
	fallbackAvailable?: boolean;
	inventory?: SourceInventoryInput;
	/** Optional timing observer for profiling the render and mandatory package-verification phases. */
	onPhaseTiming?: EpubPublicationPhaseTimingObserver;
	renderArtifact: RenderEpubPublicationArtifact;
};

type EpubPublicationResultBase = {
	artifact: EpubPublicationArtifact;
	coverage: WorkspaceCoverageInspection;
	evaluation: PublicationPolicyEvaluation;
	isDraft: boolean;
	manifest: BookManifest;
	pages: readonly PageDocument[];
};

export type AllowedEpubPublicationResult = EpubPublicationResultBase & {
	allowed: true;
	decision: Exclude<PublicationPolicyEvaluation['decision'], 'blocked'>;
};

export type BlockedEpubPublicationResult = EpubPublicationResultBase & {
	allowed: false;
	decision: 'blocked';
	isDraft: false;
};

export type EpubPublicationResult = AllowedEpubPublicationResult | BlockedEpubPublicationResult;

export function assertEpubPublicationResult(
	result: EpubPublicationResult,
): asserts result is EpubPublicationResult {
	const evaluation = result.evaluation;
	if (!evaluation || evaluation.report.publicationDecision !== evaluation.decision) {
		throw new Error('Inconsistent EPUB publication decision at the workspace/artifact boundary.');
	}
	const allowedMatchesDecision = result.allowed === (result.decision !== 'blocked');
	const allowedStateIsValid = result.allowed
		? evaluation.allowed &&
			evaluation.decision !== 'blocked' &&
			result.decision === evaluation.decision
		: !evaluation.allowed &&
			(evaluation.decision === 'blocked' || evaluation.decision === 'draft-only') &&
			result.decision === 'blocked';
	const draftMatchesDecision =
		result.isDraft === (result.decision === 'draft-only') && result.isDraft === evaluation.isDraft;
	if (!allowedMatchesDecision || !allowedStateIsValid || !draftMatchesDecision) {
		throw new Error('Inconsistent EPUB publication decision at the workspace/artifact boundary.');
	}
}

async function prepareWorkspaceInspection(bookDir: string): Promise<WorkspaceCoverageInspection> {
	const initialCoverage = inspectWorkspaceCoverage(bookDir);
	if (initialCoverage.status === 'current' && !initialCoverage.unverified) {
		const sourcePdf = readBookManifest(bookDir).sourcePdf;
		if (existsSync(sourcePdf)) {
			try {
				if ((await fingerprintPdf(sourcePdf)) === initialCoverage.manifest.pdfSha256) {
					return initialCoverage;
				}
			} catch {
				// Fall through to the full refresh path so it can return its existing source error.
			}
		}
	}
	const needsCanonicalInventoryMigration =
		initialCoverage.status === 'damaged' &&
		initialCoverage.details.startsWith('Canonical source inventory is ');
	if (initialCoverage.status === 'current' || needsCanonicalInventoryMigration) {
		const refreshed = await refreshWorkspaceEvidenceFromSource(bookDir, {
			preferPersistedInventory: true,
			deferMissingSourceToPublicationPolicy: true,
		});
		if (!refreshed.ok) {
			throw new Error(`Could not refresh current coverage evidence: ${refreshed.details}`);
		}
	}
	return inspectWorkspaceCoverage(bookDir);
}

async function evaluateArtifact(
	options: DecideEpubPublicationOptions,
	inspection: WorkspaceCoverageInspection,
	artifact: EpubPublicationArtifact,
	draft: boolean,
	manifest: BookManifest,
	pages: readonly PageDocument[],
): Promise<PublicationPolicyEvaluation> {
	if (inspection.status === 'current' && !options.inventory && !inspection.inventory) {
		throw new Error('Cannot verify publication without the canonical source inventory.');
	}
	const packageVerificationStart = performance.now();
	let packagedVerification:
		| Awaited<ReturnType<typeof parsePackagedEpub>>
		| Awaited<ReturnType<typeof verifyPackagedEpub>>;
	let verifiedPageCount = 0;
	try {
		packagedVerification =
			inspection.status === 'legacy'
				? await parsePackagedEpub(artifact.buffer, { expectedAssets: artifact.expectedAssets })
				: await verifyPackagedEpub({
						epub: artifact.buffer,
						inventory:
							options.inventory ??
							(inspection.status === 'current' && inspection.inventory
								? inspection.inventory
								: { selectedPages: [], regions: [] }),
						expectedAssets: artifact.expectedAssets,
						workspacePages: pages,
						fallbackTitle: manifest.title,
					});
		const verificationInventory =
			options.inventory ?? (inspection.status === 'current' ? inspection.inventory : undefined);
		const findingCount =
			'verified' in packagedVerification
				? (packagedVerification.verified?.findings.length ?? 0)
				: 0;
		if (packagedVerification.packageStatus === 'valid' && findingCount === 0) {
			verifiedPageCount = verificationInventory?.selectedPages.length ?? 0;
		}
	} finally {
		options.onPhaseTiming?.(
			'packagedEpubVerification',
			performance.now() - packageVerificationStart,
			verifiedPageCount,
		);
	}

	return evaluatePublicationPolicy({
		inspection,
		pages,
		chapterCount: artifact.chapterCount,
		allowUnreviewed: options.allowUnreviewed,
		draft,
		...(options.fallbackAvailable !== undefined
			? { fallbackAvailable: options.fallbackAvailable }
			: {}),
		packagedVerification,
	});
}

export async function decideEpubPublication(
	options: DecideEpubPublicationOptions,
): Promise<EpubPublicationResult> {
	const coverage = await prepareWorkspaceInspection(options.bookDir);
	const manifest = readBookManifest(options.bookDir);
	const pages = loadAllPageDocuments(options.bookDir);
	if (pages.length === 0) {
		throw new Error(`No page Markdown files found in ${options.bookDir}/pages`);
	}
	const render = async (input: Parameters<RenderEpubPublicationArtifact>[0]) => {
		const renderStart = performance.now();
		try {
			return await options.renderArtifact(input);
		} finally {
			options.onPhaseTiming?.('epubRender', performance.now() - renderStart);
		}
	};
	let artifact = await render({
		inspection: coverage,
		draftNotices: [],
		manifest,
		pages,
	});
	let evaluation = await evaluateArtifact(
		options,
		coverage,
		artifact,
		Boolean(options.draft),
		manifest,
		pages,
	);

	if (evaluation.allowed && evaluation.isDraft && evaluation.draftNotices.length > 0) {
		artifact = await render({
			inspection: coverage,
			draftNotices: evaluation.draftNotices,
			manifest,
			pages,
		});
		evaluation = await evaluateArtifact(options, coverage, artifact, true, manifest, pages);
	}

	let result: EpubPublicationResult;
	if (evaluation.allowed) {
		if (evaluation.decision === 'blocked') {
			throw new Error('Inconsistent EPUB publication decision at the workspace/artifact boundary.');
		}
		result = {
			allowed: true,
			decision: evaluation.decision,
			artifact,
			coverage,
			evaluation,
			isDraft: evaluation.isDraft,
			manifest,
			pages,
		};
	} else {
		result = {
			allowed: false,
			decision: 'blocked',
			artifact,
			coverage,
			evaluation,
			isDraft: false,
			manifest,
			pages,
		};
	}
	assertEpubPublicationResult(result);
	return result;
}
