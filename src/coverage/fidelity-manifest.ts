import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { NormalizedBBoxSchema } from '../types/domain.ts';
import { selectSeededRandomBodyPages } from './fidelity-benchmark.ts';

export const FidelityBenchmarkFeatureSchema = z.enum([
	'fiction',
	'prose-nonfiction',
	'code',
	'mathematics',
	'footnotes',
	'multiple-columns',
	'degraded-scan',
	'native-text',
	'scanned',
]);

export const FidelityBenchmarkHoldoutKindSchema = z.enum([
	'technical-scan',
	'prose-scan',
	'native-or-mixed',
]);

export const FidelityRuntimeLockSchema = z.strictObject({
	pdf2epubVersion: z.string().min(1),
	pdf2epubGitHead: z.string().regex(/^[a-f0-9]{40}$/),
	implementationSha256: z.string().regex(/^[a-f0-9]{64}$/),
	nodeVersion: z.string().regex(/^v\d+\.\d+\.\d+/),
	platform: z.string().min(1),
	architecture: z.string().min(1),
	mineruExecutableSource: z.enum(['project-local', 'PATH']),
	mineruVersion: z.string().min(1),
	glmPythonExecutableSource: z.enum(['project-local-glm', 'project-local-mineru', 'PATH']),
	glmPythonVersion: z.string().regex(/^\d+\.\d+\.\d+/),
	mlxVlmVersion: z.string().min(1),
	glmModel: z.string().min(1),
	glmRevision: z.string().regex(/^[a-f0-9]{40}$/),
});

const FidelityAnnotationKindSchema = z.enum([
	'prose',
	'heading',
	'footnote',
	'caption',
	'code',
	'equation',
	'table',
	'figure',
	'visual-mark',
]);

const FidelityAnnotationSchema = z
	.strictObject({
		id: z.string().min(1),
		page: z.number().int().positive(),
		order: z.number().int().nonnegative(),
		sample: z.enum(['random', 'difficult']),
		kind: FidelityAnnotationKindSchema,
		bbox: NormalizedBBoxSchema,
		referenceText: z.string().optional(),
		programmingLanguage: z.string().min(1).optional(),
		column: z.number().int().nonnegative().optional(),
		tableCells: z
			.array(
				z.strictObject({
					row: z.number().int().nonnegative(),
					column: z.number().int().nonnegative(),
					referenceText: z.string(),
					empty: z.boolean(),
					rowSpan: z.number().int().positive().default(1),
					colSpan: z.number().int().positive().default(1),
				}),
			)
			.optional(),
		marks: z
			.array(
				z.strictObject({
					kind: z.string().min(1),
					bbox: NormalizedBBoxSchema,
				}),
			)
			.optional(),
	})
	.superRefine((annotation, context) => {
		if (
			['prose', 'heading', 'footnote', 'caption', 'code', 'equation'].includes(annotation.kind) &&
			annotation.referenceText === undefined
		) {
			context.addIssue({
				code: 'custom',
				path: ['referenceText'],
				message: 'Text-bearing annotations require referenceText.',
			});
		}
		if (annotation.kind === 'code' && annotation.programmingLanguage === undefined) {
			context.addIssue({
				code: 'custom',
				path: ['programmingLanguage'],
				message: 'Code annotations require programmingLanguage.',
			});
		}
		if (
			annotation.kind === 'table' &&
			(!annotation.tableCells || annotation.tableCells.length === 0)
		) {
			context.addIssue({
				code: 'custom',
				path: ['tableCells'],
				message: 'Table annotations require at least one annotated cell.',
			});
		}
		if (annotation.kind === 'table' && annotation.tableCells) {
			const cells = new Set<string>();
			for (const [index, cell] of annotation.tableCells.entries()) {
				const key = `${cell.row}:${cell.column}`;
				if (cells.has(key)) {
					context.addIssue({
						code: 'custom',
						path: ['tableCells', index],
						message: 'Table cell coordinates must be unique.',
					});
				}
				cells.add(key);
				if (cell.empty !== (cell.referenceText.length === 0)) {
					context.addIssue({
						code: 'custom',
						path: ['tableCells', index, 'empty'],
						message:
							'Empty table cells must have empty referenceText, and nonempty cells must have text.',
					});
				}
			}
		}
	});

const FidelityChapterSchema = z.strictObject({
	id: z.string().min(1),
	title: z.string().min(1),
	startPage: z.number().int().positive(),
	endPage: z.number().int().positive(),
});

const FidelityPageAuditSchema = z.strictObject({
	page: z.number().int().positive(),
	sample: z.enum(['random', 'difficult']),
	allMeaningfulRegionsAnnotated: z.literal(true),
	readingOrderSecondReviewed: z.literal(true),
	ambiguousTextSecondReviewed: z.literal(true),
});

