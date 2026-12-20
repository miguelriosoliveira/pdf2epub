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
	let current = skipWhitespace(text, index);
	if (text[current] !== '(') return false;
	current = skipWhitespace(text, current + 1);
	const first = String.fromCodePoint(text.codePointAt(current) ?? 0);
	if (first === '1') current += 1;
	else if (/\p{L}/u.test(first)) {
		current += first.length;
		if (text[current] === '!') current += 1;
	} else if (first === '2') {
		current = skipWhitespace(text, current + 1);
		if (text[current] === '^') current = skipWhitespace(text, current + 1);
		const exponent = String.fromCodePoint(text.codePointAt(current) ?? 0);
		if (!/\p{L}/u.test(exponent)) return false;
		current += exponent.length;
	} else return false;

	let close = false;
	while (current < text.length) {
		const character = String.fromCodePoint(text.codePointAt(current) ?? 0);
		if (!BIG_O_ALLOWED.test(character)) break;
		if (character === ')') close = true;
		current += character.length;
	}
	return close;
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
		const character = text[index];
		const delimiter =
			character === '"' || character === "'" || character === '`' ? character : undefined;
		if (delimiter) {
			let end = index + 1;
			while (end < text.length) {
				if (text[end] === '\\') {
					end += Math.min(2, text.length - end);
					continue;
				}
				if (text[end] === delimiter) {
					end += 1;
					normalized += text.slice(index, end);
					index = end;
					break;
				}
				end += 1;
			}
			if (index === end) continue;
		}
		if (text.startsWith('//', index)) {
			let end = index + 2;
			while (end < text.length && text[end] !== '\r' && text[end] !== '\n') end += 1;
			normalized += normalizeCommentApostrophes(text.slice(index, end));
			index = end;
			continue;
		}
		if (text.startsWith('/*', index)) {
			const close = text.indexOf('*/', index + 2);
			if (close !== -1) {
				const end = close + 2;
				normalized += normalizeCommentApostrophes(text.slice(index, end));
				index = end;
				continue;
			}
		}
		normalized += character;
		index += 1;
	}
	return normalized
		.split(/\r?\n/)
		.map(line => line.trimEnd())
		.join('\n')
		.trimEnd();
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
