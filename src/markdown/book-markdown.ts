import MarkdownIt from 'markdown-it';
import { escapeXml, sanitizeHtmlTable } from './html-table.ts';

export const FIGURE_ASSET_NAME = /^(?:book-cover\.png|page-\d{4,}-figure-\d+\.(?:png|jpg))$/;
const POWER =
	/([\p{L}\p{N})])\^(?:\{([\p{L}\p{N}+−\- ]+)\}|([+−-]?(?:\p{N}+|\p{L}))(?![\p{L}\p{N}]))/gu;
const INDEX = /([\p{L}\p{N})])_(?:\{([\p{L}\p{N}+−\- ]+)\}|([\p{L}\p{N}]))/gu;
const SIMPLE_TEX = /\\(?:log|ln|sin|cos|min|max)(?![a-zA-Z])/g;

function renderPowers(text: string): string {
	return escapeXml(text).replace(
		POWER,
		(_, base: string, braced: string | undefined, bare: string) =>
			`${base}<sup>${braced ?? bare}</sup>`,
	);
}

function renderSimpleMath(expression: string): string | undefined {
	const simple = expression.replace(SIMPLE_TEX, command => command.slice(1));
	if (simple.includes('\\')) return undefined;
	const rendered = simple.replace(
		INDEX,
		(_, base: string, braced: string | undefined, bare: string) =>
			`${base}<sub>${braced ?? bare}</sub>`,
	);
	if (!rendered.includes('<sup>') && !rendered.includes('<sub>')) return undefined;
	return rendered.replaceAll('-&gt;', '→');
}

export function renderMathBlock(source: string): string | undefined {
	const results: string[] = [];
	for (const line of source.trim().split(/\r?\n/)) {
		if (!line.trim()) continue;
		const expression = /^\$([^$]+)\$$/.exec(line.trim())?.[1];
		const content = expression ? renderSimpleMath(renderPowers(expression)) : undefined;
		if (content === undefined) return undefined;
		results.push(`<p class="formula">${content}</p>`);
	}
	return results.length ? results.join('\n') : undefined;
}

export function createBookMarkdown(figureUrl?: (name: string) => string) {
	const markdown = new MarkdownIt({ html: true, xhtmlOut: true });
	const defaultImage = markdown.renderer.rules.image;
	const defaultFence = markdown.renderer.rules.fence;

	// The parser recognizes OCR comments and tables as HTML tokens. Only the
	// same table subset used by the EPUB builder may pass through unescaped.
	markdown.renderer.rules.html_block = (tokens, index) => {
		const content = tokens[index]?.content.trim() ?? '';
		if (content.startsWith('<!--')) return '';
		// Markdown includes the closing review marker in the preceding HTML block.
		const table = content.replace(/\r?\n<!--\s*\/@flagged\s*-->$/, '');
		return sanitizeHtmlTable(table) ?? escapeXml(table);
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
	markdown.renderer.rules.text = (tokens, index) =>
		renderPowers(tokens[index]?.content ?? '').replace(
			/(?<!\$)\$([^$\r\n]+)\$(?!\$)/g,
			(literal, expression: string) => renderSimpleMath(expression) ?? literal,
		);
	markdown.renderer.rules.fence = (tokens, index, options, env, renderer) => {
		const token = tokens[index];
		const math = token && !token.info.trim() ? renderMathBlock(token.content) : undefined;
		return math ?? defaultFence?.(tokens, index, options, env, renderer) ?? '';
	};
	return markdown;
}
