# pdf2epub verification feature map

Run `pnpm verify:pdf2epub` from the repository root to exercise the stable
deterministic path described here. The command uses the real CLI handlers and
review server, but supplies a redistributable synthetic OCR provider so no
private PDF or model download is required.

## User flows

| Flow               | Stable entry point                                                                                               | Expected observable result                                                                                                    | Automated evidence                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Scan               | `pdf2epub scan <pdf> -o <bookDir>`                                                                               | Creates `book.json`, page Markdown and the first-page cover asset; status and confidence reflect recognized pages             | Captured CLI output, generated workspace and scan step duration                                                           |
| Status             | `pdf2epub status <bookDir>`                                                                                      | Reports book metadata, OCR engine, scanned/clean/review counts and coverage state                                             | Captured status output with the exact book and one-page fixture                                                           |
| Review             | `pdf2epub review <bookDir> --port 0`                                                                             | Serves the review shell, book overview, page Markdown, preview rendering and page image                                       | Saved `review.html`; HTTP checks for `/`, `/api/book`, `/api/pages/1`, `/api/preview`, `/api/pages/1/image`               |
| Build              | `pdf2epub build <bookDir> -o <file.epub>`                                                                        | Creates an EPUB 3 archive only when the publication policy allows it                                                          | Saved EPUB; package status, errors, spine, navigation targets and assets in `evidence.json`                               |
| Fidelity benchmark | `pnpm eval:fidelity --print-runtime` then `pnpm eval:fidelity --manifest <private.json> --report <private.json>` | Locks the runtime, runs the default conversion on a frozen external corpus and fails when a holdout misses release thresholds | Manifest, seeded-page, runtime-lock and privacy-guard tests; a baseline needs the private corpus and reviewed annotations |

## Stable review controls

The generated review page exposes these visible controls:

| Control                                                  | Expected behavior                                                                         |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `Prev Page` / `Next Page`                                | Select the adjacent scanned page without discarding unsaved edits                         |
| Page selector                                            | Selects a scanned page; flagged pages are visually marked                                 |
| `Next Flagged`                                           | Selects the next page requiring review                                                    |
| `Edit` / `Preview`                                       | Switches between source Markdown and rendered preview                                     |
| `Save Markdown`                                          | Persists the current Markdown and recalculates page statistics                            |
| `Mark Reviewed`                                          | Marks the page reviewed                                                                   |
| `Compare OCR` / `Accept Block` / `Repair Block with LLM` | Follow flagged-block workflows; repair remains opt-in because it may call a paid provider |

The deterministic verifier checks route availability without mutating saved page
content. When visual layout or client-side interactions change, also open the
saved review HTML in a browser and retain a screenshot with the run evidence.

## EPUB inspection

The verifier delegates archive inspection to `parsePackagedEpub`, so it checks:

- ZIP readability and the required `application/epub+zip` mimetype;
- `META-INF/container.xml` and the declared OPF package document;
- OPF manifest and non-empty spine;
- EPUB 3 navigation and chapter targets;
- XHTML chapter structure, tag balance and referenced assets;
- publication-specific package integrity and private-provenance checks.

A valid ZIP alone is not sufficient; the package parser must report
`packageStatus: "valid"` with zero errors.

## Synthetic fixture

The verifier's provider returns one English page with a heading, paragraph and
high-confidence recognition data. The real scan writer converts that to page
Markdown and generates the first-page cover from a valid one-pixel PNG. The
fixture is intentionally model-agnostic:

- it proves command wiring, workspace serialization, review serving and EPUB
  packaging;
- it does not prove OCR transcription quality, model setup or hardware
  integration.

Real OCR remains a proportional integration check. Use `pnpm test:vision` on
macOS and the applicable model setup for changes that affect those boundaries.
Do not add private PDFs, derived private text or OCR model weights here.

## Coverage storage

The one-page fixture exercises individual `coverage/page-NNNN.json` records.
For multi-page workspaces, the first complete write installs `coverage/pages.json`
and then sets `pageStorage` to `"snapshot-v1"` in `coverage/manifest.json`.
When a rescan changes the manifest, it writes the inactive snapshot first and
then switches the manifest. The alternate file is `coverage/pages-alt.json`
with `pageStorage` set to `"snapshot-v1-alt"`. The selector leaves the evidence
fingerprint unchanged. A missing or invalid snapshot root/header blocks all
verification, even if another snapshot or individual records remain. A record
outside the active selection or without a readable page number also fails
closed globally. If one selected record is invalid but its page number is
readable, other current pages remain available for page-level reads and
updates. That page remains unverified, so whole-book publication is still
blocked. Partial updates preserve an untouched damaged record. An incremental
scan of the damaged page rebuilds the active snapshot and preserves other
records only when their evidence still matches current Markdown and assets.
Status diagnostics identify usable pages and pages that need repair or review.
The verifier does not fall back to the inactive snapshot or to individual
records left from before migration.

Run `pnpm test test/coverage/store.test.ts test/coverage/provenance`
to check migration, failed replacements, single-page edits and incremental scans.
These cases need multiple pages and controlled file failures beyond the CLI fixture.

## Evidence and cleanup

The default artifact root is
`.cache/verify-pdf2epub/<timestamp>-<short-head-sha>/`. Each run writes:

| Artifact        | Purpose                                                                                                                   |
| --------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `evidence.json` | Versioned schema with head/base SHAs, working-tree content hash, flow durations/output, package summary and cleanup state |
| `run.log`       | Captured output for scan, status, review and build                                                                        |
| `review.html`   | Rendered review application entry point                                                                                   |
| `output.epub`   | Produced archive available for independent inspection                                                                     |

The generated workspace is created below the OS temporary directory and removed
when the run finishes. `--keep-workspace` is a debugging exception: it preserves
only the printed verifier-owned path. Never use this verifier to delete or
replace `books/`, source PDFs or an unrelated workspace.

## Maintenance contract

Update this file and the verifier together when commands, routes, controls,
manifest fields, evidence fields or EPUB expectations change. A change is
complete only when:

1. the deterministic verifier passes;
2. focused regression tests cover the changed seam;
3. canonical checks pass;
4. model/UI-specific checks are run or explicitly marked inapplicable.
