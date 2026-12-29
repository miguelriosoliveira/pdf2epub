import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	loadAllPageDocuments,
	parsePageDocument,
	serializePageDocument,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

describe('Markdown round-trip serialization', () => {
	it('serializes and parses page-NNNN.md preserving frontmatter and @flagged annotations', () => {
		const sampleDoc: PageDocument = {
			frontmatter: {
				page: 42,
				status: 'needs-review',
				confidence: 0.64,
				flaggedBlocks: 1,
				continuesFromPrev: true,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p42-b1',
					kind: 'paragraph',
					text: 'carried over from page 41 cleanly.',
					bbox: { x: 0.1, y: 0.12, width: 0.8, height: 0.04 },
					confidence: {
						composite: 0.96,
						ocr: 0.97,
						dictionary: 0.95,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p42-b2',
					kind: 'paragraph',
					text: 'The mansc1pt was discovcred in the l1brary.',
					bbox: { x: 0.11, y: 0.34, width: 0.78, height: 0.12 },
					confidence: {
						composite: 0.64,
						ocr: 0.68,
						dictionary: 0.55,
						garble: 0.7,
						flagged: true,
						reasons: ['ocr:0.68', 'oov:3(mansc1pt,discovcred,l1brary)', 'garble:2'],
					},
				},
			],
		};

		const markdown = serializePageDocument(sampleDoc);
		expect(markdown).toContain('page: 42');
		expect(markdown).toContain('<!-- @flagged id="p42-b2"');
		expect(markdown).toContain('<!-- /@flagged -->');

		const parsed = parsePageDocument(markdown);
		expect(parsed.frontmatter).toEqual(sampleDoc.frontmatter);
		expect(parsed.blocks).toHaveLength(2);
		expect(parsed.blocks[0]?.confidence.flagged).toBe(false);
		expect(parsed.blocks[1]?.confidence.flagged).toBe(true);
		expect(parsed.blocks[1]?.id).toBe('p42-b2');
		expect(parsed.blocks[1]?.bbox).toEqual(sampleDoc.blocks[1]?.bbox);
	});

	it('round-trips technical code blocks with blank lines and Markdown tables', () => {
		const page: PageDocument = {
			frontmatter: {
				page: 44,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p44-code-1',
					kind: 'code',
					text: 'int value = 1;\n\nreturn value;',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.1 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p44-table-1',
					kind: 'table',
					text: '| A | B |\n| --- | --- |\n| 1 | 2 |',
					bbox: { x: 0.1, y: 0.3, width: 0.8, height: 0.1 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		};

		const markdown = serializePageDocument(page);
		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks.map(block => block.kind)).toEqual(['code', 'table']);
		expect(parsed.blocks[0]?.text).toBe('int value = 1;\n\nreturn value;');
		expect(parsed.blocks[1]?.text).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |');
	});

	it('parses bounded headings, attributes, and fenced code without ambiguous matches', () => {
		const frontmatter = [
			'---',
			'page: 45',
			'status: needs-review',
			'confidence: 0.5',
			'flaggedBlocks: 1',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
		].join('\n');
		const markdown = [
			frontmatter,
			'####### Not a heading',
			'',
			'<!-- @flagged id="code" score="0.4" ocr="0.5" dict="0.8" garble="0.9" reasons="none" bbox="0,0,1,0.1" -->',
			'```typescript',
			'const marker = "```";',
			'',
			'```',
			'<!-- /@flagged -->',
		].join('\n');

		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks).toHaveLength(2);
		expect(parsed.blocks[0]?.kind).toBe('paragraph');
		expect(parsed.blocks[1]?.kind).toBe('code');
		expect(parsed.blocks[1]?.text).toBe('const marker = "```";\n');
		expect(parsed.blocks[1]?.id).toBe('code');
	});

	it('does not treat an annotation containing a tag character as flagged metadata', () => {
		const markdown = [
			'---',
			'page: 46',
			'status: clean',
			'confidence: 1',
			'flaggedBlocks: 0',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
			'<!-- @flagged id="not>metadata" -->',
			'Body text',
		].join('\n');

		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks).toHaveLength(1);
		expect(parsed.blocks[0]?.confidence.flagged).toBe(false);
		expect(parsed.blocks[0]?.text).toContain('@flagged');
	});

	it('tolerates an unclosed legacy @flagged annotation at EOF', () => {
		const markdown = [
			'---',
			'page: 47',
			'status: needs-review',
			'confidence: 0.5',
			'flaggedBlocks: 1',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
			'<!-- @flagged id="legacy" score="0.4" reasons="review" bbox="0,0,1,0.1" -->',
			'Legacy body without a closing marker.',
		].join('\n');

		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks).toHaveLength(1);
		expect(parsed.blocks[0]?.id).toBe('legacy');
		expect(parsed.blocks[0]?.confidence.flagged).toBe(true);
		expect(parsed.blocks[0]?.text).toBe('Legacy body without a closing marker.');
	});

	it('isolates malformed source-image annotations as flagged blocks', () => {
		const sourceImageHeader =
			'<!-- @source-image id="equation-48" bbox="0.2,0.3,0.4,0.12" kind="ZXF1YXRpb24" reason="ZmFsbGJhY2s" -->';
		const frontmatter = [
			'---',
			'page: 48',
			'status: clean',
			'confidence: 1',
			'flaggedBlocks: 0',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
		].join('\n');

		const malformed = [frontmatter, '', sourceImageHeader, 'plain text is not a source image'].join(
			'\n',
		);
		const parsed = parsePageDocument(malformed);
		expect(parsed.blocks).toHaveLength(1);
		expect(parsed.blocks[0]).toMatchObject({
			id: 'equation-48',
			kind: 'paragraph',
			text: 'plain text is not a source image',
			confidence: {
				flagged: true,
				reasons: [
					expect.stringContaining('Source-image annotation is missing its closing marker.'),
				],
			},
		});

		const bookDir = createTempDir();
		mkdirSync(join(bookDir, 'pages'), { recursive: true });
		writeFileSync(join(bookDir, 'pages', 'page-0048.md'), malformed, 'utf8');
		writePageFile(bookDir, {
			frontmatter: {
				page: 49,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		});
		expect(loadAllPageDocuments(bookDir).map(page => page.frontmatter.page)).toEqual([48, 49]);
	});

	it('rejects an explicitly empty source-image digest', () => {
		const markdown = [
			'---',
			'page: 48',
			'status: clean',
			'confidence: 1',
			'flaggedBlocks: 0',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
			'<!-- @source-image id="equation-48" bbox="0.2,0.3,0.4,0.12" kind="ZXF1YXRpb24" reason="ZmFsbGJhY2s" digest="" -->',
			'![Source image fallback](figures/page-0048.png)',
			'<!-- /@source-image -->',
		].join('\n');
		const parsed = parsePageDocument(markdown);
		expect(parsed.blocks).toHaveLength(1);
		expect(parsed.blocks[0]?.confidence.flagged).toBe(true);
		expect(parsed.blocks[0]?.sourceImage).toBeUndefined();
	});

	it('writes page files with an atomic sibling rename and no leftover temp file', () => {
		const bookDir = createTempDir();
		const doc: PageDocument = {
			frontmatter: {
				page: 49,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [],
		};

		const path = writePageFile(bookDir, doc);
		expect(readFileSync(path, 'utf8')).toBe(serializePageDocument(doc));
		expect(readdirSync(join(bookDir, 'pages'))).toEqual(['page-0049.md']);
	});
});
