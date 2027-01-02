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
const TEXT_BEARING_ANNOTATION_KINDS = new Set([
	'prose',
	'heading',
	'footnote',
	'caption',
	'code',
	'equation',
]);

const FidelityAnnotationBaseSchema = z.strictObject({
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
});

type FidelityAnnotationValue = z.infer<typeof FidelityAnnotationBaseSchema>;

function validateTableAnnotationCells(
	annotation: FidelityAnnotationValue,
	context: z.RefinementCtx,
): void {
	if (annotation.kind !== 'table' || !annotation.tableCells) return;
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

function validateFidelityAnnotation(
	annotation: FidelityAnnotationValue,
	context: z.RefinementCtx,
): void {
	if (
		TEXT_BEARING_ANNOTATION_KINDS.has(annotation.kind) &&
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
	validateTableAnnotationCells(annotation, context);
}

const FidelityAnnotationSchema = FidelityAnnotationBaseSchema.superRefine(
	validateFidelityAnnotation,
);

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

const FidelityBookBaseSchema = z.strictObject({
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
});

type FidelityBookValue = z.infer<typeof FidelityBookBaseSchema>;
type FidelityIssueContext = z.RefinementCtx;
type FidelityIssuePath = (string | number)[];

function addFidelityIssue(
	context: FidelityIssueContext,
	path: FidelityIssuePath,
	message: string,
): void {
	context.addIssue({ code: 'custom', path, message });
}

function validateBookRole(book: FidelityBookValue, context: FidelityIssueContext): void {
	if (book.role === 'holdout' && !book.holdoutKind) {
		addFidelityIssue(context, ['holdoutKind'], 'Holdout books require a holdout kind.');
	}
	if (book.role === 'development' && book.holdoutKind) {
		addFidelityIssue(context, ['holdoutKind'], 'Development books cannot have a holdout kind.');
	}
}

function validateHoldoutFeatures(book: FidelityBookValue, context: FidelityIssueContext): void {
	const features = new Set(book.features);
	if (
		book.holdoutKind === 'technical-scan' &&
		(!features.has('scanned') || (!features.has('mathematics') && !features.has('code')))
	) {
		addFidelityIssue(
			context,
			['holdoutKind'],
			'The technical-scan holdout needs a scanned math or code book.',
		);
	}
	if (
		book.holdoutKind === 'prose-scan' &&
		(!features.has('scanned') || (!features.has('fiction') && !features.has('prose-nonfiction')))
	) {
		addFidelityIssue(
			context,
			['holdoutKind'],
			'The prose-scan holdout needs a scanned fiction or prose nonfiction book.',
		);
	}
	if (book.holdoutKind === 'native-or-mixed' && !features.has('native-text')) {
		addFidelityIssue(
			context,
			['holdoutKind'],
			'The native-or-mixed holdout needs a native-text feature.',
		);
	}
}

function validateBookChapters(book: FidelityBookValue, context: FidelityIssueContext): void {
	const chapterIds = new Set<string>();
	let previousChapterStart = 0;
	for (const [index, chapter] of book.chapters.entries()) {
		if (chapter.endPage < chapter.startPage) {
			addFidelityIssue(
				context,
				['chapters', index, 'endPage'],
				'Chapter endPage must not precede startPage.',
			);
		}
		if (chapter.endPage > book.totalPages) {
			addFidelityIssue(
				context,
				['chapters', index, 'endPage'],
				'Chapter endPage must fall within the PDF.',
			);
		}
		if (chapterIds.has(chapter.id)) {
			addFidelityIssue(
				context,
				['chapters', index, 'id'],
				'Chapter IDs must be unique within a book.',
			);
		}
		chapterIds.add(chapter.id);
		if (chapter.startPage < previousChapterStart) {
			addFidelityIssue(
				context,
				['chapters', index, 'startPage'],
				'Chapter entries must be ordered by startPage.',
			);
		}
		previousChapterStart = chapter.startPage;
	}
}

function validateBookPageBounds(book: FidelityBookValue, context: FidelityIssueContext): void {
	for (const [index, page] of book.randomCandidatePages.entries()) {
		if (page > book.totalPages) {
			addFidelityIssue(
				context,
				['randomCandidatePages', index],
				'Random body-page candidates must fall within the PDF.',
			);
		}
	}
	for (const [index, annotation] of book.annotations.entries()) {
		if (annotation.page > book.totalPages) {
			addFidelityIssue(
				context,
				['annotations', index, 'page'],
				'Annotation page must fall within the PDF.',
			);
		}
	}
}

function collectAuditPages(
	book: FidelityBookValue,
	context: FidelityIssueContext,
): Map<number, 'random' | 'difficult'> {
	const auditPages = new Map<number, 'random' | 'difficult'>();
	for (const [index, audit] of book.pageAudits.entries()) {
		if (audit.page > book.totalPages) {
			addFidelityIssue(
				context,
				['pageAudits', index, 'page'],
				'Audited page must fall within the PDF.',
			);
		}
		if (auditPages.has(audit.page)) {
			addFidelityIssue(
				context,
				['pageAudits', index, 'page'],
				'Audited page numbers must be unique.',
			);
		}
		auditPages.set(audit.page, audit.sample);
	}
	return auditPages;
}

function validateAuditSampleCounts(book: FidelityBookValue, context: FidelityIssueContext): void {
	for (const sample of ['random', 'difficult'] as const) {
		const count = book.pageAudits.filter(audit => audit.sample === sample).length;
		if (count !== 10) {
			addFidelityIssue(
				context,
				['pageAudits'],
				`Each book needs exactly ten ${sample} page audits.`,
			);
		}
	}
}

function validateAnnotationAuditLinks(
	book: FidelityBookValue,
	auditPages: ReadonlyMap<number, 'random' | 'difficult'>,
	context: FidelityIssueContext,
): void {
	for (const [index, annotation] of book.annotations.entries()) {
		if (auditPages.get(annotation.page) !== annotation.sample) {
			addFidelityIssue(
				context,
				['annotations', index, 'sample'],
				'Every annotation must match an audited page and its sample category.',
			);
		}
	}
}

function validateAnnotationIdentity(book: FidelityBookValue, context: FidelityIssueContext): void {
	const annotationIds = new Set<string>();
	const pageOrders = new Set<string>();
	for (const [index, annotation] of book.annotations.entries()) {
		if (annotationIds.has(annotation.id)) {
			addFidelityIssue(
				context,
				['annotations', index, 'id'],
				'Annotation IDs must be unique within a book.',
			);
		}
		annotationIds.add(annotation.id);
		const pageOrder = `${annotation.page}:${annotation.order}`;
		if (pageOrders.has(pageOrder)) {
			addFidelityIssue(
				context,
				['annotations', index, 'order'],
				'Annotation order values must be unique on each page.',
			);
		}
		pageOrders.add(pageOrder);
	}
}

function validateAnnotationSampleCounts(
	book: FidelityBookValue,
	context: FidelityIssueContext,
): void {
	const sampleByPage = new Map<number, 'random' | 'difficult'>();
	for (const annotation of book.annotations) {
		const existingSample = sampleByPage.get(annotation.page);
		if (existingSample && existingSample !== annotation.sample) {
			addFidelityIssue(
				context,
				['annotations'],
				'A sampled page cannot be both random and difficult.',
			);
		}
		sampleByPage.set(annotation.page, annotation.sample);
	}
	for (const sample of ['random', 'difficult'] as const) {
		const distinctPages = new Set(
			book.annotations
				.filter(annotation => annotation.sample === sample)
				.map(annotation => annotation.page),
		);
		if (distinctPages.size < 10) {
			addFidelityIssue(context, ['annotations'], `Each book needs ten distinct ${sample} pages.`);
		}
	}
}

function validateAuditedPagesHaveAnnotations(
	book: FidelityBookValue,
	context: FidelityIssueContext,
): void {
	for (const [index, audit] of book.pageAudits.entries()) {
		if (!book.annotations.some(annotation => annotation.page === audit.page)) {
			addFidelityIssue(
				context,
				['pageAudits', index, 'page'],
				'Every audited page needs at least one source-region annotation.',
			);
		}
	}
}

function validateProseCharacterMinimum(
	book: FidelityBookValue,
	context: FidelityIssueContext,
): void {
	const proseKinds = new Set(['prose', 'heading', 'footnote', 'caption']);
	const proseCharacters = book.annotations.reduce((count, annotation) => {
		if (!proseKinds.has(annotation.kind) || annotation.referenceText === undefined) return count;
		return (
			count +
			Array.from(annotation.referenceText.normalize('NFC').replace(/\s+/gu, ' ').trim()).length
		);
	}, 0);
	if (proseCharacters < 10_000) {
		addFidelityIssue(
			context,
			['annotations'],
			'Each book needs at least 10,000 annotated prose characters.',
		);
	}
}

const REQUIRED_KIND_BY_FEATURE: Partial<
	Record<z.infer<typeof FidelityBenchmarkFeatureSchema>, string>
> = {
	code: 'code',
	mathematics: 'equation',
	footnotes: 'footnote',
};

function validateFeatureAnnotations(book: FidelityBookValue, context: FidelityIssueContext): void {
	for (const feature of book.features) {
		const requiredKind = REQUIRED_KIND_BY_FEATURE[feature];
		if (!requiredKind) continue;
		if (!book.annotations.some(annotation => annotation.kind === requiredKind)) {
			addFidelityIssue(
				context,
				['annotations'],
				`The ${feature} category needs at least one ${requiredKind} annotation.`,
			);
		}
	}
}

function validateCodeLanguages(book: FidelityBookValue, context: FidelityIssueContext): void {
	for (const language of book.codeLanguages) {
		const languageIsAnnotated = book.annotations.some(
			annotation => annotation.kind === 'code' && annotation.programmingLanguage === language,
		);
		if (!languageIsAnnotated) {
			addFidelityIssue(
				context,
				['codeLanguages'],
				`Code language ${language} needs an annotated code region.`,
			);
		}
	}
}

function pageHasTwoAnnotatedColumns(book: FidelityBookValue, page: number): boolean {
	const columns = new Set(
		book.annotations
			.filter(annotation => annotation.page === page && annotation.column !== undefined)
			.map(annotation => annotation.column),
	);
	return columns.size >= 2;
}

function validateMultipleColumns(book: FidelityBookValue, context: FidelityIssueContext): void {
	if (!book.features.includes('multiple-columns')) return;
	const pages = new Set(book.annotations.map(annotation => annotation.page));
	const hasTwoColumns = [...pages].some(page => pageHasTwoAnnotatedColumns(book, page));
	if (!hasTwoColumns) {
		addFidelityIssue(
			context,
			['annotations'],
			'The multiple-columns category needs annotations for two columns on one page.',
		);
	}
}

function validateFidelityBook(book: FidelityBookValue, context: FidelityIssueContext): void {
	validateBookRole(book, context);
	validateHoldoutFeatures(book, context);
	validateBookChapters(book, context);
	validateBookPageBounds(book, context);
	const auditPages = collectAuditPages(book, context);
	validateAuditSampleCounts(book, context);
	validateAnnotationAuditLinks(book, auditPages, context);
	validateAnnotationIdentity(book, context);
	validateAnnotationSampleCounts(book, context);
	validateAuditedPagesHaveAnnotations(book, context);
	validateProseCharacterMinimum(book, context);
	validateFeatureAnnotations(book, context);
	validateCodeLanguages(book, context);
	validateMultipleColumns(book, context);
}

const FidelityBookSchema = FidelityBookBaseSchema.superRefine(validateFidelityBook);

const FidelityBenchmarkManifestBaseSchema = z.strictObject({
	version: z.literal(2),
	splitId: z.string().min(1),
	frozenAt: z.iso.datetime(),
	randomSeed: z.string().min(1),
	runtimeLock: FidelityRuntimeLockSchema,
	books: z.array(FidelityBookSchema).min(8),
});

type FidelityManifestValue = z.infer<typeof FidelityBenchmarkManifestBaseSchema>;

function validateUniqueManifestBooks(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
	const ids = new Set<string>();
	const paths = new Set<string>();
	for (const [index, book] of manifest.books.entries()) {
		if (ids.has(book.id))
			addFidelityIssue(context, ['books', index, 'id'], 'Book IDs must be unique.');
		ids.add(book.id);
		if (paths.has(book.pdfPath)) {
			addFidelityIssue(
				context,
				['books', index, 'pdfPath'],
				'Each book must use a distinct PDF path.',
			);
		}
		paths.add(book.pdfPath);
	}
}

function samePageList(left: readonly number[], right: readonly number[]): boolean {
	return left.length === right.length && left.every((page, index) => page === right[index]);
}

function validateRandomPageSelections(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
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
		if (!samePageList(selectedRandomPages, expectedRandomPages)) {
			addFidelityIssue(
				context,
				['books', index, 'pageAudits'],
				'Random pages must equal the ten deterministic selections from reviewed body-page candidates.',
			);
		}
	}
}

function validateHoldoutKinds(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
	const holdouts = manifest.books.filter(book => book.role === 'holdout');
	const holdoutKinds = new Set(
		holdouts.flatMap(book => (book.holdoutKind ? [book.holdoutKind] : [])),
	);
	for (const kind of FidelityBenchmarkHoldoutKindSchema.options) {
		if (!holdoutKinds.has(kind)) {
			addFidelityIssue(context, ['books'], `The frozen holdout split needs a ${kind} book.`);
		}
	}
}

function validateCorpusFeatures(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
	const allFeatures = new Set(manifest.books.flatMap(book => book.features));
	for (const feature of FidelityBenchmarkFeatureSchema.options) {
		if (!allFeatures.has(feature)) {
			addFidelityIssue(context, ['books'], `The corpus is missing the ${feature} category.`);
		}
	}
}

function validateCorpusLanguagesAndCode(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
	if (!manifest.books.some(book => book.language === 'en')) {
		addFidelityIssue(context, ['books'], 'Corpus needs an English book.');
	}
	if (!manifest.books.some(book => book.language === 'pt')) {
		addFidelityIssue(context, ['books'], 'Corpus needs a Portuguese book.');
	}
	const codeLanguages = new Set(
		manifest.books.flatMap(book =>
			book.annotations.flatMap(annotation => {
				if (annotation.kind !== 'code' || !annotation.programmingLanguage) return [];
				return [annotation.programmingLanguage];
			}),
		),
	);
	if (codeLanguages.size < 2) {
		addFidelityIssue(
			context,
			['books'],
			'Corpus needs code annotations in at least two programming languages.',
		);
	}
}

function validateFidelityManifest(
	manifest: FidelityManifestValue,
	context: FidelityIssueContext,
): void {
	validateUniqueManifestBooks(manifest, context);
	validateRandomPageSelections(manifest, context);
	validateHoldoutKinds(manifest, context);
	validateCorpusFeatures(manifest, context);
	validateCorpusLanguagesAndCode(manifest, context);
}

export const FidelityBenchmarkManifestSchema =
	FidelityBenchmarkManifestBaseSchema.superRefine(validateFidelityManifest);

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
