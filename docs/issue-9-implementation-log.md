# Issue #9 implementation log

## Plan

1. Audit the 50-page reference against the independent source inventory. Resolve
   type mismatches with regression coverage for headings, prose and captions.
2. Link the saved Vision output and each distinct finding to the independent
   reference or to an explicitly identified generated output. Preserve the
   original checkpoint records and record evidence for each classification.
3. Measure per-kind false investigations and false unresolved results using
   correctly converted reference regions as denominators. Report absent kinds
   and unclassified cases rather than assigning unsupported labels.
4. Repeat the real-model check on the final revision, evaluate publication and
   target ceilings, and verify canonical checks and the product flow.

## 2026-12-28

- The 50-page reference contains 170 regions. The preliminary inventory audit
  matched 120 and reported 50 section headings as prose. The underlying text is
  present, but its kind differs.
- The heading classifier uses a relative font-size threshold after table text
  has been removed. Lowering the threshold and including table text in the
  baseline matched all 170 regions, but review identified two counterexamples:
  small table text caused normal prose to be classified as headings, including
  when a small caption was also present. The attempted production change was
  discarded. Both counterexamples and the 50-page mismatch are now tests.
- The previous Vision report was produced on an earlier revision. It records
  72 OCR flags and 182 output finding records, including repeated checkpoint
  records. It cannot establish the final revision's real-model rates.
- Native Vision checks must run outside the Codex sandbox. The private CTCI
  fixture remains opt-in and is not part of this benchmark.
- A new failing audit confirmed all 50 mismatches. A candidate recognizing
  isolated `Section` labels matched the 170 regions but misclassified a footer
  and a repeated running header. The reviewer added regression tests for both.
  The candidate was discarded. Disambiguation needs document context.
- The offline qualification on the tentative change detected 36/36 injected
  failures and had an upper overhead confidence bound of 46.0% over ten pairs.
  It does not qualify performance on the final revision or establish real-model
  false-alarm rates.
- The reviewer confirmed that unique or numbered section labels can also be
  running headers, especially in partial selections. The production inventory
  remains unchanged until there is sufficient evidence to classify the label.
- In the earlier Vision report, 42 of the 72 flagged blocks exactly match a
  whole reference region, ten differ only in whitespace, and 20 do not match a
  whole region. These are string comparisons, not false-alarm classifications:
  output order, image fallbacks, and publication still require inspection.
  The report contains 91 transformation and 91 packaging output findings.
- Repeated the Vision diagnostic on commit `20ab38d` using the 50-page PDF,
  outside the sandbox. The new workspace is `.cache/issue-71/pair-OtzE9j`;
  aggregate data is `.cache/issue-71/vision-20ab38d.json`. It again reported
  72 OCR flags, 182 output finding records, and draft-only publication. These
  are raw findings and do not yet establish false-investigation rates.
- Reviewer inspection found 91 distinct transformation output locations:
  30 table text fragments, 60 code text fragments and one generated cover.
  Packaging reports corresponding findings again. Table and code fragments
  remain beside source-image fallbacks, creating real duplicate output.
  `spliceFallbackReplacement` removes output already owned by the source
  region; unassigned OCR fragments have no such ownership and remain. A safe
  repair needs evidence of ownership and protection of neighboring and edited
  blocks. The cover has a separate whole-page duplication risk.
- Ten instances of “Permit valid until dusk.” are marked excluded as repeated
  running footer even though the independent reference labels them meaningful.
  Investigate that exclusion before claiming zero critical misses or qualifying
  real-model rates.
- The new 50-page layout regression failed on the omitted notice. A tentative
  rule retained repeated margin text ending in sentence punctuation, but the
  reviewer reproduced the same error without terminal punctuation. The rule
  was discarded. Tests document both known exclusions pending a general fix.
- The general correction keeps every candidate running header or footer as
  meaningful, marked ambiguous, because recurrence and position do not prove
  that text is disposable. Numeric folios retain their existing handling.
  Running candidates remain boundary regions when detecting continuations,
  because treating them as disposable could incorrectly join unrelated code.
  The verifier version is bumped so older decisions cannot certify the new rules.
- The two notice cases, with and without punctuation, now pass with the
  conservative rule. The 50-page downstream layout audit matches all 170
  reference regions by page, kind and bounds. Numeric-folio tests still pass.
