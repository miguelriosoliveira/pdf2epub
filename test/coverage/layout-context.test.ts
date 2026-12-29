import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	bboxIoU,
	buildSourceInventory,
	type InventoryRegion,
} from '../../src/coverage/inventory.ts';
import {
	analyzeBookLayout,
	classifyBookLayout,
	selectRepresentativeContextPages,
} from '../../src/coverage/layout-context.ts';
import { generateNotesPdf } from '../fixtures/coverage/generate.ts';
import {
	notesBenchmarkReference,
	notesBenchmarkRelationships,
} from '../fixtures/coverage/reference.ts';

const FIXTURES_DIR = resolve(import.meta.dirname, '../fixtures/coverage');

function makeBookPdf(
	pages: {
		width?: number;
		height?: number;
		commands: string[];
		pixels?: { width: number; height: number; data: Buffer };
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
		}
		const contentStr = commands.join('\n');
		const contentRef = add(`<< /Length ${contentStr.length} >>\nstream\n${contentStr}\nendstream`);
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << ${resources} >> /Contents ${contentRef} >>`,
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

function text(x: number, y: number, value: string, size = 10): string {
	const escaped = value.replace(/[\\()]/g, '\\$&');
	return `BT /F ${size} Tf 0 Tr ${x} ${y} Td (${escaped}) Tj ET`;
}

function buildSixteenPageBook(): Buffer {
	const bindingScan = Buffer.alloc(320 * 400, 255);
	for (let y = 20; y < 380; y++) {
		bindingScan.fill(20, y * 320, y * 320 + 4);
	}

	return makeBookPdf([
		// 1: Cover
		{ commands: [text(60, 240, 'FIELD MANUAL', 20), text(90, 200, 'By A. Reader', 12)] },
		// 2: Dedication + Roman folio i
		{ commands: [text(70, 220, 'For the harbor crew.', 10), text(150, 18, 'i', 9)] },
		// 3: Preface + Roman folio ii
		{ commands: [text(40, 280, 'Preface notes for readers.', 10), text(150, 18, 'ii', 9)] },
		// 4: Chapter opening (13pt title — same text as recto header!) + unique footer + folio 1
		{
			commands: [
				text(20, 355, 'Tides and Locks', 13),
				text(20, 300, 'Inspect the lock before sunrise.', 10),
				text(20, 286, 'Check the marker on the wall.', 10),
				text(20, 18, 'Special notice: spring tides only.', 10),
				text(280, 18, '1', 9),
			],
		},
		// 5: Recto header "Tides and Locks" + repeated body example + distinct numbered note + folio 2
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(20, 300, 'Example: open valve A.', 10),
				text(20, 260, 'Wait three minutes.', 10),
				text(20, 18, 'See Appendix 1', 9),
				text(280, 18, '2', 9),
			],
		},
		// 6: Verso header "Field Manual" + repeated body example + distinct numbered note + folio 3
		{
			commands: [
				text(20, 376, 'Field Manual', 9),
				text(20, 300, 'Example: open valve A.', 10),
				text(20, 260, 'Record the level.', 10),
				text(160, 18, 'See Appendix 2', 9),
				text(20, 18, '3', 9),
			],
		},
		// 7: Recto header + running footer + folio 4
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(20, 300, 'Inspect the outer gate.', 10),
				text(100, 18, 'Harbor Authority', 9),
				text(280, 18, '4', 9),
			],
		},
		// 8: Verso header + folio 5
		{
			commands: [
				text(20, 376, 'Field Manual', 9),
				text(20, 300, 'Inspect the inner gate.', 10),
				text(20, 18, '5', 9),
			],
		},
		// 9: Recto header + running footer + folio 6
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(20, 300, 'Log the water depth.', 10),
				text(100, 18, 'Harbor Authority', 9),
				text(280, 18, '6', 9),
			],
		},
		// 10..13: Two-column section
		{
			commands: [
				text(20, 376, 'Field Manual', 9),
				text(20, 300, 'Left col ten.', 10),
				text(180, 300, 'Right col ten.', 10),
				text(20, 18, '7', 9),
			],
		},
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(20, 300, 'Left col eleven.', 10),
				text(180, 300, 'Right col eleven.', 10),
				text(280, 18, '8', 9),
			],
		},
		{
			commands: [
				text(20, 376, 'Field Manual', 9),
				text(20, 300, 'Left col twelve.', 10),
				text(180, 300, 'Right col twelve.', 10),
				text(20, 18, '9', 9),
			],
		},
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(20, 300, 'Left col thirteen.', 10),
				text(180, 300, 'Right col thirteen.', 10),
				text(280, 18, '10', 9),
			],
		},
		// 14..15: Cross-page code continuation underneath running headers & folios
		{
			commands: [
				text(20, 376, 'Field Manual', 9),
				text(32, 80, 'def check(depth):', 10),
				text(32, 66, '    limit = (depth +', 10),
				text(100, 18, 'Harbor Authority', 9),
				text(20, 18, '11', 9),
			],
		},
		{
			commands: [
				text(200, 376, 'Tides and Locks', 9),
				text(32, 344, '        1)', 10),
				text(32, 330, '    return depth > limit', 10),
				text(100, 18, 'Harbor Authority', 9),
				text(280, 18, '12', 9),
			],
		},
		// 16: Blank paper with outer-edge binding mark
		{
			commands: [],
			pixels: { width: 320, height: 400, data: bindingScan },
		},
	]);
}

function summarizePage(result: Awaited<ReturnType<typeof analyzeBookLayout>>, pageNumber: number) {
	const page = result.pages.find(p => p.page === pageNumber);
	if (page?.status !== 'ok') throw new Error(`Missing ok page ${pageNumber}`);
	const selectedSet = new Set(result.selectedPages);
	const excludedIds = new Set(page.excludedRegions.map(e => e.region.id));
	for (const r of page.meaningfulRegions) {
		for (const rel of r.relationships) {
			expect(selectedSet.has(rel.targetPage)).toBe(true);
			expect(excludedIds.has(rel.targetRegionId)).toBe(false);
		}
	}
	for (const e of page.excludedRegions) {
		expect(e.decision.reason.length).toBeGreaterThan(0);
		expect(e.decision.evidence.supportingPages.length).toBeGreaterThanOrEqual(
			e.decision.category === 'noise' || e.decision.category === 'binding-mark' ? 1 : 2,
		);
	}
	return {
		printedLabel: page.printedLabel,
		meaningful: page.meaningfulRegions.map(r => ({
			kind: r.kind,
			text: r.lines.map(l => l.nativeText ?? '').join('\n'),
		})),
		excluded: page.excludedRegions.map(e => ({
			kind: e.decision.resolvedKind,
			category: e.decision.category,
			text: e.region.lines.map(l => l.nativeText ?? '').join('\n'),
		})),
	};
}

describe('book-wide layout context and exclusions (01.04)', () => {
	it('matches every annotated region by kind and location after book-wide layout analysis', async () => {
		const result = await analyzeBookLayout(generateNotesPdf(50));
		const used = new Set<string>();
		const matches = new Map<string, { page: number; regionId: string }>();
		const missing: string[] = [];
		for (const [id, source] of Object.entries(notesBenchmarkReference(50))) {
			const page = result.pages.find(entry => entry.page === source.page);
			const match =
				page?.status === 'ok'
					? page.meaningfulRegions.find(
							region =>
								!used.has(region.id) &&
								region.kind === source.kind &&
								bboxIoU(region.bbox, source.bbox) >= 0.5,
						)
					: undefined;
			if (match) {
				used.add(match.id);
				matches.set(id, { page: source.page, regionId: match.id });
			} else missing.push(id);
		}
		expect(missing).toEqual([]);
		expect(used.size).toBe(170);

		const sectionBoundaryCodePairs = notesBenchmarkRelationships(50).filter(
			pair => matches.get(pair.from)?.page !== matches.get(pair.to)?.page,
		);
		expect(sectionBoundaryCodePairs).toHaveLength(20);
		for (const pair of sectionBoundaryCodePairs) {
			const from = matches.get(pair.from);
			const to = matches.get(pair.to);
			if (!from || !to) throw new Error('Expected every annotated code region to match');
			const targetPage = result.pages.find(page => page.page === to.page);
			const sourcePage = result.pages.find(page => page.page === from.page);
			if (targetPage?.status !== 'ok' || sourcePage?.status !== 'ok') {
				throw new Error('Expected every annotated page to be inspected');
			}
			const section = matches.get(`p${to.page}-section`);
			const sectionRegion = section
				? targetPage.meaningfulRegions.find(region => region.id === section.regionId)
				: undefined;
			const sourceRegion = sourcePage.meaningfulRegions.find(region => region.id === from.regionId);
			const targetRegion = targetPage.meaningfulRegions.find(region => region.id === to.regionId);
			expect(sectionRegion?.kind).toBe('heading');
			expect(sectionRegion?.order).toBeLessThan(targetRegion?.order ?? -1);
			expect(sourceRegion?.relationships).not.toContainEqual({
				relation: pair.relation,
				targetPage: to.page,
				targetRegionId: to.regionId,
			});
		}
	});
	it('promotes each section label using book-wide typography in the notes benchmark', async () => {
		const result = await analyzeBookLayout(generateNotesPdf(50));
		for (const page of result.pages) {
			expect(page.status).toBe('ok');
			if (page.status !== 'ok') throw new Error('Expected inspected page');
			const label = `Section ${String(page.page).padStart(3, '0')}`;
			expect(
				page.meaningfulRegions.find(region => region.lines.some(line => line.nativeText === label))
					?.kind,
			).toBe('heading');
		}
	});
	it('preserves a repeated meaningful notice without terminal punctuation', async () => {
		const bytes = generateNotesPdf(50);
		const input = Buffer.from(
			bytes.toString('latin1').replaceAll('Permit valid until dusk.', 'Permit valid until dusk '),
			'latin1',
		);
		const result = await analyzeBookLayout(input);
		for (let pageNumber = 1; pageNumber <= 50; pageNumber += 5) {
			const page = result.pages.find(entry => entry.page === pageNumber);
			expect(page?.status).toBe('ok');
			if (page?.status !== 'ok') throw new Error('Expected inspected page');
			expect(
				page.meaningfulRegions.some(region =>
					region.lines.some(line => line.nativeText?.trim() === 'Permit valid until dusk'),
				),
			).toBe(true);
		}
	});

	it('preserves the repeated meaningful permit notice in the notes benchmark', async () => {
		const result = await analyzeBookLayout(generateNotesPdf(50));
		for (let pageNumber = 1; pageNumber <= 50; pageNumber += 5) {
			const page = result.pages.find(entry => entry.page === pageNumber);
			expect(page?.status).toBe('ok');
			if (page?.status !== 'ok') throw new Error('Expected inspected page');
			expect(
				page.meaningfulRegions.some(region =>
					region.lines.some(line => line.nativeText === 'Permit valid until dusk.'),
				),
			).toBe(true);
		}
	});

	it('retains independently established sequential printed folios', async () => {
		const pdf = makeBookPdf(
			[1, 2, 3].map(page => ({
				commands: [
					text(20, 300, `Ordinary content for page ${page}.`, 10),
					text(155, 18, String(page), 9),
				],
			})),
		);
		const result = await analyzeBookLayout(pdf);
		expect(result.profile.printedPages.map(entry => entry.printedLabel)).toEqual(['1', '2', '3']);
		for (const page of result.pages) {
			if (page.status !== 'ok') throw new Error('Expected inspected page');
			expect(page.excludedRegions.some(entry => entry.decision.category === 'folio')).toBe(true);
		}
	});
	it('recognizes embedded edge folios while rejecting ordinary prose separators', async () => {
		const book = makeBookPdf([
			{
				commands: [
					text(20, 376, '1 | Chapter', 9),
					text(220, 18, 'Appendix  1', 9),
					text(20, 300, 'Body text on page one.', 10),
					text(20, 280, 'See Appendix 1', 10),
				],
			},
			{
				commands: [
					text(20, 376, '2 | Chapter', 9),
					text(220, 18, 'Appendix  2', 9),
					text(20, 300, 'Body text on page two.', 10),
				],
			},
			{
				commands: [text(20, 376, '3 |Invalid', 9), text(20, 300, 'Body text on page three.', 10)],
			},
			{
				commands: [text(20, 376, 'Margin  words', 9), text(20, 300, 'Body text on page four.', 10)],
			},
		]);

		const result = await analyzeBookLayout(book);
		expect(result.pages.map(page => page.status)).toEqual(['ok', 'ok', 'ok', 'ok']);
		const meaningfulText = result.pages.flatMap(page =>
			page.status === 'ok'
				? page.meaningfulRegions.flatMap(region => region.lines.map(line => line.nativeText ?? ''))
				: [],
		);
		expect(meaningfulText).toContain('See Appendix 1');
	});

	it('produces identical meaningful content and exclusions alone, as a partial range, and in a full 16-page book', async () => {
		const book = buildSixteenPageBook();

		const full = await analyzeBookLayout(book, { pages: 'all' });
		const range = await analyzeBookLayout(book, { pages: [4, 5, 6], contextSampleLimit: 6 });
		const singleOpening = await analyzeBookLayout(book, { pages: [4], contextSampleLimit: 6 });
		const singleRecto = await analyzeBookLayout(book, { pages: [5], contextSampleLimit: 6 });

		expect(range.selectedPages.length + range.contextOnlyPages.length).toBeLessThan(16);
		expect(singleRecto.selectedPages.length + singleRecto.contextOnlyPages.length).toBeLessThan(16);
		expect(range.pages.map(p => p.page)).toEqual([4, 5, 6]);
		expect(range.profile.printedPages.every(e => range.selectedPages.includes(e.pdfPage))).toBe(
			true,
		);

		expect(summarizePage(range, 4)).toEqual(summarizePage(full, 4));
		expect(summarizePage(singleOpening, 4)).toEqual(summarizePage(full, 4));
		expect(summarizePage(range, 5)).toEqual(summarizePage(full, 5));
		expect(summarizePage(singleRecto, 5)).toEqual(summarizePage(full, 5));
		expect(summarizePage(range, 6)).toEqual(summarizePage(full, 6));

		const p4 = summarizePage(full, 4);
		expect(p4.meaningful).toContainEqual({ kind: 'heading', text: 'Tides and Locks' });
		expect(p4.meaningful).toContainEqual({
			kind: 'prose',
			text: 'Special notice: spring tides only.',
		});
		expect(p4.printedLabel).toBe('1');
		expect(
			full.profile.openingHeadings.some(h => h.page === 4 && h.text === 'Tides and Locks'),
		).toBe(true);

		const p5 = summarizePage(full, 5);
		expect(p5.meaningful).toContainEqual({ kind: 'prose', text: 'Tides and Locks' });
		expect(p5.meaningful).toContainEqual({ kind: 'prose', text: 'Example: open valve A.' });
		expect(p5.meaningful).toContainEqual({ kind: 'prose', text: 'See Appendix 1' });
		expect(summarizePage(full, 6).meaningful).toContainEqual({
			kind: 'prose',
			text: 'See Appendix 2',
		});

		expect(summarizePage(full, 7).meaningful).toContainEqual({
			kind: 'prose',
			text: 'Harbor Authority',
		});

		expect(summarizePage(full, 2).printedLabel).toBe('i');
		expect(summarizePage(full, 3).printedLabel).toBe('ii');
		expect(full.profile.printedPages).toHaveLength(14);

		expect(full.profile.sections.map(s => [s.startPage, s.endPage, s.columnCount])).toEqual([
			[1, 9, 1],
			[10, 13, 2],
			[14, 16, 1],
		]);

		const p14 = full.pages.find(p => p.page === 14);
		const p15 = full.pages.find(p => p.page === 15);
		expect(p14?.status === 'ok' && p15?.status === 'ok').toBe(true);
		if (p14?.status === 'ok' && p15?.status === 'ok') {
			expect(
				p14.meaningfulRegions.some(
					region =>
						region.ambiguous && region.lines.some(line => line.nativeText === 'Harbor Authority'),
				),
			).toBe(true);
			expect(
				p14.meaningfulRegions.find(region => region.kind === 'code')?.relationships,
			).toContainEqual({
				relation: 'continues',
				targetPage: 15,
				targetRegionId: p15.meaningfulRegions.find(region => region.kind === 'code')?.id,
			});
		}

		const p16 = full.pages.find(p => p.page === 16);
		expect(p16?.status).toBe('ok');
		if (p16?.status === 'ok') {
			expect(p16.meaningfulRegions).toEqual([]);
			expect(p16.excludedRegions.some(e => e.decision.category === 'binding-mark')).toBe(true);
			expect(p16.blankPageExclusion?.category).toBe('blank-paper');
		}
	});

	it('distributes representative context pages fairly across non-contiguous selections and handles empty selections', () => {
		expect(selectRepresentativeContextPages(50, [], 12)).toEqual([]);
		const sampled = selectRepresentativeContextPages(50, [10, 30, 45], 12);
		expect(sampled.length).toBeLessThanOrEqual(12);
		expect(sampled.some(p => Math.abs(p - 10) <= 2)).toBe(true);
		expect(sampled.some(p => Math.abs(p - 30) <= 2)).toBe(true);
		expect(sampled.some(p => Math.abs(p - 45) <= 2)).toBe(true);
	});

	it('preserves recurring headers and excludes folios on furniture-only and heading+code pages', async () => {
		const pdf = makeBookPdf([
			// Page 1: regular prose page with recurring header + folio
			{
				commands: [
					text(100, 382, 'Technical Reference', 8),
					text(40, 320, 'Introduction text explaining how code listings and blank', 10),
					text(40, 304, 'spacers appear throughout a printed engineering manual.', 10),
					text(155, 18, '1', 9),
				],
			},
			// Page 2: regular prose page with recurring header + folio
			{
				commands: [
					text(100, 382, 'Technical Reference', 8),
					text(40, 320, 'Second prose page reinforcing the running header and', 10),
					text(40, 304, 'printed folio sequence before a code page and blank page.', 10),
					text(155, 18, '2', 9),
				],
			},
			// Page 3: heading + code listing ONLY (no prose paragraph), with recurring header + folio
			{
				commands: [
					text(100, 382, 'Technical Reference', 8),
					text(40, 325, 'Section 3. Parser Setup', 13),
					text(48, 290, 'export function parseHeader(raw: string) {', 9),
					text(48, 276, '  return raw.trim();', 9),
					text(48, 262, '}', 9),
					text(155, 18, '3', 9),
				],
			},
			// Page 4: blank page with ONLY recurring running header + folio
			{
				commands: [text(100, 382, 'Technical Reference', 8), text(155, 18, '4', 9)],
			},
		]);

		const result = await analyzeBookLayout(pdf);
		const p3 = result.pages[2];
		expect(p3?.status).toBe('ok');
		if (p3?.status === 'ok') {
			expect(p3.excludedRegions.map(e => e.decision.category)).toEqual(['folio']);
			expect(p3.meaningfulRegions.map(r => r.kind)).toEqual(['prose', 'heading', 'code']);
		}
		expect(
			result.profile.openingHeadings.some(
				heading => heading.page === 3 && heading.text === 'Section 3. Parser Setup',
			),
		).toBe(true);

		const p4 = result.pages[3];
		expect(p4?.status).toBe('ok');
		if (p4?.status === 'ok') {
			expect(p4.meaningfulRegions.map(r => r.lines[0]?.nativeText)).toEqual([
				'Technical Reference',
			]);
			expect(p4.excludedRegions.map(e => e.decision.category)).toEqual(['folio']);
			expect(p4.blankPageExclusion).toBeUndefined();
		}
	});

	it.each([
		{ finalLine: '    return 1' },
		{ finalLine: '    print("done")' },
		{ finalLine: '    enabled = True' },
	])(
		'keeps independent code examples separate after a completed suite ending with $finalLine',
		async ({ finalLine }) => {
			const pdf = makeBookPdf([
				{
					commands: [text(40, 100, 'def old():', 10), text(55, 86, finalLine, 10)],
				},
				{
					commands: [
						text(20, 360, 'Chapter Two', 16),
						text(48, 100, '    console.log("second")', 10),
						text(48, 86, '    const result = format(input)', 10),
					],
				},
			]);
			const result = await analyzeBookLayout(pdf);
			const pageOne = result.pages.find(page => page.page === 1);
			const pageTwo = result.pages.find(page => page.page === 2);
			expect(pageOne?.status).toBe('ok');
			expect(pageTwo?.status).toBe('ok');
			if (pageOne?.status !== 'ok' || pageTwo?.status !== 'ok') {
				throw new Error('Expected both section pages to be inspected');
			}
			const chapterTwo = pageTwo.meaningfulRegions.find(
				region =>
					region.kind === 'heading' && region.lines.some(line => line.nativeText === 'Chapter Two'),
			);
			const firstCode = pageOne.meaningfulRegions.find(region => region.kind === 'code');
			const secondCode = pageTwo.meaningfulRegions.find(region => region.kind === 'code');
			expect(chapterTwo).toBeDefined();
			expect(firstCode).toBeDefined();
			expect(secondCode).toBeDefined();
			expect(firstCode?.relationships).not.toContainEqual({
				relation: 'continues',
				targetPage: 2,
				targetRegionId: secondCode?.id,
			});
		},
	);

	it('keeps JavaScript examples separate across opening section headings', async () => {
		const pdf = makeBookPdf([
			{
				commands: [
					text(20, 360, 'Chapter One', 16),
					text(40, 100, 'function parse(input) {', 10),
					text(55, 86, 'return input.trim();', 10),
					text(40, 72, '}', 10),
					text(40, 58, 'console.log("first")', 10),
				],
			},
			{
				commands: [
					text(20, 360, 'Chapter Two', 16),
					text(48, 100, '    console.log("second")', 10),
					text(48, 86, '    const result = format(input)', 10),
				],
			},
		]);
		const result = await analyzeBookLayout(pdf);
		const pageOne = result.pages.find(page => page.page === 1);
		const pageTwo = result.pages.find(page => page.page === 2);
		expect(pageOne?.status).toBe('ok');
		expect(pageTwo?.status).toBe('ok');
		if (pageOne?.status !== 'ok' || pageTwo?.status !== 'ok') {
			throw new Error('Expected both section pages to be inspected');
		}
		const chapterTwo = pageTwo.meaningfulRegions.find(
			region =>
				region.kind === 'heading' && region.lines.some(line => line.nativeText === 'Chapter Two'),
		);
		const firstCode = pageOne.meaningfulRegions.find(region => region.kind === 'code');
		const secondCode = pageTwo.meaningfulRegions.find(region => region.kind === 'code');
		expect(chapterTwo).toBeDefined();
		expect(firstCode).toBeDefined();
		expect(secondCode).toBeDefined();
		expect(firstCode?.relationships).not.toContainEqual({
			relation: 'continues',
			targetPage: 2,
			targetRegionId: secondCode?.id,
		});
	});

	it('keeps one-off footer text as a boundary for code continuation', async () => {
		const pdf = makeBookPdf([
			{
				commands: [
					text(32, 80, 'def check(depth):', 10),
					text(32, 66, '    return depth > 0', 10),
					text(100, 18, 'Notice', 8),
				],
			},
			{
				commands: [text(32, 330, '    log(depth)', 10)],
			},
		]);
		const result = await analyzeBookLayout(pdf);
		const pageOne = result.pages.find(page => page.page === 1);
		const pageTwo = result.pages.find(page => page.page === 2);
		expect(pageOne?.status).toBe('ok');
		expect(pageTwo?.status).toBe('ok');
		if (pageOne?.status !== 'ok' || pageTwo?.status !== 'ok') {
			throw new Error('Expected both code pages to be inspected');
		}
		const oneOffNotice = pageOne.meaningfulRegions.find(region =>
			region.lines.some(line => line.nativeText === 'Notice'),
		);
		const firstCode = pageOne.meaningfulRegions.find(region => region.kind === 'code');
		const secondCode = pageTwo.meaningfulRegions.find(region => region.kind === 'code');
		expect(oneOffNotice?.ambiguous).toBe(true);
		expect(firstCode).toBeDefined();
		expect(secondCode).toBeDefined();
		expect(firstCode?.relationships).not.toContainEqual({
			relation: 'continues',
			targetPage: 2,
			targetRegionId: secondCode?.id,
		});
	});

	it('associates a caption across retained recurring margins', async () => {
		const inventory = await buildSourceInventory(resolve(FIXTURES_DIR, 'signals.pdf'));
		const pageTwo = inventory.pages.find(page => page.page === 2);
		const pageThree = inventory.pages.find(page => page.page === 3);
		const pageFour = inventory.pages.find(page => page.page === 4);
		if (pageTwo?.status !== 'ok' || pageThree?.status !== 'ok' || pageFour?.status !== 'ok') {
			throw new Error('Expected the signals fixture pages to be inspected');
		}
		const diagram = pageThree.regions.find(region => region.kind === 'figure');
		const caption = pageFour.regions.find(region => region.kind === 'caption');
		const sourceRegion = pageTwo.regions[0];
		if (!diagram || !caption || !sourceRegion) {
			throw new Error('Expected the figure, caption, and source region fixture');
		}
		diagram.relationships = diagram.relationships.filter(
			relationship => relationship.relation !== 'caption',
		);
		const makeMarginRegion = (
			id: string,
			page: number,
			textValue: string,
			bbox: InventoryRegion['bbox'],
		): InventoryRegion => ({
			...structuredClone(sourceRegion),
			id,
			page,
			order: 0,
			kind: 'prose',
			bbox,
			ambiguous: false,
			lines: [{ bbox, nativeText: textValue, fontSize: 9 }],
			marks: [],
			relationships: [],
		});
		const headerBox = { x: 0.62, y: 0.02, width: 0.28, height: 0.025 };
		const footerBox = { x: 0.3, y: 0.94, width: 0.4, height: 0.025 };
		pageTwo.regions.unshift(makeMarginRegion('test-header-p2', 2, 'Book Header', headerBox));
		pageThree.regions.push(makeMarginRegion('test-footer-p3', 3, 'Harbor Authority', footerBox));
		pageFour.regions.unshift(makeMarginRegion('test-header-p4', 4, 'Book Header', headerBox));
		pageFour.regions.push(makeMarginRegion('test-footer-p4', 4, 'Harbor Authority', footerBox));

		const layout = classifyBookLayout(inventory);
		const classifiedFigure = layout.pages
			.find(page => page.page === 3 && page.status === 'ok')
			?.meaningfulRegions.find(region => region.id === diagram.id);
		const classifiedCaption = layout.pages
			.find(page => page.page === 4 && page.status === 'ok')
			?.meaningfulRegions.find(region => region.id === caption.id);
		expect(classifiedFigure?.relationships).toContainEqual({
			relation: 'caption',
			targetPage: 4,
			targetRegionId: caption.id,
		});
		expect(classifiedCaption).toBeDefined();
	});

	it('matches single-page, range, and full-book results identically on notes.pdf and signals.pdf fixtures', async () => {
		const notesPath = resolve(FIXTURES_DIR, 'notes.pdf');
		const notesFull = await analyzeBookLayout(notesPath);
		const notesSingle = await analyzeBookLayout(notesPath, { pages: [1] });
		expect(summarizePage(notesSingle, 1)).toEqual(summarizePage(notesFull, 1));

		const signalsPath = resolve(FIXTURES_DIR, 'signals.pdf');
		const signalsFull = await analyzeBookLayout(signalsPath);
		const signalsRange = await analyzeBookLayout(signalsPath, { pages: [1, 2] });
		expect(summarizePage(signalsRange, 1)).toEqual(summarizePage(signalsFull, 1));
		expect(summarizePage(signalsRange, 2)).toEqual(summarizePage(signalsFull, 2));

		const sigP1 = signalsFull.pages[0];
		expect(sigP1?.status).toBe('ok');
		if (sigP1?.status === 'ok') {
			expect(sigP1.meaningfulRegions).toEqual([]);
			expect(sigP1.excludedRegions).toHaveLength(3);
			expect(sigP1.blankPageExclusion?.category).toBe('blank-paper');
		}
		const sigP2 = signalsFull.pages[1];
		expect(sigP2?.status).toBe('ok');
		if (sigP2?.status === 'ok') {
			expect(sigP2.meaningfulRegions).toHaveLength(1);
			expect(sigP2.meaningfulRegions[0]?.ambiguous).toBe(true);
		}
	});
});
