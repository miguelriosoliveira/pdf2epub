import { describe, expect, it } from 'vitest';
import {
	inferBookMetadataFromFilename,
	parseBatchSizeOption,
	parsePagesOption,
} from '../../src/cli/index.ts';

describe('CLI page option parser', () => {
	it('parses page range strings accurately', () => {
		expect(parsePagesOption('all')).toBe('all');
		expect(parsePagesOption('1-3, 7, 10-11')).toEqual([1, 2, 3, 7, 10, 11]);
	});

	it('parses a Vision batch size and can cover a whole selection', () => {
		expect(parseBatchSizeOption(undefined)).toBe(10);
		expect(parseBatchSizeOption('20')).toBe(20);
		expect(parseBatchSizeOption('all')).toBe('all');
		expect(() => parseBatchSizeOption('0')).toThrow(/positive integer/);
	});

	it('splits filename metadata only on a hyphen surrounded by whitespace', () => {
		expect(inferBookMetadataFromFilename('/books/Structured Systems - Jane Doe.pdf')).toEqual({
			title: 'Structured Systems',
			author: 'Jane Doe',
		});
		expect(inferBookMetadataFromFilename('/books/state-of-the-art.pdf')).toEqual({
			title: 'state-of-the-art',
			author: 'Unknown Author',
		});
	});
});
