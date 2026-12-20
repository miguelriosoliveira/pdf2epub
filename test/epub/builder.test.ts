import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { buildEpubFromWorkspace, stitchPagesAndGroupChapters } from '../../src/epub/builder.ts';
import {
	parsePageDocument,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import { reconstructPageLayout } from '../../src/nlp/index.ts';
import type { OcrPageResult, PageDocument } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

describe('EPUB 3 stitching and archive builder', () => {
	it('preserves reviewed headings, inline code, and typeset math in the EPUB', async () => {
		const workspace = createTempDir();
		const now = new Date().toISOString();
		const page = parsePageDocument(
			[
				'---',
				'page: 2',
				'status: reviewed',
				'confidence: 1',
				'flaggedBlocks: 0',
				'continuesFromPrev: false',
				'continuesToNext: false',
				'---',
				'',
				'# Chapter',
				'## Section',
				'### Details',
				'',
				'- **Example:** O(N^2) versus O(2^{N})',
				'',
				'> An _aside_: $\\log_{2}N = k -> 2^k = N$.',
				'',
				'Use `sampleArray` to store $\\frac{N}{4}$ elements, or use `x^n` in code.',
				'',
				'The sum is $X + \\frac{x}{2} + \\frac{x}{4} + \\frac{x}{8} + \\ldots + 1$.',
				'',
				'A compound fraction is $\\frac{x+1}{2}$.',
				'',
				'```',
				'$2^{4} = 16 -> \\log_{2}16 = 4$ $\\log_{2}N = k -> 2^k = N$',
				'$\\frac{1}{2}$',
				'```',
				'',
				'```',
				'  001',
				'+ 010',
				'= 011',
				'```',
				'',
				'```',
				'O(N + 1)',
				'O(N)',
				'```',
			].join('\n'),
		);
		const pagePath = writePageFile(workspace, page);
		expect(readFileSync(pagePath, 'utf8')).toContain('### Details');
		writeBookManifest(workspace, {
			title: 'Sample',
			author: 'Test',
			language: 'en',
			sourcePdf: '/tmp/sample.pdf',
			totalPages: 2,
			scannedPages: [2],
			threshold: 0.82,
			ocrEngine: 'mineru',
			createdAt: now,
			updatedAt: now,
			stats: { cleanPages: 0, flaggedPages: 0, reviewedPages: 1, totalFlaggedBlocks: 0 },
		});
		const epubPath = join(workspace, 'output.epub');
		const result = await buildEpubFromWorkspace({ bookDir: workspace, outputPath: epubPath });
		expect(result.chapterCount).toBe(1);
		const zip = await JSZip.loadAsync(readFileSync(epubPath));
		const chapter = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
		expect(chapter).toContain('<h2>Section</h2>');
		expect(chapter).toContain('<h3>Details</h3>');
		expect(chapter).toContain(
			'<li><strong>Example:</strong> O(N<sup>2</sup>) versus O(2<sup>N</sup>)</li>',
		);
		expect(chapter).toContain('<blockquote>');
		expect(chapter).toContain('<em>aside</em>: log<sub>2</sub>N = k → 2<sup>k</sup> = N.');
		expect(chapter).toContain('<code>x^n</code>');
		expect(chapter).toContain(
			'<code>sampleArray</code> to store <span class="math-fraction-inline"><sup>N</sup>⁄<sub>4</sub></span> elements',
		);
		expect(chapter).toContain(
			`The sum is X + ${[2, 4, 8].map(n => `<span class="math-fraction-inline"><sup>x</sup>⁄<sub>${n}</sub></span>`).join(' + ')} + … + 1.`,
		);
		expect(chapter).toContain(
			'A compound fraction is <span class="math-fraction"><span>x+1</span><span>2</span></span>.',
		);
		expect(chapter).toContain('<p class="formula">2<sup>4</sup> = 16 → log<sub>2</sub>16 = 4</p>');
		expect(chapter).toContain('<p class="formula">log<sub>2</sub>N = k → 2<sup>k</sup> = N</p>');
		expect(chapter).toContain('<pre><code>  001\n+ 010\n= 011</code></pre>');
		expect(chapter).toContain('<pre><code>O(N + 1)\nO(N)</code></pre>');
		expect(chapter).toContain(
			'<p class="formula"><span class="math-fraction"><span>1</span><span>2</span></span></p>',
		);
		const css = await zip.file('OEBPS/styles.css')?.async('string');
		expect(css).toContain('.math-fraction-inline { white-space: nowrap; }');
		expect(css).toContain('.math-fraction > span:first-child');
		expect(css).toContain('code { font-family: monospace; }');
	});

	it('stitches cross-page paragraphs, splits chapters at headings, and outputs valid EPUB zip', async () => {
		const workspaceDir = createTempDir();
		const now = new Date().toISOString();

		const page1: PageDocument = {
			frontmatter: {
				page: 1,
				status: 'clean',
				confidence: 0.97,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: true,
			},
			blocks: [
				{
					id: 'p1-b1',
					kind: 'heading',
					text: 'Chapter 1: Arrays and Strings',
					bbox: { x: 0.1, y: 0.1, width: 0.6, height: 0.04 },
					confidence: {
						composite: 0.98,
						ocr: 0.98,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p1-b2',
					kind: 'paragraph',
					text: 'Hash tables are one of the most important data struc-',
					bbox: { x: 0.1, y: 0.2, width: 0.8, height: 0.1 },
					confidence: {
						composite: 0.97,
						ocr: 0.97,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		};

		const page2: PageDocument = {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 0.98,
				flaggedBlocks: 0,
				continuesFromPrev: true,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'paragraph',
					text: 'tures for coding interviews because they provide constant time lookup.',
					bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.1 },
					confidence: {
						composite: 0.98,
						ocr: 0.98,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b2',
					kind: 'heading',
					text: 'Chapter 2: Linked Lists',
					bbox: { x: 0.1, y: 0.3, width: 0.5, height: 0.04 },
					confidence: {
						composite: 0.98,
						ocr: 0.98,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
				{
					id: 'p2-b3',
					kind: 'paragraph',
					text: 'A linked list represents a sequence of nodes.',
					bbox: { x: 0.1, y: 0.4, width: 0.8, height: 0.08 },
					confidence: {
						composite: 0.98,
						ocr: 0.98,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		};

		writePageFile(workspaceDir, page1);
		writePageFile(workspaceDir, page2);
		writeBookManifest(workspaceDir, {
			title: 'Interview Guide',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 2,
			scannedPages: [1, 2],
			threshold: 0.82,
			ocrEngine: 'macos-vision',
			createdAt: now,
			updatedAt: now,
			stats: {
				cleanPages: 2,
				flaggedPages: 0,
				reviewedPages: 0,
				totalFlaggedBlocks: 0,
			},
		});

		const { chapters, stitchedCount } = stitchPagesAndGroupChapters([page1, page2]);
		expect(stitchedCount).toBe(1);
		expect(chapters).toHaveLength(2);
		expect(chapters[0]?.title).toBe('Chapter 1: Arrays and Strings');
		expect(chapters[0]?.items[1]?.text).toBe(
			'Hash tables are one of the most important data structures for coding interviews because they provide constant time lookup.',
		);

		const epubPath = join(workspaceDir, 'output.epub');
		const buildRes = await buildEpubFromWorkspace({
			bookDir: workspaceDir,
			outputPath: epubPath,
		});
		expect(buildRes.chapterCount).toBe(2);
		expect(existsSync(epubPath)).toBe(true);

		const zip = await JSZip.loadAsync(
			await import('node:fs/promises').then(fs => fs.readFile(epubPath)),
		);
		expect(await zip.file('mimetype')?.async('string')).toBe('application/epub+zip');
		const ch1Xml = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
		expect(ch1Xml).toContain('data structures for coding interviews');
	});

	it('consolidates fragmented TOC dot-leader rows and renders responsive .toc-leader XHTML in EPUB', async () => {
		const tocPage: OcrPageResult = {
			page: 8,
			widthPx: 1492,
			heightPx: 2196,
			lines: [
				{
					text: 'Introduction.',
					confidence: 1,
					bbox: { x: 0.089, y: 0.0712, width: 0.115, height: 0.0102 },
				},
				{
					text: '. 2',
					confidence: 0.5,
					bbox: { x: 0.88, y: 0.071, width: 0.021, height: 0.0104 },
				},
				{
					text: 'I.',
					confidence: 1,
					bbox: { x: 0.091, y: 0.0944, width: 0.012, height: 0.0101 },
				},
				{
					text: 'The Interview Process',
					confidence: 1,
					bbox: { x: 0.132, y: 0.0942, width: 0.179, height: 0.0104 },
				},
				{
					text: '4',
					confidence: 1,
					bbox: { x: 0.888, y: 0.0944, width: 0.012, height: 0.0101 },
				},
				{
					text: '....',
					confidence: 1,
					bbox: { x: 0.316, y: 0.1002, width: 0.108, height: 0.0043 },
				},
				{
					text: 'Why?',
					confidence: 1,
					bbox: { x: 0.13, y: 0.1177, width: 0.047, height: 0.013 },
				},
				{
					text: '4',
					confidence: 1,
					bbox: { x: 0.888, y: 0.1177, width: 0.012, height: 0.0101 },
				},
				{
					text: '....aaa',
					confidence: 0.3,
					bbox: { x: 0.384, y: 0.125, width: 0.128, height: 0.0029 },
				},
			],
		};

		const layout = reconstructPageLayout(tocPage);
		expect(layout.blocks.map(b => b.text)).toEqual([
			'Introduction ... 2',
			'I. The Interview Process ... 4',
			'Why? ... 4',
		]);

		const workspaceDir = createTempDir();
		const now = new Date().toISOString();
		writePageFile(workspaceDir, {
			frontmatter: {
				page: 8,
				status: 'clean',
				confidence: 0.99,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: layout.blocks.map(b => ({
				id: b.id,
				kind: b.kind,
				text: b.text,
				bbox: b.bbox,
				confidence: {
					composite: 0.99,
					ocr: 0.99,
					dictionary: 1,
					garble: 1,
					flagged: false,
					reasons: [],
				},
			})),
		});
		writeBookManifest(workspaceDir, {
			title: 'Sample TOC Book',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 1,
			scannedPages: [8],
			threshold: 0.82,
			ocrEngine: 'macos-vision',
			createdAt: now,
			updatedAt: now,
			stats: {
				cleanPages: 1,
				flaggedPages: 0,
				reviewedPages: 0,
				totalFlaggedBlocks: 0,
			},
		});

		const epubPath = join(workspaceDir, 'toc.epub');
		await buildEpubFromWorkspace({ bookDir: workspaceDir, outputPath: epubPath });
		const zip = await JSZip.loadAsync(
			await import('node:fs/promises').then(fs => fs.readFile(epubPath)),
		);
		const ch1Xml = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
		expect(ch1Xml).toContain(
			'<p class="toc-row"><span class="toc-label">I. The Interview Process</span><span class="toc-leader" aria-hidden="true"></span><span class="toc-page">4</span></p>',
		);
		const css = await zip.file('OEBPS/styles.css')?.async('string');
		expect(css).toContain('.toc-leader');
		expect(css).toContain('border-bottom: 1px dotted currentColor;');
	});

	it('packages detected Markdown figure crops as EPUB images', async () => {
		const workspaceDir = createTempDir();
		const now = new Date().toISOString();
		const imagePath = 'figures/page-0051-figure-01.png';
		const coverImagePath = 'figures/book-cover.png';
		const validPng = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
			'base64',
		);
		mkdirSync(join(workspaceDir, 'pages', 'figures'), { recursive: true });
		writeFileSync(join(workspaceDir, 'pages', imagePath), validPng);
		writeFileSync(join(workspaceDir, 'pages', coverImagePath), validPng);
		writePageFile(workspaceDir, {
			frontmatter: {
				page: 1,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p1-cover',
					kind: 'paragraph',
					text: '![Book cover](figures/book-cover.png)',
					bbox: { x: 0, y: 0, width: 1, height: 1 },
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
		});
		writePageFile(workspaceDir, {
			frontmatter: {
				page: 2,
				status: 'clean',
				confidence: 1,
				flaggedBlocks: 0,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p2-b1',
					kind: 'heading',
					text: 'Chapter 1: Big O',
					bbox: { x: 0.1, y: 0.1, width: 0.5, height: 0.03 },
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
					id: 'p2-code-1',
					kind: 'code',
					text: 'if (n < 2) {\n  n++;\n\n}',
					bbox: { x: 0.1, y: 0.16, width: 0.3, height: 0.04 },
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
					id: 'p2-table-1',
					kind: 'table',
					text: '<table>\n<thead><tr><th>Min and Max 1</th><th>Min and Max 2</th></tr></thead>\n<tbody><tr>\n<td><pre><code>if (x &lt; min) min = x;\n  return value;</code></pre></td>\n<td><pre><code>int max = 0;</code></pre></td>\n</tr></tbody>\n</table>',
					bbox: { x: 0.1, y: 0.21, width: 0.5, height: 0.08 },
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
					id: 'p2-figure-1',
					kind: 'paragraph',
					text: `![Figure from page 51](${imagePath})`,
					bbox: { x: 0.2, y: 0.2, width: 0.4, height: 0.2 },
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
		});
		writeBookManifest(workspaceDir, {
			title: 'Interview Guide',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 2,
			scannedPages: [1, 2],
			threshold: 0.82,
			ocrEngine: 'macos-vision',
			createdAt: now,
			updatedAt: now,
			stats: {
				cleanPages: 2,
				flaggedPages: 0,
				reviewedPages: 0,
				totalFlaggedBlocks: 0,
			},
		});

		const epubPath = join(workspaceDir, 'figures.epub');
		const markdownBeforeBuild = readFileSync(join(workspaceDir, 'pages', 'page-0002.md'), 'utf8');
		await buildEpubFromWorkspace({ bookDir: workspaceDir, outputPath: epubPath });
		const zip = await JSZip.loadAsync(
			await import('node:fs/promises').then(fs => fs.readFile(epubPath)),
		);
		const cover = await zip.file('OEBPS/cover.xhtml')?.async('string');
		const chapter = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
		const packageXml = await zip.file('OEBPS/content.opf')?.async('string');

		expect(cover).toContain('<img src="images/cover.png" alt="Book cover" />');
		expect(chapter).not.toContain('Book cover');
		expect(chapter).toContain(
			'<img src="figures/page-0051-figure-01.png" alt="Figure from page 51" />',
		);
		expect(chapter).toContain(
			'<pre class="numbered-code"><code><span class="code-line">if (n &lt; 2) {</span>\n<span class="code-line">  n++;</span>\n<span class="code-line"></span>\n<span class="code-line">}</span></code></pre>',
		);
		expect(chapter).toContain('<table>');
		expect(chapter).toContain(
			'<td><pre class="numbered-code"><code><span class="code-line">if (x &lt; min) min = x;</span>\n<span class="code-line">  return value;</span></code></pre></td>',
		);
		expect(chapter).toContain(
			'<td><pre class="numbered-code"><code><span class="code-line">int max = 0;</span></code></pre></td>',
		);
		const css = await zip.file('OEBPS/styles.css')?.async('string');
		expect(css).toContain('counter-reset: code-line');
		expect(css).toContain('counter-increment: code-line');
		expect(css).toContain('content: counter(code-line)');
		const codeText = [
			...(chapter ?? '').matchAll(/<pre class="numbered-code"><code>([\s\S]*?)<\/code><\/pre>/g),
		].map(match =>
			(match[1] ?? '')
				.replace(/<span class="code-line">|<\/span>/g, '')
				.replace(/&lt;/g, '<')
				.replace(/&gt;/g, '>')
				.replace(/&amp;/g, '&'),
		);
		expect(codeText).toEqual([
			'if (n < 2) {\n  n++;\n\n}',
			'if (x < min) min = x;\n  return value;',
			'int max = 0;',
		]);
		expect(readFileSync(join(workspaceDir, 'pages', 'page-0002.md'), 'utf8')).toBe(
			markdownBeforeBuild,
		);
		expect(packageXml).toContain(
			'href="images/cover.png" media-type="image/png" properties="cover-image"',
		);
		expect(packageXml).toContain('href="figures/page-0051-figure-01.png" media-type="image/png"');
		expect(Buffer.from((await zip.file(`OEBPS/${imagePath}`)?.async('uint8array')) ?? [])).toEqual(
			validPng,
		);
		expect(
			Buffer.from((await zip.file('OEBPS/images/cover.png')?.async('uint8array')) ?? []),
		).toEqual(validPng);
	});
});
