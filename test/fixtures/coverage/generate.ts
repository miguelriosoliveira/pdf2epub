// Original artwork and text, distributed under the repository license.
// Regenerate with `node test/fixtures/coverage/generate.ts`. No fonts or OCR tools required.
import { writeFileSync } from 'node:fs';

// PDF coordinates have their origin at bottom left. The independent annotations
// in reference.ts use visible-page coordinates from the top left.
function text(x: number, y: number, value: string, size = 10, hidden = false) {
	const escaped = value.replace(/[\\()]/g, '\\$&');
	return `BT /F ${size} Tf ${hidden ? 3 : 0} Tr ${x} ${y} Td (${escaped}) Tj ET`;
}

// Draw our own small grayscale scan so no system rasterizer, platform
// font or compressor version can change the committed PDF bytes.
type Rect = (x: number, y: number, w: number, h: number) => void;

function scan(draw: (rect: Rect) => void, ink = 0) {
	const pixels = Buffer.alloc(320 * 400, 255);
	draw((x, y, w, h) => {
		for (let row = y; row < y + h; row++) {
			pixels.fill(ink, row * 320 + x, row * 320 + x + w);
		}
	});
	return pixels;
}

const glyphs = {
	W: [17, 17, 17, 21, 21, 21, 10],
	A: [14, 17, 17, 31, 17, 17, 17],
	I: [31, 4, 4, 4, 4, 4, 31],
	T: [31, 4, 4, 4, 4, 4, 4],
	B: [30, 17, 17, 30, 17, 17, 30],
};

function letter(rect: Rect, glyph: keyof typeof glyphs, x: number, y: number, scale: number) {
	glyphs[glyph].forEach((bits, row) => {
		for (let col = 0; col < 5; col++) {
			if (bits & (16 >> col)) rect(x + col * scale, y + row * scale, scale, scale);
		}
	});
}

type Page = { commands: string[]; pixels?: Buffer };

function pdf(pages: Page[]) {
	const objects: string[] = [];
	function add(body: string) {
		objects.push(body);
		return `${objects.length} 0 R`;
	}
	function stream(content: string, attributes = '') {
		return add(`<< ${attributes} /Length ${content.length} >>\nstream\n${content}\nendstream`);
	}
	add('<< /Type /Catalog /Pages 2 0 R >>');
	add(''); // page tree, populated after allocating resource IDs
	add('<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>');
	const kids = pages.map(({ commands, pixels }) => {
		let resources = '/Font << /F 3 0 R >>';
		const content = [...commands];
		if (pixels) {
			const image = stream(
				pixels.toString('latin1'),
				'/Type /XObject /Subtype /Image /Width 320 /Height 400 /ColorSpace /DeviceGray /BitsPerComponent 8',
			);
			resources += ` /XObject << /Scan ${image} >>`;
			content.unshift('q 320 0 0 400 0 0 cm /Scan Do Q');
		}
		const body = stream(content.join('\n'));
		return add(
			`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 400] /Resources << ${resources} >> /Contents ${body} >>`,
		);
	});
	objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
	let bytes = '%PDF-1.4\n%\xE2\xE3\xCF\xD3\n';
	const offsets = objects.map((object, i) => {
		const offset = bytes.length;
		bytes += `${i + 1} 0 obj\n${object}\nendobj\n`;
		return `${String(offset).padStart(10, '0')} 00000 n \n`;
	});
	const xref = bytes.length;
	bytes += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join('')}`;
	bytes += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
	return Buffer.from(bytes, 'latin1');
}

function notesPageTemplates(): Page[] {
	return [
		{
			commands: [
				text(20, 360, 'Field notes', 16),
				text(20, 320, 'Open the gate.[1]'),
				text(20, 306, 'Pause. Read twice.'),
				text(174, 320, 'Close the gate.'),
				text(174, 306, 'Check the latch.'),
				text(20, 250, 'Listen again.'),
				text(20, 220, 'Listen again.'),
				'0.8 w 20 80 m 200 80 l S',
				text(20, 62, '[1] Only at slack tide.'),
				text(20, 18, 'Permit valid until dusk.'),
			],
		},
		{
			commands: [
				'0.8 w 40 240 240 90 re S 160 240 m 160 330 l S 40 270 m 280 270 l S 40 300 m 280 300 l S',
				text(50, 281, 'Low'),
				text(50, 311, 'Tide'),
				text(170, 311, 'Limit'),
				text(50, 251, 'High'),
				text(170, 251, '4'),
				'169 248 m 177 248 l S',
				text(112, 120, 'v = d / t', 16),
			],
		},
		{ commands: [text(32, 56, 'def count(levels):'), text(32, 42, '    n = 0')] },
		{
			commands: [
				text(32, 354, '    for level in levels:'),
				text(32, 340, '        n += level'),
				text(32, 326, '        log(n)'),
			],
		},
		{ commands: [text(32, 354, '    return n')] },
	];
}

export function generate() {
	const signals = pdf([
		{
			commands: [],
			pixels: scan(rect => {
				rect(12, 48, 1, 1);
				rect(287, 210, 2, 1);
				rect(43, 336, 1, 2);
			}),
		},
		{
			commands: [],
			pixels: scan(rect => {
				const word = ['W', 'A', 'I', 'T'] as const;
				for (const [i, glyph] of word.entries()) letter(rect, glyph, 114 + 24 * i, 186, 4);
			}),
		},
		{
			commands: [text(20, 360, 'Signal path', 16), text(59, 196, 'WRONG: B to A', 14, true)],
			pixels: scan(rect => {
				for (const x of [40, 220]) {
					rect(x, 170, 60, 2);
					rect(x, 228, 60, 2);
					rect(x, 170, 2, 60);
					rect(x + 58, 170, 2, 60);
				}
				letter(rect, 'A', 63, 190, 3);
				letter(rect, 'B', 243, 190, 3);
				rect(100, 199, 120, 2);
				for (let i = 0; i < 10; i++) rect(218 - i, 199 - i, 2, 2 + 2 * i);
			}, 190),
		},
		{ commands: [text(20, 360, 'Figure 1. Send from A to B.')] },
	]);
	return { notes: pdf(notesPageTemplates()), signals };
}

export function generateNotesPdf(pageCount: number): Buffer {
	if (!Number.isInteger(pageCount) || pageCount < 1) {
		throw new Error('pageCount must be a positive integer');
	}
	const templates = notesPageTemplates();
	const pages = Array.from({ length: pageCount }, (_, index) => {
		const template = templates[index % templates.length];
		if (!template) throw new Error('Missing notes PDF template');
		const section = String(index + 1).padStart(3, '0');
		return {
			commands: [text(20, 382, `Section ${section}`, 12), ...template.commands],
		};
	});
	return pdf(pages);
}

if (import.meta.main) {
	for (const [name, bytes] of Object.entries(generate())) {
		writeFileSync(new URL(`${name}.pdf`, import.meta.url), bytes);
	}
}
