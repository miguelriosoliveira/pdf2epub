import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	bboxIoU,
	buildSourceInventory,
	compareInventoryToReference,
	type ReferenceAnnotation,
} from '../../src/coverage/inventory.ts';
import {
	analyzeGrayscaleSurface,
	boundGrayscaleSurface,
} from '../../src/coverage/pixel-analysis.ts';
import { generateNotesPdf } from '../fixtures/coverage/generate.ts';
import {
	notesBenchmarkReference,
	reference,
	relationships,
} from '../fixtures/coverage/reference.ts';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures/coverage');

function makeSyntheticPdf(
	pages: {
		width?: number;
		height?: number;
		rotate?: number;
		commands: string[];
		corruptStream?: boolean;
		pixels?: { width: number; height: number; data: Buffer };
		jpegPlaceholder?: boolean;
	}[],
): Buffer {
	const objects: string[] = [];
	function add(body: string) {
		objects.push(body);
		return `${objects.length} 0 R`;
	}
	add('<< /Type /Catalog /Pages 2 0 R >>');
	add('');
	add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
	const kids = pages.map(page => {
		const w = page.width ?? 320;
		const h = page.height ?? 400;
		let resources = '/Font << /F 3 0 R >>';
		const commands = [...page.commands];
		if (page.pixels) {
			const imgBody = page.pixels.data.toString('latin1');
			const imgRef = add(
				`<< /Type /XObject /Subtype /Image /Width ${page.pixels.width} /Height ${page.pixels.height} /ColorSpace /DeviceGray /BitsPerComponent 8 /Length ${imgBody.length} >>\nstream\n${imgBody}\nendstream`,
			);
			resources += ` /XObject << /Scan ${imgRef} >>`;
			commands.unshift(`q ${w} 0 0 ${h} 0 0 cm /Scan Do Q`);
		} else if (page.jpegPlaceholder) {
			const imgRef = add(
				'<< /Type /XObject /Subtype /Image /Width 100 /Height 80 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length 4 >>\nstream\nJPEG\nendstream',
			);
			resources += ` /XObject << /Photo ${imgRef} >>`;
			commands.push('q 160 0 0 120 80 140 cm /Photo Do Q');
		}
		const contentStr = commands.join('\n');
		const contentRef = page.corruptStream
			? add('<< /Filter /FlateDecode /Length 8 >>\nstream\nnot-zlib\nendstream')
			: add(`<< /Length ${contentStr.length} >>\nstream\n${contentStr}\nendstream`);
		const rotateAttr = page.rotate ? ` /Rotate ${page.rotate}` : '';
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}]${rotateAttr} /Resources << ${resources} >> /Contents ${contentRef} >>`,
		);
	});
	objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
	let bytes = '%PDF-1.4\n';
	const offsets = objects.map((obj, i) => {
		const offset = bytes.length;
		bytes += `${i + 1} 0 obj\n${obj}\nendobj\n`;
		return `${String(offset).padStart(10, '0')} 00000 n \n`;
	});
	const xref = bytes.length;
	bytes += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
	bytes += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(bytes, 'latin1');
}

function annotationsFor(book: 'notes' | 'signals'): ReferenceAnnotation[] {
	return Object.entries(reference())
		.filter(([, source]) => source.book === book)
		.map(([id, source]) => ({
			id,
			page: source.page,
			kind: source.kind,
			bbox: source.bbox,
		}));
}

describe('independent source-region inventory (01.03)', () => {
	it('keeps ordinary body prose as prose when a table uses smaller print', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: [
					'0.8 w 40 170 240 120 re S 160 170 m 160 290 l S 40 200 m 280 200 l S 40 230 m 280 230 l S 40 260 m 280 260 l S',
					...['Alpha', 'Beta', 'Gamma', 'Delta'].flatMap((value, row) => [
						`BT /F 7 Tf 0 Tr 50 ${280 - row * 30} Td (${value}) Tj ET`,
						`BT /F 7 Tf 0 Tr 170 ${280 - row * 30} Td (Cell) Tj ET`,
					]),
					'BT /F 10 Tf 0 Tr 20 100 Td (A normal paragraph without punctuation) Tj ET',
				],
			},
		]);
		const inventory = await buildSourceInventory(pdf);
		const page = inventory.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status !== 'ok') throw new Error('Expected inspected page');
		expect(
			page.regions.find(region =>
				region.lines.some(line => line.nativeText?.startsWith('A normal paragraph')),
			)?.kind,
		).toBe('prose');
	});
	it('keeps ordinary paragraphs as prose when a small table and a small caption occur on the page', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: [
					'0.8 w 40 170 240 120 re S 160 170 m 160 290 l S 40 200 m 280 200 l S 40 230 m 280 230 l S 40 260 m 280 260 l S',
					...['Alpha', 'Beta', 'Gamma', 'Delta'].flatMap((value, row) => [
						`BT /F 7 Tf 0 Tr 50 ${280 - row * 30} Td (${value}) Tj ET`,
						`BT /F 7 Tf 0 Tr 170 ${280 - row * 30} Td (Cell) Tj ET`,
					]),
					'BT /F 10 Tf 0 Tr 20 145 Td (First ordinary body paragraph) Tj ET',
					'BT /F 10 Tf 0 Tr 20 115 Td (Second ordinary body paragraph) Tj ET',
					'BT /F 8 Tf 0 Tr 20 60 Td (Figure 1. Small caption) Tj ET',
				],
			},
		]);
		const inventory = await buildSourceInventory(pdf);
		const page = inventory.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status !== 'ok') throw new Error('Expected inspected page');
		for (const text of ['First ordinary body paragraph', 'Second ordinary body paragraph']) {
			expect(
				page.regions.find(region => region.lines.some(line => line.nativeText === text))?.kind,
			).toBe('prose');
		}
	});

	it('keeps a section reference in a page footer as ordinary prose', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: [
					'BT /F 10 Tf 0 Tr 20 300 Td (The procedure continues on the next page.) Tj ET',
					'BT /F 10 Tf 0 Tr 20 18 Td (Section 12) Tj ET',
				],
			},
		]);
		const inventory = await buildSourceInventory(pdf);
		const page = inventory.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status !== 'ok') throw new Error('Expected inspected page');
		expect(
			page.regions.find(region => region.lines.some(line => line.nativeText === 'Section 12'))
				?.kind,
		).toBe('prose');
	});

	it('does not turn a repeated section running header into a heading on every page', async () => {
		const pdf = makeSyntheticPdf(
			['A first paragraph.', 'A second paragraph.'].map(text => ({
				commands: [
					'BT /F 10 Tf 0 Tr 20 382 Td (Section 12) Tj ET',
					`BT /F 10 Tf 0 Tr 20 300 Td (${text}) Tj ET`,
				],
			})),
		);
		const inventory = await buildSourceInventory(pdf);
		for (const page of inventory.pages) {
			if (page.status !== 'ok') throw new Error('Expected inspected page');
			expect(
				page.regions.find(region => region.lines.some(line => line.nativeText === 'Section 12'))
					?.kind,
			).not.toBe('heading');
		}
	});

	it('reports section headings classified as prose in the 50-page notes benchmark', async () => {
		const inventory = await buildSourceInventory(generateNotesPdf(50));
		const annotations = Object.entries(notesBenchmarkReference(50)).map(([id, source]) => ({
			id,
			page: source.page,
			kind: source.kind,
			bbox: source.bbox,
		}));
		const comparison = compareInventoryToReference(inventory, annotations, 0.5);
		expect(comparison.missed.map(region => region.id)).toEqual(
			Array.from({ length: 50 }, (_, index) => `p${index + 1}-section`),
		);
		expect(comparison.extra).toHaveLength(50);
		expect(comparison.extra.every(region => region.kind === 'prose')).toBe(true);
	});
	it('matches all annotated regions, marks, columns, tables and cross-page continuations on notes.pdf without OCR', async () => {
		const pdfPath = resolve(FIXTURES_DIR, 'notes.pdf');
		const first = await buildSourceInventory(pdfPath);
		const second = await buildSourceInventory(pdfPath);

		expect(first).toEqual(second);
		expect(first.totalPages).toBe(5);
		expect(first.selectedPages).toEqual([1, 2, 3, 4, 5]);

		const comparison = compareInventoryToReference(first, annotationsFor('notes'), 0.5);
		expect(comparison.missedByKind).toEqual({});
		expect(comparison.extraByKind).toEqual({});
		expect(comparison.missed).toEqual([]);
		expect(comparison.extra).toEqual([]);

		const idByRef = new Map(comparison.matched.map(m => [m.referenceId, m.regionId]));

		const page1 = first.pages[0];
		expect(page1?.status).toBe('ok');
		if (page1?.status === 'ok') {
			expect(page1.columns.map(c => c.index)).toEqual([0, 1]);
			const leftRegion = page1.regions.find(r => r.id === idByRef.get('left'));
			const rightRegion = page1.regions.find(r => r.id === idByRef.get('right'));
			const noteRegion = page1.regions.find(r => r.id === idByRef.get('note'));
			expect(leftRegion?.column).toBe(0);
			expect(rightRegion?.column).toBe(1);
			expect(noteRegion?.marks.some(m => m.kind === 'rule')).toBe(true);
			expect(leftRegion?.relationships).toContainEqual({
				relation: 'footnote',
				targetPage: 1,
				targetRegionId: idByRef.get('note'),
			});

			const orderById = new Map(page1.regions.map(r => [r.id, r.order]));
			for (const [from, rel, to] of relationships) {
				if (rel !== 'precedes') continue;
				const fromId = idByRef.get(from);
				const toId = idByRef.get(to);
				if (!fromId || !toId) continue;
				const fromOrder = orderById.get(fromId);
				const toOrder = orderById.get(toId);
				if (fromOrder !== undefined && toOrder !== undefined) {
					expect(fromOrder).toBeLessThan(toOrder);
				}
			}
		}

		const page2 = first.pages[1];
		expect(page2?.status).toBe('ok');
		if (page2?.status === 'ok') {
			const tableRegion = page2.regions.find(r => r.kind === 'table');
			expect(tableRegion?.table?.rows).toBe(3);
			expect(tableRegion?.table?.columns).toBe(2);
			expect(tableRegion?.table?.cells.find(c => c.row === 1 && c.col === 1)?.empty).toBe(true);
			const underline = tableRegion?.marks.find(m => m.kind === 'underline');
			const expectedUnderline = reference().grid.marks[0];
			expect(underline).toBeDefined();
			if (underline && expectedUnderline) {
				expect(bboxIoU(underline.bbox, expectedUnderline.bbox)).toBeGreaterThan(0.5);
			}
			const equation = page2.regions.find(r => r.kind === 'equation');
			expect(equation?.lines[0]?.nativeText).toBe('v = d / t');
		}

		const page3 = first.pages[2];
		const page4 = first.pages[3];
		if (page3?.status === 'ok' && page4?.status === 'ok') {
			expect(page3.regions[0]?.relationships).toContainEqual({
				relation: 'continues',
				targetPage: 4,
				targetRegionId: idByRef.get('middle'),
			});
			expect(page4.regions[0]?.relationships).toContainEqual({
				relation: 'continues',
				targetPage: 5,
				targetRegionId: idByRef.get('end'),
			});
		}
	});

	it('matches scanned, mixed and noisy blank pages on signals.pdf with cross-page caption and invisible text suppressed', async () => {
		const pdfPath = resolve(FIXTURES_DIR, 'signals.pdf');
		const inventory = await buildSourceInventory(pdfPath);

		const comparison = compareInventoryToReference(inventory, annotationsFor('signals'), 0.5);
		expect(comparison.missedByKind).toEqual({});
		expect(comparison.extraByKind).toEqual({});
		expect(comparison.missed).toEqual([]);
		expect(comparison.extra).toEqual([]);

		const idByRef = new Map(comparison.matched.map(m => [m.referenceId, m.regionId]));

		const page1 = inventory.pages[0];
		expect(page1?.status).toBe('ok');
		if (page1?.status === 'ok') {
			expect(page1.regions.every(r => r.kind === 'noise')).toBe(true);
			expect(page1.regions).toHaveLength(3);
		}

		const page2 = inventory.pages[1];
		expect(page2?.status).toBe('ok');
		if (page2?.status === 'ok') {
			expect(page2.regions).toHaveLength(1);
			expect(page2.regions[0]?.kind).toBe('prose');
			expect(page2.regions[0]?.ambiguous).toBe(true);
		}

		const page3 = inventory.pages[2];
		expect(page3?.status).toBe('ok');
		if (page3?.status === 'ok') {
			expect(page3.invisibleTextSuppressed).toBe(1);
			expect(JSON.stringify(page3)).not.toContain('WRONG');
			const diagram = page3.regions.find(r => r.kind === 'figure');
			const arrow = diagram?.marks.find(m => m.kind === 'arrow');
			const expectedArrow = reference().diagram.marks[0];
			expect(arrow?.direction).toBe('left-to-right');
			if (arrow && expectedArrow) {
				expect(bboxIoU(arrow.bbox, expectedArrow.bbox)).toBeGreaterThan(0.5);
			}
			expect(diagram?.relationships).toContainEqual({
				relation: 'caption',
				targetPage: 4,
				targetRegionId: idByRef.get('caption'),
			});
		}
	});

	it('does not classify a blank page as body text from invisible text alone', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: [
					'BT /F 12 Tf 3 Tr 40 300 Td (Hidden OCR layer on blank page) Tj ET',
					'BT /F 12 Tf 7 Tr 40 260 Td (Clip-only hidden text) Tj ET',
				],
			},
		]);
		const inventory = await buildSourceInventory(pdf);
		const page = inventory.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status === 'ok') {
			expect(page.invisibleTextSuppressed).toBe(2);
			expect(page.regions).toEqual([]);
		}
	});

	it('applies ISO clockwise /Rotate 90, 180, 270 to both native text and embedded raster scans, and detects skew', async () => {
		const scan = Buffer.alloc(320 * 400, 255);
		for (let y = 20; y < 40; y++) {
			scan.fill(0, y * 320 + 20, y * 320 + 40);
		}
		const pdf = makeSyntheticPdf([
			{
				width: 320,
				height: 400,
				rotate: 90,
				commands: ['BT /F 10 Tf 0 Tr 20 360 Td (TopLeft) Tj ET'],
				pixels: { width: 320, height: 400, data: scan },
			},
			{
				width: 320,
				height: 400,
				rotate: 180,
				commands: ['BT /F 10 Tf 0 Tr 20 360 Td (TopLeft) Tj ET'],
			},
			{
				width: 320,
				height: 400,
				rotate: 270,
				commands: ['BT /F 10 Tf 0 Tr 20 360 Td (TopLeft) Tj ET'],
			},
		]);
		const inv = await buildSourceInventory(pdf);

		// 90° clockwise: PDF top-left (20, 360) moves to visible top-right.
		const p90 = inv.pages[0];
		expect(p90?.status).toBe('ok');
		if (p90?.status === 'ok') {
			expect(p90.widthPt).toBe(400);
			expect(p90.heightPt).toBe(320);
			const textReg = p90.regions.find(r => r.source === 'native');
			expect(textReg?.bbox.x).toBeGreaterThan(0.8);
			expect(textReg?.bbox.y).toBeLessThan(0.2);
			const pixelReg = p90.regions.find(r => r.source === 'pixel');
			if (pixelReg) {
				expect(pixelReg.bbox.x).toBeGreaterThan(0.8);
				expect(pixelReg.bbox.y).toBeLessThan(0.2);
			}
		}

		// 180° clockwise: PDF top-left (20, 360) moves to visible bottom-right.
		const p180 = inv.pages[1];
		expect(p180?.status).toBe('ok');
		if (p180?.status === 'ok') {
			const textReg = p180.regions[0];
			expect(textReg?.bbox.x).toBeGreaterThan(0.7);
			expect(textReg?.bbox.y).toBeGreaterThan(0.85);
		}

		// 270° clockwise: PDF top-left (20, 360) moves to visible bottom-left.
		const p270 = inv.pages[2];
		expect(p270?.status).toBe('ok');
		if (p270?.status === 'ok') {
			const textReg = p270.regions[0];
			expect(textReg?.bbox.x).toBeLessThan(0.2);
			expect(textReg?.bbox.y).toBeGreaterThan(0.7);
		}

		const w = 240;
		const h = 240;
		const pixels = new Uint8Array(w * h).fill(255);
		const rad = (3 * Math.PI) / 180;
		for (const baseY of [60, 90, 120, 150]) {
			for (let x = 30; x < 210; x++) {
				const y = Math.round(baseY + (x - w / 2) * Math.tan(rad));
				for (let dy = -2; dy <= 2; dy++) {
					const py = y + dy;
					if (py >= 0 && py < h) pixels[py * w + x] = 20;
				}
			}
		}
		const analyzed = analyzeGrayscaleSurface({ width: w, height: h, pixels });
		expect(Math.abs(analyzed.skewDeg)).toBeGreaterThanOrEqual(2);
		expect(Math.abs(analyzed.skewDeg)).toBeLessThanOrEqual(4);
	});

	it('merges multi-run same-baseline text, orders multi-paragraph two-column layouts column-wise, and preserves compressed figures', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: [
					'BT /F 10 Tf 0 Tr 20 360 Td (Hello ) Tj (world!) Tj ET',
					'BT /F 10 Tf 0 Tr 20 300 Td (Left para one) Tj ET',
					'BT /F 10 Tf 0 Tr 180 300 Td (Right para one) Tj ET',
					'BT /F 10 Tf 0 Tr 20 260 Td (Left para two) Tj ET',
					'BT /F 10 Tf 0 Tr 180 260 Td (Right para two) Tj ET',
					'BT /F 12 Tf 0 Tr 110 180 Td (f(x) = g(x)) Tj ET',
				],
			},
			{
				commands: ['BT /F 16 Tf 0 Tr 20 360 Td (Photo section) Tj ET'],
				jpegPlaceholder: true,
			},
		]);

		const inv = await buildSourceInventory(pdf);
		const p1 = inv.pages[0];
		expect(p1?.status).toBe('ok');
		if (p1?.status === 'ok') {
			expect(p1.regions[0]?.lines).toHaveLength(1);
			expect(p1.regions[0]?.lines[0]?.nativeText).toContain('Hello');
			expect(p1.regions[0]?.lines[0]?.nativeText).toContain('world!');

			const texts = p1.regions.map(r => r.lines.map(l => l.nativeText).join(' '));
			const l1 = texts.findIndex(t => t.includes('Left para one'));
			const l2 = texts.findIndex(t => t.includes('Left para two'));
			const r1 = texts.findIndex(t => t.includes('Right para one'));
			const r2 = texts.findIndex(t => t.includes('Right para two'));
			expect(l1).toBeLessThan(l2);
			expect(l2).toBeLessThan(r1);
			expect(r1).toBeLessThan(r2);

			expect(p1.regions.find(r => r.lines[0]?.nativeText === 'f(x) = g(x)')?.kind).toBe('equation');
		}

		const p2 = inv.pages[1];
		expect(p2?.status).toBe('ok');
		if (p2?.status === 'ok') {
			expect(p2.regions.some(r => r.kind === 'heading')).toBe(true);
			const photo = p2.regions.find(r => r.kind === 'figure');
			expect(photo?.ambiguous).toBe(true);
		}

		const hiW = 1280;
		const hiH = 1600;
		const hiPixels = new Uint8Array(hiW * hiH).fill(255);
		for (let dy = 0; dy < 5; dy++) {
			hiPixels.fill(0, (120 + dy) * hiW + 80, (120 + dy) * hiW + 85);
		}
		const hiResult = analyzeGrayscaleSurface({ width: hiW, height: hiH, pixels: hiPixels });
		expect(hiResult.regions).toHaveLength(1);
		expect(hiResult.regions[0]?.kind).toBe('noise');

		// Superscript baseline offset on the same line stays merged in left-to-right order,
		// and a 2-line [heading, prose] page still classifies the heading accurately.
		const superscriptAndHeading = makeSyntheticPdf([
			{
				commands: [
					'BT /F 16 Tf 0 Tr 20 360 Td (Section title) Tj ET',
					'BT /F 10 Tf 0 Tr 20 300 Td (See note) Tj ET',
					'BT /F 7 Tf 0 Tr 69 302 Td ([1]) Tj ET',
					'BT /F 10 Tf 0 Tr 84 300 Td (for details.) Tj ET',
				],
			},
		]);
		const supInv = await buildSourceInventory(superscriptAndHeading);
		const supPage = supInv.pages[0];
		expect(supPage?.status).toBe('ok');
		if (supPage?.status === 'ok') {
			expect(supPage.regions[0]?.kind).toBe('heading');
			expect(supPage.regions[1]?.lines).toHaveLength(1);
			expect(supPage.regions[1]?.lines[0]?.nativeText).toContain('See note');
			expect(supPage.regions[1]?.lines[0]?.nativeText).toContain('[1]');
			expect(supPage.regions[1]?.lines[0]?.nativeText).toContain('for details.');
		}
	});

	it('bounds render buffers (including strip images) and continues on independent pages after a page error', async () => {
		const big = new Uint8Array(1000 * 1000).fill(255);
		big[500 * 1000 + 500] = 0;
		const bounded = boundGrayscaleSurface({ width: 1000, height: 1000, pixels: big }, 64 * 1024);
		expect(bounded.pixels.byteLength).toBeLessThanOrEqual(64 * 1024);
		expect(bounded.pixels.includes(0)).toBe(true);

		const strip = new Uint8Array(10000 * 4).fill(255);
		const boundedStrip = boundGrayscaleSurface({ width: 10000, height: 4, pixels: strip }, 1024);
		expect(boundedStrip.pixels.byteLength).toBeLessThanOrEqual(1024);

		const pdf = makeSyntheticPdf([
			{ commands: ['BT /F 12 Tf 0 Tr 20 350 Td (First healthy page) Tj ET'] },
			{ commands: [], corruptStream: true },
			{ commands: ['BT /F 12 Tf 0 Tr 20 350 Td (Third healthy page) Tj ET'] },
		]);
		const inventory = await buildSourceInventory(pdf, { maxBufferBytes: 64 * 1024 });
		expect(inventory.peakBufferBytes).toBeLessThanOrEqual(64 * 1024);
		expect(inventory.pages[0]?.status).toBe('ok');
		expect(inventory.pages[1]?.status).toBe('error');
		if (inventory.pages[1]?.status === 'error') {
			expect(inventory.pages[1].page).toBe(2);
			expect(inventory.pages[1].error.length).toBeGreaterThan(0);
		}
		expect(inventory.pages[2]?.status).toBe('ok');

		const mixedPdf = makeSyntheticPdf([
			{ commands: ['BT /F 12 Tf 0 Tr 20 350 Td (Mixed page one) Tj ET'] },
			{ commands: ['BT /F 12 Tf 0 Tr 20 350 Td (Mixed page two) Tj ET'] },
		]);
		let rasterizerCalls = 0;
		const withRasterizer = await buildSourceInventory(mixedPdf, {
			rasterizer: page => {
				rasterizerCalls++;
				if (page === 1) throw new Error('Simulated raster failure on page 1');
				return { width: 64, height: 64, pixels: new Uint8Array(64 * 64).fill(255) };
			},
		});
		expect(rasterizerCalls).toBe(2);
		expect(withRasterizer.pages[0]?.status).toBe('error');
		expect(withRasterizer.pages[1]?.status).toBe('ok');
	});
});
