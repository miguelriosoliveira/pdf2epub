import { z } from 'zod';
import type { PageDocument } from '../types/domain.ts';
import type { HeadingStyleSchema } from './heading-hierarchy.ts';

const LIST_MARKER = /^(?:[-*+•]|\d{1,9}[.)])[ \t]+/u;
const EXERCISE_MARKER = /^\d{1,3}(?:\.\d{1,3})+[ \t]+/u;
const LABEL = /^([^:*_`\\\r\n]{3,84}:)[ \t]+(\S[\s\S]*)$/u;
const QUOTED_EXAMPLE = /^[\p{L}][\p{L} -]{1,32}:[ \t]+(?:"[^\r\n]+"|“[^\r\n]+”)$/u;

export const ProseStyleSchema = z.object({
	id: z.string().regex(/^p\d+-b\d+$/),
	page: z.number().int().positive(),
	kind: z.literal('prose-style'),
	quote: z.boolean(),
	italic: z.boolean().optional(),
	label: z.enum(['italic', 'bold']).optional(),
});
type ProseStyle = z.infer<typeof ProseStyleSchema>;
type HeadingStyle = z.infer<typeof HeadingStyleSchema>;

function proseLabel(source: string) {
	const exercise = EXERCISE_MARKER.exec(source)?.[0];
	const lead = exercise ?? LIST_MARKER.exec(source)?.[0];
	const match = lead ? LABEL.exec(source.slice(lead.length)) : null;
	return lead && match?.[1] && match[2] && /\p{L}/u.test(match[1]) && !/\][([]/.test(match[1])
		? {
				marker: lead.trim(),
				text: match[1],
				after: match[2],
				...(exercise ? { exercise: true } : {}),
			}
		: undefined;
}

export function selectProseStyleProbes(documents: readonly PageDocument[]) {
	return documents.flatMap(document =>
		document.blocks.flatMap(block => {
			if (block.bbox.width <= 0 || block.bbox.height <= 0) return [];
			const label = proseLabel(block.text);
			if (
				block.kind !== 'paragraph' &&
				!(block.kind === 'heading' && block.headingLevel === 2 && label?.exercise)
			)
				return [];
			const quote =
				block.kind === 'paragraph' &&
				!LIST_MARKER.test(block.text) &&
				!/^(?:>|!\[)/.test(block.text) &&
				block.bbox.width >= 0.45 &&
				block.bbox.height >= 0.025 &&
				block.bbox.x <= 0.29;
			const italicExample = block.bbox.height <= 0.025 && QUOTED_EXAMPLE.test(block.text);
			return label || quote || italicExample
				? [
						{
							id: block.id,
							page: document.frontmatter.page,
							kind: 'prose-style' as const,
							bbox: block.bbox,
							label,
							quote,
							italicExample,
						},
					]
				: [];
		}),
	);
}

function attachListParagraphs(blocks: PageDocument['blocks']): void {
	for (let index = 0; index < blocks.length; index += 1) {
		const item = blocks[index];
		if (item?.kind !== 'paragraph' || item.confidence.flagged) continue;
		const marker = LIST_MARKER.exec(item.text)?.[0];
		if (!marker || marker.length > 6) continue;
		let end = index + 1;
		let prior = item;
		while (end < blocks.length) {
			const child = blocks[end];
			if (
				child?.kind !== 'paragraph' ||
				child.confidence.flagged ||
				LIST_MARKER.test(child.text) ||
				/^(?:>|!\[)/.test(child.text) ||
				child.bbox.x - item.bbox.x < 0.012 ||
				child.bbox.x - item.bbox.x > 0.07 ||
				child.bbox.y < prior.bbox.y + prior.bbox.height - 0.01 ||
				child.bbox.y - (prior.bbox.y + prior.bbox.height) > 0.025
			)
				break;
			prior = child;
			end += 1;
		}
		const next = blocks[end];
		if (
			end === index + 1 ||
			next?.kind !== 'paragraph' ||
			!LIST_MARKER.test(next.text) ||
			Math.abs(next.bbox.x - item.bbox.x) > 0.015 ||
			next.bbox.y < prior.bbox.y + prior.bbox.height - 0.01 ||
			next.bbox.y - (prior.bbox.y + prior.bbox.height) > 0.025
		)
			continue;
		const indent = ' '.repeat(marker.length);
		for (const child of blocks.splice(index + 1, end - index - 1)) {
			item.text += `\n\n${child.text
				.split('\n')
				.map(line => (line.trim() ? indent + line : ''))
				.join('\n')}`;
		}
	}
}

export function applyProseStyles(
	documents: readonly PageDocument[],
	prose: readonly ProseStyle[],
	headings: readonly HeadingStyle[],
): void {
	const styles = new Map(prose.map(style => [style.id, style]));
	const italics = new Set(headings.filter(style => style.italic).map(style => style.id));
	for (const { frontmatter, blocks } of documents) {
		for (const block of blocks) {
			const style = styles.get(block.id);
			const label =
				style?.page === frontmatter.page && style.label ? proseLabel(block.text) : undefined;
			if (
				label?.exercise &&
				style?.label === 'bold' &&
				(block.kind === 'paragraph' || (block.kind === 'heading' && block.headingLevel === 2))
			) {
				block.kind = 'paragraph';
				delete block.headingLevel;
				block.text = `${label.marker} **${label.text}** ${label.after}`;
				continue;
			}
			if (block.kind === 'heading' && (block.headingLevel ?? 0) >= 3 && italics.has(block.id)) {
				if (!/[*_`[\]\\]/.test(block.text)) block.text = `*${block.text}*`;
			}
			if (block.kind !== 'paragraph') continue;
			if (style?.page === frontmatter.page) {
				if (style.quote && !block.text.startsWith('>')) {
					block.text = block.text
						.split(/\r?\n/)
						.map(line => (line ? `> ${line}` : '>'))
						.join('\n');
					continue;
				}
				if (style.italic && QUOTED_EXAMPLE.test(block.text)) block.text = `*${block.text}*`;
				if (label && !label.exercise) {
					const marker = style.label === 'italic' ? '_' : '**';
					block.text = `${label.marker === '•' ? '-' : label.marker} ${marker}${label.text}${marker} ${label.after}`;
				}
			}
			block.text = block.text.replace(/^•[ \t]+/, '- ');
		}
		attachListParagraphs(blocks);
	}
}
