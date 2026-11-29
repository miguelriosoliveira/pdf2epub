import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export function createTempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), 'pdf2epub-test-'));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}
