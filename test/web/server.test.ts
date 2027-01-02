import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createContext, runInContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import {
	readBookManifest,
	readPageFile,
	writeBookManifest,
	writePageFile,
} from '../../src/markdown/page-serializer.ts';
import { LocalTesseractAlternative } from '../../src/ocr/alternative-ocr.ts';
import type { PageDocument } from '../../src/types/domain.ts';
import { startReviewServer } from '../../src/web/server.ts';
import { createTempDir } from '../support/temporary-directory.ts';

const voidMarkupElements = new Set([
	'area',
	'base',
	'br',
	'col',
	'embed',
	'hr',
	'img',
	'input',
	'link',
	'meta',
	'param',
	'source',
	'track',
	'wbr',
]);
const targetControlIds = new Set([
	'prev-btn',
	'save-btn',
	'mark-reviewed-btn',
	'page-select',
	'next-btn',
	'next-flagged-btn',
	'md-editor',
	'edit-view-btn',
	'preview-view-btn',
	'flagged-container',
]);

const matchMarkupTags = (markup: string) =>
	markup.matchAll(/<!--[\s\S]*?-->|<\/?([a-z][\w:-]*)\b(?:[^>"']|"[^"]*"|'[^']*')*>/giu);

const readMarkupAttributes = (tag: string): Map<string, string | true> => {
	const tagNameLength = /^<[a-z][\w:-]*/iu.exec(tag)?.[0].length ?? 0;
	const attributes = new Map<string, string | true>();
	const attributePattern =
		/(?:^|\s)([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu;
	for (const match of tag.slice(tagNameLength).matchAll(attributePattern)) {
		const name = match[1]?.toLowerCase();
		if (name) attributes.set(name, match[2] ?? match[3] ?? match[4] ?? true);
	}
	return attributes;
};

const isHiddenByMarkup = (attributes: Map<string, string | true>): boolean => {
	const ariaHidden = attributes.get('aria-hidden');
	if (
		attributes.has('hidden') ||
		attributes.has('inert') ||
		(typeof ariaHidden === 'string' && ariaHidden.trim().toLowerCase() === 'true')
	) {
		return true;
	}
	const style = attributes.get('style');
	if (typeof style !== 'string') return false;
	return style.split(';').some(declaration => {
		const separator = declaration.indexOf(':');
		if (separator < 0) return false;
		const property = declaration.slice(0, separator).trim().toLowerCase();
		const value = declaration
			.slice(separator + 1)
			.replace(/\s*!important\s*$/iu, '')
			.trim()
			.toLowerCase();
		return (
			(property === 'display' && value === 'none') ||
			(property === 'visibility' && ['hidden', 'collapse'].includes(value)) ||
			(property === 'content-visibility' && value === 'hidden')
		);
	});
};

type RuntimeElementVisibilityState = {
	attributes: ReadonlyMap<string, string>;
	hidden: boolean;
	inert?: boolean;
};

const hasHiddenRuntimeAncestor = (ancestors: readonly RuntimeElementVisibilityState[]): boolean =>
	ancestors.some(ancestor => {
		const attributes = new Map<string, string | true>();
		for (const [name, value] of ancestor.attributes) attributes.set(name, value);
		if (ancestor.hidden) attributes.set('hidden', true);
		if (ancestor.inert) attributes.set('inert', true);
		return isHiddenByMarkup(attributes);
	});

const hasHiddenTargetControl = (markup: string): boolean => {
	const ancestors: Array<{ tagName: string; hidden: boolean }> = [];
	for (const match of matchMarkupTags(markup)) {
		const tag = match[0];
		if (tag.startsWith('<!--')) continue;
		const tagName = match[1]?.toLowerCase();
		if (!tagName) continue;
		if (tag.startsWith('</')) {
			for (let index = ancestors.length - 1; index >= 0; index--) {
				if (ancestors[index]?.tagName === tagName) {
					ancestors.splice(index);
					break;
				}
			}
			continue;
		}
		const attributes = readMarkupAttributes(tag);
		const id = attributes.get('id');
		const hidden = isHiddenByMarkup(attributes);
		if (
			typeof id === 'string' &&
			targetControlIds.has(id) &&
			(hidden || ancestors.some(ancestor => ancestor.hidden))
		) {
			return true;
		}
		if (!voidMarkupElements.has(tagName) && !/\/\s*>$/u.test(tag)) {
			ancestors.push({ tagName, hidden });
		}
	}
	return false;
};

const markupTextWithoutHiddenContent = (markup: string): string => {
	const ancestors: Array<{ tagName: string; hidden: boolean }> = [];
	const textParts: string[] = [];
	let cursor = 0;
	for (const match of matchMarkupTags(markup)) {
		const tag = match[0];
		const tagIndex = match.index;
		if (tagIndex === undefined) continue;
		if (!ancestors.some(ancestor => ancestor.hidden)) {
			textParts.push(markup.slice(cursor, tagIndex));
		}
		cursor = tagIndex + tag.length;
		if (tag.startsWith('<!--')) continue;
		const tagName = match[1]?.toLowerCase();
		if (!tagName) continue;
		if (tag.startsWith('</')) {
			for (let index = ancestors.length - 1; index >= 0; index--) {
				if (ancestors[index]?.tagName === tagName) {
					ancestors.splice(index);
					break;
				}
			}
			continue;
		}
		const hidden = isHiddenByMarkup(readMarkupAttributes(tag));
		if (!voidMarkupElements.has(tagName) && !/\/\s*>$/u.test(tag)) {
			ancestors.push({ tagName, hidden });
		}
	}
	if (!ancestors.some(ancestor => ancestor.hidden)) textParts.push(markup.slice(cursor));
	return textParts.join(' ').replace(/\s+/gu, ' ').trim();
};

const buttonMarkupForId = (markup: string, id: string): string => {
	for (const match of matchMarkupTags(markup)) {
		const tag = match[0];
		if (tag.startsWith('<!--') || tag.startsWith('</') || match[1]?.toLowerCase() !== 'button') {
			continue;
		}
		if (readMarkupAttributes(tag).get('id') !== id || match.index === undefined) continue;
		const contentStart = match.index + tag.length;
		const closingTag = '</button>';
		const closingIndex = markup.indexOf(closingTag, contentStart);
		return closingIndex < 0 ? '' : markup.slice(match.index, closingIndex + closingTag.length);
	}
	return '';
};

const hasAccessibleNativeButtonName = (markup: string, id: string, name: string): boolean => {
	const buttonMarkup = buttonMarkupForId(markup, id);
	const openingTag = buttonMarkup.match(/^<button\b[^>]*>/iu)?.[0] ?? '';
	if (!openingTag) return false;
	const attributes = readMarkupAttributes(openingTag);
	if (attributes.has('role') || attributes.has('aria-label') || attributes.has('aria-labelledby')) {
		return false;
	}
	const contentMarkup = buttonMarkup.slice(openingTag.length).replace(/<\/button>$/iu, '');
	return markupTextWithoutHiddenContent(contentMarkup) === name;
};

// This static guard reads emitted HTML and inline hiding styles; it does not compute stylesheet visibility or keyboard behavior.
describe('review control accessibility markup guard', () => {
	it.each([
		[
			'unquoted aria-hidden',
			'<section aria-hidden=true><button id="save-btn">Save</button></section>',
		],
		[
			'quoted delimiter before aria-hidden',
			'<main data-note="a > b" aria-hidden="true"><button id="save-btn">Save</button></main>',
		],
		['hidden ancestor', '<section hidden><button id="save-btn">Save</button></section>'],
		['inert ancestor', '<section inert><button id="save-btn">Save</button></section>'],
		['dynamic action container', '<section inert><div id="flagged-container"></div></section>'],
		[
			'inline display none',
			'<section style="display: none"><button id="save-btn">Save</button></section>',
		],
		['inline visibility hidden', '<button id="save-btn" style="visibility:hidden">Save</button>'],
	])('detects controls hidden by %s', (_reason, markup) => {
		expect(hasHiddenTargetControl(markup)).toBe(true);
	});

	it('does not treat explicit accessible states or unrelated hidden content as a blocked control', () => {
		expect(
			hasHiddenTargetControl(
				'<section aria-hidden="false"><button id="save-btn">Save</button></section><div hidden>note</div>',
			),
		).toBe(false);
	});

	it.each([
		['hidden property', { hidden: true, attributes: new Map<string, string>() }],
		['hidden attribute', { hidden: false, attributes: new Map([['hidden', '']]) }],
		['aria-hidden attribute', { hidden: false, attributes: new Map([['aria-hidden', 'true']]) }],
		['inert attribute', { hidden: false, attributes: new Map([['inert', '']]) }],
		['inert property', { hidden: false, attributes: new Map<string, string>(), inert: true }],
	])('detects dynamic ancestors hidden by %s', (_reason, ancestor) => {
		expect(hasHiddenRuntimeAncestor([ancestor])).toBe(true);
	});

	it('excludes aria-hidden descendant text when deriving a visible button name', () => {
		expect(markupTextWithoutHiddenContent('<span aria-hidden="true">Prev Page</span>')).toBe('');
	});

	it('rejects a native button whose role overrides its button semantics', () => {
		expect(
			hasAccessibleNativeButtonName(
				'<button id="save-btn" role="presentation">Save Markdown</button>',
				'save-btn',
				'Save Markdown',
			),
		).toBe(false);
	});
});

describe('review page preview layout', () => {
	it('shows local alternative OCR for a flagged region without changing the page', async () => {
		const bookDir = createTempDir();
		const now = new Date().toISOString();
		writePageFile(bookDir, {
			frontmatter: {
				page: 51,
				status: 'needs-review',
				confidence: 0.81,
				flaggedBlocks: 2,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p51-b0',
					kind: 'code',
					text: 'shifted >>= 1;',
					bbox: { x: 0.1, y: 0.12, width: 0.7, height: 0.03 },
					confidence: {
						composite: 0.81,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: true,
						reasons: ['glm-ocr:disagreement'],
					},
					glmOcrSuggestion: 'shifted >>>= 1;',
				},
				{
					id: 'p51-b1',
					kind: 'paragraph',
					text: 'The runtime is O(N?).',
					bbox: { x: 0.1, y: 0.2, width: 0.7, height: 0.03 },
					confidence: {
						composite: 0.81,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: true,
						reasons: ['math:verify'],
					},
				},
				{
					id: 'p51-b2',
					kind: 'paragraph',
					text: 'A separate unflagged paragraph.',
					bbox: { x: 0.1, y: 0.4, width: 0.7, height: 0.03 },
					confidence: {
						composite: 1,
						ocr: 1,
						dictionary: 1,
						garble: 1,
						flagged: false,
						reasons: [],
					},
				},
			],
		});
		writeBookManifest(bookDir, {
			title: 'Test Book',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 51,
			scannedPages: [51],
			threshold: 0.82,
			ocrEngine: 'mineru',
			createdAt: now,
			updatedAt: now,
			stats: { cleanPages: 0, flaggedPages: 1, reviewedPages: 0, totalFlaggedBlocks: 2 },
		});
		const cachedImage = join(bookDir, '.cache', 'pages', 'page-0051.png');
		mkdirSync(dirname(cachedImage), { recursive: true });
		const image = Buffer.alloc(24);
		Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(image);
		image.write('IHDR', 12, 'ascii');
		image.writeUInt32BE(1000, 16);
		image.writeUInt32BE(2000, 20);
		writeFileSync(cachedImage, image);
		const requests: Array<{
			imagePath: string;
			rectangle: { left: number; top: number; width: number; height: number };
		}> = [];
		const workerStarts: string[] = [];
		let closed = false;
		let failNext = false;
		const alternativeOcr = new LocalTesseractAlternative(
			join(bookDir, '.cache', 'tesseract-test'),
			async language => {
				workerStarts.push(language);
				return {
					recognize: async (imagePath, options) => {
						requests.push({ imagePath, rectangle: options.rectangle });
						if (failNext) {
							failNext = false;
							throw new Error('Simulated local OCR failure');
						}
						return { data: { text: 'The runtime is O(N²).' } };
					},
					terminate: async () => {
						closed = true;
					},
				};
			},
		);
		const pagePath = join(bookDir, 'pages', 'page-0051.md');
		const original = readFileSync(pagePath, 'utf8');
		const reviewServer = await startReviewServer({
			bookDir,
			port: 0,
			alternativeOcr,
		});
		try {
			const html = await (await fetch(reviewServer.url)).text();
			const controlsMarkup = html.split('<script>', 1)[0] ?? '';
			const expectButtonWithName = (id: string, name: string) => {
				expect(hasAccessibleNativeButtonName(controlsMarkup, id, name)).toBe(true);
			};
			const paneTags = [
				...controlsMarkup.matchAll(/<section\b(?=[^>]*\bclass="[^"]*\bpane\b[^"]*")[^>]*>/giu),
			].map(match => match[0]);
			const toolbarTags = [
				...controlsMarkup.matchAll(/<div\b(?=[^>]*\bclass="[^"]*\btoolbar\b[^"]*")[^>]*>/giu),
			].map(match => match[0]);
			const relevantTags = [
				controlsMarkup.match(/<body\b[^>]*>/iu)?.[0],
				controlsMarkup.match(/<header\b[^>]*>/iu)?.[0],
				controlsMarkup.match(/<main\b[^>]*>/iu)?.[0],
				...paneTags,
				...toolbarTags,
				controlsMarkup.match(/<button\b(?=[^>]*\sid="save-btn")[^>]*>/iu)?.[0],
				controlsMarkup.match(/<select\b(?=[^>]*\sid="page-select")[^>]*>/iu)?.[0],
				controlsMarkup.match(/<textarea\b(?=[^>]*\sid="md-editor")[^>]*>/iu)?.[0],
				controlsMarkup.match(/<button\b(?=[^>]*\sid="edit-view-btn")[^>]*>/iu)?.[0],
				controlsMarkup.match(/<button\b(?=[^>]*\sid="preview-view-btn")[^>]*>/iu)?.[0],
			].filter((tag): tag is string => tag !== undefined);
			// A hidden ancestor removes the control from the accessibility tree.
			expect(hasHiddenTargetControl(controlsMarkup)).toBe(false);
			const saveButtonTag = relevantTags.find(tag => /\sid="save-btn"/iu.test(tag)) ?? '';
			const pageSelectTag = relevantTags.find(tag => /\sid="page-select"/iu.test(tag)) ?? '';
			const editorTag = relevantTags.find(tag => /\sid="md-editor"/iu.test(tag)) ?? '';
			const viewGroupTag =
				relevantTags.find(tag => /\sclass="[^"]*\bview-switch\b[^"]*"/iu.test(tag)) ?? '';
			const viewGroupMarkup =
				controlsMarkup.match(
					/<div\b(?=[^>]*\sclass="[^"]*\bview-switch\b[^"]*")[^>]*>[\s\S]*?<\/div>/iu,
				)?.[0] ?? '';
			const viewButtonTags = relevantTags.filter(tag =>
				/\sid="(?:edit|preview)-view-btn"/iu.test(tag),
			);
			expect(saveButtonTag).toContain('id="save-btn"');
			expect(viewButtonTags).toHaveLength(2);
			const saveButtonMarkup =
				controlsMarkup.match(/<button\b(?=[^>]*\sid="save-btn")[^>]*>[\s\S]*?<\/button>/iu)?.[0] ??
				'';
			expect(saveButtonMarkup).toMatch(/>\s*Save Markdown\s*<\/button>/iu);
			expect(saveButtonTag).not.toMatch(/\baria-(?:label|labelledby)\s*=/iu);
			expect(pageSelectTag).not.toMatch(/\srole\s*=/iu);
			expect(pageSelectTag).not.toMatch(/\baria-labelledby\s*=/iu);
			expect(pageSelectTag.match(/\baria-label\s*=/giu) ?? []).toHaveLength(1);
			expect(pageSelectTag).toContain('aria-label="Select page"');
			expect(editorTag).not.toMatch(/\srole\s*=/iu);
			expect(editorTag).not.toMatch(/\baria-labelledby\s*=/iu);
			expect(editorTag.match(/\baria-label\s*=/giu) ?? []).toHaveLength(1);
			expect(editorTag).toContain('aria-label="Page Markdown editor"');
			expect(viewGroupTag).toContain('role="group"');
			expect(viewGroupTag).not.toMatch(/\baria-labelledby\s*=/iu);
			expect(viewGroupTag.match(/\baria-label\s*=/giu) ?? []).toHaveLength(1);
			expect(viewGroupTag).toContain('aria-label="Markdown view"');
			expect(viewGroupMarkup).toMatch(
				/<button\b(?=[^>]*\sid="edit-view-btn")(?=[^>]*\saria-pressed="true")[^>]*>\s*Edit\s*<\/button>/iu,
			);
			expect(viewGroupMarkup).toMatch(
				/<button\b(?=[^>]*\sid="preview-view-btn")(?=[^>]*\saria-pressed="false")[^>]*>\s*Preview\s*<\/button>/iu,
			);
			for (const viewButtonTag of viewButtonTags) {
				expect(viewButtonTag).not.toMatch(/\baria-(?:label|labelledby)\s*=/iu);
			}
			expectButtonWithName('save-btn', 'Save Markdown');
			expectButtonWithName('prev-btn', 'Prev Page');
			expectButtonWithName('next-btn', 'Next Page');
			expectButtonWithName('next-flagged-btn', 'Next Flagged');
			expectButtonWithName('mark-reviewed-btn', 'Mark Reviewed');
			expectButtonWithName('edit-view-btn', 'Edit');
			expectButtonWithName('preview-view-btn', 'Preview');
			expect(controlsMarkup).toMatch(/<button\b[^>]*>\s*Save Markdown\s*<\/button>/);
			expect(controlsMarkup).toMatch(/<select\b[^>]*aria-label="Select page"[^>]*><\/select>/);
			expect(controlsMarkup).toMatch(
				/<textarea\b[^>]*aria-label="Page Markdown editor"[^>]*><\/textarea>/,
			);
			expect(html).toContain('Compare OCR');
			const savedSuggestion = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p51-b0' }),
			});
			expect(savedSuggestion.ok).toBe(true);
			expect(await savedSuggestion.json()).toEqual({
				blockId: 'p51-b0',
				engine: 'glm-ocr',
				text: 'shifted >>>= 1;',
			});
			expect(requests).toHaveLength(0);
			expect(workerStarts).toHaveLength(0);
			const response = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p51-b1' }),
			});
			expect(response.ok).toBe(true);
			expect(await response.json()).toMatchObject({
				blockId: 'p51-b1',
				engine: 'tesseract',
				text: 'The runtime is O(N²).',
			});
			expect(requests).toEqual([
				{ imagePath: cachedImage, rectangle: { left: 90, top: 376, width: 720, height: 109 } },
			]);
			expect(workerStarts).toEqual(['eng']);
			expect(readFileSync(pagePath, 'utf8')).toBe(original);
			expect(readPageFile(bookDir, 51).frontmatter.status).toBe('needs-review');
			const missing = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'missing' }),
			});
			expect(missing.status).toBe(404);
			const unflagged = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p51-b3' }),
			});
			expect(unflagged.status).toBe(409);
			const invalid = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{}',
			});
			expect(invalid.status).toBe(400);
			expect(requests).toHaveLength(1);

			const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
			if (!script) throw new Error('Review page script not found');
			type ElementStub = {
				tagName: string;
				attributes: Map<string, string>;
				value: string;
				textContent: string;
				innerHTML: string;
				className: string;
				hidden: boolean;
				inert: boolean;
				disabled: boolean;
				children: ElementStub[];
				onclick: (() => Promise<void>) | null;
				appendChild: (element: ElementStub) => void;
				setAttribute: (name: string, value: string) => void;
			};
			const makeElement = (tagName = 'div'): ElementStub => {
				const children: ElementStub[] = [];
				const attributes = new Map<string, string>();
				return {
					tagName: tagName.toUpperCase(),
					attributes,
					value: '',
					textContent: '',
					innerHTML: '',
					className: '',
					hidden: false,
					inert: false,
					disabled: false,
					children,
					onclick: null,
					appendChild: element => {
						children.push(element);
					},
					setAttribute: (name, value) => {
						attributes.set(name.toLowerCase(), value);
					},
				};
			};
			const elements = new Map<string, ElementStub>();
			const documentStub = {
				getElementById: (id: string) => {
					const element = elements.get(id) ?? makeElement('unknown');
					elements.set(id, element);
					return element;
				},
				createElement: (tagName: string) => makeElement(tagName),
				createElementNS: (_namespace: string, tagName: string) => makeElement(tagName),
			};
			const context = createContext({
				document: documentStub,
				fetch: (url: string, options?: RequestInit) => fetch(`${reviewServer.url}${url}`, options),
				setTimeout: () => 0,
			});
			runInContext(script, context);
			await runInContext('selectPage(51)', context);
			const editor = documentStub.getElementById('md-editor');
			editor.value = 'Unsaved user edits';
			const flaggedContainer = documentStub.getElementById('flagged-container');
			const row = flaggedContainer.children.at(-1);
			const actions = row?.children.find(element => element.className === 'flagged-actions');
			if (!row || !actions) throw new Error('Dynamic flagged review controls were not rendered');
			expect(row.className).toBe('flagged-item');
			expect(actions.className).toBe('flagged-actions');
			expect(hasHiddenRuntimeAncestor([flaggedContainer, row, actions])).toBe(false);
			expect(actions.children.map(element => element.tagName)).toEqual([
				'BUTTON',
				'BUTTON',
				'BUTTON',
			]);
			expect(actions?.children.map(element => element.textContent)).toEqual([
				'Compare OCR',
				'Repair Block with LLM',
				'Accept Block',
			]);
			for (const button of actions?.children ?? []) {
				expect(button.hidden).toBe(false);
				expect(button.inert).toBe(false);
				expect(button.attributes.has('aria-label')).toBe(false);
				expect(button.attributes.has('aria-labelledby')).toBe(false);
				expect(button.attributes.get('aria-hidden')?.toLowerCase()).not.toBe('true');
				expect(button.attributes.has('role')).toBe(false);
				expect(button.attributes.has('hidden')).toBe(false);
				expect(button.attributes.has('inert')).toBe(false);
			}
			const compare = actions?.children.find(element => element.textContent === 'Compare OCR');
			const output = row?.children.find(element => element.className === 'alternative-result');
			expect(compare?.onclick).toBeTypeOf('function');
			await compare?.onclick?.();
			expect(output?.hidden).toBe(false);
			expect(output?.textContent).toContain('The runtime is O(N²).');
			expect(editor.value).toBe('Unsaved user edits');
			expect(requests).toHaveLength(2);
			expect(workerStarts).toEqual(['eng']);
			expect(readFileSync(pagePath, 'utf8')).toBe(original);
			failNext = true;
			const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
			try {
				await compare?.onclick?.();
				expect(output?.textContent).toContain('local Tesseract');
				expect(editor.value).toBe('Unsaved user edits');
				await compare?.onclick?.();
				expect(output?.textContent).toContain('The runtime is O(N²).');
			} finally {
				errorLog.mockRestore();
			}
			const manifest = readBookManifest(bookDir);
			writeBookManifest(bookDir, { ...manifest, language: 'zh-TW' });
			const traditional = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p51-b1' }),
			});
			expect(traditional.status).toBe(200);
			expect(workerStarts).toEqual(['eng', 'chi_tra']);
			writeBookManifest(bookDir, { ...manifest, language: 'zz' });
			const unsupported = await fetch(`${reviewServer.url}/api/pages/51/ocr-alternative`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ blockId: 'p51-b1' }),
			});
			expect(unsupported.status).toBe(422);
			expect(requests).toHaveLength(5);
		} finally {
			await reviewServer.close();
		}
		expect(closed).toBe(true);
	});

	it('preserves unsaved edits when previewing or attempting to accept or repair a block', async () => {
		const reviewServer = await startReviewServer({
			bookDir: createTempDir(),
			port: 0,
		});
		try {
			const html = await (await fetch(reviewServer.url)).text();
			const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
			if (!script) throw new Error('Review page script not found');
			type ElementStub = {
				value: string;
				textContent: string;
				innerHTML: string;
				className: string;
				hidden: boolean;
				onclick: (() => void) | null;
				appendChild: (element: ElementStub) => void;
				setAttribute: (name: string, value: string) => void;
			};
			const makeElement = (): ElementStub => ({
				value: '',
				textContent: '',
				innerHTML: '',
				className: '',
				hidden: false,
				onclick: null,
				appendChild: () => {},
				setAttribute: () => {},
			});
			const elements = new Map<string, ElementStub>();
			const documentStub = {
				getElementById: (id: string) => {
					const element = elements.get(id) ?? makeElement();
					elements.set(id, element);
					return element;
				},
				createElement: () => makeElement(),
				createElementNS: () => makeElement(),
			};
			let markdown = 'Original Markdown';
			const calls: string[] = [];
			const fakeFetch = async (url: string, options?: { method?: string; body?: string }) => {
				calls.push(`${options?.method ?? 'GET'} ${url}`);
				if (url === '/api/preview') {
					expect(options).toMatchObject({
						method: 'POST',
						body: JSON.stringify({ markdown: 'Unsaved corrected Markdown' }),
					});
					return { ok: true, json: async () => ({ html: '<p>Unsaved corrected Markdown</p>' }) };
				}
				if (url === '/api/book')
					return {
						ok: true,
						json: async () => ({
							manifest: { title: 'Book' },
							pages: [{ page: 5, status: 'needs-review', confidence: 0.8 }],
						}),
					};
				if (url === '/api/pages/5' && options?.method === 'PUT') {
					const body: unknown = JSON.parse(options.body ?? '{}');
					if (
						typeof body !== 'object' ||
						body === null ||
						!('markdown' in body) ||
						typeof body.markdown !== 'string'
					)
						throw new Error('Invalid save');
					markdown = body.markdown;
					return { ok: true, json: async () => ({ ok: true }) };
				}
				if (url === '/api/pages/5')
					return {
						ok: true,
						json: async () => ({
							markdown,
							document: { frontmatter: { status: 'needs-review', confidence: 0.8 }, blocks: [] },
						}),
					};
				return {
					ok: true,
					json: async () => ({ repairedBlocks: 1, reviewRequiredBlocks: 1, rejectedBlocks: 0 }),
				};
			};
			const context = createContext({
				document: documentStub,
				fetch: fakeFetch,
				setTimeout: () => 0,
			});
			runInContext(script, context);
			await runInContext('selectPage(5)', context);
			const editor = documentStub.getElementById('md-editor');
			editor.value = 'Unsaved corrected Markdown';
			await documentStub.getElementById('preview-view-btn').onclick?.();
			const preview = documentStub.getElementById('md-preview');
			expect(preview.innerHTML).toBe('<p>Unsaved corrected Markdown</p>');
			expect(preview.hidden).toBe(false);
			expect(editor.hidden).toBe(true);
			await documentStub.getElementById('edit-view-btn').onclick?.();
			expect(preview.hidden).toBe(true);
			expect(editor.hidden).toBe(false);
			expect(editor.value).toBe('Unsaved corrected Markdown');
			expect(markdown).toBe('Original Markdown');
			await runInContext('acceptBlock("p5-b1")', context);
			await runInContext('repairBlock("p5-b1")', context);
			await runInContext('selectPage(6)', context);
			expect(calls).not.toContain('POST /api/pages/5/accept');
			expect(calls).not.toContain('POST /api/pages/5/repair');
			expect(calls).not.toContain('GET /api/pages/6');
			expect(editor.value).toBe('Unsaved corrected Markdown');
			expect(documentStub.getElementById('toast').textContent).toContain('Save');
			await runInContext('savePage()', context);
			await runInContext('acceptBlock("p5-b1")', context);
			expect(calls).toContain('POST /api/pages/5/accept');
			expect(markdown).toBe('Unsaved corrected Markdown');
		} finally {
			await reviewServer.close();
		}
	});

	it('renders the Markdown and local figures without saving the preview', async () => {
		const bookDir = createTempDir();
		const pagesDir = join(bookDir, 'pages');
		const filename = 'page-0005-figure-01.jpg';
		const image = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
		mkdirSync(join(pagesDir, 'figures'), { recursive: true });
		writeFileSync(join(pagesDir, 'figures', filename), image);
		const pagePath = join(pagesDir, 'page-0005.md');
		const saved = 'Saved Markdown';
		writeFileSync(pagePath, saved);
		const reviewServer = await startReviewServer({ bookDir, port: 0 });
		try {
			const markdown = [
				'---',
				'page: 5',
				'---',
				'',
				'## Heading',
				'',
				'<!-- @flagged id="p5-b1" -->',
				'**Important** text.',
				'<!-- /@flagged -->',
				'',
				'```java',
				'  return x < y;',
				'```',
				'',
				'| Column |',
				'| --- |',
				'| Cell |',
				'',
				'<!-- @flagged id="p5-b2" -->',
				'<table><tr><td colspan="2" style="display:none">Table cell</td></tr></table>',
				'<!-- /@flagged -->',
				'',
				`![Diagram](figures/${filename})`,
				'',
				'![Remote](https://example.invalid/figure.png)',
				'',
				'<script>ignored</script>',
			].join('\n');
			const response = await fetch(`${reviewServer.url}/api/preview`, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ markdown }),
			});
			expect(response.ok).toBe(true);
			const result: unknown = await response.json();
			expect(result).toMatchObject({ html: expect.any(String) });
			const html = JSON.stringify(result);
			expect(html).toContain('<h2>Heading</h2>');
			expect(html).toContain('<strong>Important</strong>');
			expect(html).toContain('  return x &lt; y;');
			expect(html).toContain('<th>Column</th>');
			expect(html).toContain('Table cell</td></tr></table>');
			expect(html).toContain(`/api/figures/${filename}`);
			expect(html).not.toMatch(/page: 5|@flagged|display:none|example\.invalid|<script>/);
			const figure = await fetch(`${reviewServer.url}/api/figures/${filename}`);
			expect(figure.headers.get('content-type')).toBe('image/jpeg');
			expect(Buffer.from(await figure.arrayBuffer())).toEqual(image);
			expect(readFileSync(pagePath, 'utf8')).toBe(saved);
		} finally {
			await reviewServer.close();
		}
	});

	it('keeps the overlay aligned with the full image in a scrollable preview', async () => {
		const reviewServer = await startReviewServer({
			bookDir: createTempDir(),
			port: 0,
		});

		try {
			const response = await fetch(reviewServer.url);
			const html = await response.text();
			const paneStyles = html.match(/\.pane\s*\{([^}]*)\}/)?.[1] ?? '';
			const canvasStyles = html.match(/\.canvas-wrap\s*\{([^}]*)\}/)?.[1] ?? '';

			expect(response.ok).toBe(true);
			expect(paneStyles).toMatch(/overflow:\s*auto/);
			expect(canvasStyles).toMatch(/flex-shrink:\s*0/);
		} finally {
			await reviewServer.close();
		}
	});
});

