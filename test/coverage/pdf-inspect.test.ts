import { describe, expect, it } from 'vitest';
import { decodePdfHexString, decodePdfLiteralString } from '../../src/coverage/pdf-inspect.ts';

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
});
