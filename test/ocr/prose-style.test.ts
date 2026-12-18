import { expect, it } from 'vitest';
import { parsePageDocument, serializePageDocument } from '../../src/markdown/page-serializer.ts';
import { applyProseStyles, selectProseStyleProbes } from '../../src/ocr/prose-style.ts';
import type { PageDocument, TextBlock } from '../../src/types/domain.ts';
import { renderMarkdownPreview } from '../../src/web/markdown-preview.ts';

function page(entries: [TextBlock['kind'], string][]): PageDocument {
	return {
		frontmatter: {
			page: 4,
			status: 'clean',
			confidence: 1,
			flaggedBlocks: 0,
			continuesFromPrev: false,
			continuesToNext: false,
		},
		blocks: entries.map(([kind, text], index) => ({
			id: `p4-b${index + 1}`,
			kind,
			headingLevel: kind === 'heading' ? 4 : undefined,
			text,
			bbox: { x: 0.11, y: 0.25, width: 0.64, height: 0.06 },
			confidence: { flagged: false, reasons: [], composite: 1, ocr: 1, dictionary: 1, garble: 1 },
		})),
	};
}

it('renders source emphasis and margin notes while preserving the text', () => {
	const document = page([
		['paragraph', '- First label: Keep the body plain.'],
		['paragraph', '• Second label: Keep this body plain too.'],
		['paragraph', '“First sentence.\nAnother sentence.”'],
		['heading', 'Smaller label'],
		['paragraph', 'Mixed with “an inline quote” in ordinary prose.'],
	]);
	const jobs = selectProseStyleProbes([document]);
	expect(jobs[0]).toMatchObject({ id: 'p4-b1', label: { text: 'First label:' }, quote: false });
	expect(jobs[2]).toMatchObject({ id: 'p4-b3', quote: true });
	const findings = [
		{ id: 'p4-b1', page: 4, kind: 'prose-style' as const, quote: false, label: 'italic' as const },
		{ id: 'p4-b2', page: 4, kind: 'prose-style' as const, quote: false, label: 'bold' as const },
		{ id: 'p4-b3', page: 4, kind: 'prose-style' as const, quote: true },
	];
	const headings = [
		{
			id: 'p4-b4',
			page: 4,
			kind: 'heading' as const,
			italic: true,
			triangle: false,
			stemHeight: 0.01,
		},
	];
	applyProseStyles([document], findings, headings);
	applyProseStyles([document], findings, headings);
	const markdown = serializePageDocument(document);
	expect(markdown).toContain('> “First sentence.\n> Another sentence.”');
	const html = renderMarkdownPreview(markdown);
	expect(html).toContain('<ul>');
	expect(html).toContain('<em>First label:</em> Keep the body plain.');
	expect(html).toContain('<strong>Second label:</strong> Keep this body plain too.');
	expect(html).toContain('<blockquote>');
	expect(html).toContain('<h4><em>Smaller label</em></h4>');
	expect(html).toContain('<p>Mixed with “an inline quote” in ordinary prose.</p>');
});

it('keeps existing Markdown, code, and figure blocks out of prose style detection', () => {
	const document = page([
		['paragraph', '- _Explicit style:_ Text.'],
		['paragraph', '> Existing quote.'],
		['code', '- Not prose: echo hello'],
		['paragraph', '![Figure](figures/page-0004-figure-01.png)'],
	]);
	expect(selectProseStyleProbes([document])).toEqual([]);
	const before = serializePageDocument(document);
	applyProseStyles([document], [], []);
	expect(serializePageDocument(document)).toBe(before);
});

it('keeps indented continuation paragraphs attached through a review save', () => {
	const document = page([
		['paragraph', '- First item.'],
		['paragraph', '- Second item.'],
		['paragraph', 'Indented paragraph one.'],
		['paragraph', 'Indented paragraph two.'],
		['paragraph', '- Last item.'],
		['paragraph', 'Separate paragraph.'],
	]);
	document.blocks.forEach((block, index) => {
		block.bbox = {
			x: index === 2 || index === 3 ? 0.135 : 0.11,
			y: 0.2 + index * 0.047,
			width: 0.65,
			height: 0.04,
		};
	});
	applyProseStyles([document], [], []);
	const review = parsePageDocument(serializePageDocument(document));
	review.frontmatter.status = 'reviewed';
	const saved = serializePageDocument(review);
	const html = renderMarkdownPreview(saved);
	expect(review.blocks[0]?.text).toContain(
		'- Second item.\n\n  Indented paragraph one.\n\n  Indented paragraph two.',
	);
	expect(html).toMatch(
		/<li>\s*<p>Second item\.<\/p>\s*<p>Indented paragraph one\.<\/p>\s*<p>Indented paragraph two\.<\/p>\s*<\/li>/,
	);
	expect(html).toMatch(/<\/ul>\s*<p>Separate paragraph\.<\/p>/);
});

it('keeps the numbered marker and formats the label or complete quoted example', () => {
	const document = page([
		['paragraph', '1. First role [short label]: The rest stays plain.'],
		['paragraph', 'Example: "Can you describe a project?"'],
	]);
	applyProseStyles(
		[document],
		[
			{ id: 'p4-b1', page: 4, kind: 'prose-style', quote: false, label: 'bold' },
			{ id: 'p4-b2', page: 4, kind: 'prose-style', quote: false, italic: true },
		],
		[],
	);
	expect(document.blocks.map(block => block.text)).toEqual([
		'1. **First role [short label]:** The rest stays plain.',
		'*Example: "Can you describe a project?"*',
	]);
});

it('formats visually confirmed exercise labels as prose and preserves unconfirmed headings', () => {
	const document = page([
		['heading', '2.4 Rotation: Explain how the matrix is rotated.'],
		['heading', '2.5 An actual heading: Cases and examples'],
	]);
	for (const block of document.blocks) block.headingLevel = 2;
	expect(selectProseStyleProbes([document])).toHaveLength(2);
	applyProseStyles(
		[document],
		[{ id: 'p4-b1', page: 4, kind: 'prose-style', quote: false, label: 'bold' }],
		[],
	);
	expect(document.blocks).toMatchObject([
		{ kind: 'paragraph', text: '2.4 **Rotation:** Explain how the matrix is rotated.' },
		{ kind: 'heading', headingLevel: 2 },
	]);
	expect(document.blocks[0]?.headingLevel).toBeUndefined();
});
