import { writeFileSync } from 'node:fs';

const cover = 'BT /F1 20 Tf 25 340 Td (Synthetic OCR cover) Tj ET';
const caption = 'BT /F1 18 Tf 25 330 Td (Sample diagram caption) Tj ET';
const plot = '4 w 100 160 m 135 210 l 175 180 l 220 260 l S';
const paragraph = 'BT /F1 18 Tf 25 80 Td (The quick brown fox jumps.) Tj ET';

function pdfText(text, x, y, code = false) {
	const escaped = text.replace(/[\\()]/g, String.raw`\$&`);
	return `BT /${code ? 'F2' : 'F1'} 11 Tf ${x} ${y} Td (${escaped}) Tj ET`;
}

// Generate original PDF pages so native CI never needs the local book fixture.
function writeSyntheticPdf(path, pages) {
	const stream = content =>
		`<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
	const page = contentId =>
		`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>`;
	const pageIds = pages.map((_, index) => `${index + 5} 0 R`).join(' ');
	const objects = [
		'<< /Type /Catalog /Pages 2 0 R >>',
		`<< /Type /Pages /Kids [${pageIds}] /Count ${pages.length} >>`,
		'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
		'<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>',
		...pages.map((_, index) => page(index + 5 + pages.length)),
		...pages.map(commands => stream(commands.join('\n'))),
	];

	let pdf = '%PDF-1.4\n';
	const offsets = objects.map((object, index) => {
		const offset = Buffer.byteLength(pdf);
		pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
		return offset;
	});
	const xref = Buffer.byteLength(pdf);
	pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
	for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	writeFileSync(path, pdf);
}

const upperFlow = [
	'4 w 124 330 72 22 re S',
	'160 330 m 160 290 l S',
	'160 290 m 200 262 l 160 234 l 120 262 l h S',
];
const lowerFlow = [
	'120 262 m 70 262 l 70 95 l S',
	'200 262 m 250 262 l 250 95 l S',
	'42 65 56 30 re S',
	'222 65 56 30 re S',
];
const alternateFlow = [
	'4 w 52 280 72 28 re S',
	'124 294 m 220 294 l 220 240 l S',
	'178 210 84 30 re S',
	'220 210 m 220 152 l 90 152 l 90 112 l S',
	'58 84 64 28 re S',
];
const tree = [
	'5 w 160 272 m 160 242 l 80 192 l 46 150 l S',
	'160 242 m 240 192 l 274 150 l S',
	'80 192 m 115 150 l S',
	'240 192 m 205 150 l S',
];

const table = notation => {
	const rows = [
		['Level', 'Count', 'Runtime'],
		['First', 'One', notation],
		['Second', 'Two', 'Logarithmic'],
		['Third', 'Four', 'Linear'],
		['Fourth', 'Eight', 'Constant'],
	];
	const columns = [43, 134, 218];
	const rules = [0, 1, 2, 3, 4, 5].map(i => {
		const y = 309 - i * 10;
		return `38 ${y} m 292 ${y} l S`;
	});
	return [
		'0.5 w',
		...rules,
		...[38, 126, 212, 292].map(x => `${x} 259 m ${x} 309 l S`),
		...rows.flatMap((row, i) =>
			row.map((label, j) => pdfText(label, columns[j] ?? 0, 301 - i * 10)),
		),
	];
};

// Keep braces out of this pair: Vision can read `}` as `›`, triggering review on its own.
const snippet = notation => [
	pdfText('int product = 1;', 56, 301, true),
	pdfText('int sum = 0;', 56, 289, true),
	pdfText('sum += items[i];', 56, 277, true),
	pdfText('product *= items[i];', 56, 265, true),
	pdfText(`print("${notation}");`, 56, 253, true),
	pdfText('return sum;', 56, 241, true),
];
const pair = code => {
	const columns = code
		? [
				['void show() {', 'int first = 1;', 'print(first); }'],
				['void show() {', 'int second = 2;', 'print(second); }'],
			]
		: [
				['She waited; dawn broke.', 'Birds sang; she smiled.', 'She went home.'],
				['He waited; it rained.', 'It cleared; he smiled.', 'He went home.'],
			];
	return [
		pdfText('First approach', 38, 308),
		pdfText('Second approach', 178, 308),
		...columns.flatMap((lines, j) =>
			lines.map((line, i) => pdfText(line, j === 0 ? 38 : 178, 288 - i * 12, code)),
		),
	];
};

writeSyntheticPdf(new URL('../test/fixtures/vision-regressions.pdf', import.meta.url), [
	[cover], // 1: cover and first OCR batch
	[caption, plot, paragraph], // 2: detected and cropped figure, with adjacent prose
	[caption, paragraph], // 3: matching prose without a figure
	[...upperFlow, ...lowerFlow], // 4: full-height flowchart
	alternateFlow, // 5: second flowchart
	tree, // 6: branching tree
	upperFlow, // 7: clipped flowchart
	table('O(N?)'), // 8: ruled table with damaged notation
	table('O(N)'), // 9: matching table with clean notation
	snippet('O(N?)'), // 10: standalone code with damaged notation
	snippet('O(N)'), // 11: matching code with clean notation
	pair(true), // 12: side-by-side code comparison
	pair(false), // 13: semicolon prose instead of code
]);