- Review found that an incremental scan carried forward old `excluded`
  dispositions after a verifier version change. A regression reproduced it;
  excluded dispositions are now invalidated along with verified and preserved
  ones. User-modified dispositions are retained.
- A 10-pair exploratory offline run detected all 36 injected defects and
  reported a 95% overhead interval of 31.0–52.3%; its upper bound does not
  establish the 50% target. This is not the final three-run qualification.

## 2026-12-29

- Captured both the pre-recovery and post-recovery workspaces of a single Vision
  run in `.cache/issue-71/pair-I4t50w`, with aggregate metadata in
  `.cache/issue-71/vision-audit-working.json`. This was a dirty working-tree
  diagnostic, not final revision evidence.
- The candidate layout retained all 170 source regions with zero exclusions.
  Publication remained draft-only with 182 output finding records and 73 OCR
  flags. On inspected pages 1–3, the section labels were absent from the
  original Markdown body and inserted during recovery. Therefore an exact
  match in the final text alone does not establish an unnecessary investigation.
- The migration candidate now reconciles edits against the old manifest before
  updating the verifier and rebuilds an inventory left stale by an interrupted
  migration. An acknowledged region edited again no longer retains its earlier
  acknowledgement in the regression. Interruption and later recovery still
  need review for durable edit protection before this change is ready to push.
- Migration regressions also cover an edit made after the old evidence and an
  interruption before writing the new inventory. A regression confirmed that
  an acknowledgement from an earlier edit is invalidated by a later edit.
  The local canonical suite passed with 464 tests, and the offline product
  verifier passed four flows on the working-tree candidate.
- An interruption after reconciling an edit exposed a potential data loss:
  the next migration no longer knew the block was edited and native recovery
  replaced it. Migration now protects every existing output location and delays
  writing the new source inventory until recovery finishes. If interrupted,
  the stale inventory keeps the workspace fail-closed and causes the next
  attempt to retain the same protection. Tests cover resumed recovery, a second
  refresh, and missing source PDF.
- The same-run pre-recovery workspace shows that the Vision pipeline often
  retains fragmented OCR text after adding a fallback crop. Before deleting
  those fragments, the implementation must prove that they originate from the
  affected source region and are not user edits. Normal unflagged Markdown
  blocks can lose their measured bounds on serialization, while the initial
  OCR provenance still records measured bounds and output locations. The
  migration must not turn a changed block into trusted original OCR merely by
  refreshing its digest.
- Checked the complete source layout pipeline rather than the raw inventory
  alone: book-wide typography promotes all 50 section labels to headings. The
  raw inventory discrepancy remains documented, and a regression checks the
  downstream result without adding a fixture-specific production heuristic.
- The downstream layout regression now matches all 170 independent reference
  regions by page, kind and overlapping bounds after preserving recurring text.
  This audits source-region classification; it does not prove packaged output
  fidelity or classify the Vision findings.
- OCR fragments left beside table and code image crops were traced to measured
  blocks in the original, same-run Vision capture. Recovery now removes only
  original blocks whose full page and referenced assets still match the
  captured digest, whose text and kind still match, and whose measured bounds
  lie inside the target region without overlapping an unrelated region. User
  edits, shared outputs and unattested fragments remain protected. A grouped
  crop for OCR blocks shared by source columns avoids replacing an entire page
  and losing its heading. Regression tests cover the original duplicate and
  the order and protection of neighboring content.
- The first Vision page is initially only a source-rendered book-cover image;
  recovery used to rebuild its content beside that same image. When the original
  full-page cover, its asset and the source fingerprint are still valid, the
  cover now carries the page's independent region IDs through both workspace
  and EPUB verification. Other engines, altered images and pages with other
  blocks do not receive that assumption. Repeated verification and packaged
  output are covered by tests. This retains the already-rasterized first page;
  it does not turn previously selectable page content into an image.
- The working-tree Vision diagnostic at `.cache/issue-71/pair-5cCAaN` reports
  170/170 regions accounted for, no exclusions, zero unresolved region or
  output findings, and no package errors. It reports 59 OCR flags over 49 pages
  and remains draft-only, so it is not evidence of an unqualified normal
  publication. The ordered one-pair run measured 3.48 s off and 9.11 s on;
  it is not the independent, repeated offline overhead qualification and has
  uncontrolled OS/model caches. Its source diff hash and detailed metrics are
  in `.cache/issue-71/vision-cover-candidate.json`. Per-kind classification
  and a final-revision run remain outstanding.
