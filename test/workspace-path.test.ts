import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { resolveWorkspacePath } from '../src/workspace-path.ts';

it('keeps internal paths inside the selected workspace', () => {
	const root = resolve('/tmp/pdf2epub-workspace');
	expect(resolveWorkspacePath(root, 'pages', 'figures', 'figure.png')).toBe(
		join(root, 'pages', 'figures', 'figure.png'),
	);
	expect(() => resolveWorkspacePath(root, 'pages', '..', '..', 'secret.png')).toThrow(/outside/);
	expect(() => resolveWorkspacePath(root, '/tmp/outside.png')).toThrow(/outside/);
});
