import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { type Block, control, type Sample, scenarios } from '../fixtures/coverage/cases.ts';
import { controlRun, exercise } from '../fixtures/coverage/checkpoints.ts';
import { generate, generateNotesPdf } from '../fixtures/coverage/generate.ts';
import {
	notesBenchmarkReference,
	notesBenchmarkRelationships,
	type RegionId,
	reference,
	relationships,
	type Source,
} from '../fixtures/coverage/reference.ts';

async function unpack(bytes: Buffer) {
	const zip = await JSZip.loadAsync(bytes);
	const files: Record<string, string> = {};
	for (const [name, entry] of Object.entries(zip.files)) files[name] = await entry.async('string');
	return files;
}

// Only for the generator's flat page tree and uncompressed content streams.
// Follow /Kids and /Contents rather than assuming object order is page order.
function pageCommands(pdf: Buffer) {
	const raw = pdf.toString('latin1');
	const objects = new Map<string, string>();
	for (const [, id, body] of raw.matchAll(/^(\d+) 0 obj\n(.*?)\nendobj$/gms)) {
		if (id && body) objects.set(id, body);
	}
	const kids = raw.match(/\/Kids \[(.*?)\]/)?.[1] ?? '';
	return [...kids.matchAll(/(\d+) 0 R/g)].map(([, id]) => {
		const page = objects.get(id ?? '');
		const stream = page?.match(/\/Contents (\d+) 0 R/)?.[1];
		const commands = objects.get(stream ?? '')?.split('\nstream\n')[1];
		if (!commands) throw new Error(`Missing fixture page content: ${id}`);
		return commands;
	});
}

function inPoints({ x, y, width, height }: Source['bbox']) {
	return {
		x: Math.round(x * 320),
		y: Math.round(y * 400),
		width: Math.round(width * 320),
		height: Math.round(height * 400),
	};
}

