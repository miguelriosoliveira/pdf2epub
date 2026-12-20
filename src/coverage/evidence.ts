import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadAllPageDocuments, readBookManifest } from '../markdown/page-serializer.ts';
import { analyzeBookLayout } from './layout-context.ts';
import {
	persistReconciliationPages,
	reconcileCheckpoint,
	sourceInventoryFromBookLayout,
	transformationInputFromWorkspace,
} from './matcher.ts';
import {
	type CoverageManifest,
	CoverageManifestSchema,
	type CoveragePage,
	type SourceInventoryInput,
} from './model.ts';
import { inspectWorkspaceCoverage, verifyLegacyWorkspaceFromSource } from './provenance.ts';
import { writeSourceInventory } from './store.ts';

export type RefreshWorkspaceEvidenceOptions = {
	sourcePdfOverride?: string;
	dpi?: number;
	verifierVersion?: string;
};

export type RefreshWorkspaceEvidenceResult =
	| {
			ok: true;
			manifest: CoverageManifest;
			inventory: SourceInventoryInput;
			pages: CoveragePage[];
	  }
	| {
			ok: false;
			reason: 'source-unavailable' | 'damaged' | 'no-scanned-pages' | 'source-inspection-failed';
			details: string;
	  };

function readExistingManifest(bookDir: string): CoverageManifest {
	const raw: unknown = JSON.parse(readFileSync(join(bookDir, 'coverage', 'manifest.json'), 'utf8'));
	return CoverageManifestSchema.parse(raw);
}

export async function refreshWorkspaceEvidenceFromSource(
	bookDir: string,
	options: RefreshWorkspaceEvidenceOptions = {},
): Promise<RefreshWorkspaceEvidenceResult> {
	const initialInspection = inspectWorkspaceCoverage(bookDir);
	if (initialInspection.status === 'damaged') {
		return {
			ok: false,
			reason: 'damaged',
			details: `Coverage store is damaged (${initialInspection.details}).`,
		};
	}

	if (initialInspection.status === 'legacy') {
		const initialized = await verifyLegacyWorkspaceFromSource(bookDir, options);
		if (!initialized.ok) {
			return {
				ok: false,
				reason: initialized.reason === 'not-legacy' ? 'damaged' : initialized.reason,
				details: initialized.details,
			};
		}
	}

	const inspection = inspectWorkspaceCoverage(bookDir);
	const manifest =
		inspection.status === 'current'
			? inspection.manifest
			: initialInspection.status === 'legacy'
				? readExistingManifest(bookDir)
				: readExistingManifest(bookDir);

	const bookManifest = readBookManifest(bookDir);
	const sourcePdf = options.sourcePdfOverride ?? bookManifest.sourcePdf;
	if (!existsSync(sourcePdf)) {
		return {
			ok: false,
			reason: 'source-unavailable',
			details: `Source PDF is not available at ${sourcePdf}.`,
		};
	}
	const pages = loadAllPageDocuments(bookDir);
	const selectedPages = pages.map(page => page.frontmatter.page).sort((a, b) => a - b);
	if (selectedPages.length === 0) {
		return {
			ok: false,
			reason: 'no-scanned-pages',
			details: 'Workspace contains no scanned pages to verify.',
		};
	}

	let layout: Awaited<ReturnType<typeof analyzeBookLayout>>;
	try {
		layout = await analyzeBookLayout(sourcePdf, {
			pages: selectedPages,
			...(options.dpi !== undefined ? { dpi: options.dpi } : {}),
		});
	} catch (error) {
		return {
			ok: false,
			reason: 'source-inspection-failed',
			details: `Could not inspect source PDF: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	const inventory = sourceInventoryFromBookLayout(layout);
	const transformation = transformationInputFromWorkspace(bookDir, selectedPages);
	const reconciled = reconcileCheckpoint('transformation', inventory, transformation);
	const reconciledPages = persistReconciliationPages({
		bookDir,
		manifest,
		result: reconciled,
		...(inventory.printedLabels ? { printedLabels: inventory.printedLabels } : {}),
	});
	writeSourceInventory(bookDir, manifest, inventory);

	return {
		ok: true,
		manifest,
		inventory,
		pages: reconciledPages,
	};
}
