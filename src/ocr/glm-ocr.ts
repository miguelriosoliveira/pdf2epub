import type { PageDocument, TextBlock } from '../types/domain.ts';
import {
	flagCodePunctuation,
	needsCodeLineRead,
	unmatchedSeparatorQuote,
} from './code-punctuation.ts';
import { numericFlow } from './technical-examples.ts';

const AMBIGUOUS_BIG_O =
	/\b0(?=\s*\(\s*(?:1|\p{L}!?|2\s*\^?\s*\p{L})[\p{L}\p{N}_\s+*^/().{}−-]*\))/gu;
const SHIFT_OPERATOR = /(?:[\w)\]][ \t]+)(?:>{2,3}|<{2})=?[ \t]+(?=[\w(])/;

function notationCandidate(text: string): string {
	// A slashed zero in a matrix index can be read as a mathematical symbol.
	// Preserve real symbols unless GLM confirms the entire corrected passage.
	return text
		.replace(AMBIGUOUS_BIG_O, 'O')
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
	const fenced = content.match(/^\s*(`{3,})[^\r\n]*\r?\n([\s\S]*)\r?\n\1$/);
	return (fenced?.[2] ?? content).replace(/^(?:[ \t]*\r?\n)+/, '');
}

function plainComparison(text: string): string {
	return text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, '');
}

function codeComparison(text: string): string {
	const quotedOrComment =
		/"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g;
	return text
		.replace(quotedOrComment, token =>
			token.startsWith('/') ? token.replace(/(?<=[\p{L}\p{N}])[‘’](?=\p{L})/gu, "'") : token,
		)
		.split(/\r?\n/)
		.map(line => line.trimEnd())
		.join('\n')
		.trimEnd();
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