describe('independent source inventory', () => {
	it('accounts for visible text and unique identities throughout the 50-page notes workload', () => {
		const pages = pageCommands(generateNotesPdf(50));
		const refs = notesBenchmarkReference(50);
		expect(pages).toHaveLength(50);
		expect(Object.keys(refs)).toHaveLength(170);
		const links = notesBenchmarkRelationships(50);
		expect(links.filter(link => link.relation === 'continues')).toHaveLength(20);
		expect(links).toContainEqual({ from: 'p48-start', to: 'p49-middle', relation: 'continues' });
		expect(links).toContainEqual({ from: 'p49-middle', to: 'p50-end', relation: 'continues' });
		expect(notesBenchmarkRelationships(3)).not.toContainEqual({
			from: 'p3-start',
			to: 'p4-middle',
			relation: 'continues',
		});
		for (const [index, commands] of pages.entries()) {
			const printed = [...commands.matchAll(/\(([^()]*(?:\\[()][^()]*)*)\) Tj ET/g)].map(
				([, value]) => value?.replace(/\\([()])/g, '$1') ?? '',
			);
			const expected = Object.values(refs)
				.filter(source => source.page === index + 1)
				.flatMap(source => source.lines.flatMap(line => line.split('|').filter(Boolean)));
			expect(printed.sort()).toEqual(expected.sort());
			expect(refs[`p${index + 1}-section`]?.lines).toEqual([
				`Section ${String(index + 1).padStart(3, '0')}`,
			]);
		}
	});
	it('regenerates byte-identical PDFs and fresh, stable reference mappings', () => {
		const first = generate();
		const second = generate();
		for (const book of ['notes', 'signals'] as const) {
			const path = new URL(`../fixtures/coverage/${book}.pdf`, import.meta.url);
			expect(first[book].equals(readFileSync(path))).toBe(true);
			expect(first[book].equals(second[book])).toBe(true);
		}
		const original = reference();
		expect(reference()).toEqual(original);
		expect(reference().grid.lines).not.toBe(original.grid.lines);
		for (const source of Object.values(original)) {
			const { x, y, width, height } = source.bbox;
			expect(width > 0 && height > 0 && x >= 0 && y >= 0 && x + width <= 1 && y + height <= 1).toBe(
				true,
			);
		}
	});

	it('checks visible text on each page in reading order, including the mixed page', () => {
		const pdfs = generate();
		const regions = reference();
		expect(pdfs.notes.toString('latin1')).not.toContain('/Subtype /Image');
		for (const book of ['notes', 'signals'] as const) {
			const pages = pageCommands(pdfs[book]);
			expect(pages).toHaveLength(book === 'notes' ? 5 : 4);
			for (const [index, commands] of pages.entries()) {
				const printed = [...commands.matchAll(/(\d+) Tf 0 Tr (\d+) (\d+) Td \((.*)\) Tj ET/g)].map(
					([, size, x, y, value]) => {
						const text = value?.replace(/\\([()])/g, '$1') ?? '';
						// Courier advances 0.6 em even for the invisible leading spaces.
						const indent = text.length - text.trimStart().length;
						return { text, x: Number(x) + indent * Number(size) * 0.6, y: 400 - Number(y) };
					},
				);
				const sources = Object.values(regions).filter(
					r =>
						r.book === book &&
						r.page === index + 1 &&
						r !== regions.word &&
						r !== regions.diagram &&
						r.kind !== 'noise',
				);
				for (const source of sources) {
					const bounds = inPoints(source.bbox);
					const expected = source.lines.flatMap(line => line.split('|').filter(Boolean));
					const items = printed.splice(0, expected.length);
					// The grid deliberately paints Low before the headings. Only its
					// cells are read geometrically, row by row, left to right.
					if (source.kind === 'table') items.sort((a, b) => a.y - b.y || a.x - b.x);
					expect(items.map(item => item.text)).toEqual(expected);
					for (const item of items) {
						expect(item.x).toBeGreaterThanOrEqual(bounds.x);
						expect(item.x).toBeLessThan(bounds.x + bounds.width);
						expect(item.y).toBeGreaterThanOrEqual(bounds.y);
						expect(item.y).toBeLessThan(bounds.y + bounds.height);
					}
					if (source.kind === 'code')
						expect(Math.min(...items.map(item => item.x)) - bounds.x).toBe(1);
				}
				expect(printed).toEqual([]);
			}
		}
		const scans = pageCommands(pdfs.signals);
		expect(scans.map(page => page.includes('/Scan Do'))).toEqual([true, true, true, false]);
		expect(scans[2]).toContain('3 Tr 59 196 Td (WRONG: B to A)');
		expect(JSON.stringify(regions)).not.toContain('WRONG');
	});

	it('matches the footnote rule and cell underline to the drawn segments, with one point of padding', () => {
		const pages = pageCommands(generate().notes);
		const { note, grid } = reference();
		for (const source of [note, grid]) {
			expect(source.marks).toHaveLength(1);
			for (const mark of source.marks) {
				const { x, y, width, height } = inPoints(mark.bbox);
				expect(height).toBe(2);
				const baseline = 400 - y - 1;
				expect(pages[source.page - 1]).toContain(
					`${x + 1} ${baseline} m ${x + width - 1} ${baseline} l S`,
				);
			}
		}
	});

	it('pins the scan ink to the annotated coordinates, including the faint arrow', () => {
		// This fixture uses uncompressed 8-bit image streams. Check the actual
		// samples, not just the presence of an image object or a PDF decode hint.
		const pixels = generate()
			.signals.toString('latin1')
			.split('/BitsPerComponent 8')
			.slice(1)
			.map(part =>
				Buffer.from(part.slice(part.indexOf('stream\n') + 7).slice(0, 320 * 400), 'latin1'),
			);
		expect(pixels).toHaveLength(3);
		expect(pixels[2]?.[199 * 320 + 160]).toBe(190);
		expect(pixels[2]?.[192 * 320 + 210]).toBe(190);
		expect(pixels[2]?.[192 * 320 + 110]).toBe(255);
		const { dust, dustRight, dustLow, word, diagram } = reference();
		const arrow = diagram.marks.find(mark => mark.kind === 'arrow');
		if (!arrow) throw new Error('Missing arrow annotation');
		const bounds = inPoints(arrow.bbox);
		// Between the two 60-point nodes, all and only the arrow occupies this box.
		const columns = new Set<number>();
		const rows = new Set<number>();
		for (let y = 0; y < 400; y++) {
			for (let x = 100; x < 220; x++) {
				if (pixels[2]?.[y * 320 + x] !== 190) continue;
				columns.add(x);
				rows.add(y);
			}
		}
		expect(bounds).toEqual({
			x: Math.min(...columns),
			y: Math.min(...rows),
			width: columns.size,
			height: rows.size,
		});
		for (const [index, image] of pixels.entries()) {
			const regions = [[dust, dustRight, dustLow], [word], [diagram]][index] ?? [];
			const ink = index === 2 ? 190 : 0;
			expect(image.includes(ink)).toBe(true);
			for (const { bbox } of regions) {
				const { x, y, width, height } = inPoints(bbox);
				const count = image.filter(value => value === ink).length;
				for (let row = y; row < y + height; row++)
					image.fill(255, row * 320 + x, row * 320 + x + width);
				expect(image.filter(value => value === ink).length).toBeLessThan(count);
			}
			expect(image.every(value => value === 255)).toBe(true);
		}
	});

	it('keeps relationships, meaningful marks, repetitions, blank cells and original code indentation', async () => {
		const regions = reference();
		for (const [from, relation, to] of relationships) {
			const { book, page } = regions[from];
			const { blocks } = control(book);
			const ids = blocks.map(b => b.id);
			expect(ids).toContain(from);
			expect(ids.indexOf(from)).toBeLessThan(ids.indexOf(to));
			if (relation === 'continues' || relation === 'caption')
				expect(regions[to].page).toBe(page + 1);
		}
		expect(relationships).toContainEqual(['second', 'precedes', 'footer']);
		const clean = await controlRun('notes');
		const reflow = await controlRun('reflowed-notes');
		expect(reflow.extraction).toEqual(clean.extraction);
		const prose = clean.transformation.markdown;
		expect(prose.match(/Listen again\./g)).toHaveLength(2);
		expect(prose).toContain('---\n\n[1] Only at slack tide.\n\nPermit valid until dusk.');
		expect(prose).toContain('<td>Low</td><td></td>');
		expect(prose).toContain('<u>4</u>');
		expect(prose).toContain(
			'    n = 0\n    for level in levels:\n        n += level\n        log(n)\n    return n',
		);
		const unwrap = (text: string) =>
			text.replace('gate.[1]\nPause.', 'gate.[1] Pause.').replace('gate.\nCheck', 'gate. Check');
		expect(reflow.transformation.markdown).not.toBe(prose);
		expect(reflow.transformation.markdown).toBe(unwrap(prose));
		const intact = await unpack(clean.packaging);
		expect(await unpack(reflow.packaging)).toEqual({
			...intact,
			'body.xhtml': unwrap(intact['body.xhtml'] ?? ''),
		});
		const signals = await controlRun('signals');
		expect(signals.extraction.exclusions).toHaveLength(3);
		expect(signals.extraction.blocks.some(b => b.page === 1)).toBe(false);
		expect(signals.transformation.markdown).toBe(
			'WAIT\n\n# Signal path\n\n![Signal diagram](path.svg)\n\nFigure 1. Send from A to B.',
		);
		const files = await unpack(signals.packaging);
		expect(files['body.xhtml']).toContain('src="path.svg"');
		expect(files['path.svg']).toContain('>B</text>');
	});
});

