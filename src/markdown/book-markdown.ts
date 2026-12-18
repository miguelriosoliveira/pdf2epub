import MarkdownIt from 'markdown-it';
import { escapeXml, sanitizeHtmlTable } from './html-table.ts';
import { renderEscapedPowers, renderPowers, renderSimpleMath } from './math.ts';

export const FIGURE_ASSET_NAME = /^(?:book-cover\.png|page-\d{4,}-figure-\d+\.(?:png|jpg))$/;

export function renderMathBlock(source: string): string | undefined {
	const pattern = /\$([^$\r\n]+)\$/g;
	if (source.replace(pattern, '').trim()) return undefined;
	const results: string[] = [];
	for (const [, expression] of source.matchAll(pattern)) {
		const content = expression ? renderSimpleMath(expression, 'display') : undefined;
		if (content === undefined) return undefined;
		results.push(`<p class="formula">${content}</p>`);
	}
	return results.length ? results.join('\n') : undefined;
}

export function createBookMarkdown(figureUrl?: (name: string) => string) {
	const markdown = new MarkdownIt({ html: true, xhtmlOut: true });
	const defaultImage = markdown.renderer.rules.image;
	const defaultFence = markdown.renderer.rules.fence;
	markdown.inline.ruler.before('escape', 'book_math', (state, silent) => {
		const start = state.pos;
		if (state.src[start] !== '$' || state.src[start - 1] === '$') return false;
		const expression = /^\$([^$\r\n]+)\$(?!\$)/.exec(state.src.slice(start, state.posMax));
		if (!expression?.[1]) return false;
		const html = renderSimpleMath(expression[1], 'inline');
		if (!html) return false;
		if (!silent) state.push('book_math', '', 0).content = html;
		state.pos += expression[0].length;
		return true;
	});
	markdown.renderer.rules.book_math = (tokens, index) => tokens[index]?.content ?? '';

	// The parser recognizes OCR comments and tables as HTML tokens. Only the
	// same table subset used by the EPUB builder may pass through unescaped.
	markdown.renderer.rules.html_block = (tokens, index) => {
		const content = tokens[index]?.content.trim() ?? '';
		if (content.startsWith('<!--')) return '';
		// Markdown includes the closing review marker in the preceding HTML block.
		const table = content.replace(/\r?\n<!--\s*\/@flagged\s*-->$/, '');
		return sanitizeHtmlTable(table, renderEscapedPowers) ?? escapeXml(table);
	};
	markdown.renderer.rules.html_inline = (tokens, index) => {
		const content = tokens[index]?.content ?? '';
		return content.startsWith('<!--') ? '' : escapeXml(content);
	};
	markdown.renderer.rules.image = (tokens, index, options, env, renderer) => {
		const token = tokens[index];
		const path = token?.attrGet('src');
		const filename =
			typeof path === 'string' && path.startsWith('figures/')
				? path.slice('figures/'.length)
				: undefined;
		if (!token || !figureUrl || !filename || !FIGURE_ASSET_NAME.test(filename)) {
			return escapeXml(token?.content ?? '');
		}
		token.attrSet('src', figureUrl(filename));
		return defaultImage?.(tokens, index, options, env, renderer) ?? '';
	};
	markdown.renderer.rules.text = (tokens, index) => renderPowers(tokens[index]?.content ?? '');
	markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
		const token = tokens[index];
		const math = token && !token.info.trim() ? renderMathBlock(token.content) : undefined;
		return math ?? defaultFence?.(tokens, index, options, env, renderer) ?? '';
	};
	return markdown;
}
