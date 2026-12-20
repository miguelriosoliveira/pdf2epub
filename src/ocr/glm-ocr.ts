import type { PageDocument, TextBlock } from '../types/domain.ts';
import {
	flagCodePunctuation,
	needsCodeLineRead,
	unmatchedSeparatorQuote,
} from './code-punctuation.ts';
import { fencedBody } from './markdown-fence.ts';
import { numericFlow } from './technical-examples.ts';

const SHIFT_OPERATOR = /(?:[\w)\]][ \t]+)(?:>{2,3}|<{2})=?[ \t]+(?=[\w(])/;
const BIG_O_ALLOWED = /[\p{L}\p{N}_\s+*^/().{}−-]/u;
const LETTER_OR_NUMBER = /[\p{L}\p{N}]/u;

function skipWhitespace(text: string, index: number): number {
	let current = index;
	while (current < text.length && /\s/u.test(text[current] ?? '')) current += 1;
	return current;
}

function isAmbiguousBigO(text: string, index: number): boolean {
	const current = bigOBodyStart(text, index);
	if (current === undefined) return false;
	let close = false;
	let end = current;
	while (end < text.length) {
		const character = String.fromCodePoint(text.codePointAt(end) ?? 0);
		if (!BIG_O_ALLOWED.test(character)) break;
		if (character === ')') close = true;
		end += character.length;
	}
	return close;
}

function bigOBodyStart(text: string, index: number): number | undefined {
	const opening = skipWhitespace(text, index);
	if (text[opening] !== '(') return undefined;
	let current = skipWhitespace(text, opening + 1);
	const first = String.fromCodePoint(text.codePointAt(current) ?? 0);
	if (first === '1') return current + 1;
	if (/\p{L}/u.test(first)) {
		current += first.length;
		return text[current] === '!' ? current + 1 : current;
	}
	if (first !== '2') return undefined;
	current = skipWhitespace(text, current + 1);
	if (text[current] === '^') current = skipWhitespace(text, current + 1);
	const exponent = String.fromCodePoint(text.codePointAt(current) ?? 0);
	return /\p{L}/u.test(exponent) ? current + exponent.length : undefined;
}

function notationCandidate(text: string): string {
	// A slashed zero in a matrix index can be read as a mathematical symbol.
	// Preserve real symbols unless GLM confirms the entire corrected passage.
	return text
		.replace(/\b0/gu, (zero, offset: number, source: string) =>
			isAmbiguousBigO(source, offset + 1) ? 'O' : zero,
		)
		.replace(/\b([a-zA-Z]\w*)[ \t]*(\$?)\[(?:θ|\\emptyset)\](\[\w+(?:[-+]\d+)?\])\2/g, '$1[0]$3');
}

export function selectGlmCrops(
	documents: readonly PageDocument[],
	focusedLines: ReadonlyMap<string, ReadonlySet<number>>,
) {
	return documents.flatMap(document =>
		document.blocks.flatMap(block => {
			const { width, height } = block.bbox;
			if (width <= 0 || height <= 0) return [];
			const focused = focusedLines.get(block.id);
			const suspiciousCode =
				block.kind === 'code' &&
				(block.text
					.split('\n')
					.some(
						(line, index) =>
							!focused?.has(index) && (SHIFT_OPERATOR.test(line) || needsCodeLineRead(line)),
					) ||
					/[�“”‘’]/.test(block.text) ||
					(width >= 0.55 && /^[A-Z][^{}\r\n]{3,60}:\s+/.test(block.text)) ||
					(width >= 0.75 && height >= 0.5));
			const ambiguousNotation =
				(block.kind === 'paragraph' || block.kind === 'heading') &&
				notationCandidate(block.text) !== block.text;
			return suspiciousCode || ambiguousNotation
				? [{ page: document.frontmatter.page, block }]
				: [];
		}),
	);
}

function cropText(text: string, kind: TextBlock['kind']): string {
	const content = text.trimEnd();
	if (kind !== 'code') return content.trim();
	return (fencedBody(content, true) ?? content).replace(/^(?:[ \t]*\r?\n)+/, '');
}

function plainComparison(text: string): string {
	return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, '');
}

