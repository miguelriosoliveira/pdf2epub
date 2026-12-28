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