- The 50-page diagnostic was compared region by region with the independent
  reference and the same-run pre-recovery workspace. Preliminary correctly
  converted controls comprised 11 headings, 32 prose regions, one footnote and
  ten equations (the latter compared ignoring whitespace). None had an initial
  transformation finding, a recovery attempt or an unresolved final region.
  Thus the observed numerator/denominator for both metrics is 0/11, 0/32, 0/1
  and 0/10 respectively. Table and code had no correctly converted controls:
  the original table output lost its structure and a cell, and code lost its
  code formatting. Nine footnotes had the right text but lost their separator
  rule, so their investigations were necessary. The other 49 section labels
  were absent from the Markdown body, and 18 column regions were merged or
  altered. These are exploratory classifications for one dirty-tree Vision run,
  not final qualification; OCR flags are a separate measurement.
- Profiling a second ordered Vision diagnostic attributed approximately 3.17 s
  to 67 source-image fallback requests and 2.02 s to nine higher-resolution
  OCR requests. The whole verified run took 9.40 s versus 3.75 s without
  coverage. Sampling and native subprocess work limit the interpretation of
  these timings. This real-model overhead is above 50%; the previously qualified
  deterministic overhead must not be presented as a real-model result.
- The PR's Linux CI failed two migration tests while macOS passed. Those tests
  inadvertently invoked the platform-selected OCR adapter during unrelated
  retries. The migration test now uses the real native-text strategy and an
  explicit no-result stub for OCR strategies, including on the repeat refresh;
  CI still needs to confirm the diagnosis and the correction.
- The grouped-column regression found two rejected crop requests before the
  combined crop. Recovery now uses shared output locations when planning the
  first request. The regression checks that there is one request, that both
  column regions are covered and that the heading stays selectable.
- A cover replacement during recovery used to pass the final workspace check
  if it kept the same PNG path. Recovery now compares Markdown and referenced
  asset digests before applying changes. The regression replaces the PNG
  during another page's recovery and checks that the new image stays in place
  without being certified as the original source render.

## Qualification on `0a807f8`

Apple M6, Node v26.15.1, the generated 50-page `notes-50.pdf`, and Apple Vision
at 220 dpi with batches of ten. Each pair ran in a fresh Node process after
an untimed five-page Vision warmup. Pair 2 reversed the run order. The timed
comparison excluded snapshot copies and checked draft exports.

| Vision pair | Verification off | Verification on | Added wall time |
| ----------- | ---------------: | --------------: | --------------: |
| 1           |           3.35 s |          8.01 s |          139.4% |
| 2           |           4.23 s |          7.87 s |           86.2% |
| 3           |           3.99 s |          8.13 s |          103.5% |

Inventory, reconciliation and recovery together took 4.71–4.86 s with
verification enabled. The adapter reports the Apple Vision model version as
unknown. OS caches and model residency were uncontrolled. The largest timed
Node process RSS was 261.1 MB, and the largest sampled heap with verification
enabled was 95.8 MB. These measurements exclude Swift subprocess memory and
OS temporary files. No extra workspace scratch outside standard page and
coverage outputs was observed at the 10 ms sampling interval. Coverage
storage totaled 500,091 bytes, and the drafts were approximately 786 KB each.

Each pair accounted for the same 170 distinct reference regions. The following
counts are per fixture across the three repeated runs. A correctly converted
control had matching content and required structure before recovery. The
original full-page source render contributes eight controls. Whitespace was
normalized for the simple equation. The investigation count includes a direct
coverage finding or recovery attempt for a correctly converted reference
region. The unresolved count checks its final coverage disposition.

