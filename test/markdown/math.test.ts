import { expect, it } from 'vitest';
import { renderPowers, renderSimpleMath } from '../../src/markdown/math.ts';

it('keeps the next factor on the baseline after a numeric power in a bound', () => {
	expect(renderPowers('O(M^2R)')).toBe('O(M<sup>2</sup>R)');
	expect(renderPowers('O(M^{2R})')).toBe('O(M<sup>2R</sup>)');
	expect(renderPowers('M^2R and O(M^2Rate)')).toBe('M^2R and O(M^2Rate)');
});

it('renders roots, sets, labels and interval delimiters without leaking TeX', () => {
	const inline = (text: string) => renderSimpleMath(text, 'inline');
	expect(inline(String.raw`\sqrt[3]{a^3 + b^3}`)).toBe('∛(a<sup>3</sup> + b<sup>3</sup>)');
	expect(inline(String.raw`(\sqrt{n})^2`)).toBe('(√n)<sup>2</sup>');
	expect(inline(String.raw`\{a_1, \ldots, a_{n+1}\}`)).toBe('{a<sub>1</sub>, …, a<sub>n+1</sub>}');
	expect(inline(String.raw`\left[0, \frac{2n}{3}\right)`)).toBe(
		'[0, <span class="math-fraction"><span>2n</span><span>3</span></span>)',
	);
	expect(inline(String.raw`\text{LOOP\_SIZE} < \mathrm{LSB}_{\mathrm{i}}`)).toBe(
		'LOOP_SIZE &lt; LSB<sub>i</sub>',
	);
	expect(inline(String.raw`\frac{2^{31}}{\text{rangeSize}}`)).toContain('<span>rangeSize</span>');
	expect(inline(String.raw`\frac{1}{10}^{\text{th}}`)).toContain('</span><sup>th</sup>');
	expect(inline(String.raw`\binom{n}{k}`)).toBe(
		'(<span class="math-binomial"><span>n</span><span>k</span></span>)',
	);
});

it('keeps unsupported math intact and escapes source text in new math constructs', () => {
	expect(renderSimpleMath(String.raw`\sqrt[5]{n}`, 'inline')).toBeUndefined();
	expect(renderSimpleMath(String.raw`\sqrt{a + \unknown{x}}`, 'inline')).toBeUndefined();
	expect(renderSimpleMath(String.raw`\binom{x}`, 'inline')).toBeUndefined();
	expect(renderSimpleMath(String.raw`\sqrt{a < b}`, 'inline')).toBe('√(a &lt; b)');
	expect(renderSimpleMath(String.raw`\text{<b>}`, 'inline')).not.toContain('<b>');
});
