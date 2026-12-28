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
claim coverage. Keep evidence local, outside editable Markdown and the EPUB:

```text
book.json
pages/page-0001.md
pages/figures/
coverage/manifest.json     version, PDF fingerprint, selection, engine/config and verifier versions
coverage/page-0001.json    source regions, evidence, output links, findings and recovery history
coverage/report.json       derived summary, never the authority for publication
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

### Qualification and real-model evaluation protocol

Normal CI runs deterministic offline qualification without model weights:

- `pnpm test test/coverage/metrics.test.ts` — asserts zero observed critical misses across the independent inventory audit and all injected failure scenarios, per-kind false-investigation (`<= 5%`) and false-unresolved (`<= 1%`) ceilings with absent categories reported, zero unnecessary human interventions on supported controls, bounded page render buffers, separate check vs. recovery overhead measurement, and active mandatory enforcement.
- `pnpm run eval:coverage` (or `pnpm run eval:coverage -- --json`) — prints build/node/verifier versions, denominators, per-kind false-alarm rates, render buffer bounds, overhead comparison, and explicitly tracked unmet targets without relaxing fidelity checks.

The offline overhead benchmark generates `notes-50.pdf` from the existing
varied notes material, adding a unique `Section NNN` identifier to every page.
It uses 2 warmup pairs and 10 measured verification-off/on pairs by default.
Override the measured pair count with `pnpm eval:coverage -- --iterations 20`.
The report includes per-run wall times, medians, median absolute deviation
(MAD), min/max range, hardware, Node version, fixture page and byte counts,
phase timings, and stated model and operating-system cache state. Inventory,
workspace, reconciliation, persistence, EPUB build, and mandatory package
verification all exercise the generated 50-page fixture. The remaining
independent audits still use the smaller cleared fixtures.

### Performance investigation for publication

Initial three-pair profiling showed roughly 4.2–4.6 ms with verification off
and 23–24 ms with it on. The publication boundary spent about 12–15 ms in
`prepareWorkspaceInspection` for already-current evidence. Most of that time
came from re-running reconciliation, local recovery coordination, and evidence
persists after the existing inspection had already established that every
region was verified. For a `current` inspection with no unresolved regions or
output findings, the boundary now checks that the source PDF fingerprint still
matches the manifest and reuses the inspection. A missing, changed, unreadable,
or otherwise unverifiable source keeps the full refresh path; package
verification still runs for every generated EPUB.

After that change, a 10-pair run measured 4.00 ms baseline and 10.67 ms with
verification (167.2% added, still above the 50% target). A batch page writer
then removed repeated manifest reads and fingerprinting while preserving
per-file atomic replacement and validating every page before the first write.
The timed run now feeds the source inventory generated from the 50-page
`notes-50.pdf` into reconciliation and evidence persistence; it uses 50
workspace pages and verifies the 50-page EPUB. Persistence now uses the
production `persistReconciliationPages` path, including real contributors,
cross-page relationships, observations, dispositions, findings, and schema
validation. A bounded asynchronous staging experiment was reverted after its
20-pair run was slower (143.6% added, versus 136.1% for the preceding
synchronous run). The reconciliation matcher now caches tokenized `(kind, text)`
pairs only for one checkpoint call. Raw table tokens and normalized table-cell
tokens use separate cache namespaces; entries are not shared across kinds or
calls. My unprofiled 20-pair production-persistence run measured 40.81 ms
baseline and 85.47 ms with verification (110.0% added; baseline MAD 2.64 ms
and added-time MAD 6.12 ms). An independent unprofiled reviewer run measured
111.8% added, also above target. The detailed phase medians and dispersion
below belong to my 110.0% run. Its observed ranges were 34.28–59.64 ms
baseline and 75.35–135.58 ms verification-on, reflecting timing variability.
Phase medians (with MADs) were 22.78 ms (2.23 ms) for workspace setup, 1.86 ms
(0.30 ms) for source inventory, 7.75 ms (0.90 ms) for reconciliation, 1.62 ms
(0.35 ms) for manifest and inventory persistence, 20.67 ms (2.10 ms) for
coverage-page persistence, and 29.85 ms (1.59 ms) for the full publication build.
Instrumentation separately reports EPUB archive rendering (6.06 ms, MAD 0.31
ms) and mandatory packaged-EPUB verification (10.24 ms, MAD 0.75 ms) inside that
build; an independent archive check still runs after timing. Separate `node --cpu-prof`
observations are diagnostic only and are excluded from qualification because
profiler overhead distorts timings. The 50% budget is 20.41 ms, below the
31.90 ms measured for inventory, reconciliation, and evidence
persistence before publication. The report records 50 inventory pages, 50
persisted coverage pages, 50 package-verified pages, 130 persisted
relationships, and 170 verified regions per run, with 20 observations per
measured phase. No fidelity or publication gate was disabled. The deterministic
result remains a performance miss and is not sufficient to close the target.

The fast-path rollback risk is a stale or incomplete inspection being trusted.
It is guarded by the `current` status, `unverified === false`, and an exact PDF
fingerprint match; source mismatch tests confirm the full refresh path remains
active. The batch writer can still leave earlier files written if a later
filesystem operation fails, matching the prior per-file write behavior.

Real-model evaluation runs separately on compatible local hardware before release:

1. Warm and cache the exact local OCR model weights (`mineru`, `macos-vision`, `tesseract`, and any secondary model) on the target machine before timing.
2. Run the identical page range and settings twice on the same machine: baseline conversion with coverage verification disabled vs. conversion with mandatory coverage verification enabled, recording `pdf2epub` commit/version, Node version, hardware/OS, exact OCR model versions, wall time (ordinary checks separated from exceptional recovery), peak RSS/heap memory, temporary disk usage, and per-kind numerators/denominators/absent categories.
3. Verify mandatory enforcement is enabled (`pnpm run eval:coverage` reports `Mandatory enforcement: ENABLED (PASS)`) and track any unmet performance target explicitly without disabling or relaxing critical fidelity checks.
4. Keep raw private PDFs, workspace Markdown, per-page `coverage/*.json`, and generated EPUBs local; publish only cleared fixtures and aggregate metrics.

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