| Kind     | Reference regions | Unnecessary coverage investigations | Incorrectly unresolved | Final source image | Final text |
| -------- | ----------------: | ----------------------------------: | ---------------------: | -----------------: | ---------: |
| Heading  |                60 |                                0/11 |                   0/11 |                  2 |         58 |
| Prose    |                50 |                                0/32 |                   0/32 |                 41 |          9 |
| Footnote |                10 |                                 0/1 |                    0/1 |                 10 |          0 |
| Equation |                10 |                                0/10 |                   0/10 |                  0 |         10 |
| Table    |                10 |                    n/a (0 controls) |       n/a (0 controls) |                 10 |          0 |
| Code     |                30 |                    n/a (0 controls) |       n/a (0 controls) |                 30 |          0 |

The fixture has no figure, caption, annotation, running-matter, folio,
decoration, noise or unknown reference regions. Vision initially omitted
49 section labels from body text, merged or altered 18 column regions, lost
nine footnote separator rules, and failed to preserve the structure of ten
tables and 30 code regions. The combined column and footnote crops also
rasterized 18 of the 32 correctly converted prose regions. Their words are
preserved inside the crop, with a corresponding loss of selectability.

Before recovery, 20 OCR flags mapped to improperly formatted code fragments
and ten mapped to equations matching the reference after whitespace
normalization. Recovery removed the 20 fragments and retained the ten equation
flags. It added 49 review-required flags for recovered headings. All 49
heading texts matched the reference in the finished draft. These 59 OCR review
flags across 49 pages still block normal publication. Each draft passed package
verification with zero unresolved regions, zero unsupported output findings,
and byte checks for the original cover and 49 source crops.

The independent offline qualification used three fresh processes with two
warmup pairs and 20 measured pairs each. Every run detected 36/36 injected
failures, with zero observed critical misses. Both false-alarm metrics were
zero for all 28 intact controls. The denominators were 11 prose, three
heading, six code, two table, two equation, one figure, one caption and two
footnote regions. The other six kinds had no intact controls.

| Offline run | Median off | Median on | Median paired overhead | 95% paired CI |
| ----------- | ---------: | --------: | ---------------------: | ------------: |
| 1           |   29.14 ms |  42.03 ms |                  43.4% |    39.1–49.9% |
| 2           |   34.81 ms |  49.08 ms |                  45.5% |    35.6–59.7% |
| 3           |   33.46 ms |  44.56 ms |                  38.3% |    25.7–45.8% |

Offline peak RSS was 220.7 MB, peak heap 76.7 MB, and sampled scratch disk
zero bytes. The offline coverage store occupied 229,662 bytes. The offline
ceiling requires all three upper confidence bounds at or below 50%. Run 2
crossed it, and every Vision pair exceeded 50%. Keep issue #9 open.

The local evidence is under `.cache/issue-71/`. The timing reports are
`vision-0a807f8-{1,2,3}.json` and `issue-9-0a807f8-offline-{1,2,3}.json`.
Each Vision report names a workspace containing the same-run pre-recovery
snapshot, the checked draft EPUB and `independent-draft-audit.json` with
individual reference regions and OCR flags.

## Merged-main baseline on `a5def2f`

Three independent offline processes, each with two warmup and 20 measured
pairs, detected all 36 injected failures and met the 50% overhead ceiling.
Their median paired overheads were 32.2%, 28.7% and 34.7%; the respective
95% confidence intervals were 30.3–42.3%, 22.2–32.0% and 20.5–37.9%.
The reports are `.cache/issue-71/issue-9-a5def2f-offline-{1,2,3}.json`.

Two Apple Vision diagnostic pairs on the same revision measured 150.9% and
160.0% added wall time, with normal publication still blocked by review flags.
In the first pair, verification off took 3.10 s and on took 7.79 s; recovery
took 4.74 s. A separate profile measured 2.45 s across 49 source-image
fallback requests and 1.90 s across nine higher-resolution OCR requests.
The profile and pairs are in `.cache/issue-71/profile-a5def2f.json` and
`.cache/issue-71/vision-a5def2f-baseline{,-2}.json`. These local results do
not establish the Vision overhead target; further implementation and final
real-model qualification remain necessary.

## Recovery performance qualification on `e90a369`

The recovery coordinator now avoids single-region OCR retries when its
existing ownership check would reject every replacement because the output is
shared with another region. It attempts the existing grouped fallback, which
continues to protect user edits and verify neighboring content. Apple Vision
source-image crops now reuse a local renderer during one recovery pass. The
renderer reopens the source for every request and terminates after the pass;
its crops match the existing renderer in the integration test.