function codeComparison(text: string): string {
	let normalized = '';
	for (let index = 0; index < text.length; ) {
		const quoteEnd = quotedCodeEnd(text, index);
		if (quoteEnd !== undefined) {
			normalized += text.slice(index, quoteEnd);
			index = quoteEnd;
			continue;
		}
		const commentEnd = commentEndAt(text, index);
		if (commentEnd !== undefined) {
			normalized += normalizeCommentApostrophes(text.slice(index, commentEnd));
			index = commentEnd;
			continue;
		}
		normalized += text[index];
		index += 1;
	}
	return normalized
		.split(/\r?\n/)
		.map(line => line.trimEnd())
		.join('\n')
		.trimEnd();
}

function quotedCodeEnd(text: string, index: number): number | undefined {
	const delimiter = text[index];
	if (delimiter !== '"' && delimiter !== "'" && delimiter !== '`') return undefined;
	let end = index + 1;
	while (end < text.length) {
		if (text[end] === '\\') {
			end += Math.min(2, text.length - end);
			continue;
		}
		if (text[end] === delimiter) return end + 1;
		end += 1;
	}
	return undefined;
}

function commentEndAt(text: string, index: number): number | undefined {
	if (text.startsWith('//', index)) {
		let end = index + 2;
		while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end += 1;
		return end;
	}
	if (!text.startsWith('/*', index)) return undefined;
	const close = text.indexOf('*/', index + 2);
	return close === -1 ? undefined : close + 2;
}

function normalizeCommentApostrophes(comment: string): string {
	let normalized = '';
	const characters = [...comment];
	for (let index = 0; index < characters.length; index += 1) {
		const character = characters[index] ?? '';
		const previous = characters[index - 1] ?? '';
		const next = characters[index + 1] ?? '';
		normalized +=
			(character === '‘' || character === '’') &&
			LETTER_OR_NUMBER.test(previous) &&
			/\p{L}/u.test(next)
				? "'"
				: character;
	}
	return normalized;
}

function comparison(text: string, kind: TextBlock['kind']): string {
	return kind === 'code' ? (numericFlow(text) ?? codeComparison(text)) : plainComparison(text);
}

function alignCommentStars(text: string, alternative: string): string {
	const lines = alternative.split('\n');
	// Accept the extra column under the opening star only for matching comments.
	return text
		.split('\n')
		.map((line, index, original) => {
			const opening = original[index - 1] ?? '';
			const indent = /^( *)\/\*/.exec(opening)?.[1];
			const candidate = lines[index];
			if (
				indent === undefined ||
				opening.includes('*/') ||
				!line.startsWith(`${indent}*`) ||
				!line.endsWith('*/') ||
				!candidate ||
				lines[index - 1] !== opening
			)
				return line;
			const aligned = ` ${line}`;
			return codeComparison(`${opening}\n${aligned}`) === codeComparison(`${opening}\n${candidate}`)
				? aligned
				: line;
		})
		.join('\n');
}

export function applyGlmReading(block: TextBlock, reading: string | null): void {
	const alternative = reading ? cropText(reading, block.kind) : '';
	if (block.kind === 'code' && alternative) block.text = alignCommentStars(block.text, alternative);
	const original = comparison(block.text, block.kind);
	if (alternative && comparison(alternative, block.kind) === original) {
		if (block.kind === 'code' && block.text.split('\n').some(unmatchedSeparatorQuote)) {
			flagCodePunctuation(block);
		}
		return;
	}

	if (alternative && block.kind !== 'code') {
		const corrected = notationCandidate(block.text);
		if (comparison(alternative, block.kind) === comparison(corrected, block.kind)) {
			block.text = corrected;
			return;
		}
	}

	block.confidence = {
		...block.confidence,
		composite: 0.5,
		flagged: true,
		reasons: [alternative ? 'glm-ocr:disagreement' : 'glm-ocr:unreadable-crop'],
	};
	if (alternative) block.glmOcrSuggestion = alternative;
}