// Independent oracle: every field not explicitly changed must survive, even
// when that field never appears in Markdown or XHTML.
type Delta = {
	blocks?: (blocks: Block[]) => Block[];
	exclusions?: Sample['exclusions'];
	asset?: (original: string | undefined) => string | undefined;
	text: (before: string, html: boolean) => string;
};

function edit(id: RegionId, change: (block: Block) => Block) {
	return (blocks: Block[]) => blocks.map(b => (b.id === id ? change(b) : b));
}

const p = (value: string, html: boolean) => (html ? `<p>${value}</p>` : value);
const deltas: Record<(typeof scenarios)[number]['fault'], Delta> = {
	'delete-region': {
		blocks: blocks => blocks.filter(b => b.id !== 'word'),
		text: (before, html) => before.replace(`${p('WAIT', html)}\n\n`, ''),
	},
	'delete-line': {
		blocks: edit('middle', b => ({ ...b, lines: ['    for level in levels:', '        log(n)'] })),
		text: before => before.replace('        n += level\n', ''),
	},
	'delete-sentence': {
		blocks: edit('left', b => ({ ...b, lines: ['Open the gate.[1]', 'Pause.'] })),
		text: before => before.replace(' Read twice.', ''),
	},
	'delete-formula': {
		blocks: blocks => blocks.filter(b => b.id !== 'formula'),
		text: (before, html) => before.replace(`\n\n${p('v = d / t', html)}`, ''),
	},
	'delete-row': {
		blocks: edit('grid', b => ({ ...b, lines: ['Tide|Limit', 'High|4'] })),
		text: before => before.replace('<tr><td>Low</td><td></td></tr>', ''),
	},
	'delete-asset': { asset: () => undefined, text: before => before },
	'duplicate-listing': {
		blocks: blocks => [...blocks, ...blocks.slice(-3).map(b => ({ ...b, id: `${b.id}-dup` }))],
		text: (before, html) => before.replace(html ? /<pre>.*?<\/pre>/s : /```.*?```/s, '$&\n\n$&'),
	},
	'clip-diagram': {
		blocks: edit('diagram', b => ({ ...b, bbox: { ...b.bbox, width: 175 / 320 } })),
		asset: svg => svg?.replace('0 0 240 60', '0 0 175 60'),
		text: before => before,
	},
	'swap-columns': {
		blocks: blocks => [...blocks.slice(0, 1), ...blocks.slice(1, 3).reverse(), ...blocks.slice(3)],
		text: (before, html) => {
			const left = p('Open the gate.[1]\nPause. Read twice.', html);
			const right = p('Close the gate.\nCheck the latch.', html);
			return before.replace(`${left}\n\n${right}`, `${right}\n\n${left}`);
		},
	},
	'invent-text': {
		blocks: blocks => [
			{
				id: 'extra',
				page: 1,
				book: 'signals',
				kind: 'prose',
				confidence: 1,
				lines: ['All clear.'],
				bbox: { x: 0.1, y: 0.1, width: 0.3, height: 0.04 },
			},
			...blocks,
		],
		text: (before, html) =>
			before.replace(p('WAIT', html), `${p('All clear.', html)}\n\n${p('WAIT', html)}`),
	},
	'lose-underline': {
		blocks: edit('grid', ({ marks: _, ...rest }) => rest),
		text: before => before.replace('<u>4</u>', '4'),
	},
	'exclude-footer': {
		blocks: blocks => blocks.filter(b => b.id !== 'footer'),
		exclusions: [{ id: 'footer', reason: 'running footer' }],
		text: (before, html) => before.replace(`\n\n${p('Permit valid until dusk.', html)}`, ''),
	},
	'break-join': {
		text: (before, html) => {
			const boundary = html ? '</code></pre>\n\n<pre><code>' : '\n```\n\n```\n';
			return before.replace('n = 0\n    for', `n = 0${boundary}    for`);
		},
	},
};

