import { escapeXml } from './html-table.ts';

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
	cdots: '⋯',
	times: '×',
	cdot: '·',
	leq: '≤',
	geq: '≥',
	to: '→',
};
const COMMAND = /\\([A-Za-z]+)/g;
const FRACTION = /\\frac(?=\s*\{)/g;
const FRACTION_ATOM = /^(?:\p{L}|\p{Nd}+)$/u;

type MathLayout = 'inline' | 'display';

export const MATH_FRACTION_CSS = [
	'.math-fraction-inline { white-space: nowrap; }',
	'.math-fraction-inline > sup, .math-fraction-inline > sub { font-size: 0.75em; line-height: 0; }',
	'.math-fraction-inline > sup { vertical-align: 0.28em; margin-right: 0.1em; }',
	'.math-fraction-inline > sub { vertical-align: -0.2em; margin-left: 0.08em; }',
	'.math-fraction { display: inline-block; vertical-align: middle; text-align: center; line-height: 1.1; margin: 0 0.12em; }',
	'.math-fraction > span { display: block; padding: 0 0.14em; }',
	'.math-fraction > span:first-child { border-bottom: 1px solid currentColor; }',
].join('\n');

export function renderPowers(text: string): string {
	return renderEscapedPowers(escapeXml(text));
}

export function renderEscapedPowers(text: string): string {
	return text.replace(
		POWER,
		(_, base: string, braced: string | undefined, bare: string) =>
			`${base}<sup>${braced ?? bare}</sup>`,
	);
}

function renderMathText(text: string): string | undefined {
	const simple = text.replace(COMMAND, (command, name: string) =>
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
	for (const match of source.matchAll(FRACTION)) {
		if (match.index < offset) continue;
		const numerator = readGroup(source, match.index + match[0].length);
		const denominator = numerator && readGroup(source, numerator.end);
		if (!numerator || !denominator) return undefined;
		const numeratorText = numerator.body.trim();
		const denominatorText = denominator.body.trim();
		if (!numeratorText || !denominatorText) return undefined;
		const before = renderMathText(source.slice(offset, match.index));
		const top = renderMathExpression(numeratorText, 'display', depth + 1);
		const bottom = renderMathExpression(denominatorText, 'display', depth + 1);
		if (before === undefined || top === undefined || bottom === undefined) return undefined;
		const diagonal =
			layout === 'inline' &&
			FRACTION_ATOM.test(numeratorText) &&
			FRACTION_ATOM.test(denominatorText);
		const fraction = diagonal
			? `<span class="math-fraction-inline"><sup>${top}</sup>⁄<sub>${bottom}</sub></span>`
			: `<span class="math-fraction"><span>${top}</span><span>${bottom}</span></span>`;
		result += before + fraction;
		offset = denominator.end;
	}
	const after = renderMathText(source.slice(offset));
	return after === undefined ? undefined : result + after;
}

export function renderSimpleMath(expression: string, layout: MathLayout): string | undefined {
	const rendered = renderMathExpression(expression, layout, 0);
	const hasCommand = [...expression.matchAll(COMMAND)].some(
		([, name]) => name && Object.hasOwn(TEX_COMMANDS, name),
	);
	return rendered && (hasCommand || /<sup>|<sub>|class="math-fraction"/.test(rendered))
		? rendered
		: undefined;
}
