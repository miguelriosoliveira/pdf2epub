import { resolve } from 'node:path';

export const CTCI_PDF_PATH = resolve(import.meta.dirname, '../ctci.pdf');
export const runCtciTests = process.platform === 'darwin' && process.env.PDF2EPUB_TEST_CTCI === '1';
