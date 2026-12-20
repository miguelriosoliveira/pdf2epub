import JSZip from 'jszip';
import { expect, it } from 'vitest';
import { parseTransformationMarkdown } from '../../src/coverage/matcher.ts';
import { importMineruArchive } from '../../src/ocr/mineru-import.ts';

const numberBox = [0.46, 0.11, 0.54, 0.17];
const titleBox = [0.31, 0.21, 0.69, 0.235];
const runningBox = [0.62, 0.025, 0.9, 0.045];

interface ArchiveBlock {
	type: string;
	content: string | ArchiveBlock[];
	bbox: number[];
}

function block(type: string, content: ArchiveBlock['content'], bbox: number[]): ArchiveBlock {
	return { type, content, bbox };
}

async function importPages(pages: Record<number, ReturnType<typeof block>[]>) {
	const entries = Object.entries(pages);
	const zip = new JSZip();
	zip.file(
		'middle_json.json',
		JSON.stringify({
			schema: 'docvortex.middle',
			schema_version: '2.0',
			pages: entries.map(([page, blocks]) => ({ page_idx: Number(page) - 1, blocks })),
		}),
	);
	const archive = await zip.generateAsync({ type: 'uint8array' });
	return importMineruArchive(
		archive,
		entries.map(([page]) => Number(page)),
	);
}

it('combines centered numerals from heading blocks and misclassified headers with the chapter title', async () => {
	const { documents } = await importPages({
		10: [block('doc_title', 'Ⅳ', numberBox), block('doc_title', 'Experiments', titleBox)],
		14: [
			block('header', 'Ordinary running text', runningBox),
			block('header', 'V', numberBox),
			block('doc_title', 'Measurements', titleBox),
		],
	});
	expect(documents[0]?.blocks).toMatchObject([
		{ kind: 'heading', headingLevel: 1, text: 'IV: Experiments' },
	]);
	expect(documents[1]?.blocks).toMatchObject([
		{ kind: 'heading', headingLevel: 1, text: 'V: Measurements' },
	]);
	expect(documents[1]?.frontmatter.runningHeaders).toEqual(['Ordinary running text']);
});

it('promotes a section title only when a separate chapter header matches its geometry', async () => {
	const { documents } = await importPages({
		3: [block('header', '12', numberBox), block('paragraph_title', 'Experiments', titleBox)],
		4: [block('header', '13', runningBox), block('paragraph_title', 'Results', titleBox)],
	});
	expect(documents[0]?.blocks[0]).toMatchObject({ headingLevel: 1, text: '12: Experiments' });
	expect(documents[1]?.blocks[0]).toMatchObject({ headingLevel: 2, text: 'Results' });
	expect(documents[1]?.frontmatter.runningHeaders).toEqual(['13']);
});

it('uses the source crop for decoder commentary and implausible full-page text boxes', async () => {
	const full = [0, 0.01, 1, 1];
	const description =
		'The image contains no discernible text. The correct OCR output is an empty string.';
	const { documents, assets } = await importPages({
		2: [block('text', 'Invented sentence.', full)],
		3: [block('code', [block('code_body', description, titleBox)], titleBox)],
		4: [block('text', 'Invented sentence.', titleBox)],
		5: [block('text', 'A real paragraph. '.repeat(30), full)],
	});
	expect(assets).toMatchObject([{ page: 2 }, { page: 3 }]);
	expect(documents[0]?.blocks[0]?.text).toContain('figures/page-0002-figure-01.png');
	expect(documents[1]?.blocks[0]?.text).toContain('figures/page-0003-figure-01.png');
	expect(documents[2]?.blocks[0]?.text).toBe('Invented sentence.');
	expect(documents[3]?.blocks[0]?.text).toContain('A real paragraph.');
});

it('recovers a blank chapter numeral only from consecutive running headers that agree with the title', async () => {
	const { documents } = await importPages({
		20: [block('header', '', numberBox), block('doc_title', 'Measurements', titleBox)],
		21: [block('header', 'II | Measurements', runningBox)],
		22: [block('header', 'Measurements', runningBox)],
		25: [block('header', '', numberBox), block('doc_title', 'Results', titleBox)],
		26: [block('header', 'III | Results', runningBox)],
		27: [block('header', 'IV | Results', runningBox)],
		30: [block('header', '', numberBox), block('doc_title', 'Conclusions', titleBox)],
		32: [block('header', 'Conclusions', runningBox)],
	});
	const titles = documents.flatMap(document => document.blocks.map(b => b.text));
	expect(titles).toEqual(['II: Measurements', 'Results', 'Conclusions']);
});

