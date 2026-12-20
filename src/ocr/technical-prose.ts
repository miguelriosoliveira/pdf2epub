import type { PageDocument } from '../types/domain.ts';

const COMPLEXITY_HEADING =
	/\b(?:(?:time|space) complexity|asymptotic (?:time|runtime|notation)|big o)\b/i;
const COMPLEXITY_EXPLANATION =
	/\b(?:complexity|asymptotic|runtime|constant (?:time|space)|time is constant|linear(?:ly)?|logarithmic|quadratic)\b/i;
const ZERO_ARGUMENT = String.raw`(?=\((?:1|[A-Za-z][A-Za-z0-9_]*(?:[ \t]+[A-Za-z0-9_]+)?)\))`;
const LABEL_ZERO = new RegExp(
	String.raw`^([-*+•][ \t]+[^:\r\n]{1,72}:[ \t]+\$?)0${ZERO_ARGUMENT}`,
	'u',
);
const RUNTIME_ZERO = new RegExp(
	String.raw`(\b(?:runtime|time complexity|space complexity) (?:is|of) \$?)0${ZERO_ARGUMENT}`,
	'giu',
);
const PROTECTED_SPAN =
	/(`+)[^`\r\n]*\1|\$[^$\r\n]+\$|!?\[[^\]\r\n]*\]\([^\r\n)]*\)|(?:https?:\/\/|www\.)\S+/gu;
const PROSE_WORD =
	/(?<![\p{L}\p{N}_])([A-Za-z]_\{[A-Za-z][+−-]\d+\}|[A-Za-z]\w*(?:\.[A-Za-z]\w*)?)(?![\p{L}\p{N}_])/u;
const PROSE_TOKEN = new RegExp(`${PROTECTED_SPAN.source}|${PROSE_WORD.source}`, 'gu');
const INDEXED_SEQUENCE =
	/\b(([A-Za-z])_\d) *(?:…|\.{3}) *(\2_(?:[A-Za-z]|\{[A-Za-z][+−-]\d+\}))(?!\w)/g;
const PROGRAMMING_CONTEXT =
	/\b(?:arrays?|class(?:es)?|functions?|variables?|pointers?|arguments?|parameters?|code|methods?|elements?|compiler)\b/i;
const CPP_CONTEXT = /\b(?:virtual|derived|compiler)\b|\bC\+\+/i;
const IDENTIFIER_STYLE = /^[a-z][a-z\d]*_[a-z\d][\w]*$|^[a-z]{2,}[\da-z]*[A-Z][a-z][\w]*$/;
const CODE_CALLABLE = /\b([a-z][\w]*)\s*\(/g;
const CODE_TYPE = /\b(?:class|enum|interface|struct)\s+([A-Z][\w]*)/g;
const CALLABLE_REFERENCE =
	/^\s+(?:(?:is|was)\s+(?:an?|the)\s+(?:\w+\s+){0,3})?(?:function|method)\b/i;
const TYPE_EXAMPLE = /\b(?:classes|types|interfaces)\s+\([ \t]*(?:\w+[ \t]*,[ \t]*)*$/i;

export function correctContextualComplexity(documents: readonly PageDocument[]): void {
	let complexityLevel: number | undefined;
	let previousPage = 0;
	for (const { frontmatter, blocks } of documents) {
		if (frontmatter.page !== previousPage + 1) complexityLevel = undefined;
		previousPage = frontmatter.page;
		for (const block of blocks) {
			if (block.kind === 'heading') {
				const level = block.headingLevel ?? 2;
				if (COMPLEXITY_HEADING.test(block.text)) complexityLevel = level;
				else if (complexityLevel !== undefined && level <= complexityLevel)
					complexityLevel = undefined;
			}
			if (block.kind !== 'paragraph') continue;
			// A complexity heading and an explanation provide independent context for a list label.
			if (complexityLevel !== undefined) {
				block.text = block.text
					.split('\n')
					.map(line => (COMPLEXITY_EXPLANATION.test(line) ? line.replace(LABEL_ZERO, '$1O') : line))
					.join('\n');
			}
			if (complexityLevel !== undefined || /\b(?:asymptotic|big o)\b/i.test(block.text)) {
				block.text = block.text.replace(
					/(`+)[^`\r\n]*\1|[^\r\n`]+/g,
					(segment, delimiter: string | undefined) =>
						delimiter ? segment : segment.replace(RUNTIME_ZERO, '$1O'),
				);
			}
		}
	}
}

function formatExamplePairs(blocks: PageDocument['blocks']) {
	for (const [index, input] of blocks.entries()) {
		const output = blocks[index + 1];
		if (
			input.kind !== 'code' ||
			output?.kind !== 'paragraph' ||
			input.confidence.flagged ||
			output.confidence.flagged
		)
			continue;
		const args = /^Input:\s+(\w+\s*=\s*-?\d+(?:,\s*\w+\s*=\s*-?\d+)*)$/i.exec(input.text);
		const result = /^Output:\s+(\w+\s*=\s*-?\d+)$/i.exec(output.text);
		if (!args?.[1] || !result?.[1]) continue;
		input.kind = 'paragraph';
		input.text = input.text.replace(args[1], '`$&`');
		output.text = output.text.replace(result[1], '`$&`');
	}
}

function indexedTerms(text: string) {
	const terms = new Set<string>();
	if (!text.includes('…') && !text.includes('...')) return terms;
	// Only promote the endpoints and their repeats in this paragraph, not arbitrary snake_case.
	for (const [, first, , last] of text.replace(PROTECTED_SPAN, '#').matchAll(INDEXED_SEQUENCE)) {
		if (first && last) {
			terms.add(first);
			terms.add(last);
		}
	}
	return terms;
}

export function formatInlineIdentifiers(documents: readonly PageDocument[]): void {
	for (const { blocks } of documents) {
		formatExamplePairs(blocks);
		const code = blocks
			.filter(block => block.kind === 'code')
			.map(block => block.text)
			.join('\n');
		const callables = new Set([...code.matchAll(CODE_CALLABLE)].map(match => match[1]));
		const types = new Set([...code.matchAll(CODE_TYPE)].map(match => match[1]));
		const receivers = new Set([...code.matchAll(/\b([a-z]\w*)\.\w+/g)].map(match => match[1]));
		for (const block of blocks) {
			if (block.kind !== 'paragraph' || block.text.startsWith('<')) continue;
			const technical =
				Boolean(code) || PROGRAMMING_CONTEXT.test(block.text) || /\$\w+_\{\w+\}\$/.test(block.text);
			const cpp = CPP_CONTEXT.test(block.text);
			const terms = indexedTerms(block.text);
			if (!technical && !cpp && !terms.size) continue;
			block.text = block.text.replace(
				PROSE_TOKEN,
				(literal, _delimiter, word: string | undefined, offset: number, prose: string) => {
					if (!word) return literal;
					if (terms.has(word)) return `$${word}$`;
					if (
						(technical && IDENTIFIER_STYLE.test(word)) ||
						(word.includes('.') && receivers.has(word.split('.')[0])) ||
						(cpp && (word === 'vptr' || word === 'vtable')) ||
						(callables.has(word) && CALLABLE_REFERENCE.test(prose.slice(offset + word.length))) ||
						(types.has(word) && TYPE_EXAMPLE.test(prose.slice(0, offset)))
					)
						return `\`${word}\``;
					return literal;
				},
			);
		}
	}
}
