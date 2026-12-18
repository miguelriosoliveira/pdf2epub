import JSZip from 'jszip';
import { expect, it } from 'vitest';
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