it('preserves whitespace around mathematical ellipses and separates numbered placeholders in table cells', async () => {
	const { documents } = await importPages({
		8: [
			block(
				'code',
				[
					block(
						'algorithm_body',
						[block('equation_inline', 'a + \\ldots + b', titleBox)],
						titleBox,
					),
				],
				titleBox,
			),
			block(
				'table',
				[
					block(
						'table_body',
						'<table><tr><td>1. ...2. ...3. ...</td><td>See steps 1. ... and 2. ...</td></tr></table>',
						titleBox,
					),
				],
				titleBox,
			),
		],
	});
	expect(documents[0]?.blocks.map(entry => entry.text)).toEqual([
		'a + … + b',
		'<table><tr><td>1. ...<br />2. ...<br />3. ...</td><td>See steps 1. ... and 2. ...</td></tr></table>',
	]);
});

it('preserves separate display equations and the spaces around inline operators', async () => {
	const { documents } = await importPages({
		4: [
			block(
				'code',
				[
					block(
						'algorithm_body',
						[
							block('equation_inline', '2^{3} = 8 -> \\log_{2}8 = 3', titleBox),
							block('text', ' ', titleBox),
							block('equation_inline', '\\log_{2}x = y -> 2^{y} = x', titleBox),
						],
						titleBox,
					),
				],
				titleBox,
			),
			block(
				'text',
				[
					block('text', 'For ', titleBox),
					block('equation_inline', 'x \\leq 10', titleBox),
					block('text', '.', titleBox),
				],
				titleBox,
			),
		],
	});

	expect(documents[0]?.blocks.map(entry => entry.text)).toEqual([
		'$2^{3} = 8 -> \\log_{2}8 = 3$\n$\\log_{2}x = y -> 2^{y} = x$',
		'For x ≤ 10.',
	]);
});

it('preserves rasterized equations as equations while keeping the rendered asset path', async () => {
	const { documents, assets, provenance } = await importPages({
		4: [block('equation', 'x^2 + y^2 = r^2', titleBox)],
	});
	const markdown = documents[0]?.blocks[0]?.text ?? '';
	expect(markdown).toBe('![Equation from page 4](figures/page-0004-figure-01.png)');
	expect(assets).toMatchObject([{ page: 4, crop: { x: 0.31, y: 0.21 } }]);
	expect(provenance[0]?.blocks[0]?.kind).toBe('equation');
	expect(parseTransformationMarkdown(markdown).items[0]?.kind).toBe('equation');
});

it('aligns a one-column OCR drift in technical examples while keeping ordinary code indentation', async () => {
	const code = 'if (condition) {\n  emit(value);\n}';
	const annotated =
		'N = 2         /* double */\nN = 4         /* double */\nN = 16         /* double */';
	const flow = 'Input:    1 -> 2\nOutput:    2 -> 1';
	const { documents } = await importPages({
		4: [annotated, flow, code].map(text =>
			block('code', [block('code_body', text, titleBox)], titleBox),
		),
	});
	expect(documents[0]?.blocks.map(entry => entry.text)).toEqual([
		'N = 2         /* double */\nN = 4         /* double */\nN = 16        /* double */',
		'Input:    1 -> 2\nOutput:   2 -> 1',
		code,
	]);
});

it('places a displaced figure after its explanation only in an unambiguous single column', async () => {
	const diagram = block(
		'image',
		[block('image_body', '', [0.3, 0.6, 0.7, 0.7])],
		[0.3, 0.6, 0.7, 0.7],
	);
	const intro = block('text', 'Before', [0.1, 0.1, 0.9, 0.18]);
	const explanation = block('text', 'Explanation', [0.1, 0.4, 0.9, 0.5]);
	const column = block('text', 'Other column', [0.72, 0.4, 0.99, 0.8]);
	const { documents } = await importPages({
		1: [intro, diagram, explanation],
		2: [intro, diagram, column],
	});
	expect(documents[0]?.blocks.slice(-2).map(b => b.text)).toEqual([
		'Explanation',
		expect.stringContaining('![Figure'),
	]);
	expect(documents[1]?.blocks.at(-1)?.text).toBe('Other column');
});

