import { describe, expect, it } from 'vitest';
import {
	decodePdfHexString,
	decodePdfLiteralString,
	inspectPdfPage,
	nextPdfObjectHeader,
} from '../../src/coverage/pdf-inspect.ts';

describe('PDF string decoding', () => {
	it('decodes PDF literal escape sequences and octal bytes', () => {
		expect(decodePdfLiteralString(String.raw`line\nnext\twith\141\050\051\\`)).toBe(
			'line\nnext\twitha()\\',
		);
		expect(decodePdfLiteralString(String.raw`\r\b\f`)).toBe('\r\b\f');
		expect(decodePdfLiteralString('a\\\r\nb\\\nc')).toBe('abc');
		expect(decodePdfLiteralString('x\\q\\')).toBe('xq');
	});

	it('decodes complete and half-byte PDF hex strings', () => {
		expect(decodePdfHexString('48656c6c6f')).toBe('Hello');
		expect(decodePdfHexString('4')).toBe('@');
	});

	it('finds PDF objects after leading, LF, and CR-only whitespace', () => {
		const raw = '\r \t7\r9\r\nobj<<>>\n  8 0 obj';
		const first = nextPdfObjectHeader(raw, 0);
		expect(first?.id).toBe(7);
		expect(first && nextPdfObjectHeader(raw, first.end)?.id).toBe(8);
	});

	it('retries overlapping object-header candidates after comment numbers', () => {
		const raw = '% 99\n1 0 obj';
		expect(nextPdfObjectHeader(raw, 0)).toMatchObject({ id: 1, bodyStart: raw.length });
	});

	it('ignores longer PDF names when resolving exact dictionary keys', () => {
		const stream = 'BT /F1 12 Tf 0 0 Td (Hello) Tj ET';
		const raw = [
			'%PDF-1.4',
			'trailer << /Root 1 0 R >>',
			'1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
			'2 0 obj << /Type /Pages /KidsExtra [] /Kids [90 nope 3 0 R % [ explanation',
			'] /Count 1 >> endobj',
			'3 0 obj << /Type /Page /Parent 2 0 R /MediaBoxExtra [0 0 1 1]',
			'/MediaBox [0 0 612 792] /ContentsExtra [] /Contents [4 0 R % [ explanation',
			'] >> endobj',
			`4 0 obj << /Length ${stream.length} >> stream\n${stream}\nendstream endobj`,
			'%%EOF',
		].join('\n');

		const page = inspectPdfPage(Buffer.from(raw, 'latin1'), 1);
		expect(page.widthPt).toBe(612);
		expect(page.visibleTexts.map(text => text.text)).toEqual(['Hello']);
	});
});