The same Apple M6, Node v26.15.1, 50-page generated PDF and Vision settings
were used for three fresh processes. Each ran an untimed five-page warmup;
pair 2 reversed the run order. Snapshot copying and draft export were excluded
from timing. OS caches and Vision model residency remained uncontrolled.

| Vision pair |    Off |     On | Added wall time |
| ----------- | -----: | -----: | --------------: |
| 1           | 3.08 s | 3.59 s |           16.4% |
| 2           | 3.16 s | 3.72 s |           17.6% |
| 3           | 3.12 s | 3.68 s |           18.2% |

Each pair accounted for all 170 reference regions with no unresolved regions,
unsupported output findings or package errors. Independent audits of each
draft matched the reference regions and verified all 50 image assets. Among
correctly converted controls, unnecessary coverage investigations and
incorrectly unresolved regions were 0/32 prose, 0/11 headings, 0/10 equations
and 0/1 footnote; code and table had no correctly converted controls. Figure,
caption, annotation, running-matter, folio, decoration, noise and unknown were
absent from this fixture. As before, 18 intact prose regions were rasterized.
Each run retained 59 OCR review flags across 49 pages and could only publish a
draft. Coverage verification is not a character-accuracy claim.

Three independent offline processes, with two warmup and 20 measured pairs
each, detected 36/36 injected failures and met the 50% overhead ceiling:

| Offline run | Median off | Median on | Median added | 95% paired CI |
| ----------- | ---------: | --------: | -----------: | ------------: |
| 1           |   34.10 ms |  46.51 ms |        30.7% |    27.2–42.7% |
| 2           |   32.53 ms |  42.44 ms |        28.7% |    25.1–34.8% |
| 3           |   35.07 ms |  46.51 ms |        32.0% |    25.5–35.6% |

The offline controls had no unnecessary coverage investigations, incorrectly
unresolved regions or unnecessary mandatory interventions among 28 correctly
converted regions. For the Vision pairs, peak sampled Node RSS was 270.3 MB,
peak heap was 105.7 MB, sampled workspace scratch was zero bytes, and coverage
storage was 479,791 bytes. Swift subprocess memory and OS temporary files were
not measured. The local reports are `vision-e90a369-{1,2,3}.json` and
`issue-9-e90a369-offline-{1,2,3}.json` under `.cache/issue-71/`; the Vision
reports identify workspaces with the independent region and EPUB audits.

## Final qualification on `36007ec`

The final code head uses coverage verifier 0.4.0. The final Sonar-driven
refactor splits recovered-heading confidence checks into helpers and keeps
their eligibility conditions unchanged. Three independent offline processes
each used two warmup pairs and 20 measured pairs. Each found all
36/36 injected failures, with zero observed critical misses. Per-kind false
investigations and incorrectly unresolved controls were zero:

| Kind     | Correct controls | False investigations | Incorrectly unresolved |
| -------- | ---------------: | -------------------: | ---------------------: |
| Prose    |               11 |                 0/11 |                   0/11 |
| Heading  |                3 |                  0/3 |                    0/3 |
| Code     |                6 |                  0/6 |                    0/6 |
| Table    |                2 |                  0/2 |                    0/2 |
| Equation |                2 |                  0/2 |                    0/2 |
| Figure   |                1 |                  0/1 |                    0/1 |
| Caption  |                1 |                  0/1 |                    0/1 |
| Footnote |                2 |                  0/2 |                    0/2 |

Annotation, running-matter, folio, decoration, noise and unknown had no
controls in this fixture. The measured median paired overhead and 95% paired
bootstrap intervals were:

| Offline run | Median paired overhead | 95% paired CI |
| ----------- | ---------------------: | ------------: |
| 1           |                  37.1% |    34.9–40.2% |
| 2           |                  38.4% |    36.1–46.7% |
| 3           |                  39.3% |    34.6–41.5% |

All three upper confidence bounds meet the 50% ceiling. Peak Node RSS was
220.6, 231.9 and 228.6 MB; peak heap was 68.8, 80.8 and 81.2 MB. Sampled
scratch disk was zero bytes and the persistent coverage store was 229,662
bytes.

