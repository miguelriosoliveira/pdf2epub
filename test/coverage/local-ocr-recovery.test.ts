import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LocalOcrRecoveryExecutor } from '../../src/coverage/local-ocr-recovery.ts';
import type { LocalRecoveryRequest } from '../../src/coverage/recovery.ts';
import type { OcrProvider } from '../../src/ocr/provider.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const sourceBox = { x: 0.1, y: 0.2, width: 0.6, height: 0.08 };

function request(
	strategy: LocalRecoveryRequest['strategy'],
	overrides: Partial<LocalRecoveryRequest> = {},
): LocalRecoveryRequest {
	return {
		region: {
			id: 'p1-r1',
			page: 1,
			order: 0,
			kind: 'prose',
			bbox: sourceBox,
			lines: [{ bbox: sourceBox, nativeText: 'Native text' }],
			relationships: [],
		},
		checkpoint: 'transformation',
		strategy,
		area: sourceBox,
		cause: 'missing output',
		priorObservations: [],
		currentOutputItems: [
			{
				location: 'pages/page-0001.md#block-1',
				page: 1,
				order: 0,
				kind: 'prose',
				lines: [],
			},
		],
		...overrides,
	};
}

describe('LocalOcrRecoveryExecutor', () => {
	it('turns measured native text into a bounded replacement', async () => {
		const executor = new LocalOcrRecoveryExecutor({ sourcePdf: 'unused.pdf' });
		const result = await executor.runStrategy(request('native-text'));

		expect(result).toMatchObject({
			observations: [{ source: 'pdf-native-text', text: 'Native text' }],
			replacementItems: [
				{
					location: 'pages/page-0001.md#block-1',
					bbox: {
						x: sourceBox.x,
						y: sourceBox.y,
						width: sourceBox.width,
						height: expect.closeTo(sourceBox.height),
					},
					lines: ['Native text'],
				},
			],
		});
	});

	it('reports absent native evidence and unsupported strategies', async () => {
		const executor = new LocalOcrRecoveryExecutor({ sourcePdf: 'unused.pdf' });

		await expect(
			executor.runStrategy(
				request('native-text', {
					region: {
						...request('native-text').region,
						lines: [{ nativeText: '' }],
					},
				}),
			),
		).resolves.toMatchObject({ observations: [], note: expect.stringContaining('native-text') });

		await expect(executor.runStrategy(request('contrast-deskew'))).resolves.toMatchObject({
			observations: [],
			note: expect.stringContaining('not implemented'),
		});
	});

	it('reports unavailable source PDFs without calling the provider', async () => {
		const recognizePages = vi.fn();
		const provider: OcrProvider = {
			engine: 'tesseract',
			getPdfPageCount: vi.fn(),
			recognizePages,
			renderPageImage: vi.fn(),
		};
		const executor = new LocalOcrRecoveryExecutor({
			sourcePdf: join(createTempDir(), 'missing.pdf'),
			provider,
		});

		await expect(executor.runStrategy(request('higher-resolution'))).resolves.toMatchObject({
			observations: [],
			note: expect.stringContaining('unavailable'),
		});
		expect(recognizePages).not.toHaveBeenCalled();
	});

	it('caches a page OCR result and keeps only intersecting measured lines', async () => {
		const dir = createTempDir();
		const sourcePdf = join(dir, 'source.pdf');
		writeFileSync(sourcePdf, '%PDF-1.7');
		const recognizePages = vi.fn(async () => ({
			totalPages: 1,
			pages: [
				{
					page: 1,
					widthPx: 1000,
					heightPx: 1400,
					lines: [
						{ text: 'inside', confidence: 1, bbox: sourceBox },
						{
							text: 'outside',
							confidence: 1,
							bbox: { x: 0.8, y: 0.8, width: 0.1, height: 0.05 },
						},
					],
				},
			],
		}));
		const provider: OcrProvider = {
			engine: 'tesseract',
			getPdfPageCount: vi.fn(async () => 1),
			recognizePages,
			renderPageImage: vi.fn(),
		};
		const executor = new LocalOcrRecoveryExecutor({
			sourcePdf,
			dpi: 250,
			language: 'en',
			provider,
		});

		const first = await executor.runStrategy(request('higher-resolution'));
		const second = await executor.runStrategy(request('higher-resolution'));

		expect(recognizePages).toHaveBeenCalledOnce();
		expect(first).toMatchObject({
			observations: [
				{
					source: expect.stringContaining('tesseract;dpi=500'),
					text: 'inside',
					bbox: {
						x: sourceBox.x,
						y: sourceBox.y,
						width: sourceBox.width,
						height: expect.closeTo(sourceBox.height),
					},
				},
			],
		});
		expect(second).toEqual(first);
	});
});
