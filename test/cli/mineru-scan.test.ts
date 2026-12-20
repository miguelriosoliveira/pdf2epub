import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { createCliProgram } from '../../src/cli/index.ts';
import { readBookManifest, readPageFile } from '../../src/markdown/page-serializer.ts';
import { createOcrProvider } from '../../src/ocr/index.ts';
import { runLocalOcr } from '../../src/ocr/local-runner.ts';
import { importMineruArchive } from '../../src/ocr/mineru-import.ts';
import { renderMarkdownPreview } from '../../src/web/markdown-preview.ts';
import { createTempDir } from '../support/temporary-directory.ts';

vi.mock('../../src/ocr/local-runner.ts', () => ({ runLocalOcr: vi.fn() }));

const VALID_JPEG_BYTES = Buffer.from([
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
	0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

it('scans with MinerU by default, records GLM disagreements, and builds a structured EPUB', async () => {
	const bookDir = createTempDir();
	const pdf = join(bookDir, 'source.pdf');
	const box = [0.08, 0.12, 0.84, 0.23];
	const code = '    shifted >>= 1;\n    return shifted;';
	const separator = '    print(left + "", " + right);';
	const table =
		'<table><tr><th colspan="2">Result</th></tr><tr><td><span>2^{1}</span></td><td>&gt; B</td></tr><tr><td><code>2^1</code></td><td>Literal code</td></tr></table>';
	const expectedTable = table.replace('2^{1}', '2<sup>1</sup>');
	const zip = new JSZip();
	zip.file(
		'middle_json.json',
		JSON.stringify({
			schema: 'docvortex.middle',
			schema_version: '2.0',
			pages: [
				{
					page_idx: 1,
					blocks: [
						{ type: 'header', bbox: box, content: 'Running header' },
						{ type: 'paragraph_title', bbox: [0.08, 0.12, 0.38, 0.137], content: 'Algorithms' },
						{ type: 'text', bbox: box, content: 'The runtime is 0(n²) or 0(1).' },
						{ type: 'code', bbox: box, content: [{ type: 'code_body', content: code }] },
						{ type: 'code', bbox: box, content: [{ type: 'code_body', content: separator }] },
						{ type: 'table', bbox: box, content: [{ type: 'table_body', content: table }] },
						{
							type: 'image',
							bbox: box,
							content: [
								{ type: 'image_body', image_path: 'images/figure.jpg' },
								{ type: 'image_caption', content: 'Source diagram.' },
							],
						},
					],
				},
			],
		}),
	);
	zip.file('images/figure.jpg', VALID_JPEG_BYTES);
	const contextZip = new JSZip();
	contextZip.file(
		'middle_json.json',
		JSON.stringify({
			schema: 'docvortex.middle',
			schema_version: '2.0',
			pages: [
				{
					page_idx: 0,
					blocks: [
						{ type: 'paragraph_title', bbox: [0.08, 0.2, 0.4, 0.23], content: '▶ Concepts' },
						{ type: 'paragraph_title', bbox: [0.08, 0.6, 0.36, 0.62], content: 'Tools' },
					],
				},
			],
		}),
	);

	vi.mocked(runLocalOcr).mockImplementation(async (operation, _, args) => {
		const output = args.at(-1);
		if (operation === 'PDF page counter') return '3';
		if (operation === 'GLM-OCR model check') return 'ready';
		if (operation === 'MinerU model check') return 'weights present';
		if (!output) throw new Error(`Missing output for ${operation}`);
		if (operation === 'MinerU Standard') {
			const context = output.endsWith('heading-context.zip');
			expect(args).toEqual([
				'parse',
				pdf,
				'--tier',
				'standard',
				'--ocr-mode',
				'ocr',
				'--pages',
				context ? '1' : '2',
				'--format',
				'zip',
				'-o',
				output,
			]);
			await writeFile(
				output,
				await (context ? contextZip : zip).generateAsync({ type: 'nodebuffer' }),
			);
		} else if (operation === 'PDF layout probe') {
			const requestPath = args.at(-2);
			if (!requestPath) throw new Error('Missing layout jobs');
			const jobs = JSON.parse(await readFile(requestPath, 'utf8'));
			if (jobs[0]?.page === 1) {
				expect(jobs.map((job: { id: string }) => job.id)).toEqual(['p1-b2', 'p1-b3']);
				await writeFile(
					output,
					JSON.stringify([
						{
							id: 'p1-b2',
							page: 1,
							kind: 'heading',
							triangle: true,
							italic: false,
							stemHeight: 0.012,
						},
						{
							id: 'p1-b3',
							page: 1,
							kind: 'heading',
							triangle: false,
							italic: false,
							stemHeight: 0.009,
						},
					]),
				);
				return '';
			}
			await writeFile(
				output,
				JSON.stringify([
					{
						id: 'p2-b1',
						page: 2,
						kind: 'heading',
						triangle: false,
						italic: true,
						stemHeight: 0.008,
					},
					{
						id: 'p2-b4',
						page: 2,
						kind: 'code-lines',
						rows: [{ index: 0, region: { x: 0.1, y: 0.15, width: 0.5, height: 0.02 } }],
					},
				]),
			);
		} else if (operation === 'PDF renderer') {
			const jobs = JSON.parse(await readFile(output, 'utf8'));
			expect(jobs).toHaveLength(3);
			for (const job of jobs) await writeFile(job.outputPath, 'rendered crop');
		} else if (operation === 'GLM-OCR') {
			await writeFile(
				output,
				JSON.stringify([
					{ id: 'p2-b2', text: 'The runtime is O(n²) or O(1).' },
					{ id: 'p2-b3', text: '    shifted >>>= 1;\n    return shifted;' },
					{ id: 'p2-b4-line-0', text: '2 print(left + “, ” + right);' },
				]),
			);
		} else {
			throw new Error(`Unexpected OCR operation ${operation}`);
		}
		return '';
	});

	await createCliProgram().parseAsync(['scan', pdf, '-o', bookDir, '--pages', '2'], {
		from: 'user',
	});
	expect(readBookManifest(bookDir)).toMatchObject({
		ocrEngine: 'mineru',
		totalPages: 3,
		scannedPages: [2],
		stats: { flaggedPages: 1, totalFlaggedBlocks: 1 },
	});
	const page = readPageFile(bookDir, 2);
	expect(page.blocks[0]).toMatchObject({ text: '*Algorithms*', headingLevel: 4 });
	expect(page.frontmatter.runningHeaders).toEqual(['Running header']);
	expect(page.blocks.map(block => block.kind)).toEqual([
		'heading',
		'paragraph',
		'code',
		'code',
		'table',
		'paragraph',
		'paragraph',
	]);
	expect(page.blocks[1]?.text).toBe('The runtime is O(n²) or O(1).');
	expect(page.blocks[2]).toMatchObject({
		text: code,
		confidence: { flagged: true, reasons: ['glm-ocr:disagreement'] },
		glmOcrSuggestion: '    shifted >>>= 1;\n    return shifted;',
	});
	expect(page.blocks[3]).toMatchObject({
		text: '    print(left + ", " + right);',
		confidence: { flagged: false },
	});
	expect(page.blocks[6]?.text).toBe('Source diagram.');

	const epubPath = join(bookDir, 'draft.epub');
	await createCliProgram().parseAsync(['build', bookDir, '-o', epubPath, '--allow-unreviewed'], {
		from: 'user',
	});
	const epub = await JSZip.loadAsync(await readFile(epubPath));
	const chapter = await epub.file('OEBPS/chapter-001.xhtml')?.async('string');
	expect(chapter).toContain('    shifted &gt;&gt;= 1;');
	expect(chapter).toContain('<h4><em>Algorithms</em></h4>');
	expect(chapter).toContain(expectedTable);
	expect(renderMarkdownPreview(table)).toContain(expectedTable);
	expect(chapter).toContain('figures/page-0002-figure-01.jpg');
	expect(
		Buffer.from(
			(await epub.file('OEBPS/figures/page-0002-figure-01.jpg')?.async('uint8array')) ?? [],
		),
	).toEqual(VALID_JPEG_BYTES);
	expect(await epub.file('OEBPS/content.opf')?.async('string')).toContain(
		'media-type="image/jpeg"',
	);
});

it('combines centered chapter numbers with their titles and distinguishes smaller headings', async () => {
	const zip = new JSZip();
	zip.file(
		'middle_json.json',
		JSON.stringify({
			schema: 'docvortex.middle',
			schema_version: '2.0',
			pages: [
				{
					page_idx: 8,
					blocks: [
						{ type: 'paragraph_title', level: 2, content: '3', bbox: [0.47, 0.1, 0.53, 0.16] },
						{
							type: 'paragraph_title',
							level: 2,
							content: 'Sample Chapter',
							bbox: [0.38, 0.2, 0.62, 0.22],
						},
						{
							type: 'paragraph_title',
							level: 2,
							content: '▶ Introduction',
							bbox: [0.1, 0.4, 0.35, 0.42],
						},
						{
							type: 'paragraph_title',
							level: 2,
							content: 'Before starting:',
							bbox: [0.1, 0.5, 0.3, 0.52],
						},
						{ type: 'paragraph_title', level: 4, content: 'Details', bbox: [0.1, 0.6, 0.23, 0.62] },
					],
				},
			],
		}),
	);
	const { documents } = await importMineruArchive(
		await zip.generateAsync({ type: 'uint8array' }),
		[9],
	);
	expect(documents[0]?.blocks.map(block => [block.text, block.headingLevel])).toEqual([
		['3: Sample Chapter', 1],
		['▶ Introduction', 2],
		['Before starting:', 3],
		['Details', 4],
	]);
});

it('keeps both legacy engines available', () => {
	expect(createOcrProvider('tesseract').engine).toBe('tesseract');
	expect(createOcrProvider('macos-vision').engine).toBe(
		process.platform === 'darwin' ? 'macos-vision' : 'tesseract',
	);
});
