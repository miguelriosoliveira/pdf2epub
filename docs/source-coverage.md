# Source coverage: from visible PDF to packaged EPUB

Approved design for [story 01](https://github.com/miguelriosoliveira/pdf2epub/issues/9)
in the [fidelity-first conversion epic](https://github.com/miguelriosoliveira/pdf2epub/issues/8).
This is a contract for implementation, not a claim that the current converter
meets it. The linked issues track delivery. See the [fidelity review](fidelity-review.md)
for the failures that motivated it.

## What the reader can expect

Every meaningful part of the selected PDF appears once, in a usable reading
order, without proofreading. **Transcribe the visible page, including the
author's mistakes.** Do not fix a printed typo, complete broken code or infer
what an equation ought to say. A hidden text layer and model agreement are
evidence, not authority.

Coverage answers **whether content survived**. A missing sentence is a coverage
failure; three mistranscribed words in an otherwise complete paragraph are a
transcription failure. A `verified` region is not necessarily character-perfect.
OCR confidence, human review, coverage and reflowability are separate measures.
Neither a `clean` page nor a valid ZIP proves that the book is complete.

### Preserve by default

- Include covers, title pages, dedications, copyright, footnotes, marginalia,
  handwritten annotations, captions, illustrations, dividers, advertisements
  and intentional repetition. A unique footer note is not a running footer.
- Ignore blank paper, proven scanner noise, binding/crop marks and repeated
  running matter only when supported by evidence. Printed folios may leave
  the reading flow; retain the mapping to PDF pages and printed labels.
  Record each exclusion and its reason. Repetition alone is insufficient.
  Until stronger evidence establishes that recurrent margin text is disposable,
  preserve it as an ambiguous source region rather than excluding it.
- Fonts, wrapping and placement may change. Preserve meaningful indentation,
  blank lines, color, shading, underlines, strikeouts, alignment, rules and
  spatial relationships. When unsure whether a mark matters, keep it.
- Side-by-side examples may become successive blocks if the comparison still
  works. Preserve their spatial relationship when position conveys meaning.
  Verify order constraints, not identical coordinates or one arbitrary ordering.

## Independent inventory

Run local analysis on every selected page, including high-confidence pages.
Use rendered pixels, geometry and available native text/vector/image positions
independently of the first OCR output. Reconcile native objects with visible
ink; do not treat invisible text as book content. Apply the same contract to
native, scanned and mixed PDFs. No new model, cloud service or manual setup
is required for coverage. Prefer deterministic techniques and existing tools;
justify additional dependencies with representative measurements.

1. **Page:** identify columns, margins, rotation, layout and reading paths.
2. **Region:** record the page, stable identity, normalized bounds, kind,
   reading order and relationships of each meaningful area.
3. **Detail:** retain evidence of individual lines, rows, visual marks and
   components. A large box can cover twelve lines while returning only eight.

Infer recurring layouts across the book, including alternating headers, page
numbering, chapter openings, typical text dimensions and changes between
sections. For partial scans, lightweight local inspection of adjacent or
representative pages is allowed. Never export unselected content, count it
as missing or require a full-book OCR pass for a range.

## Reconcile in both directions

At **extraction**, compare the independent inventory to recognized content.
At **transformation**, verify the persisted Markdown, edits, reflow, chapter
grouping and stitched content. At **packaging**, read the actual EPUB spine,
XHTML, navigation and assets. Do not substitute the builder's input for its
output. Attribute a discrepancy to the earliest failing checkpoint.

- Source to output: find missing regions and portions, clipped assets, order
  inversions and lost relationships. Output to source: find unsupported text,
  accidental duplicates and misplaced output, even on blank pages.
- Track many-to-many relationships, including the exact contributing portions.
  A paragraph stitched across three pages must retain all three origins.
  One figure and caption may become separate items. Repeated text at distinct
  source locations is not a duplicate. An output-only finding must be
  representable without inventing a source box.
- Identify generated navigation, accessibility descriptions and draft notices
  explicitly. They do not count as recovered content or unsupported book text.
- Geometry proposes a match; verify it with independent evidence. Consider
  source line counts and text extent, visible structure, trustworthy native
  text and targeted readings. Conflicting evidence prevents verification.
  No aggregate percentage can excuse a missing small region.

### Checks by kind

- **Prose:** lines, extent, boundaries, missing sentences, columns, footnote
  anchors and continuity between pages.
- **Code:** physical lines, significant whitespace, printed numbering, blank
  rows and page joins. Do not infer an extra brace from syntax.
- **Tables:** rows, columns, spans, intentionally empty cells and meaningful
  marks. Equal cell text does not prove two differently marked grids equivalent.
- **Equations:** complete bounds, fractions, operators, indices and vertical
  grouping. Distinguish an omitted component from a misread glyph.
- **Figures:** crop edges, labels, arrows, connectors, surrounding prose and
  caption relationships, including captions on the following page.
- **Headings:** opening numerals, hierarchy, correct section and navigation
  target. Check that an explanation still precedes its example when required.

## Evidence and storage

`src/coverage/` owns a common contract. OCR engines supply observations, not
publication decisions. Integrate MinerU with targeted GLM-OCR first, then
Apple Vision and Tesseract. Engines without an integrated verifier must not
claim coverage. Keep evidence local, outside editable Markdown and the EPUB.

```text
book.json
pages/page-0001.md
pages/figures/
.coverage-enabled               records prior coverage even if evidence is lost
coverage/manifest.json          PDF, selection, engine, settings, versions and active page store
coverage/source-inventory.json  independent source inventory
coverage/workspace-state.json   last reconciled text, asset digests and page joins
coverage/page-0001.json         individual page record before migration
coverage/pages.json             complete snapshot of selected page records
coverage/pages-alt.json         alternate snapshot for selection changes
coverage/report.json            derived summary, never the authority for publication
```

Use 1-based PDF pages and visible-page rectangles measured from the top left
in normalized coordinates. Keep printed labels separate. Preserve source IDs
through edits and joins, independently of mutable Markdown positions. Retain
original readings needed to compare changes, including for unflagged blocks.
Do not rely on synthetic coordinates assigned when reading old Markdown.
Validate persisted records at the boundary. A missing, stale, mismatched,
malformed or unsupported record cannot certify coverage.

Bind evidence to source bytes, relevant settings, algorithm versions and
contributing content. A replaced PDF invalidates source evidence even at the
same path. Recheck an edited region and dependent relationships, including
neighbors across a join, without discarding unrelated verified work. A style
change need not rerun OCR. A verifier change invalidates affected checks, not
usable recognition data. Preserve previous evidence and human edits on retry.
Keep renders, masks, model archives and reproducible diagnostic crops temporary.

### Page storage and rollback

Until the first complete multi-page write, the verifier reads individual
`page-NNNN.json` records. That write validates the batch, atomically replaces
`pages.json`, then sets `pageStorage` to `"snapshot-v1"` in the manifest. Each
record retains its regions, observations, contributors, links, findings and
recovery history. Storage changes alone leave evidence fingerprints intact.
A complete rescan with a changed manifest can also switch to a snapshot,
including for a one-page workspace after recognition settings change.

Workspaces using an older coverage verifier remain unverified until their source
evidence is refreshed. Run `pnpm start verify <bookDir>` with the original PDF
available to rebuild the inventory and migrate the verifier version.

An incremental scan that changes the selection writes the complete replacement
to the inactive file, alternating between `pages.json` and `pages-alt.json`,
then atomically switches the manifest. The source inventory and workspace
state are each replaced separately. An interrupted update can leave them out
of sync. The verifier isolates an invalid or stale record when its selected
page number is readable. Other current pages remain available for page-level
reads and updates. The affected page stays unverified, and whole-book
publication remains blocked while any selected page is invalid, stale or
missing. Page-level reads report each selected record independently. An
incremental scan of a damaged page rebuilds the active snapshot, preserving
other records only when their evidence still matches current Markdown and
assets. Status diagnostics list usable pages and pages needing repair or
review. Partial page updates preserve an untouched damaged record. The
verifier never falls back to individual records left from before migration or
to an inactive snapshot.

If the snapshot JSON or header is unreadable, a malformed record has no
recoverable page number, or a record names a page outside the active selection,
the store fails closed as a whole. Restore a complete workspace backup. If the
manifest or source identity is damaged, do not mix old coverage files with a
new source; restore the backup or create a fresh workspace and rescan from the
source PDF.

Updating one page rewrites the full snapshot. Recovery saves completed pages
together on normal completion or a systemic stop. An interrupted page cannot
change the evidence saved for earlier pages. During a partial write in the
legacy format, each record reflects the evidence available when its page
finished, and the result identifies which writes committed. An abrupt exit
before persistence can lose progress. Migration leaves individual records on disk. Older
readers reject the new manifest, so keep a copy of the complete workspace
before migration if a downgrade may be necessary.

Use one writer per workspace. A snapshot replacement is atomic, but the
read and merge before it run without a cross-process lock. Concurrent
commands writing the same workspace can overwrite each other's changes.

### Region dispositions

- `verified`: independent checks support complete representation.
- `preserved`: a readable original image was verified against its source.
- `excluded`: an allowed exclusion is documented with its reason.
- `user-modified`: the reader explicitly acknowledged an intentional difference,
  including removal. A file edit or a cleared review flag is not acknowledgement.
- `uncertain`: a possible match lacks sufficient supporting evidence.
- `missing`: expected content has no representation.
- `conflicting`: contradictory evidence, duplication, clipping or order damage.
- `unverified`: verification has not run or the evidence is no longer valid.

Record unmatched output separately. Preserve its output location and candidate
page when known. Old workspaces without coverage support remain readable and
exportable as **unverified** under their existing review rules. Offer
non-destructive verification when the source is available. Losing evidence
in a coverage-enabled workspace must not restore the legacy exemption.

## Recovery and publication

Prefer an unnecessary investigation to silent loss. Recheck the smallest
affected area first; widen only for context or boundaries. Try at most three
distinct local strategies per unresolved region, stopping on success or when
no new evidence is available. Options include higher resolution, contrast or
deskew, separating overlaps, wider context, a secondary reading, native text
and geometric reconstruction. Never guess based on plausibility.

Log the page, area, checkpoint, reason, attempts, observations, outcome and
next action. Reverify affected links. A verified recovery does not require
manual approval. Hand unresolved bounds and context to image fallback, then
check the replacement and surrounding content again. Continue past local
failures without modal prompts. Stop early on systemic failures such as an
inaccessible source or exhausted storage.

For new conversions in every fidelity mode:

1. Publish normally only when all required checks are current, every meaningful
   region has one of the first four dispositions, there are no unresolved
   output findings and other applicable quality gates pass. A verified crop
   needs no individual approval. Missing fallback support is not an exemption.
2. Otherwise explain what remains unresolved and offer **explicit draft export**
   if a valid archive can be built. Place accessible, visibly generated notices
   at unresolved locations with the source page and reason. Never present a
   draft as complete. Successful exports contain no failure notices.
3. Summarize pages, chapters, accounted-for content, selectable prose,
   preserved image regions, unresolved findings and optional comparisons.
   Keep technical evidence in details. Never advertise an accuracy percentage
   inferred from model confidence or coverage.

For otherwise complete books, use the estimated share of ordinary prose
retained as selectable text. At least 95% means normal reflow, 80% to below
95% warrants a reduced-reflow warning, and below 80% means limited conversion.
Exclude genuinely visual matter; do not count rasterized prose as selectable.
Report unavailable or inapplicable measures explicitly. These provisional
bands describe reading experience, not the stricter benchmark release gates.

## Acceptance and measurement

Author reference regions, ordering constraints, exclusions, relationships,
visual marks and continuations from the original PDF **before** viewing OCR
results. No production rule may depend on a book, page number, known example
or expected answer. Keep private PDFs, derived text, crops, EPUBs and reference
annotations local. Publish only redistributable fixtures and aggregate results.

Normal CI runs deterministic unit and integration tests without OCR weights.
Include faint diagrams, isolated equations, a one-word page, noisy blanks,
two columns, empty cells, a three-page listing, footnotes below rules, a
next-page caption, repeated prose, unique footers, a corrupt hidden text
layer and an illustration whose embedded text must not appear twice.

Inject failures independently at the applicable checkpoints: remove a region,
sentence, interior line, formula, table row or packaged asset; duplicate a
listing, truncate a figure, swap columns, invent text on a blank page, lose
a visual mark, misclassify an exclusion or break a cross-page join. Assert
the category and location even at maximum OCR confidence. Include intact
controls and legal reflows. Test the detector against ground truth separately
from testing whether the matcher noticed a missing output.

- Detect every injected critical failure. Require zero observed critical
  misses in the audited reference set. This is not a guarantee on unseen books.
- Per content type, divide correctly converted reference regions unnecessarily
  investigated, and those still incorrectly unresolved after recovery, by all
  correctly converted reference regions. Initial ceilings: 5% and 1%
  respectively. Count regions, not attempts. Report numerators, denominators
  and absent categories. Once fallback is integrated, require zero unnecessary
  mandatory interventions on supported end-to-end fixtures.
- Compare the same workload, machine, settings and cached models with and
  without verification. Target at most 50% extra wall time. Separate ordinary
  checks from exceptional recovery; measure peak memory and temporary disk.
  Bound page buffers rather than holding a book of full renders. Report
  performance misses; never trade away critical checks to meet the budget.
- Run real-model evaluations separately on compatible hardware before release.
  Record limitations, false positives and misses. Validate provisional targets
  against the independent benchmark before treating them as permanent.

### Offline reference fixtures

Run `pnpm test test/coverage/fixtures.test.ts` to check the harness. Regenerate
the [original PDFs](../test/fixtures/coverage/) with
`node test/fixtures/coverage/generate.ts`. `notes.pdf` has five native pages;
`signals.pdf` has four pages including scans and a diagram whose invisible
text reverses the visible arrow. When changing artwork, inspect the rendered
pages and update `reference.ts` by hand, never from OCR output.

For inventory tests, give the detector only the PDF and compare its results
with `reference()` and `relationships`. For reconciliation tests, iterate
`scenarios` in `cases.ts` and call `exercise(scenario)` in `checkpoints.ts`.
It returns maximum-confidence block observations, transformed Markdown and
an in-memory EPUB. Only the named checkpoint and downstream artifacts change.
Compare findings against `scenario.expected` and `scenario.checkpoint`.
For unmatched text, `expected.output` identifies the artifact and unique
text to locate without inventing a source region. Use `controlRun('notes')`
or `controlRun('signals')` for intact controls and `controlRun('reflowed-notes')`
to rewrap prose while leaving the extraction unchanged.
Fixture IDs are test handles, not matching evidence. Passing these harness
tests proves the defects were injected, not that the converter detects them.

### Offline qualification

Run the following checks from the repository root. For
[issue #71](https://github.com/miguelriosoliveira/pdf2epub/issues/71), use the
same machine and revision for three independent 20-pair runs. The default
report measures 10 pairs; use 20 pairs for comparison.

```sh
pnpm test test/coverage/metrics.test.ts test/coverage/benchmark-workload.test.ts
pnpm eval:coverage
mkdir -p .cache/issue-71
pnpm eval:coverage -- --iterations 20 --json --output ".cache/issue-71/run-1-$(date -u +%Y%m%dT%H%M%SZ).json"
pnpm eval:coverage -- --iterations 20 --json --output ".cache/issue-71/run-2-$(date -u +%Y%m%dT%H%M%SZ).json"
pnpm eval:coverage -- --iterations 20 --json --output ".cache/issue-71/run-3-$(date -u +%Y%m%dT%H%M%SZ).json"
```

Each report records the HEAD SHA, whether the worktree is dirty, a SHA-256 of
the tracked diff and untracked files, and the environment and fixture details.
`--output` creates the file exclusively, so a repeated run cannot overwrite
prior evidence. All three reports must have the same source-revision identity.
A run that misses the confidence gate still saves its report and exits
non-zero; continue the remaining runs and retain every result.

Both sides write the same workspace and build an EPUB from `notes-50.pdf`,
a generated 50-page fixture with a distinct `Section NNN` on each page. The
offline run uses prepared observations and excludes OCR. After two warmup
pairs the process is warm and the OS page cache is uncontrolled. Each pair
runs verification off, then on. The enabled run inventories all 50 pages,
reconciles extraction and transformation, persists production evidence and
verifies the packaged EPUB during publication. The final archive also gets
an independent check outside timing.

The smaller cleared fixtures supply the inventory audit, fault injections
and a separate exceptional recovery measurement. For each pair, add that
recovery time to the ordinary check cost (the on-minus-off difference,
floored at zero), then divide by that pair's baseline. Report the median,
median absolute deviation, p90 and deterministic 95% paired percentile-
bootstrap interval for those ratios. A run passes the **50% ceiling** only
when the interval's upper bound is at most 50%; fewer than two pairs or an
interval crossing the ceiling is inconclusive and fails the gate. Treat the
three-run qualification as passing only when all three runs meet that gate.
The confidence rule does not relax detection of all 36 injected failures,
the per-kind false-alarm limits, bounded render buffers or mandatory
publication checks. Keep the same workload and all checks in every comparison.

### Performance investigation for publication

At `884a6c0` the 20-pair run measured 44.81 ms off, 93.58 ms on and 49.74 ms
added (median absolute deviation 8.66 ms), or **111.0% overhead**. Persisting
page evidence alone took 23.43 ms, more than the 22.40 ms budget. The
coverage store occupied 265,713 bytes. A single validated snapshot reduces
file replacements and lets a reader load the batch once per operation.
The trade-offs for edits and downgrades are described under
[page storage and rollback](#page-storage-and-rollback).

A separate 25-pair CPU profile recorded 44 self samples in `alignTokens`
and 36 in `getAttr` and `escapeRegExp` combined. Exclude profiled runs from
timing comparisons. Reproduce the profile separately with
`node --cpu-prof --cpu-prof-dir=.cache/issue-71 scripts/eval-coverage.ts --iterations 25`.

- Identical token sequences can bypass general alignment. Stop searching
  candidates only at a perfect same-kind text match. Cache tokens by kind
  and text within one checkpoint, keeping raw tables separate from normalized
  cells to avoid changing matches.
- Reuse regular expressions only for fixed attribute names. Parse each
  archive afresh so changed links and assets still surface.
- Reuse a workspace inspection only when it is current, fully verified and
  the PDF fingerprint matches. A changed or unreadable source forces a
  refresh. Every enabled build still verifies the actual archive.

Publication renders the Markdown bytes already read for coverage inspection
when the source and page fingerprints match. A refresh reads the workspace
again. The package check still validates the archive, source content and
assets. It skips the diagnostic chapter trace there because the publication
policy does not consume that trace.

On `2f0168c`, the upper confidence bounds from three 20-pair runs were
65.3%, 49.6% and 60.4%. A follow-up 65-pair CPU profile on the same revision
again identified reconciliation and token alignment among the most frequent
project functions. Most rename samples came from writing the same 50 Markdown
pages on both sides. The follow-up optimization leaves those writes untouched.
It limits extraction geometry proposals to measured output boxes, skips
already claimed prefixes in reading order, and avoids alignment when the
shorter token sequence cannot cover 72% of the longer sequence. The later
checks still reconcile splits and joins and report unmatched output.

The qualification command uses the system Git at `/usr/bin/git` on the macOS
and Linux qualification hosts to record the source revision.

### Warm-model qualification

Before release, warm each applicable local OCR engine and any secondary
model on compatible hardware. Compare verification off and on with identical
inputs, page selection and settings. Record the revision, Node and model
versions, hardware, OS, scan time, ordinary checks, exceptional recovery,
packaging, peak RSS and heap, temporary disk, store size and per-kind counts.
Report unavailable measurements and unmet targets separately from offline
qualification. Keep private PDFs, derived text, crops, annotations, workspace
Markdown, coverage records and EPUBs local. Share only cleared fixtures and
aggregate results.

## Ownership and rollout

Deliver focused, tested PRs. Start in observation mode for development, then
enforce coverage before declaring this story complete. There is no permanent
reader-facing switch to bypass coverage. The verifier must be testable without
the fallback generator. It owns detection, coordination, verification and the
publication decision, not every repair or product feature.

### Delivery sequence

1. [Domain model and persistence](https://github.com/miguelriosoliveira/pdf2epub/issues/17)
2. [Independent fixtures and failure injection](https://github.com/miguelriosoliveira/pdf2epub/issues/18)
3. [Source-region detection](https://github.com/miguelriosoliveira/pdf2epub/issues/19)
4. [Book-wide layout and exclusions](https://github.com/miguelriosoliveira/pdf2epub/issues/21)
5. [OCR provenance and edits](https://github.com/miguelriosoliveira/pdf2epub/issues/20)
6. [Bidirectional reconciliation](https://github.com/miguelriosoliveira/pdf2epub/issues/22)
7. [Content-specific verification](https://github.com/miguelriosoliveira/pdf2epub/issues/23)
8. [Recovery coordination](https://github.com/miguelriosoliveira/pdf2epub/issues/25)
9. [Packaged EPUB verification](https://github.com/miguelriosoliveira/pdf2epub/issues/24)
10. [Reports and publication policy](https://github.com/miguelriosoliveira/pdf2epub/issues/26)
11. [Acceptance and performance evaluation](https://github.com/miguelriosoliveira/pdf2epub/issues/27)

Related stories own [image generation](https://github.com/miguelriosoliveira/pdf2epub/issues/11),
the [held-out benchmark](https://github.com/miguelriosoliveira/pdf2epub/issues/10),
[character fidelity](https://github.com/miguelriosoliveira/pdf2epub/issues/12),
[reader testing](https://github.com/miguelriosoliveira/pdf2epub/issues/13),
[one-action setup and conversion](https://github.com/miguelriosoliveira/pdf2epub/issues/15)
and [job resumption and optimization](https://github.com/miguelriosoliveira/pdf2epub/issues/14).
