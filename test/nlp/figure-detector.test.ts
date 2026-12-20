import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { detectGraphFigureRegions, detectInkFigureRegions } from '../../src/nlp/figure-detector.ts';
import { processOcrPagesToDocuments } from '../../src/nlp/index.ts';
import { VisionOcrProvider } from '../../src/ocr/vision-provider.ts';
import type { NormalizedBBox, OcrLine, OcrPageResult } from '../../src/types/domain.ts';

describe('graph figure regions', () => {
	it('bounds graph-label contents without rejecting ordinary whitespace', () => {
		const line = (text: string, y: number): OcrLine => ({
			text,
			confidence: 1,
			bbox: { x: 0.4, y, width: 0.1, height: 0.03 },
		});
		expect(
			detectGraphFigureRegions([
				{ text: 'prose', confidence: 1, bbox: { x: 0.1, y: 0.1, width: 0.7, height: 0.015 } },
				{
					text: 'more prose',
					confidence: 1,
					bbox: { x: 0.1, y: 0.14, width: 0.7, height: 0.015 },
				},
				line('O( x log x )', 0.2),
				line('0(          )', 0.28),
			]),
		).toHaveLength(1);
		expect(
			detectGraphFigureRegions([line(`O(${'x'.repeat(15)})`, 0.2), line('O(valid)', 0.28)]),
		).toHaveLength(0);
	});

	it('uses isolated graph labels to define a roomy raster-crop region', () => {
		const page: OcrPageResult = {
			page: 51,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				{
					text: 'No matter how big the constant is and how slow the linear increase is.',
					confidence: 1,
					bbox: { x: 0.1, y: 0.07, width: 0.8, height: 0.016 },
				},
				{
					text: '0(1)',
					confidence: 1,
					bbox: { x: 0.417, y: 0.147, width: 0.045, height: 0.022 },
				},
				{
					text: 'o(5)',
					confidence: 1,
					bbox: { x: 0.424, y: 0.214, width: 0.043, height: 0.022 },
				},
				{
					text: 'There are many more runtimes than this.',
					confidence: 1,
					bbox: { x: 0.097, y: 0.289, width: 0.819, height: 0.017 },
				},
			],
		};

		const document = processOcrPagesToDocuments([page])[0];
		const figure = document?.blocks.find(block => block.text.startsWith('![Figure from page 51]'));

		expect(figure).toBeDefined();
		expect(figure?.text).toBe('![Figure from page 51](figures/page-0051-figure-01.png)');
		expect(figure?.bbox.x).toBeCloseTo(0.237, 2);
		expect((figure?.bbox.x ?? 1) + (figure?.bbox.width ?? 0)).toBeGreaterThan(0.63);
		expect(figure?.bbox.y).toBeLessThan(0.12);
		expect((figure?.bbox.y ?? 0) + (figure?.bbox.height ?? 0)).toBeGreaterThan(0.27);
		expect(document?.blocks.some(block => block.text === '0(1)' || block.text === 'o(5)')).toBe(
			false,
		);
	});

	it('detects a graph whose OCR labels are spread across the plot', () => {
		const page: OcrPageResult = {
			page: 54,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				...[0.05, 0.1, 0.15, 0.2, 0.25].map(y => ({
					text: 'Ordinary surrounding prose line',
					confidence: 1,
					bbox: { x: 0.1, y, width: 0.8, height: 0.015 },
				})),
				{
					text: 'The following graph depicts the rate of increase for common runtimes.',
					confidence: 1,
					bbox: { x: 0.094, y: 0.323, width: 0.662, height: 0.016 },
				},
				{
					text: 'O(x!)',
					confidence: 1,
					bbox: { x: 0.31, y: 0.35, width: 0.019, height: 0.029 },
				},
				{
					text: '0(x log x)',
					confidence: 1,
					bbox: { x: 0.521, y: 0.345, width: 0.08, height: 0.064 },
				},
				{
					text: 'O(log x)',
					confidence: 1,
					bbox: { x: 0.653, y: 0.575, width: 0.073, height: 0.019 },
				},
				{
					text: 'As you can see, the runtime grows at different rates.',
					confidence: 1,
					bbox: { x: 0.099, y: 0.634, width: 0.816, height: 0.015 },
				},
			],
		};

		const document = processOcrPagesToDocuments([page])[0];
		const figure = document?.blocks.find(block => block.text.startsWith('![Figure from page 54]'));

		expect(figure).toBeDefined();
		expect(figure?.bbox.x).toBeLessThan(0.31);
		expect((figure?.bbox.x ?? 1) + (figure?.bbox.width ?? 0)).toBeGreaterThan(0.726);
		expect(figure?.bbox.y).toBeCloseTo(0.345, 2);
		expect((figure?.bbox.y ?? 0) + (figure?.bbox.height ?? 0)).toBeLessThan(0.634);
		expect(document?.blocks.some(block => block.text.includes('graph depicts'))).toBe(true);
		expect(
			document?.blocks.some(block => block.text === 'O(x!)' || block.text === 'O(log x)'),
		).toBe(false);
	});
});

