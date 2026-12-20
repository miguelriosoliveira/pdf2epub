import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

export function resolveWorkspacePath(workspaceRoot: string, ...segments: string[]): string {
	const root = resolve(workspaceRoot);
	const candidate = resolve(root, ...segments);
	const fromRoot = relative(root, candidate);
	if (
		fromRoot === '' ||
		(fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot))
	) {
		return candidate;
	}
	throw new Error(`Refusing workspace path outside ${root}: ${segments.join('/')}`);
}

export function resolveFilePath(path: string): string {
	if (path.includes('\0')) throw new Error('Refusing file path containing a NUL byte');
	const resolved = resolve(path);
	return resolveWorkspacePath(dirname(resolved), basename(resolved));
}