Three fresh Apple Vision processes then ran the same generated 50-page
`notes-50.pdf`, with 220 dpi, batches of ten, an untimed five-page warmup and
the second pair in reversed order. Each run independently accounted for all
170 unique reference regions in the checked draft EPUB. No checkpoint records
were counted as separate regions. All 50 assets had valid bytes; every region
ended `verified` or `preserved`, with zero unresolved regions, unsupported
output findings or package errors.

| Vision pair |     Off |      On | Added wall time | Pair Node RSS | Peak heap |
| ----------- | ------: | ------: | --------------: | ------------: | --------: |
| 1           | 3.080 s | 3.582 s |           16.3% |      255.5 MB |   93.1 MB |
| 2           | 2.996 s | 3.653 s |           21.9% |      261.3 MB |  101.9 MB |
| 3           | 3.085 s | 3.604 s |           16.8% |      253.7 MB |   93.0 MB |

Each pair sampled zero scratch disk and 474,029 bytes of coverage storage. The
three runs used one measured pair each; OS cache and Vision model residency
were uncontrolled. Swift subprocess memory and OS temporary files were not
measured.

The region-level audit used 170 source regions per run, with these per-kind
results. The control denominators count regions whose initial OCR content was
correct against the independent fixture reference. The same zero false-alarm
counts were reproduced in all three pairs.

| Kind     | Source regions | Correct controls | False investigations | Incorrectly unresolved | Packaged text | Packaged image |
| -------- | -------------: | ---------------: | -------------------: | ---------------------: | ------------: | -------------: |
| Prose    |             50 |               32 |                 0/32 |                   0/32 |             9 |             41 |
| Heading  |             60 |               11 |                 0/11 |                   0/11 |            58 |              2 |
| Code     |             30 |                0 |                  n/a |                    n/a |             0 |             30 |
| Table    |             10 |                0 |                  n/a |                    n/a |             0 |             10 |
| Equation |             10 |               10 |                 0/10 |                   0/10 |            10 |              0 |
| Footnote |             10 |                1 |                  0/1 |                    0/1 |             0 |             10 |

The other eight content kinds had no regions in this generated workload. The
93 image regions are source-backed preservation fallbacks; the remaining 77
are verified text. Eighteen intact prose controls were rasterized, so passing
coverage does not imply reflow. The 49 headings missing from initial OCR were
recovered as source-matched text. All 30 code regions had formatting loss and
all ten tables had structure or cell loss, so each was preserved as a source
image. Nine footnotes lost their separator rule and were also preserved as
images. The per-region audit dispositioned all 116 initial findings: 49
missing headings, 18 altered or merged prose regions, 30 code-formatting
losses, ten table-structure or cell losses and nine missing footnote marks.
All 116 ended verified or preserved. There were 89 recovery records (49
native-text and 40 geometric-reconstruction attempts); repeated checkpoint
records were not included in the region totals.

The 30 initial OCR block flags consisted of 20 code fragments with lost
formatting and ten equations. The code fragments were replaced by verified
source-image fallbacks. The ten remaining flags, on pages 2, 7, 12, 17, 22,
27, 32, 37, 42 and 47, each map to one equation region. Each matches the
independent fixture equation after whitespace normalization. All ten remain
flagged by conservative OCR confidence/OOV/garble scoring; five carry an OCR
score of 0.50. Against this generated reference they are reference-correct
OCR-quality alerts, not false coverage investigations. They remain in the
output because the confidence evidence cannot safely be generalized away from
this known fixture. The product therefore emits a checked draft only, with ten
pages still marked `needs-review`; it does not claim that coverage proves
character accuracy.

The offline reports are `issue-9-36007ec-offline-{1,2,3}.json`. The real-model
reports are `vision-36007ec-{1,2,3}.json`; each names the workspace containing
its independent region and packaged-EPUB audit. All artifacts are local under
`.cache/issue-71/`. The `pnpm test:vision` integration passed all eight selected
tests (three skipped). `pnpm test:cov` passed 501 TypeScript tests and three
Python tests. `pnpm lint:check` and `pnpm typecheck` passed. The product
verifier passed all four flows at this implementation head.

SonarCloud reported quality gate `OK` and zero open issues in the new-code
period for `feat/9-qualification` at `36007ec`. The first scan identified a
complexity issue and an optional-chain style issue in the recovered-heading
helper; both were fixed and the final scan is clean.
