import { z } from 'zod';
import {
	CoverageRegionKindSchema,
	NormalizedBBoxSchema,
	OcrEngineSchema,
} from '../types/domain.ts';

const Version = z.literal(1);
const Page = z.number().int().positive();
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Label = z.string().regex(/\S/);
const Checkpoint = z.enum(['extraction', 'transformation', 'packaging']);

export { CoverageRegionKindSchema };

export const CoverageManifestSchema = z.strictObject({
	version: Version,
	pdfSha256: Sha256,
	selectedPages: z
		.array(Page)
		.min(1)
		.refine(pages => new Set(pages).size === pages.length, 'Duplicate PDF page')
		.transform(pages => pages.sort((a, b) => a - b)),
	engine: OcrEngineSchema,
	engineVersion: Label,
	configSha256: Sha256,
	verifierVersion: Label,
	pageStorage: z.enum(['snapshot-v1', 'snapshot-v1-alt']).optional(),
});
export type CoverageManifest = z.infer<typeof CoverageManifestSchema>;

// OCR may supply empty placeholder boxes. They are not measured source regions.
const Bounds = NormalizedBBoxSchema.strict().refine(
	({ x, y, width, height }) => x + width > x && y + height > y && x + width <= 1 && y + height <= 1,
	'Expected a nonempty rectangle inside the visible page',
);

const Disposition = z.discriminatedUnion('state', [
	z.strictObject({ state: z.literal('verified'), evidence: Label }),
	z.strictObject({ state: z.literal('preserved'), evidence: Label }),
	z.strictObject({ state: z.literal('excluded'), reason: Label }),
	z.strictObject({
		state: z.literal('user-modified'),
		acknowledged: z.literal(true),
		reason: Label,
	}),
	z.strictObject({ state: z.literal('uncertain'), reason: Label }),
	z.strictObject({ state: z.literal('missing'), reason: Label }),
	z.strictObject({ state: z.literal('conflicting'), reason: Label }),
	z.strictObject({ state: z.literal('unverified') }),
]);
export type CoverageDisposition = z.infer<typeof Disposition>;

const Observation = z.strictObject({
	source: Label,
	version: Label,
	bbox: Bounds,
	// Keep verbatim text, including whitespace, empty lines and printed mistakes.
	text: z.string(),
});

const RecoveryAttempt = z.strictObject({
	checkpoint: Checkpoint,
	strategy: Label,
	reason: Label,
	observations: z.array(Observation),
	outcome: Label,
	nextAction: Label,
});

// Half-open offsets into a region reading or an output item, for splits and joins.
const Range = z
	.strictObject({ start: z.number().int().nonnegative(), end: z.number().int() })
	.refine(({ start, end }) => start < end, 'Empty or reversed range');

const Region = z
	.strictObject({
		id: Label,
		bbox: Bounds,
		order: z.number().int().nonnegative(),
		kind: CoverageRegionKindSchema,
		relationships: z.array(z.strictObject({ relation: Label, page: Page, regionId: Label })),
		outputs: z.array(
			z.strictObject({
				location: Label,
				sourceRange: Range.optional(),
				outputRange: Range.optional(),
				assetPath: Label.optional(),
				fallbackReason: Label.optional(),
			}),
		),
		observations: z.array(Observation),
		recovery: z.array(RecoveryAttempt).max(3),
		disposition: Disposition,
	})
	.refine(
		region =>
			!['verified', 'preserved'].includes(region.disposition.state) || region.outputs.length > 0,
		'Represented regions require an output link',
	);
export type CoverageRegion = z.infer<typeof Region>;

