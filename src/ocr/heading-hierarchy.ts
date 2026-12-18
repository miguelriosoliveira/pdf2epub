import { z } from 'zod';
import type { PageDocument } from '../types/domain.ts';

const SECTION_MARKER = /^[▶►▸]/u;

export const HeadingStyleSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('heading'),
	triangle: z.boolean(),
	italic: z.boolean(),
	stemHeight: z.number().positive().max(1),
});
type HeadingStyle = z.infer<typeof HeadingStyleSchema>;

export function headingContextPages(
	documents: readonly PageDocument[],
	styles: readonly HeadingStyle[],
): number[] {
	const selected = new Set(documents.map(document => document.frontmatter.page));
	const italicHeadings = new Set(
		styles.filter(style => style.italic && !style.triangle).map(style => style.id),
	);
	return documents.flatMap(({ frontmatter: { page }, blocks }) => {
		if (page <= 1 || selected.has(page - 1)) return [];
		const heading = blocks.find(block => block.kind === 'heading');
		return heading?.headingLevel === 2 &&
			!SECTION_MARKER.test(heading.text) &&
			italicHeadings.has(heading.id)
			? [page - 1]
			: [];
	});
}

export function selectHeadingProbes(documents: readonly PageDocument[]) {
	return documents.flatMap(document =>
		document.blocks.flatMap(block =>
			block.kind === 'heading' &&
			block.headingLevel === 2 &&
			block.bbox.width >= 0.04 &&
			block.bbox.height > 0 &&
			block.bbox.height <= 0.06 &&
			/\p{L}/u.test(block.text)
				? [
						{
							id: block.id,
							page: document.frontmatter.page,
							kind: 'heading' as const,
							bbox: block.bbox,
						},
					]
				: [],
		),
	);
}

export function applyHeadingHierarchy(
	documents: readonly PageDocument[],
	styles: readonly HeadingStyle[],
): void {
	const byId = new Map(styles.map(style => [style.id, style]));
	const ordered = [...documents].sort((a, b) => a.frontmatter.page - b.frontmatter.page);
	let section:
		| { height: number; stemHeight?: number | undefined; hasSubheading: boolean }
		| undefined;
	let previousPage = 0;

	for (const { frontmatter, blocks } of ordered) {
		if (frontmatter.page !== previousPage + 1) section = undefined;
		previousPage = frontmatter.page;
		for (const block of blocks) {
			if (block.kind !== 'heading') continue;
			const { headingLevel, bbox } = block;
			if (headingLevel === 1) section = undefined;
			if (headingLevel !== 2) {
				if (section && headingLevel === 3) section.hasSubheading = true;
				continue;
			}

			const candidate = byId.get(block.id);
			const style = candidate?.page === frontmatter.page ? candidate : undefined;
			const hasMarker = SECTION_MARKER.test(block.text);
			if (hasMarker || style?.triangle) {
				if (!hasMarker && /^[\p{L}\p{N}"'“‘]/u.test(block.text)) {
					block.text = `▶ ${block.text}`;
				}
				section = { height: bbox.height, stemHeight: style?.stemHeight, hasSubheading: false };
				continue;
			}

			if (
				!section ||
				!style ||
				bbox.height > section.height * (section.stemHeight ? 0.96 : 0.92) ||
				(section.stemHeight && style.stemHeight > section.stemHeight * 0.915)
			) {
				section = undefined;
				continue;
			}
			// A smaller italic label can sit beneath the last smaller bold heading.
			block.headingLevel = style.italic && section.hasSubheading ? 4 : 3;
			section.hasSubheading = true;
		}
	}
}