const FidelityBookSchema = z
	.strictObject({
		id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
		role: z.enum(['development', 'holdout']),
		holdoutKind: FidelityBenchmarkHoldoutKindSchema.optional(),
		pdfPath: z.string().refine(isAbsolute, 'PDF path must be absolute.'),
		pdfSha256: z.string().regex(/^[a-f0-9]{64}$/),
		totalPages: z.number().int().positive(),
		language: z.enum(['en', 'pt']),
		features: z
			.array(FidelityBenchmarkFeatureSchema)
			.min(1)
			.refine(features => new Set(features).size === features.length, 'Features must be unique.'),
		codeLanguages: z
			.array(z.string().min(1))
			.default([])
			.refine(
				languages => new Set(languages).size === languages.length,
				'Code languages must be unique.',
			),
		chapters: z.array(FidelityChapterSchema).min(1),
		chapterListSecondReviewed: z.literal(true),
		randomCandidatePages: z
			.array(z.number().int().positive())
			.min(20)
			.refine(
				pages => new Set(pages).size === pages.length,
				'Random candidate pages must be unique.',
			),
		randomCandidatePagesSecondReviewed: z.literal(true),
		pageAudits: z.array(FidelityPageAuditSchema).min(20),
		annotations: z.array(FidelityAnnotationSchema).min(1),
		authorization: z.strictObject({
			basis: z.enum(['public-domain', 'open-license', 'written-permission']),
			evidenceUrl: z.url(),
			automatedProcessingAllowed: z.literal(true),
		}),
		reviewMinutes: z.number().nonnegative(),
	})
	.superRefine((book, context) => {
		if (book.role === 'holdout' && !book.holdoutKind) {
			context.addIssue({
				code: 'custom',
				path: ['holdoutKind'],
				message: 'Holdout books require a holdout kind.',
			});
		}
		if (book.role === 'development' && book.holdoutKind) {
			context.addIssue({
				code: 'custom',
				path: ['holdoutKind'],
				message: 'Development books cannot have a holdout kind.',
			});
		}
		if (
			book.holdoutKind === 'technical-scan' &&
			(!book.features.includes('scanned') ||
				(!book.features.includes('mathematics') && !book.features.includes('code')))
		) {
			context.addIssue({
				code: 'custom',
				path: ['holdoutKind'],
				message: 'The technical-scan holdout needs a scanned math or code book.',
			});
		}
		if (
			book.holdoutKind === 'prose-scan' &&
			(!book.features.includes('scanned') ||
				(!book.features.includes('fiction') && !book.features.includes('prose-nonfiction')))
		) {
			context.addIssue({
				code: 'custom',
				path: ['holdoutKind'],
				message: 'The prose-scan holdout needs a scanned fiction or prose nonfiction book.',
			});
		}
		if (book.holdoutKind === 'native-or-mixed' && !book.features.includes('native-text')) {
			context.addIssue({
				code: 'custom',
				path: ['holdoutKind'],
				message: 'The native-or-mixed holdout needs a native-text feature.',
			});
		}

		for (const [index, chapter] of book.chapters.entries()) {
			if (chapter.endPage < chapter.startPage) {
				context.addIssue({
					code: 'custom',
					path: ['chapters', index, 'endPage'],
					message: 'Chapter endPage must not precede startPage.',
				});
			}
			if (chapter.endPage > book.totalPages) {
				context.addIssue({
					code: 'custom',
					path: ['chapters', index, 'endPage'],
					message: 'Chapter endPage must fall within the PDF.',
				});
			}
		}
		for (const [index, page] of book.randomCandidatePages.entries()) {
			if (page > book.totalPages) {
				context.addIssue({
					code: 'custom',
					path: ['randomCandidatePages', index],
					message: 'Random body-page candidates must fall within the PDF.',
				});
			}
		}
		const chapterIds = new Set<string>();
		let previousChapterStart = 0;
		for (const [index, chapter] of book.chapters.entries()) {
			if (chapterIds.has(chapter.id)) {
				context.addIssue({
					code: 'custom',
					path: ['chapters', index, 'id'],
					message: 'Chapter IDs must be unique within a book.',
				});
			}
			chapterIds.add(chapter.id);
			if (chapter.startPage < previousChapterStart) {
				context.addIssue({
					code: 'custom',
					path: ['chapters', index, 'startPage'],
					message: 'Chapter entries must be ordered by startPage.',
				});
			}
			previousChapterStart = chapter.startPage;
		}
		for (const [index, annotation] of book.annotations.entries()) {
			if (annotation.page > book.totalPages) {
				context.addIssue({
					code: 'custom',
					path: ['annotations', index, 'page'],
					message: 'Annotation page must fall within the PDF.',
				});
			}
		}
		const auditPages = new Map<number, 'random' | 'difficult'>();
		for (const [index, audit] of book.pageAudits.entries()) {
			if (audit.page > book.totalPages) {
				context.addIssue({
					code: 'custom',
					path: ['pageAudits', index, 'page'],
					message: 'Audited page must fall within the PDF.',
				});
			}
			if (auditPages.has(audit.page)) {
				context.addIssue({
					code: 'custom',
					path: ['pageAudits', index, 'page'],
					message: 'Audited page numbers must be unique.',
				});
			}
			auditPages.set(audit.page, audit.sample);
		}
		for (const sample of ['random', 'difficult'] as const) {
			const count = book.pageAudits.filter(audit => audit.sample === sample).length;
			if (count !== 10) {
				context.addIssue({
					code: 'custom',
					path: ['pageAudits'],
					message: `Each book needs exactly ten ${sample} page audits.`,
				});
			}
		}
		for (const [index, annotation] of book.annotations.entries()) {
			if (auditPages.get(annotation.page) !== annotation.sample) {
				context.addIssue({
					code: 'custom',
					path: ['annotations', index, 'sample'],
					message: 'Every annotation must match an audited page and its sample category.',
				});
			}
		}
		const annotationIds = new Set<string>();
		const pageOrders = new Set<string>();
		for (const [index, annotation] of book.annotations.entries()) {
			if (annotationIds.has(annotation.id)) {
				context.addIssue({
					code: 'custom',
					path: ['annotations', index, 'id'],
					message: 'Annotation IDs must be unique within a book.',
				});
			}
			annotationIds.add(annotation.id);
			const pageOrder = `${annotation.page}:${annotation.order}`;
			if (pageOrders.has(pageOrder)) {
				context.addIssue({
					code: 'custom',
					path: ['annotations', index, 'order'],
					message: 'Annotation order values must be unique on each page.',
				});
			}
			pageOrders.add(pageOrder);
		}

		const sampleByPage = new Map<number, 'random' | 'difficult'>();
		for (const annotation of book.annotations) {
			const existingSample = sampleByPage.get(annotation.page);
			if (existingSample && existingSample !== annotation.sample) {
				context.addIssue({
					code: 'custom',
					path: ['annotations'],
					message: 'A sampled page cannot be both random and difficult.',
				});
			}
			sampleByPage.set(annotation.page, annotation.sample);
		}

		const distinctPages = (sample: 'random' | 'difficult') =>
			new Set(book.annotations.filter(annotation => annotation.sample === sample).map(a => a.page));
		for (const sample of ['random', 'difficult'] as const) {
			if (distinctPages(sample).size < 10) {
				context.addIssue({
					code: 'custom',
					path: ['annotations'],
					message: `Each book needs ten distinct ${sample} pages.`,
				});
			}
		}
		for (const [index, audit] of book.pageAudits.entries()) {
			if (!book.annotations.some(annotation => annotation.page === audit.page)) {
				context.addIssue({
					code: 'custom',
					path: ['pageAudits', index, 'page'],
					message: 'Every audited page needs at least one source-region annotation.',
				});
			}
		}

		const proseKinds = new Set(['prose', 'heading', 'footnote', 'caption']);
		const proseCharacters = book.annotations.reduce((count, annotation) => {
			if (!proseKinds.has(annotation.kind) || annotation.referenceText === undefined) return count;
			return (
				count +
				Array.from(annotation.referenceText.normalize('NFC').replace(/\s+/gu, ' ').trim()).length
			);
		}, 0);
		if (proseCharacters < 10_000) {
			context.addIssue({
				code: 'custom',
				path: ['annotations'],
				message: 'Each book needs at least 10,000 annotated prose characters.',
			});
		}
		for (const feature of book.features) {
			const requiredKind =
				feature === 'code'
					? 'code'
					: feature === 'mathematics'
						? 'equation'
						: feature === 'footnotes'
							? 'footnote'
							: undefined;
			if (requiredKind && !book.annotations.some(annotation => annotation.kind === requiredKind)) {
				context.addIssue({
					code: 'custom',
					path: ['annotations'],
					message: `The ${feature} category needs at least one ${requiredKind} annotation.`,
				});
			}
		}
		for (const language of book.codeLanguages) {
			if (
				!book.annotations.some(
					annotation => annotation.kind === 'code' && annotation.programmingLanguage === language,
				)
			) {
				context.addIssue({
					code: 'custom',
					path: ['codeLanguages'],
					message: `Code language ${language} needs an annotated code region.`,
				});
			}
		}
		if (
			book.features.includes('multiple-columns') &&
			![...new Set(book.annotations.map(annotation => annotation.page))].some(page => {
				const columns = new Set(
					book.annotations
						.filter(annotation => annotation.page === page && annotation.column !== undefined)
						.map(annotation => annotation.column),
				);
				return columns.size >= 2;
			})
		) {
			context.addIssue({
				code: 'custom',
				path: ['annotations'],
				message: 'The multiple-columns category needs annotations for two columns on one page.',
			});
		}
	});