describe('drawings found by the OCR helper', () => {
	const box = (x: number, y: number, width: number, height: number): NormalizedBBox => ({
		x,
		y,
		width,
		height,
	});
	const line = (text: string, bbox: NormalizedBBox): OcrLine => ({ text, confidence: 1, bbox });
	const bottomOf = (region: NormalizedBBox): number => region.y + region.height;

	it('claims the labels inside a drawing and grows the region to hold them', () => {
		const start = line('Start', box(0.25, 0.35, 0.08, 0.02));
		const end = line('End', box(0.6, 0.45, 0.06, 0.02));
		const caption = line('Figure 2.1 shows the calls.', box(0.1, 0.7, 0.2, 0.02));

		const regions = detectInkFigureRegions([start, end, caption], [box(0.2, 0.3, 0.5, 0.2)]);

		expect(regions).toHaveLength(1);
		expect(regions[0]?.labelLines).toEqual([start, end]);
		expect(regions[0]?.bbox.y).toBeCloseTo(0.3);
		expect(bottomOf(regions[0]?.bbox ?? box(0, 0, 0, 0))).toBeCloseTo(0.5);
	});

	it('leaves a candidate alone when running text sits inside it', () => {
		const paragraph = line(
			'A full line of running text that spans most of the page.',
			box(0.1, 0.35, 0.8, 0.02),
		);

		expect(detectInkFigureRegions([paragraph], [box(0.05, 0.3, 0.9, 0.2)])).toEqual([]);
	});

	it('joins drawings stacked with only short labels between them', () => {
		const top = box(0.14, 0.14, 0.73, 0.08);
		const bottom = box(0.14, 0.3, 0.73, 0.54);
		const step = line('Expand Network.', box(0.7, 0.25, 0.12, 0.02));

		const regions = detectInkFigureRegions([step], [top, bottom]);

		expect(regions).toHaveLength(1);
		expect(regions[0]?.labelLines).toEqual([step]);
		expect(regions[0]?.bbox.y).toBeCloseTo(0.14);
		expect(bottomOf(regions[0]?.bbox ?? box(0, 0, 0, 0))).toBeCloseTo(0.84);
	});

	it('keeps stacked drawings apart when running text sits between them', () => {
		const top = box(0.14, 0.14, 0.73, 0.08);
		const bottom = box(0.14, 0.3, 0.73, 0.54);
		const paragraph = line(
			'A full line of running text that spans most of the page.',
			box(0.1, 0.25, 0.8, 0.02),
		);

		expect(detectInkFigureRegions([paragraph], [top, bottom])).toHaveLength(2);
	});

	it('joins side-by-side drawings with a short label between them', () => {
		const left = box(0.17, 0.23, 0.3, 0.08);
		const right = box(0.53, 0.23, 0.29, 0.07);
		const root = line('f(4)', box(0.47, 0.235, 0.05, 0.02));

		const regions = detectInkFigureRegions([root], [left, right]);

		expect(regions).toHaveLength(1);
		expect(regions[0]?.labelLines).toEqual([root]);
	});

	it('does not join drawings separated by more than the gap limit', () => {
		const top = box(0.14, 0.14, 0.73, 0.08);
		const bottom = box(0.14, 0.42, 0.73, 0.4);
		const step = line('Expand Network.', box(0.7, 0.3, 0.12, 0.02));

		expect(detectInkFigureRegions([step], [top, bottom])).toHaveLength(2);
	});

	it('turns a drawing candidate into a figure block and keeps its labels out of the prose', () => {
		const page: OcrPageResult = {
			page: 42,
			widthPx: 1600,
			heightPx: 2200,
			lines: [
				line(
					'The following map should give you an idea of how to tackle the interview process.',
					box(0.1, 0.1, 0.8, 0.016),
				),
				line('Build projects', box(0.3, 0.3, 0.14, 0.02)),
				line('Learn languages', box(0.6, 0.3, 0.14, 0.02)),
			],
			figureCandidates: [box(0.14, 0.27, 0.73, 0.1)],
		};

		const blocks = processOcrPagesToDocuments([page], { profile: 'auto' })[0]?.blocks ?? [];
		const figures = blocks.filter(block => block.text.startsWith('![Figure from page 42]'));

		expect(figures.map(block => block.text)).toEqual([
			'![Figure from page 42](figures/page-0042-figure-01.png)',
		]);
		expect(blocks.some(block => block.text.includes('Learn languages'))).toBe(false);
		expect(blocks.some(block => block.text.includes('The following map'))).toBe(true);
	});

	it.skipIf(process.platform !== 'darwin' || !existsSync(join(process.cwd(), 'test/ctci.pdf')))(
		'finds the flowcharts on pages 42 and 43 and the tree on page 57, but not the table or code',
		async () => {
			const result = await new VisionOcrProvider().recognizePages({
				pdfPath: join(process.cwd(), 'test/ctci.pdf'),
				pages: [42, 43, 55, 57, 58],
				dpi: 220,
				language: 'en',
			});
			const documents = processOcrPagesToDocuments(result.pages, { profile: 'auto' });
			const figuresOn = (page: number) =>
				documents
					.find(doc => doc.frontmatter.page === page)
					?.blocks.filter(block => block.text.startsWith('![Figure from page')) ?? [];

			expect(figuresOn(42)).toHaveLength(1);
			expect(figuresOn(43)).toHaveLength(1);
			expect(figuresOn(57)).toHaveLength(1);
			expect(figuresOn(55)).toHaveLength(0);
			expect(figuresOn(58)).toHaveLength(0);
			const flowchart = figuresOn(42)[0]?.bbox;
			expect(flowchart?.y).toBeLessThan(0.16);
			expect(bottomOf(flowchart ?? box(0, 0, 0, 0))).toBeGreaterThan(0.8);
		},
		60_000,
	);
});
