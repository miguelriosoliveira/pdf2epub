import type { PageDocument } from '../types/domain.ts';

/** Count unmatched braces without interpreting braces in strings or comments as code. */
export function countUnmatchedBraces(text: string): { opens: number; closes: number } {
	let depth = 0;
	let closes = 0;
	let quote = '';
	let escaped = false;
	let lineComment = false;
	let blockComment = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		const next = text[index + 1];
		if (lineComment) {
			if (char === '\n') lineComment = false;
			continue;
		}
		if (blockComment) {
			if (char === '*' && next === '/') {
				blockComment = false;
				index += 1;
			}
			continue;
		}
		if (quote) {
			if (escaped) escaped = false;
			else if (char === '\\') escaped = true;
			else if (char === quote) quote = '';
			continue;
		}
		if (char === '/' && next === '/') {
			lineComment = true;
			index += 1;
		} else if (char === '/' && next === '*') {
			blockComment = true;
			index += 1;
		} else if (char === '"' || char === "'" || char === '`') {
			quote = char;
		} else if (char === '{') {
			depth += 1;
		} else if (char === '}') {
			if (depth) depth -= 1;
			else closes += 1;
		}
	}
	return { opens: depth, closes };
}

export function unclosedBraceDepth(text: string): number {
	return countUnmatchedBraces(text).opens;
}

/** Preserve local indentation while offsetting a continuation into its preceding braces. */
export function indentCodeContinuation(text: string, initialDepth: number): string {
	let outerDepth = initialDepth;
	let localDepth = 0;
	return text
		.split('\n')
		.map(line => {
			const closing = line.trimStart().match(/^}+/)?.[0].length ?? 0;
			outerDepth = Math.max(0, outerDepth - Math.max(0, closing - localDepth));
			const result = `${'  '.repeat(outerDepth)}${line}`;
			localDepth = unclosedBraceDepth(`${'{'.repeat(localDepth)}${line}`);
			return result;
		})
		.join('\n');
}

export function adjacentCodePairs(documents: readonly PageDocument[]) {
	const documentsByPage = new Map(documents.map(document => [document.frontmatter.page, document]));
	return documents.flatMap(current => {
		const previous = documentsByPage.get(current.frontmatter.page - 1);
		const previousCode = previous?.blocks.at(-1);
		const currentCode = current.blocks[0];
		if (
			previous &&
			previousCode?.kind === 'code' &&
			currentCode?.kind === 'code' &&
			previousCode.bbox.y + previousCode.bbox.height >= 0.85 &&
			currentCode.bbox.y <= 0.16
		) {
			return [{ previous, current, previousCode, currentCode }];
		}
		return [];
	});
}

export function codeContinuationPairs(documents: readonly PageDocument[]) {
	return adjacentCodePairs(documents).filter(
		({ previousCode, current }) =>
			unclosedBraceDepth(previousCode.text) > 0 ||
			// A listing can break between a function's introductory comment
			// and its declaration, even when the preceding braces balance.
			(/\*\/\s*$/.test(previousCode.text) &&
				current.frontmatter.leadingCodeLine === previousCode.text.split('\n').length + 1),
	);
}

export function linkCodeContinuations(documents: readonly PageDocument[]): void {
	for (const { previous, current } of codeContinuationPairs(documents)) {
		previous.frontmatter.codeContinuesToNext = true;
		current.frontmatter.codeContinuesFromPrev = true;
	}
}
