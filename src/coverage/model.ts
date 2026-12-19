import { z } from 'zod';
import { NormalizedBBoxSchema, OcrEngineSchema } from '../types/domain.ts';

const Version = z.literal(1);
const Page = z.number().int().positive();
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Label = z.string().regex(/\S/);
const Checkpoint = z.enum(['extraction', 'transformation', 'packaging']);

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
		kind: z.enum([
			'prose',
			'heading',
			'code',
			'table',
			'equation',
			'figure',
			'caption',
			'footnote',
			'annotation',
			'running-matter',
			'folio',
			'decoration',
			'noise',
			'unknown',
		]),
		relationships: z.array(z.strictObject({ relation: Label, page: Page, regionId: Label })),
		outputs: z.array(
			z.strictObject({
				location: Label,
				sourceRange: Range.optional(),
				outputRange: Range.optional(),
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