export const CoveragePageSchema = z
	.strictObject({
		version: Version,
		manifestSha256: Sha256,
		page: Page,
		printedLabel: Label.optional(),
		checkpoint: Checkpoint,
		contributors: z.array(z.strictObject({ page: Page, contentSha256: Sha256 })),
		regions: z.array(Region),
		// Unsupported output can exist even on a blank page, without a source box.
		outputFindings: z.array(
			z.strictObject({
				location: Label,
				candidatePage: Page.optional(),
				checkpoint: Checkpoint,
				reason: Label,
			}),
		),
	})
	.refine(
		({ regions }) => new Set(regions.map(r => r.id)).size === regions.length,
		'Duplicate source region ID',
	)
	.refine(({ page, contributors, regions }) => {
		const pages = new Set(contributors.map(c => c.page));
		return (
			pages.size === contributors.length &&
			pages.has(page) &&
			regions.every(r => r.relationships.every(link => pages.has(link.page)))
		);
	}, 'Expected one fingerprint per contributing page, including linked pages');
export type CoveragePage = z.infer<typeof CoveragePageSchema>;

export const CoverageSnapshotSchema = z.strictObject({
	version: Version,
	manifestSha256: Sha256,
	pages: z.array(CoveragePageSchema).min(1),
});
export type CoverageSnapshot = z.infer<typeof CoverageSnapshotSchema>;

export const TableCellSpanSchema = z.strictObject({
	row: z.number().int().nonnegative(),
	col: z.number().int().nonnegative(),
	rowSpan: z.number().int().positive(),
	colSpan: z.number().int().positive(),
});
export type TableCellSpan = z.infer<typeof TableCellSpanSchema>;

export const SourceLineEvidenceSchema = z.strictObject({
	bbox: NormalizedBBoxSchema.optional(),
	nativeText: z.string().optional(),
	leadingSpaces: z.number().int().nonnegative().optional(),
	fontSize: z.number().positive().optional(),
});
export type SourceLineEvidence = z.infer<typeof SourceLineEvidenceSchema>;

export const SourceRelationshipSchema = z.strictObject({
	relation: z.enum(['precedes', 'footnote', 'caption', 'continues']),
	targetPage: Page,
	targetRegionId: Label,
});
export type SourceRelationship = z.infer<typeof SourceRelationshipSchema>;

export const SourceRegionInputSchema = z
	.strictObject({
		id: Label,
		page: Page,
		order: z.number().int().nonnegative(),
		kind: CoverageRegionKindSchema,
		bbox: NormalizedBBoxSchema.strict(),
		column: z.number().int().nonnegative().optional(),
		lines: z.array(SourceLineEvidenceSchema),
		expectedLineCount: z.number().int().positive().optional(),
		marks: z
			.array(
				z.strictObject({
					kind: z.string(),
					bbox: NormalizedBBoxSchema.strict(),
				}),
			)
			.optional(),
		relationships: z.array(SourceRelationshipSchema),
		ambiguous: z.boolean().optional(),
		excluded: z
			.strictObject({
				category: z.string().optional(),
				reason: Label,
			})
			.optional(),
		headingLevel: z.number().int().min(1).max(6).optional(),
		expectInNavigation: z.boolean().optional(),
		expectedSectionHref: z.string().optional(),
		tableSpans: z.array(TableCellSpanSchema).optional(),
		uncertainClassification: z.boolean().optional(),
	})
	.refine(
		region =>
			region.bbox.width > 0 &&
			region.bbox.height > 0 &&
			region.bbox.x + region.bbox.width <= 1 &&
			region.bbox.y + region.bbox.height <= 1,
		'Expected a nonempty source region inside the visible page',
	);
export type SourceRegionInput = z.infer<typeof SourceRegionInputSchema>;

export const SourceInventorySchema = z.strictObject({
	selectedPages: z.array(Page).min(1),
	printedLabels: z.record(z.string(), Label).optional(),
	regions: z.array(SourceRegionInputSchema),
	pageFailures: z.array(z.strictObject({ page: Page, reason: Label })).optional(),
});
export type SourceInventoryInput = z.infer<typeof SourceInventorySchema>;

export const StoredSourceInventorySchema = z.strictObject({
	version: Version,
	manifestSha256: Sha256,
	inventory: SourceInventorySchema,
});
export type StoredSourceInventory = z.infer<typeof StoredSourceInventorySchema>;