it('keeps detached subscript tokens with their base and aligns vertical arithmetic', async () => {
	const { documents } = await importPages({
		3: [
			block(
				'text',
				[
					block('text', 'Compare itemCount', titleBox),
					block('equation_inline', '_{x}', titleBox),
					block('text', ' with ', titleBox),
					block('equation_inline', 'k_{2}', titleBox),
					block('text', ' .', titleBox),
				],
				titleBox,
			),
			block(
				'text',
				[
					block('text', 'Keep itemCount', titleBox),
					block('equation_inline', '_{}', titleBox),
					block('text', ' unchanged.', titleBox),
				],
				titleBox,
			),
			block('code', [block('code_body', '001\n+ 010\n= 011', titleBox)], titleBox),
			block('code', [block('code_body', '001\n+ 010\nend', titleBox)], titleBox),
		],
	});
	expect(documents[0]?.blocks.map(b => b.text)).toEqual([
		'Compare $itemCount_{x}$ with $k_{2}$.',
		'Keep itemCount_{} unchanged.',
		'  001\n+ 010\n= 011',
		'001\n+ 010\nend',
	]);
});

it('puts a displaced code example after its left-aligned lead-in and skips a contained duplicate', async () => {
	const listing = block('code', 'Cost: O(n)\nSpace: O(1)', [0.15, 0.6, 0.78, 0.7]);
	const title = block('paragraph_title', 'Results', [0.1, 0.1, 0.6, 0.15]);
	const intro = block('text', 'Compare:', [0.1, 0.55, 0.28, 0.59]);
	const repeated = block('text', 'O(1)', [0.36, 0.65, 0.46, 0.7]);
	const { documents } = await importPages({
		10: [listing, title, intro, repeated],
		11: [listing, block('text', 'Side column', [0.8, 0.2, 0.92, 0.3])],
		12: [listing, block('text', 'O(1)', [0.36, 0.72, 0.46, 0.76])],
	});
	expect(documents[0]?.blocks.map(b => b.text)).toEqual(['Results', 'Compare:', listing.content]);
	expect(documents[1]?.blocks[0]?.kind).toBe('code');
	expect(documents[2]?.blocks.at(-1)?.text).toBe('O(1)');
});

it('keeps graphical clues on shaded matrices and underlined examples without flattening normal tables', async () => {
	const box = [0.35, 0.28, 0.65, 0.4];
	const cells = '<tr><td>1</td><td>2</td><td>3</td></tr>';
	const grid = block('table', [block('table_body', `<table>${cells.repeat(3)}</table>`, box)], box);
	const { documents, assets } = await importPages({
		3: [block('text', 'Remove the gray squares.', titleBox), grid],
		4: [block('text', 'Compare the numbers.', titleBox), grid],
		5: [
			block('text', 'The intervals are underlined below.', [0.1, 0.2, 0.5, 0.23]),
			block('text', 'a: xy', [0.15, 0.24, 0.21, 0.26]),
			block('text', 'b: xyzxy', [0.15, 0.26, 0.42, 0.28]),
			block('text', 'Next example.', [0.1, 0.33, 0.5, 0.36]),
		],
		6: [
			block('text', 'Underline the matches.', titleBox),
			block('code', [block('code_body', 'X: 1 2 3 4\nY: 2 3 4 5', box)], box),
		],
		7: [block('code', [block('code_body', 'X: 1 2 3 4\nY: 2 3 4 5', box)], box)],
		8: [block('code', [block('code_body', 'X: 1 2 3 4\nY: 5 6 7 8', box)], box)],
	});
	expect(documents[0]?.blocks[1]?.text).toContain('![Figure');
	expect(documents[1]?.blocks[1]?.kind).toBe('table');
	expect(documents[2]?.blocks.map(b => b.text)).toEqual([
		'The intervals are underlined below.',
		expect.stringContaining('![Figure'),
		'Next example.',
	]);
	expect(assets[1]).toMatchObject({ page: 5, crop: { y: 0.24 } });
	expect(documents[3]?.blocks[1]?.text).toContain('![Figure');
	expect(documents[4]?.blocks[0]?.text).toContain('![Figure');
	expect(documents[5]?.blocks[0]?.kind).toBe('code');
});
