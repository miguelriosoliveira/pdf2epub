import { expect, it } from 'vitest';
import { alignTechnicalExample, numericFlow } from '../../src/ocr/technical-examples.ts';

it('parses Unicode numeric flow rows without accepting malformed arrows or brackets', () => {
	expect(numericFlow('Entrada:  1 -> -2 [paso 1]\nSalida:	-2 -> 3')).toBe(
		'Entrada: 1 -> -2 [paso 1]\nSalida: -2 -> 3',
	);
	expect(numericFlow('Entrada: 1->2\nSalida: 2 -> 3')).toBeUndefined();
	expect(numericFlow('Entrada: 1 -> 2 []\nSalida: 2 -> 3')).toBeUndefined();
});

it('aligns valid flow columns and leaves invalid rows unchanged', () => {
	const valid = 'Input:    1 -> 2\nOutput:   2 -> 1';
	const invalid = 'Input: 1->2\nOutput: 2 -> 1';
	expect(alignTechnicalExample(valid)).toBe('Input:    1 -> 2\nOutput:   2 -> 1');
	expect(alignTechnicalExample(invalid)).toBe(invalid);
});
