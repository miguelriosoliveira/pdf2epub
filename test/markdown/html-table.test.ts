import { describe, expect, it } from 'vitest';
import { parseCodeComparisonTable, sanitizeHtmlTable } from '../../src/markdown/html-table.ts';

describe('HTML table sanitization', () => {
	it('parses code comparison tables without backtracking across code bodies', () => {
		const table = [
			'<table>',
			'<thead><tr><th>Left</th><th>Right</th></tr></thead>',
			'<tbody><tr>',
			'<td><pre><code>if (left) {\n  run();\n}</code></pre></td>',
			'<td><pre><code>if (right) run();</code></pre></td>',
			'</tr></tbody>',
			'</table>',
		].join('\n');

		expect(parseCodeComparisonTable(table)).toEqual({
			leftHeading: 'Left',
			rightHeading: 'Right',
			leftCode: 'if (left) {\n  run();\n}',
			rightCode: 'if (right) run();',
		});
		expect(parseCodeComparisonTable(table.replace('run();', '<run();'))).toBeUndefined();
	});

	it('rejects unterminated tags in long malformed input', () => {
		expect(sanitizeHtmlTable(`<table><tr><td>${'<'.repeat(2_000)}`)).toBeUndefined();
		expect(sanitizeHtmlTable('<table><tr><td>value</td></tr></table>')).toBe(
			'<table><tr><td>value</td></tr></table>',
		);
	});
});
