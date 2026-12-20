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
const INDEXED_SEQUENCE =
	/\b(([A-Za-z])_\d) *(?:…|\.{3}) *(\2_(?:[A-Za-z]|\{[A-Za-z][+−-]\d+\}))(?!\w)/g;
const CPP_CONTEXT = /\b(?:virtual|derived|compiler)\b|\bC\+\+/i;
const PROGRAMMING_WORDS = new Set([
	'array',
	'arrays',
	'class',
	'classes',
	'function',
	'functions',
	'variable',
	'variables',
	'pointer',
	'pointers',
	'argument',
	'arguments',
	'parameter',
	'parameters',
	'code',
	'method',
	'methods',
	'element',
	'elements',
	'compiler',
]);
const CODE_CALLABLE = /\b([a-z]\w*)\s*\(/g;
const CODE_TYPE = /\b(?:class|enum|interface|struct)\s+([A-Z]\w*)/g;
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
	for (const [, first, , last] of maskProtectedSpans(text).matchAll(INDEXED_SEQUENCE)) {
		if (first && last) {
			terms.add(first);
			terms.add(last);
		}
	}
	return terms;
}

function isAsciiLetter(character: string): boolean {
	const code = character.codePointAt(0) ?? -1;
	return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(character: string): boolean {
	const code = character.codePointAt(0) ?? -1;
	return code >= 48 && code <= 57;
}

function isAsciiWord(character: string): boolean {
	return isAsciiLetter(character) || isAsciiDigit(character) || character === '_';
}

function isUnicodeIdentifier(character: string): boolean {
	return isAsciiWord(character) || /\p{L}|\p{N}/u.test(character);
}

function previousCharacter(text: string, index: number): string {
	let start = index - 1;
	const code = text.codePointAt(start) ?? -1;
	if (code >= 0xdc00 && code <= 0xdfff && start > 0) start -= 1;
	return text.slice(start, index);
}

function codeSpanEnd(text: string, index: number): number {
	let openingEnd = index;
	while (text[openingEnd] === '`') openingEnd += 1;
	const delimiterLength = openingEnd - index;
	let end = openingEnd;
	while (end < text.length && text[end] !== '\r' && text[end] !== '\n') {
		if (text[end] !== '`') {
			end += 1;
			continue;
		}
		let runEnd = end;
		while (text[runEnd] === '`') runEnd += 1;
		if (runEnd - end === delimiterLength) return runEnd;
		end = runEnd;
	}
	return openingEnd;
}

function inlineMathEnd(text: string, index: number): number | undefined {
	for (let end = index + 1; end < text.length; end += 1) {
		if (text[end] === '$') return end > index + 1 ? end + 1 : undefined;
		if (text[end] === '\r' || text[end] === '\n') return undefined;
	}
	return undefined;
}

function markdownLinkEnd(text: string, index: number): number | undefined {
	let linkStart = index;
	if (text[index] === '!') {
		if (text[index + 1] !== '[') return undefined;
		linkStart += 1;
	}
	if (text[linkStart] !== '[') return undefined;
	const labelEnd = text.indexOf(']', linkStart + 1);
	if (
		labelEnd === -1 ||
		text.slice(linkStart, labelEnd).includes('\n') ||
		text.slice(linkStart, labelEnd).includes('\r') ||
		text[labelEnd + 1] !== '('
	)
		return undefined;
	let depth = 1;
	for (let end = labelEnd + 2; end < text.length; end += 1) {
		const target = text[end];
		if (target === '\n' || target === '\r') return undefined;
		if (target === '\\') {
			end += 1;
			continue;
		}
		if (target === '(') depth += 1;
		else if (target === ')' && --depth === 0) return end + 1;
	}
	return undefined;
}

function urlEnd(text: string, index: number): number | undefined {
	for (const prefix of ['https://', 'http://', 'www.']) {
		if (!text.startsWith(prefix, index)) continue;
		let end = index + prefix.length;
		const start = end;
		while (end < text.length && !/\s/u.test(text[end] ?? '')) end += 1;
		return end > start ? end : undefined;
	}
	return undefined;
}

function protectedSpanEnd(text: string, index: number): number | undefined {
	const character = text[index];
	if (character === '`') return codeSpanEnd(text, index);
	if (character === '$') return inlineMathEnd(text, index);
	return markdownLinkEnd(text, index) ?? urlEnd(text, index);
}

function subscriptedProseWord(
	text: string,
	index: number,
): { word: string; end: number } | undefined {
	if (text[index + 1] !== '_' || text[index + 2] !== '{') return undefined;
	const letter = text[index + 3] ?? '';
	const sign = text[index + 4] ?? '';
	if (!isAsciiLetter(letter) || !['+', '−', '-'].includes(sign)) return undefined;
	let end = index + 5;
	while (isAsciiDigit(text[end] ?? '')) end += 1;
	if (end === index + 5 || text[end] !== '}') return undefined;
	end += 1;
	const following = String.fromCodePoint(text.codePointAt(end) ?? 0);
	return isUnicodeIdentifier(following) ? undefined : { word: text.slice(index, end), end };
}

function proseWordAt(text: string, index: number): { word: string; end: number } | undefined {
	const character = text[index] ?? '';
	if (
		!isAsciiLetter(character) ||
		(index > 0 && isUnicodeIdentifier(previousCharacter(text, index)))
	)
		return undefined;
	const subscripted = subscriptedProseWord(text, index);
	if (subscripted) return subscripted;

	let end = index + 1;
	while (isAsciiWord(text[end] ?? '')) end += 1;
	if (text[end] === '.' && isAsciiLetter(text[end + 1] ?? '')) {
		end += 2;
		while (isAsciiWord(text[end] ?? '')) end += 1;
	}
	const following = String.fromCodePoint(text.codePointAt(end) ?? 0);
	return isUnicodeIdentifier(following) ? undefined : { word: text.slice(index, end), end };
}

function maskProtectedSpans(text: string): string {
	let output = '';
	for (let index = 0; index < text.length; ) {
		const end = protectedSpanEnd(text, index);
		if (end !== undefined) {
			output += '#';
			index = end;
		} else {
			output += text[index];
			index += 1;
		}
	}
	return output;
}

function hasProgrammingContext(text: string): boolean {
	for (let index = 0; index < text.length; index += 1) {
		if (!isAsciiWord(text[index] ?? '')) continue;
		const start = index;
		while (isAsciiWord(text[index] ?? '')) index += 1;
		if (PROGRAMMING_WORDS.has(text.slice(start, index).toLowerCase())) return true;
		index -= 1;
	}
	return false;
}

function isAsciiWordTail(text: string, start: number): boolean {
	for (let cursor = start; cursor < text.length; cursor += 1) {
		if (!isAsciiWord(text[cursor] ?? '')) return false;
	}
	return true;
}

function hasSnakeCaseTail(word: string, index: number): boolean | undefined {
	if (word[index] !== '_') return undefined;
	const first = word[index + 1] ?? '';
	if (!isAsciiDigit(first) && !(isAsciiLetter(first) && first === first.toLowerCase()))
		return false;
	return isAsciiWordTail(word, index + 2);
}

function isCamelCaseTail(word: string, index: number): boolean {
	let capital = index;
	while (
		isAsciiDigit(word[capital] ?? '') ||
		(isAsciiLetter(word[capital] ?? '') && word[capital] === word[capital]?.toLowerCase())
	)
		capital += 1;
	const capitalCharacter = word[capital] ?? '';
	return (
		capital >= 2 &&
		isAsciiLetter(capitalCharacter) &&
		capitalCharacter === capitalCharacter.toUpperCase() &&
		isAsciiLetter(word[capital + 1] ?? '') &&
		word[capital + 1] === word[capital + 1]?.toLowerCase() &&
		isAsciiWordTail(word, capital + 2)
	);
}

function hasIdentifierStyle(word: string): boolean {
	if (word.length < 3 || !isAsciiLetter(word[0] ?? '') || !/^[a-z]/.test(word)) return false;
	let index = 1;
	while (isAsciiDigit(word[index] ?? '') || /^[a-z]$/.test(word[index] ?? '')) index += 1;
	const snakeCase = hasSnakeCaseTail(word, index);
	return snakeCase ?? isCamelCaseTail(word, index);
}

function skipSpaces(text: string, index: number): number {
	let current = index;
	while (current < text.length && /\s/u.test(text[current] ?? '')) current += 1;
	return current;
}

function keywordAt(text: string, index: number, word: string): number | undefined {
	const end = index + word.length;
	return text.slice(index, end).toLowerCase() === word && !isAsciiWord(text[end] ?? '')
		? end
		: undefined;
}

function callableReference(text: string): boolean {
	let index = skipSpaces(text, 0);
	if (index === 0) return false;
	const direct = keywordAt(text, index, 'function') ?? keywordAt(text, index, 'method');
	if (direct !== undefined) return true;

	const verb =
		keywordAt(text, index, 'is') !== undefined
			? (keywordAt(text, index, 'is') ?? index)
			: keywordAt(text, index, 'was');
	if (verb === undefined) return false;
	index = skipSpaces(text, verb);
	if (index === verb) return false;
	const article =
		keywordAt(text, index, 'an') ?? keywordAt(text, index, 'a') ?? keywordAt(text, index, 'the');
	if (article === undefined) return false;
	index = skipSpaces(text, article);
	if (index === article) return false;
	for (let words = 0; words <= 3; words += 1) {
		if (
			keywordAt(text, index, 'function') !== undefined ||
			keywordAt(text, index, 'method') !== undefined
		)
			return true;
		const start = index;
		while (isAsciiWord(text[index] ?? '')) index += 1;
		index = skipSpaces(text, index);
		if (index === start || index >= text.length || !/\s/u.test(text[index - 1] ?? '')) return false;
	}
	return false;
}

function formatProseTokens(
	text: string,
	format: (word: string, offset: number, prose: string) => string,
): string {
	let output = '';
	for (let index = 0; index < text.length; ) {
		const protectedEnd = protectedSpanEnd(text, index);
		if (protectedEnd !== undefined) {
			output += text.slice(index, protectedEnd);
			index = protectedEnd;
			continue;
		}
		const token = proseWordAt(text, index);
		if (token) {
			output += format(token.word, index, text);
			index = token.end;
		} else {
			output += text[index];
			index += 1;
		}
	}
	return output;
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
				Boolean(code) || hasProgrammingContext(block.text) || /\$\w+_\{\w+\}\$/.test(block.text);
			const cpp = CPP_CONTEXT.test(block.text);
			const terms = indexedTerms(block.text);
			if (!technical && !cpp && !terms.size) continue;
			block.text = formatProseTokens(block.text, (word, offset, prose) => {
				if (terms.has(word)) return `$${word}$`;
				if (
					(technical && hasIdentifierStyle(word)) ||
					(word.includes('.') && receivers.has(word.split('.')[0])) ||
					(cpp && (word === 'vptr' || word === 'vtable')) ||
					(callables.has(word) && callableReference(prose.slice(offset + word.length))) ||
					(types.has(word) && TYPE_EXAMPLE.test(prose.slice(0, offset)))
				)
					return `\`${word}\``;
				return word;
			});
		}
	}
}
