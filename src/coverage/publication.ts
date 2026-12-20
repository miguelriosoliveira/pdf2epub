import type { PageDocument } from '../types/domain.ts';
import type { SourceInventoryInput } from './matcher.ts';
import { parsePackagedEpub, verifyPackagedEpub } from './packaging.ts';
import type { WorkspaceCoverageInspection } from './provenance.ts';
import { evaluatePublicationPolicy, type PublicationPolicyEvaluation } from './report.ts';

export type DecideEpubPublicationOptions = {
	epub: Uint8Array | Buffer;
	inspection: WorkspaceCoverageInspection;
	pages: readonly PageDocument[];
	chapterCount: number;
	expectedAssets: ReadonlyMap<string, Uint8Array>;
	allowUnreviewed: boolean;
	draft: boolean;
	fallbackAvailable?: boolean;
	workspacePages: readonly PageDocument[];
	fallbackTitle: string;
	inventory?: SourceInventoryInput;
};

export type EpubPublicationDecision = {
	evaluation: PublicationPolicyEvaluation;
};

export async function decideEpubPublication(
	options: DecideEpubPublicationOptions,
): Promise<EpubPublicationDecision> {
	if (
		options.inspection.status === 'current' &&
		!options.inventory &&
		!options.inspection.inventory
	) {
		throw new Error('Cannot verify publication without the canonical source inventory.');
	}
	const packagedVerification =
		options.inspection.status === 'legacy'
			? await parsePackagedEpub(options.epub, { expectedAssets: options.expectedAssets })
			: await verifyPackagedEpub({
					epub: options.epub,
					inventory:
						options.inventory ??
						(options.inspection.status === 'current' && options.inspection.inventory
							? options.inspection.inventory
							: { selectedPages: [], regions: [] }),
					expectedAssets: options.expectedAssets,
					workspacePages: options.workspacePages,
					fallbackTitle: options.fallbackTitle,
				});

	const evaluation = evaluatePublicationPolicy({
		inspection: options.inspection,
		pages: options.pages,
		chapterCount: options.chapterCount,
		allowUnreviewed: options.allowUnreviewed,
		draft: options.draft,
		...(options.fallbackAvailable !== undefined
			? { fallbackAvailable: options.fallbackAvailable }
			: {}),
		packagedVerification,
	});

	return { evaluation };
}
