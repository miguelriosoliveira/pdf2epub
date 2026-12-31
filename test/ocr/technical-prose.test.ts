import { expect, it } from 'vitest';
import { createBookMarkdown } from '../../src/markdown/book-markdown.ts';
import { parsePageDocument, serializePageDocument } from '../../src/markdown/page-serializer.ts';
import {
	correctContextualComplexity,
	formatInlineIdentifiers,
} from '../../src/ocr/technical-prose.ts';

function page(number: number, body: string) {
	return parsePageDocument(
		[
			'---',
			`page: ${number}`,
			'status: clean',
			'confidence: 1',
			'flaggedBlocks: 0',
			'continuesFromPrev: false',
			'continuesToNext: false',
			'---',
			'',
			body,
		].join('\n'),
	);
}

it('flags Big O zero candidates without changing the recognized text', () => {
	const first = page(
		1,
		[
			'## Time Complexity',
			'- Transfer over the network: 0(s), where time increases linearly with size.',
			'- Transfer over a fixed link: 0(1) because the time is constant.',
			'- Timer reading: 0(s) is shown on the display. The counter is 0.',
			'The runtime is $0(n)$. The literal `runtime is 0(n)` documents the typo.',
		].join('\n\n'),
	);
	const next = page(
		2,
		'The runtime is 0(1).\n\n## Measurements\n\n- Timer: 0(s) with a constant time delay.\n\n## Space Complexity',
	);
	const gap = page(4, 'The runtime is 0(1).');
	correctContextualComplexity([first, next, gap]);
	const markdown = serializePageDocument(first);
	expect(markdown).toContain('- Transfer over the network: 0(s)');
	expect(markdown).toContain('- Transfer over a fixed link: 0(1)');
	expect(markdown).toContain('- Timer reading: 0(s) is shown on the display. The counter is 0.');
	expect(markdown).toContain('The runtime is $0(n)$. The literal `runtime is 0(n)`');
	expect(serializePageDocument(next)).toContain('The runtime is 0(1).');
	expect(serializePageDocument(next)).toContain('- Timer: 0(s)');
	expect(serializePageDocument(gap)).toContain('The runtime is 0(1).');
	expect(first.blocks.some(block => block.confidence.reasons.includes('math:verify'))).toBe(true);
});

it('renders indexed sequences and their final term as subscripts in technical prose', () => {
	const doc = page(1, 'For the array a_1 … a_m, use a_1 … a_{m-1} and insert a_m.');
	formatInlineIdentifiers([doc]);
	formatInlineIdentifiers([doc]);
	expect(createBookMarkdown().renderInline(doc.blocks[0]?.text ?? '')).toBe(
		'For the array a<sub>1</sub> … a<sub>m</sub>, use a<sub>1</sub> … a<sub>m-1</sub> and insert a<sub>m</sub>.',
	);
});

it('does not infer subscripts from code, mismatched bases, or unrelated names', () => {
	const doc = page(1, 'The array `a_1 … a_m` uses a_1 … b_m and value_1 … value_m.');
	formatInlineIdentifiers([doc]);
	expect(doc.blocks[0]?.text).toBe(
		'The array `a_1 … a_m` uses `a_1` … `b_m` and `value_1` … `value_m`.',
	);
});

it('marks program identifiers in prose and preserves code, links, and ordinary prose', () => {
	const technical = page(
		1,
		[
			'The sampleArray variable is passed to the read_chunk function.',
			'The compiler adds a vptr that points to the vtable of the derived class.',
			'The visit is a useful public helper function, while visit alone stays plain.',
			'The array `sampleArray` is documented at [sampleArray](guide.md) and https://sampleArray.test.',
			'Inside the formula $index_value^{2}$, preserve the variable syntax.',
			'The perimeter is a virtual method in the Shape class and its derived classes (Polygon, etc). An ordinary sentence can also mention the perimeter.',
			'```\nclass Shape { int perimeter() { return 0; } };\nclass Polygon : Shape {};\nconst sampleArray = read_chunk();\nvoid visit(const Node& node) {}\n```',
		].join('\n\n'),
	);
	const ordinary = page(2, 'I read about macOS, iPhone, and a screen name user_name.');
	formatInlineIdentifiers([technical, ordinary]);
	formatInlineIdentifiers([technical, ordinary]);
	const markdown = serializePageDocument(technical);
	expect(markdown).toContain('The `sampleArray` variable is passed to the `read_chunk` function.');
	expect(markdown).toContain('The compiler adds a `vptr` that points to the `vtable`');
	expect(markdown).toContain(
		'The `visit` is a useful public helper function, while visit alone stays plain.',
	);
	expect(markdown).toContain('`sampleArray` is documented at [sampleArray](guide.md)');
	expect(markdown).toContain('https://sampleArray.test.');
	expect(markdown).toContain('$index_value^{2}$');
	expect(markdown).toContain('const sampleArray = read_chunk();');
	expect(markdown).toContain('The `perimeter` is a virtual method in the Shape class');
	expect(markdown).toContain('its derived classes (`Polygon`, etc)');
	expect(markdown).toContain('can also mention the perimeter.');
	expect(serializePageDocument(ordinary)).toContain('macOS, iPhone, and a screen name user_name.');
});

it('preserves unmatched and nested Markdown delimiters in protected spans', () => {
	const ticks = '`'.repeat(50_000);
	const markdown = [
		'The variable ``first_name ` last_name`` stays unchanged.',
		'Read [manual](a(b)/some_name) before continuing.',
		`Literal run: ${ticks}`,
	].join('\n\n');
	const doc = page(1, markdown);
	formatInlineIdentifiers([doc]);
	expect(serializePageDocument(doc)).toContain(markdown);
});

it('keeps formulas intact and formats related identifiers and paired example values', () => {
	const doc = page(
		2,
		[
			'Compare $itemCount_{i}$ with targetCount.',
			'Use node.value in the method and see example.org.',
			'```\nInput: A = 10001, k = 2\n```',
			'Output: A = 10101',
			'Output: A short explanation.',
			'```\nvisit(node.left);\n```',
		].join('\n\n'),
	);
	formatInlineIdentifiers([doc]);
	const markdown = serializePageDocument(doc);
	expect(markdown).toContain('Compare $itemCount_{i}$ with `targetCount`.');
	expect(markdown).toContain('Use `node.value` in the method and see example.org.');
	expect(markdown).toContain('Input: `A = 10001, k = 2`');
	expect(markdown).toContain('Output: `A = 10101`');
	expect(markdown).toContain('Output: A short explanation.');
});
