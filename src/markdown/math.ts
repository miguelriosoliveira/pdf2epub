import { escapeXml } from './html-table.ts';

const BOUND_PRODUCT = /\b(O\([A-Za-z])\^(\d+)(?=[A-Za-z]\))/gu;
const POWER =
	/([\p{L}\p{N})])\^(?:\{([\p{L}\p{N}+−\- ]+)\}|([+−-]?(?:\p{N}+|\p{L}))(?![\p{L}\p{N}]))/gu;
const INDEX = /([\p{L}\p{N})])_(?:\{([\p{L}\p{N}+−\- ]+)\}|([\p{L}\p{N}]))/gu;
const TEX_COMMANDS: Readonly<Record<string, string>> = {
	log: 'log',
	ln: 'ln',
	sin: 'sin',
	cos: 'cos',
	min: 'min',
	max: 'max',
	ldots: '…',
	dots: '…',
	cdots: '⋯',
	times: '×',
	cdot: '·',
	leq: '≤',
	geq: '≥',
	to: '→',
	rightarrow: '→',
	dashrightarrow: '⇢',
	Leftarrow: '⇐',
	theta: 'θ',
	emptyset: '∅',
	quad: ' ',
};
const COMMAND = /\\([A-Za-z]+)/g;
const GROUPED_COMMAND = /\\(frac|binom|sqrt(?:\[3\])?|text)(?=\s*\{)/g;
const FRACTION_ATOM = /^(?:\p{L}|\p{Nd}+)$/u;

type MathLayout = 'inline' | 'display';

export const MATH_FRACTION_CSS = [
	'.math-fraction-inline { white-space: nowrap; }',
	'.math-fraction-inline > sup, .math-fraction-inline > sub { font-size: 0.75em; line-height: 0; }',
	'.math-fraction-inline > sup { vertical-align: 0.28em; margin-right: 0.1em; }',
	'.math-fraction-inline > sub { vertical-align: -0.2em; margin-left: 0.08em; }',
	'.math-fraction, .math-binomial { display: inline-block; vertical-align: middle; text-align: center; line-height: 1.1; margin: 0 0.12em; }',
	'.math-fraction > span, .math-binomial > span { display: block; padding: 0 0.14em; }',
	'.math-fraction > span:first-child { border-bottom: 1px solid currentColor; }',
].join('\n');

export function renderPowers(text: string): string {
	return renderEscapedPowers(escapeXml(text));
}

export function renderEscapedPowers(text: string): string {
	// In a compact asymptotic product the following factor is not part of the exponent.
	const normalized = text.replace(BOUND_PRODUCT, '$1^{$2}');
	return normalized.replace(
		POWER,
		(_, base: string, braced: string | undefined, bare: string) =>
			`${base}<sup>${braced ?? bare}</sup>`,
	);
}

function renderMathText(text: string): string | undefined {
	const simple = text
		.replace(/\\(?:left|right)(?=[()[\]])/g, '')
		.replace(/\\([{}%&])/g, '$1')
		.replace(COMMAND, (command, name: string) =>
			Object.hasOwn(TEX_COMMANDS, name) ? (TEX_COMMANDS[name] ?? command) : command,
		);
	if (simple.includes('\\')) return undefined;
	return renderPowers(simple)
		.replace(
			INDEX,
			(_, base: string, braced: string | undefined, bare: string) =>
				`${base}<sub>${braced ?? bare}</sub>`,
		)
		.replaceAll('-&gt;', '→');
}

function readGroup(source: string, start: number) {
	const opening = start + (source.slice(start).match(/^\s*/)?.[0].length ?? 0);
	if (source[opening] !== '{') return undefined;
	let balance = 1;
	for (let index = opening + 1; index < source.length; index++) {
		if (source[index] === '\\') {
			index++;
			continue;
		}
		if (source[index] === '{') balance++;
		if (source[index] === '}') balance--;
		if (!balance) return { body: source.slice(opening + 1, index), end: index + 1 };
	}
	return undefined;
}

function renderMathExpression(
	source: string,
	layout: MathLayout,
	depth: number,
): string | undefined {
	if (depth > 8) return undefined;
	let result = '';
	let offset = 0;
	for (const match of source.matchAll(GROUPED_COMMAND)) {
		if (match.index < offset) continue;
		const before = renderMathText(source.slice(offset, match.index));
		const first = readGroup(source, match.index + match[0].length);
		if (before === undefined || !first?.body.trim()) return undefined;
		result += before;
		offset = first.end;
		const command = match[1];
		if (command === 'text') {
			const literal = first.body.replace(/\\([_%&{}])/g, '$1');
			if (literal.includes('\\')) return undefined;
			result += escapeXml(literal);
			continue;
		}
		const top = renderMathExpression(first.body.trim(), 'display', depth + 1);
		if (!top) return undefined;
		if (command === 'sqrt' || command === 'sqrt[3]') {
			const symbol = command === 'sqrt' ? '√' : '∛';
			result += symbol + (FRACTION_ATOM.test(first.body.trim()) ? top : `(${top})`);
			continue;
		}
		const second = readGroup(source, offset);
		if (!second?.body.trim()) return undefined;
		const bottom = renderMathExpression(second.body.trim(), 'display', depth + 1);
		if (!bottom) return undefined;
		offset = second.end;
		if (command === 'binom') {
			result += `(<span class="math-binomial"><span>${top}</span><span>${bottom}</span></span>)`;
			continue;
		}
		const diagonal =
			layout === 'inline' &&
			FRACTION_ATOM.test(first.body.trim()) &&
			FRACTION_ATOM.test(second.body.trim());
		result += diagonal
			? `<span class="math-fraction-inline"><sup>${top}</sup>⁄<sub>${bottom}</sub></span>`
			: `<span class="math-fraction"><span>${top}</span><span>${bottom}</span></span>`;
		const suffix = /^\^\{\\text\{([a-zA-Z]+)\}\}/.exec(source.slice(offset));
		if (suffix) {
			result += `<sup>${suffix[1]}</sup>`;
			offset += suffix[0].length;
		}
	}
	const after = renderMathText(source.slice(offset));
	return after === undefined ? undefined : result + after;
}

export function renderSimpleMath(expression: string, layout: MathLayout): string | undefined {
	const source = expression.replace(/\\(?:mathrm|mathsf)\{([a-zA-Z0-9]+)\}/g, '$1');
	const rendered = renderMathExpression(source, layout, 0);
	return rendered && (expression.includes('\\') || /<sup>|<sub>/.test(rendered))
		? rendered
		: undefined;
}