describe('manual flagged-block review', () => {
	it('accepts one block at a time and completes the page after the last block', async () => {
		const bookDir = createTempDir();
		const now = new Date().toISOString();
		writePageFile(bookDir, {
			frontmatter: {
				page: 12,
				runningHeaders: ['VI | Big O'],
				runningFooters: ['Cracking the Coding Interview'],
				printedPage: 'x',
				status: 'needs-review',
				confidence: 0.7,
				flaggedBlocks: 2,
				continuesFromPrev: false,
				continuesToNext: false,
			},
			blocks: [
				{
					id: 'p12-b15',
					kind: 'paragraph',
					text: 'Rabin-Karp Substring Search ... 636',
					bbox: { x: 0.13, y: 0.37, width: 0.77, height: 0.015 },
					confidence: {
						composite: 0.76,
						ocr: 1,
						dictionary: 0.2,
						garble: 1,
						flagged: true,
						reasons: ['oov:2(Rabin-Karp,Substring)'],
					},
				},
				{
					id: 'p12-b24',
					kind: 'paragraph',
					text: 'Trie & TrieNode ... 649',
					bbox: { x: 0.13, y: 0.58, width: 0.77, height: 0.012 },
					confidence: {
						composite: 0.7,
						ocr: 1,
						dictionary: 0,
						garble: 1,
						flagged: true,
						reasons: ['oov:2(Trie,TrieNode)'],
					},
				},
			],
		});
		writeBookManifest(bookDir, {
			title: 'Interview Guide',
			author: 'Test Author',
			language: 'en',
			sourcePdf: '/tmp/fake.pdf',
			totalPages: 12,
			scannedPages: [12],
			threshold: 0.82,
			ocrEngine: 'macos-vision',
			createdAt: now,
			updatedAt: now,
			stats: {
				cleanPages: 0,
				flaggedPages: 1,
				reviewedPages: 0,
				totalFlaggedBlocks: 2,
			},
		});

		const reviewServer = await startReviewServer({ bookDir, port: 0 });
		try {
			const htmlResponse = await fetch(reviewServer.url);
			expect(await htmlResponse.text()).toContain('Accept Block');

			const acceptBlock = (blockId: string) =>
				fetch(`${reviewServer.url}/api/pages/12/accept`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ blockId }),
				});
			const loadPage = async () => {
				const response = await fetch(`${reviewServer.url}/api/pages/12`);
				return (await response.json()) as { document: PageDocument; markdown: string };
			};

			const firstAcceptance = await acceptBlock('p12-b15');
			expect(firstAcceptance.ok).toBe(true);
			const afterFirstAcceptance = await loadPage();
			expect(afterFirstAcceptance.document.frontmatter.status).toBe('needs-review');
			expect(afterFirstAcceptance.document.frontmatter.flaggedBlocks).toBe(1);
			expect(afterFirstAcceptance.document.blocks[0]?.confidence.flagged).toBe(false);
			expect(afterFirstAcceptance.document.blocks[1]?.confidence.flagged).toBe(true);
			expect(afterFirstAcceptance.markdown).not.toContain('id="p12-b15"');
			expect(afterFirstAcceptance.markdown).toContain('id="p12-b24"');

			const lastAcceptance = await acceptBlock('p12-b24');
			expect(lastAcceptance.ok).toBe(true);
			const afterLastAcceptance = await loadPage();
			expect(afterLastAcceptance.document.frontmatter.status).toBe('reviewed');
			expect(afterLastAcceptance.document.frontmatter.flaggedBlocks).toBe(0);
			expect(afterLastAcceptance.document.frontmatter).toEqual(
				expect.objectContaining({
					runningHeaders: ['VI | Big O'],
					runningFooters: ['Cracking the Coding Interview'],
					printedPage: 'x',
				}),
			);
			expect(afterLastAcceptance.document.blocks.every(block => !block.confidence.flagged)).toBe(
				true,
			);
		} finally {
			await reviewServer.close();
		}
	});
});
