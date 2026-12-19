import { readFileSync } from 'node:fs';
import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { control, type Sample, scenarios } from '../fixtures/coverage/cases.ts';
import { checkpoints, exercise } from '../fixtures/coverage/checkpoints.ts';
import { generate } from '../fixtures/coverage/generate.ts';
import { reference, relationships } from '../fixtures/coverage/reference.ts';

async function unpack(bytes: Buffer) {
	const zip = await JSZip.loadAsync(bytes);
	const files: Record<string, string> = {};
	for (const [name, entry] of Object.entries(zip.files)) files[name] = await entry.async('string');
	return files;
}

describe('independent source inventory', () => {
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

	it('accounts for visible native strings, image-only pages and the deceptive layer separately', () => {
		const { notes, signals } = generate();
		const native = notes.toString('latin1');
		const scanned = signals.toString('latin1');
		expect(native.match(/\/Type \/Page\b/g)).toHaveLength(5);
		expect(native).not.toContain('/Subtype /Image');
		const expected = Object.values(reference())
			.filter(r => r.book === 'notes')
			.flatMap(r => r.lines.flatMap(line => line.split('|').filter(Boolean)));
		const printed = [...native.matchAll(/\((.*)\) Tj ET/g)].map(match =>
			match[1]?.replace(/\\([()])/g, '$1'),
		);
		expect(printed.sort()).toEqual(expected.sort());
		expect(scanned.match(/\/Type \/Page\b/g)).toHaveLength(4);
		expect(scanned.match(/\/Subtype \/Image/g)).toHaveLength(3);
		expect(scanned.match(/\/Scan Do Q\nendstream/g)).toHaveLength(2);
		expect(scanned).toContain('3 Tr 59 196 Td (WRONG: B to A)');
		expect(JSON.stringify(reference())).not.toContain('WRONG');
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
		for (const [index, image] of pixels.entries()) {
			const regions = [[dust, dustRight, dustLow], [word], [diagram]][index] ?? [];
			const ink = index === 2 ? 190 : 0;
			expect(image.includes(ink)).toBe(true);
			for (const { bbox } of regions) {
				const x = Math.round(bbox.x * 320);
				const y = Math.round(bbox.y * 400);
				const width = Math.round(bbox.width * 320);
				const height = Math.round(bbox.height * 400);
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
		const clean = await checkpoints(control('notes'));
		const reflow = await checkpoints(clean.extraction, control('notes', true));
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
		const signals = await checkpoints(control('signals'));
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

type Scenario = (typeof scenarios)[number];

function checkExtraction(scenario: Scenario, before: Sample, after: Sample) {
	const { fault, expected, checkpoint } = scenario;
	if (checkpoint !== 'extraction') {
		expect(after).toEqual(before);
		return;
	}
	expect(after).not.toEqual(before);
	const original = before.blocks;
	const actual = after.blocks;
	if (fault === 'duplicate-listing') {
		expect(actual).toEqual([...original, ...original.slice(-3)]);
	} else if (fault === 'swap-columns') {
		expect(actual).toEqual([original[0], original[2], original[1], ...original.slice(3)]);
	} else if (fault === 'invent-text') {
		expect(actual[0]).toMatchObject({ page: expected.page, lines: ['All clear.'] });
		expect(actual.slice(1)).toEqual(original);
	} else {
		const unaffected = (block: { id: string }) => block.id !== expected.region;
		expect(actual.filter(unaffected)).toEqual(original.filter(unaffected));
		if (fault === 'clip-diagram') {
			expect(actual.find(b => b.id === 'diagram')?.bbox).toEqual({
				...reference().diagram.bbox,
				width: 175 / 320,
			});
		}
	}
}

// Independently specify the exact permitted edit to the serialized result.
// Compare the entire document, not just the existence of the new substring.
function expectedText(fault: Scenario['fault'], before: string, html: boolean) {
	const p = (value: string) => (html ? `<p>${value}</p>` : value);
	switch (fault) {
		case 'delete-region':
			return before.replace(`${p('WAIT')}\n\n`, '');
		case 'delete-line':
			return before.replace('        n += level\n', '');
		case 'delete-sentence':
			return before.replace(' Read twice.', '');
		case 'delete-formula':
			return before.replace(`\n\n${p('v = d / t')}`, '');
		case 'delete-row':
			return before.replace('<tr><td>Low</td><td></td></tr>', '');
		case 'delete-asset':
		case 'clip-diagram':
			return before;
		case 'duplicate-listing': {
			const listing = html ? /<pre>.*?<\/pre>/s : /```.*?```/s;
			return before.replace(listing, '$&\n\n$&');
		}
		case 'swap-columns': {
			const left = p('Open the gate.[1]\nPause. Read twice.');
			const right = p('Close the gate.\nCheck the latch.');
			return before.replace(`${left}\n\n${right}`, `${right}\n\n${left}`);
		}
		case 'invent-text':
			return before.replace(p('WAIT'), `${p('All clear.')}\n\n${p('WAIT')}`);
		case 'lose-underline':
			return before.replace('<u>4</u>', '4');
		case 'exclude-footer':
			return before.replace(`\n\n${p('Permit valid until dusk.')}`, '');
		case 'break-join': {
			const boundary = html ? '</code></pre>\n\n<pre><code>' : '\n```\n\n```\n';
			return before.replace('n = 0\n    for', `n = 0${boundary}    for`);
		}
	}
}

describe('one injected defect per checkpoint', () => {
	for (const scenario of scenarios) {
		const { book, fault, checkpoint, expected } = scenario;
		it(`${checkpoint}: ${fault} on ${book} page ${expected.page}`, async () => {
			const pristine = await checkpoints(control(book));
			const actual = await exercise(scenario);
			if (expected.region) {
				expect(reference()[expected.region]).toMatchObject({ book, page: expected.page });
			}
			expect(actual.extraction.blocks.every(b => b.confidence === 1)).toBe(true);
			checkExtraction(scenario, pristine.extraction, actual.extraction);

			let asset = pristine.transformation.asset;
			if (fault === 'delete-asset') asset = undefined;
			if (fault === 'clip-diagram') asset = asset?.replace('0 0 240 60', '0 0 175 60');
			if (checkpoint === 'packaging')
				expect(actual.transformation).toEqual(pristine.transformation);
			else {
				expect(actual.transformation).toEqual({
					markdown: expectedText(fault, pristine.transformation.markdown, false),
					asset,
					exclusions:
						fault === 'exclude-footer'
							? [{ id: 'footer', reason: 'running footer' }]
							: pristine.transformation.exclusions,
				});
			}
			const files = await unpack(pristine.packaging);
			const changed = await unpack(actual.packaging);
			expect(changed).not.toEqual(files);
			files['body.xhtml'] = expectedText(fault, files['body.xhtml'] ?? '', true);
			if (asset === undefined) delete files['path.svg'];
			else files['path.svg'] = asset;
			expect(changed).toEqual(files);
			expect(control(book)).toEqual(pristine.extraction);
		});
	}
});
