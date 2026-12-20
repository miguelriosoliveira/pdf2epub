import { describe, expect, it } from 'vitest';
import {
	decodeHtmlEntities,
	stripHtmlMarkupTags,
	stripMarkupTags,
	stripMarkupTagsExcept,
} from '../../src/coverage/html-entities.ts';
import { isValidMeasuredBBox, unionMeasuredBBoxes } from '../../src/geometry.ts';

describe('shared coverage helpers', () => {
	it('decodes numeric and named HTML entities while preserving invalid code points', () => {
		const invalidHex = `&#x${Number.MAX_SAFE_INTEGER.toString(16)};`;
		const invalidDecimal = `&#${'9'.repeat(400)};`;

		expect(
			decodeHtmlEntities('&#x1f600; &#128512; &nbsp;&mdash;&ndash;&quot;&apos;&lt;&gt;&amp;'),
		).toBe('😀 😀  —–"\'<>&');
		expect(decodeHtmlEntities('chapter&#x2d;1.xhtml#s&#49;')).toBe('chapter-1.xhtml#s1');
		expect(decodeHtmlEntities('&#x41;&#65;')).toBe('AA');
		expect(decodeHtmlEntities(`${invalidHex} ${invalidDecimal}`)).toBe(
			`${invalidHex} ${invalidDecimal}`,
		);
	});

	it('strips complete markup tags linearly while preserving malformed less-than signs', () => {
		expect(stripMarkupTags('a<b>c</b>d')).toBe('acd');
		expect(stripMarkupTags('a < b > c', ' ')).toBe('a   c');
		expect(stripMarkupTags('a<>b<c')).toBe('a<>b<c');
		expect(stripMarkupTags('<b>one</b> two')).toBe('one two');
	});

	it('strips HTML tags without treating equation comparisons as markup', () => {
		expect(stripHtmlMarkupTags('a < b > c <em>d</em>')).toBe('a < b > c d');
		expect(stripHtmlMarkupTags('<img/>x<br title="y">', ' ')).toBe(' x ');
	});

	it('preserves selected markup tags while stripping the rest', () => {
		expect(stripMarkupTagsExcept('<sup>x</sup><em>y</em>', ['sup'])).toBe('<sup>x</sup>y');
	});

	it('accepts finite normalized boxes and rejects every invalid bound', () => {
		expect(isValidMeasuredBBox({ x: 0, y: 0, width: 1, height: 1 })).toBe(true);
		for (const box of [
			undefined,
			null,
			{ x: Number.NaN, y: 0, width: 0.5, height: 0.5 },
			{ x: -0.1, y: 0, width: 0.5, height: 0.5 },
			{ x: 0, y: -0.1, width: 0.5, height: 0.5 },
			{ x: 0, y: 0, width: 0, height: 0.5 },
			{ x: 0, y: 0, width: 0.5, height: 0 },
			{ x: 1, y: 0, width: Number.MIN_VALUE, height: 0.5 },
			{ x: 0, y: 1, width: 0.5, height: Number.MIN_VALUE },
			{ x: 0.6, y: 0, width: 0.5, height: 0.5 },
			{ x: 0, y: 0.6, width: 0.5, height: 0.5 },
		]) {
			expect(isValidMeasuredBBox(box)).toBe(false);
		}
	});

	it('unions valid measured boxes and ignores invalid ones', () => {
		expect(unionMeasuredBBoxes([])).toBeUndefined();
		expect(
			unionMeasuredBBoxes([
				{ x: 0.1, y: 0.2, width: 0.2, height: 0.3 },
				{ x: 9, y: 9, width: 1, height: 1 },
				{ x: 0.4, y: 0.1, width: 0.5, height: 0.2 },
			]),
		).toEqual({ x: 0.1, y: 0.1, width: 0.8, height: 0.4 });
	});
});
