import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { buildEpubFromWorkspace } from '../../src/epub/builder.ts';
import { writeBookManifest, writePageFile } from '../../src/markdown/page-serializer.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import type { OcrPageResult } from '../../src/types/domain.ts';
import { createTempDir } from '../support/temporary-directory.ts';

it('preserves printed mistakes and ambiguous operators without editorial correction', async () => {
	const page: OcrPageResult = {
		page: 1,
		widthPx: 1600,
		heightPx: 2200,
		lines: [
			{
				text: 'The printed typo is recieve, and the arithmetic says 2 + 2 = 5.',
				confidence: 1,
				bbox: { x: 0.1, y: 0.1, width: 0.8, height: 0.018 },
			},
			{
				text: 'The Greek letter is θ, the slashed zero is 0, and XOR is a ^ b.',
				confidence: 1,
				bbox: { x: 0.1, y: 0.16, width: 0.8, height: 0.018 },
			},
			{
				text: 'function broken() {',
				confidence: 1,
				bbox: { x: 0.1, y: 0.3, width: 0.4, height: 0.018 },
			},
			{
				text: '  return a ^ b;',
				confidence: 1,
				bbox: { x: 0.1, y: 0.34, width: 0.4, height: 0.018 },
			},
		],
	};
	const document = processOcrPagesToDocuments([page], { profile: 'technical' })[0];
	if (!document) throw new Error('Expected a processed page');
	const text = document.blocks.map(block => block.text).join('\n');
	expect(text).toContain('recieve');
	expect(text).toContain('2 + 2 = 5');
	expect(text).toContain('θ');
	expect(text).toContain('a ^ b');
	expect(text).not.toContain('receive');
	expect(text).not.toContain('2 + 2 = 4');
	expect(text).not.toContain('a ** b');
	expect(document.blocks.find(block => block.kind === 'code')?.confidence.flagged).toBe(true);

	const workspace = createTempDir();
	writePageFile(workspace, document);
	const now = new Date().toISOString();
	writeBookManifest(workspace, {
		title: 'Printed mistakes',
		author: 'Test',
		language: 'en',
		sourcePdf: '/tmp/printed-mistakes.pdf',
		totalPages: 1,
		scannedPages: [1],
		threshold: 0.82,
		ocrEngine: 'mineru',
		createdAt: now,
		updatedAt: now,
		stats: { cleanPages: 1, flaggedPages: 0, reviewedPages: 0, totalFlaggedBlocks: 0 },
	});
	const outputPath = join(workspace, 'printed-mistakes.epub');
	await buildEpubFromWorkspace({ bookDir: workspace, outputPath, allowUnreviewed: true });
	const zip = await JSZip.loadAsync(readFileSync(outputPath));
	const chapter = await zip.file('OEBPS/chapter-001.xhtml')?.async('string');
	expect(chapter).toContain('recieve');
	expect(chapter).toContain('2 + 2 = 5');
	expect(chapter).toContain('θ');
	expect(chapter).toContain('a ^ b');
	expect(chapter).not.toContain('receive');
	expect(chapter).not.toContain('2 + 2 = 4');
	expect(chapter).not.toContain('a ** b');
});