export const FidelityBenchmarkManifestSchema = z
	.strictObject({
		version: z.literal(2),
		splitId: z.string().min(1),
		frozenAt: z.iso.datetime(),
		randomSeed: z.string().min(1),
		runtimeLock: FidelityRuntimeLockSchema,
		books: z.array(FidelityBookSchema).min(8),
	})
	.superRefine((manifest, context) => {
		const ids = new Set<string>();
		const paths = new Set<string>();
		for (const [index, book] of manifest.books.entries()) {
			if (ids.has(book.id)) {
				context.addIssue({
					code: 'custom',
					path: ['books', index, 'id'],
					message: 'Book IDs must be unique.',
				});
			}
			ids.add(book.id);
			if (paths.has(book.pdfPath)) {
				context.addIssue({
					code: 'custom',
					path: ['books', index, 'pdfPath'],
					message: 'Each book must use a distinct PDF path.',
				});
			}
			paths.add(book.pdfPath);
		}

		const holdouts = manifest.books.filter(book => book.role === 'holdout');
		for (const [index, book] of manifest.books.entries()) {
			const selectedRandomPages = book.pageAudits
				.filter(audit => audit.sample === 'random')
				.map(audit => audit.page)
				.sort((left, right) => left - right);
			const expectedRandomPages = selectSeededRandomBodyPages(
				manifest.randomSeed,
				book.id,
				book.randomCandidatePages,
			);
			if (
				selectedRandomPages.length !== expectedRandomPages.length ||
				selectedRandomPages.some((page, pageIndex) => page !== expectedRandomPages[pageIndex])
			) {
				context.addIssue({
					code: 'custom',
					path: ['books', index, 'pageAudits'],
					message:
						'Random pages must equal the ten deterministic selections from reviewed body-page candidates.',
				});
			}
		}

		const holdoutKinds = new Set(
			holdouts.flatMap(book => (book.holdoutKind ? [book.holdoutKind] : [])),
		);
		for (const kind of FidelityBenchmarkHoldoutKindSchema.options) {
			if (!holdoutKinds.has(kind)) {
				context.addIssue({
					code: 'custom',
					path: ['books'],
					message: `The frozen holdout split needs a ${kind} book.`,
				});
			}
		}

		const allFeatures = new Set(manifest.books.flatMap(book => book.features));
		for (const feature of FidelityBenchmarkFeatureSchema.options) {
			if (!allFeatures.has(feature)) {
				context.addIssue({
					code: 'custom',
					path: ['books'],
					message: `The corpus is missing the ${feature} category.`,
				});
			}
		}
		if (!manifest.books.some(book => book.language === 'en')) {
			context.addIssue({
				code: 'custom',
				path: ['books'],
				message: 'Corpus needs an English book.',
			});
		}
		if (!manifest.books.some(book => book.language === 'pt')) {
			context.addIssue({
				code: 'custom',
				path: ['books'],
				message: 'Corpus needs a Portuguese book.',
			});
		}
		const codeLanguages = new Set(
			manifest.books.flatMap(book =>
				book.annotations.flatMap(annotation =>
					annotation.kind === 'code' && annotation.programmingLanguage
						? [annotation.programmingLanguage]
						: [],
				),
			),
		);
		if (codeLanguages.size < 2) {
			context.addIssue({
				code: 'custom',
				path: ['books'],
				message: 'Corpus needs code annotations in at least two programming languages.',
			});
		}
	});

export type FidelityBenchmarkManifest = z.infer<typeof FidelityBenchmarkManifestSchema>;
export type FidelityRuntimeLock = z.infer<typeof FidelityRuntimeLockSchema>;

export function fidelityRuntimeMismatchFields(
	expected: FidelityRuntimeLock,
	actual: FidelityRuntimeLock,
): Array<keyof FidelityRuntimeLock> {
	return (Object.keys(expected) as Array<keyof FidelityRuntimeLock>).filter(
		key => expected[key] !== actual[key],
	);
}

/** Parse a frozen, external corpus manifest without echoing private annotation text in errors. */
export function parseFidelityBenchmarkManifest(input: unknown): FidelityBenchmarkManifest {
	const parsed = FidelityBenchmarkManifestSchema.safeParse(input);
	if (parsed.success) return parsed.data;
	const details = parsed.error.issues
		.map(issue => `${issue.path.join('.') || 'manifest'}: ${issue.message}`)
		.join('; ');
	throw new Error(`Invalid fidelity benchmark manifest: ${details}`);
}