describe('one injected defect per checkpoint', () => {
	for (const scenario of scenarios) {
		const { book, fault, checkpoint, expected } = scenario;
		it(`${checkpoint}: ${fault} on ${book} page ${expected.page}`, async () => {
			const pristine = await controlRun(book);
			const actual = await exercise(scenario);
			const files = await unpack(pristine.packaging);
			const changed = await unpack(actual.packaging);
			if (expected.region) {
				expect(reference()[expected.region]).toMatchObject({ book, page: expected.page });
			} else {
				const { artifact, text } = expected.output;
				const outputs = {
					blocks: actual.extraction.blocks
						.filter(b => b.page === expected.page)
						.flatMap(b => b.lines)
						.join('\n'),
					markdown: actual.transformation.markdown,
					'body.xhtml': changed['body.xhtml'] ?? '',
				};
				expect(artifact).toBe(
					{ extraction: 'blocks', transformation: 'markdown', packaging: 'body.xhtml' }[checkpoint],
				);
				expect(outputs[artifact].split(text)).toHaveLength(2);
			}
			expect(actual.extraction.blocks.every(b => b.confidence === 1)).toBe(true);
			const ids = actual.extraction.blocks.map(b => b.id);
			expect(new Set(ids).size).toBe(ids.length);
			const delta = deltas[fault];
			const original = pristine.extraction;
			const asset = delta.asset ? delta.asset(original.asset) : original.asset;
			const exclusions = delta.exclusions ?? original.exclusions;
			if (checkpoint === 'extraction') {
				expect(actual.extraction).not.toEqual(original);
				expect(actual.extraction).toStrictEqual({
					...original,
					blocks: delta.blocks?.(original.blocks) ?? original.blocks,
					exclusions,
					...(asset === undefined ? {} : { asset }),
				});
			} else expect(actual.extraction).toStrictEqual(original);
			if (checkpoint === 'packaging')
				expect(actual.transformation).toEqual(pristine.transformation);
			else {
				expect(actual.transformation).toEqual({
					markdown: delta.text(pristine.transformation.markdown, false),
					asset,
					exclusions,
				});
			}
			expect(changed).not.toEqual(files);
			files['body.xhtml'] = delta.text(files['body.xhtml'] ?? '', true);
			if (asset === undefined) delete files['path.svg'];
			else files['path.svg'] = asset;
			expect(changed).toEqual(files);
			expect(control(book)).toEqual(pristine.extraction);
		});
	}
});
