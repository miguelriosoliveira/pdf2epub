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
import { reference, relationships } from '../fixtures/coverage/reference.ts';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures/coverage');

function makeSyntheticPdf(
	pages: {
		width?: number;
		height?: number;
		rotate?: number;
		commands: string[];
		corruptStream?: boolean;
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
		const contentStr = page.commands.join('\n');
		const contentRef = page.corruptStream
			? add('<< /Filter /FlateDecode /Length 8 >>\nstream\nnot-zlib\nendstream')
			: add(`<< /Length ${contentStr.length} >>\nstream\n${contentStr}\nendstream`);
		const rotateAttr = page.rotate ? ` /Rotate ${page.rotate}` : '';
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}]${rotateAttr} /Resources << /Font << /F 3 0 R >> >> /Contents ${contentRef} >>`,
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
	it('matches all annotated regions, marks, columns, tables and relationships on notes.pdf without OCR', async () => {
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

		// Verify page 1 columns, reading order, footnote rule and anchor relationship.
		const page1 = first.pages[0];
		expect(page1?.status).toBe('ok');
		if (page1?.status === 'ok') {
			expect(page1.columns.length).toBeGreaterThanOrEqual(2);
			const idByRef = new Map(comparison.matched.map(m => [m.referenceId, m.regionId]));
			const leftRegion = page1.regions.find(r => r.id === idByRef.get('left'));
			const rightRegion = page1.regions.find(r => r.id === idByRef.get('right'));
			const noteRegion = page1.regions.find(r => r.id === idByRef.get('note'));
			expect(leftRegion?.column).toBe(0);
			expect(rightRegion?.column).toBe(1);
			expect(noteRegion?.marks.some(m => m.kind === 'rule')).toBe(true);
			expect(leftRegion?.relationships).toContainEqual({
				relation: 'footnote',
				targetRegionId: idByRef.get('note'),
			});

			// All within-page precedence relationships on page 1 hold in reading order.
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

		// Verify page 2 table geometry (3x2 cells including empty cell) and cell underline mark.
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
	});

	it('matches scanned, mixed and noisy blank pages on signals.pdf while suppressing invisible text', async () => {
		const pdfPath = resolve(FIXTURES_DIR, 'signals.pdf');
		const inventory = await buildSourceInventory(pdfPath);

		const comparison = compareInventoryToReference(inventory, annotationsFor('signals'), 0.5);
		expect(comparison.missedByKind).toEqual({});
		expect(comparison.extraByKind).toEqual({});
		expect(comparison.missed).toEqual([]);
		expect(comparison.extra).toEqual([]);

		// Page 1: noisy blank has only noise specks, zero invented prose.
		const page1 = inventory.pages[0];
		expect(page1?.status).toBe('ok');
		if (page1?.status === 'ok') {
			expect(page1.regions.every(r => r.kind === 'noise')).toBe(true);
			expect(page1.regions).toHaveLength(3);
		}

		// Page 2: one-word scanned page survives and is flagged ambiguous for investigation.
		const page2 = inventory.pages[1];
		expect(page2?.status).toBe('ok');
		if (page2?.status === 'ok') {
			expect(page2.regions).toHaveLength(1);
			expect(page2.regions[0]?.kind).toBe('prose');
			expect(page2.regions[0]?.ambiguous).toBe(true);
		}

		// Page 3: faint labeled diagram survives with left-to-right arrow; invisible "WRONG" text suppressed.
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
		}
	});

	it('does not classify a blank page as body text from invisible text alone', async () => {
		const pdf = makeSyntheticPdf([
			{
				commands: ['BT /F 12 Tf 3 Tr 40 300 Td (Hidden OCR layer on blank page) Tj ET'],
			},
		]);
		const inventory = await buildSourceInventory(pdf);
		const page = inventory.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status === 'ok') {
			expect(page.invisibleTextSuppressed).toBe(1);
			expect(page.regions).toEqual([]);
		}
	});

	it('normalizes rotated pages into visible top-left coordinates and detects skewed pixel lines', async () => {
		const rotated = makeSyntheticPdf([
			{
				width: 320,
				height: 400,
				rotate: 90,
				commands: ['BT /F 14 Tf 0 Tr 30 350 Td (Rotated heading) Tj ET'],
			},
		]);
		const inv = await buildSourceInventory(rotated);
		const page = inv.pages[0];
		expect(page?.status).toBe('ok');
		if (page?.status === 'ok') {
			expect(page.rotation).toBe(90);
			expect(page.widthPt).toBe(400);
			expect(page.heightPt).toBe(320);
			expect(page.regions).toHaveLength(1);
			const box = page.regions[0]?.bbox;
			expect(box).toBeDefined();
			if (box) {
				expect(box.x).toBeGreaterThanOrEqual(0);
				expect(box.y).toBeGreaterThanOrEqual(0);
				expect(box.x + box.width).toBeLessThanOrEqual(1);
				expect(box.y + box.height).toBeLessThanOrEqual(1);
			}
		}

		// Render tilted horizontal text bars (~3 degrees) to verify skew detection & deskewing.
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
		expect(analyzed.regions.length).toBeGreaterThanOrEqual(1);
	});

	it('bounds render buffers per page and continues on independent pages after a page error', async () => {
		const big = new Uint8Array(1000 * 1000).fill(255);
		big[500 * 1000 + 500] = 0;
		const bounded = boundGrayscaleSurface({ width: 1000, height: 1000, pixels: big }, 64 * 1024);
		expect(bounded.pixels.byteLength).toBeLessThanOrEqual(64 * 1024);
		expect(bounded.pixels.includes(0)).toBe(true);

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

		// Also verify rasterizer failures on one page do not abort independent pages.
		const blankPdf = makeSyntheticPdf([{ commands: [] }, { commands: [] }]);
		const withFailingRasterizer = await buildSourceInventory(blankPdf, {
			rasterizer: page => {
				if (page === 1) throw new Error('Simulated raster failure on page 1');
				return { width: 64, height: 64, pixels: new Uint8Array(64 * 64).fill(255) };
			},
		});
		expect(withFailingRasterizer.pages[0]?.status).toBe('error');
		expect(withFailingRasterizer.pages[1]?.status).toBe('ok');
	});
});
