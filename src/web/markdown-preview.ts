import { createBookMarkdown } from '../markdown/book-markdown.ts';
import { pageMarkdownBody } from '../markdown/page-serializer.ts';

const markdown = createBookMarkdown(filename => `/api/figures/${filename}`);

markdown.renderer.rules.link_open = (tokens, index, options, _env, renderer) => {
	const token = tokens[index];
	token?.attrSet('target', '_blank');
	token?.attrSet('rel', 'noopener noreferrer');
	return renderer.renderToken(tokens, index, options);
};

export function renderMarkdownPreview(source: string): string {
	return markdown.render(pageMarkdownBody(source));
}
