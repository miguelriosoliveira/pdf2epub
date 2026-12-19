# Manual fidelity review: MinerU + GLM-OCR

## Premises to test

Use PDF page numbers, not printed folios. For the five-page review (284–288),
inspect every page, including those marked `clean`. The PDF image is the
reference. A previous manual correction is evidence to check, not scan input.

1. **Reading order and coverage.** Each body paragraph, heading, label, list,
   caption and example appears once in order. Running titles and folios stay
   out of the book. The chapter transition starts a new navigable chapter.
2. **Code.** Compare every line, including punctuation, operators, case,
   blank lines and indentation. In particular, does the continuation at the
   start of page 284 retain its nesting when scanning just this range?
   Check that the EPUB neither drops nor doubles indentation at page breaks.
3. **Figures.** Compare each crop with the page. All nodes, labels, arrows
   and edges must be visible, in order, without adjacent prose or duplicates.
4. **Table and math.** Read the table cell by cell, including headers and
   empty cells. Compare symbols, numbers, indices, exponents and grouping.
   Check the rendered result for literal TeX, Markdown or escaped markup.
5. **Typography.** Verify heading levels, emphasis, inline code and visually
   meaningful grouping. Reflow, different fonts, line wrapping and removal
   of print furniture are acceptable; loss of meaning is not.
6. **Review signals.** Compare both readings for every flagged region with
   the image. Record missing flags and false positives separately. Do not
   resolve genuine ambiguity by silently trusting either model.
7. **Reproducibility.** Re-scan the source PDF into an empty directory after
   changes. Verify the untouched output, review preview and built EPUB.
   Distinguish automatic results from any remaining manual corrections.

## How to repeat

Use a fresh path under `books/` for each run. Keep the source, page images,
reviews and EPUBs local. Do not use `--auto-llm` for this check.

```sh
pnpm start scan "$PDF" -o "$RUN" --pages 284-288
pnpm start status "$RUN"
pnpm start build "$RUN" -o "$RUN/draft.epub" --allow-unreviewed
pnpm start review "$RUN" --port 4321
```

Compare **Preview** beside the PDF, then inspect the EPUB chapters, navigation
and figures. Record the run directory, source pages, discrepancies, evidence,
fixes and residual uncertainty. Keep a draft distinct from a reviewed edition.
A pass on this sample does not establish accuracy for the entire book.

## Findings — 18 December 2026

I compared the five page images, including enlarged crops for ambiguous
characters, with the Markdown, the review renderer's HTML and the packaged
XHTML. The fresh pre-fix run reproduced all five archived Markdown files.
The final run used only the original PDF, MinerU Standard and four local
GLM-OCR crops. No cloud repair or previously edited Markdown was used.

- **284:** The first listing was missing a level of indentation, and its
  first comment was flush left. The measured continuation now matches the
  prior human correction exactly. The printed gutter starts at 33. The
  tree has all nine nodes and no neighboring prose in its crop.
- **285:** The comment at the bottom of 284 and the function at the top
  of 285 now share one 28-line EPUB listing. The second half starts at
  line 15. The binary addition aligns vertically. The three arithmetic
  examples do not receive artificial source line numbers. The exponent
  renders as a superscript.
- **286:** A diagram appeared before its explanation. The four images now
  follow the source order: tree, path, single brace, double brace. I checked
  their labels and edges, all 30 table cells (including negative signs and
  arrows), and all four subscripts. No raw index syntax remains in the HTML.
- **287:** All six steps are present. The models disagreed on identifier
  case, a wrapped declaration and a comment. The PDF corroborates four
  camel-case occurrences and the wrapped parameter at 22 spaces, versus
  eight from MinerU and 20 from GLM. A four-line closing paragraph was
  absent from the original output. The whole-block and separate tail
  readings agree; it now appears once, outside code, before the next chapter.
- **288:** The new chapter is linked from navigation. Both example values
  have 11 bits. The original input had an extra zero, confirmed by counting
  the printed glyphs and comparing a focused GLM crop. The three steps,
  shifts, masks and all 17 visible source lines are present. The listing
  continues outside the sample; no closing brace was invented.

**Review decisions.** Originally pages 284–286 were `clean` despite the
issues above. The code flag on 288 reflected comment typography, not the
wrong binary input. The new scan reports four clean pages and two flags on
287: the code disagreement and recovered paragraph. I checked and accepted
both against the image in a separate copy. All five pages in that copy are
reviewed. Both chapters, navigation, CSS and the five image files are
byte-identical to the automatic draft. The archive and XML checks passed.

**Limits.** This is a reflowable transcription, not a facsimile. The review
preview doesn't show EPUB line counters. Print alignment, rule lines,
individual variable fonts, page-reference styling and typographic quotes
are not reproduced exactly. The path on 286 remains a readable image, not
searchable text. Reader-specific layout in Apple Books was not tested.

### Local evidence

Under `books/ctci-local/fidelity-284-288/` (ignored by Git):

- `before/draft.epub` and `after/draft.epub`: automatic results before and after.
- `after/pages/`: unedited final scan, with both alternatives retained.
- `reviewed/reviewed.epub`: built without `--allow-unreviewed`.
- `indent.png`, `index.png`, `case.png`, `bits.png`: enlarged source details.
- `audit.mjs`: checks this specific sample against the manual observations.

From the repository root, on the machine with the saved review runtimes:

```sh
review=books/ctci-local/fidelity-284-288
source "$review/runtime.sh"
node "$review/audit.mjs"
node "$review/audit.mjs" reviewed reviewed.epub
pnpm start review "$review/after" --port 4321
```

Use the automatic copy to inspect **Compare OCR** on page 287. The original
manual workspace and its baseline are unchanged.

## Additional preflight — 19 December 2026

I used three disjoint five-page ranges from the same scan and repeated the
seven checks above. The criterion for starting the whole-book draft was no
unresolved loss or change of meaning on the samples after a fresh scan. I
kept the initial results separate from the reruns.

- **82–86, prose and notation:** All five pages were initially `clean`.
  One example preceded its explanation, the last cost in a listing appeared
  twice, and the underlines identifying matches disappeared. The rerun put
  the example back in order, preserved the marked rows as three source
  images, and rendered the factorial bound, indexed sequence and exponent
  followed by a multiplier correctly.
- **419–423, matrices and code:** I checked the plain table, the six
  matrix images and their shading, three zero indices, shifts, masks and
  the 14-line search routine. Both models invented a closing brace at
  the page break. Printed lines 44 and 45 and the following block confirm
  the join. The EPUB now has one 78-line listing, with the identifiers
  corroborated by GLM and the embedded PDF text.
- **553–557, tables, graph and long listings:** Both tables retained all
  32 cells as text. The graph kept nine nodes and five edges. A displaced
  brace, a case change and a lost numbered blank affected a three-page
  listing. I verified all 81 lines after stitching and the 52 visible
  lines of the following listing. The last example continues beyond the
  range.

The reruns reported 12 clean pages and three code flags (422, 555, 557).
I checked each flag against the page image. The reviewed builds needed no
text edits: their XHTML, CSS and images matched the automatic drafts byte
for byte. The prior 284–288 control also passed a new scan. These targeted
checks support producing a reviewable draft, not a book-wide accuracy
estimate. Marked examples kept as images are not searchable, and reflow
can still change spacing and line breaks.

Local evidence is under `books/ctci-local/preflight-1219/`: `images/`
contains the references, each range directory the initial run, `final/`
the automatic reruns, and `reviewed/` the three reviewed copies. Run
`python3 books/ctci-local/preflight-1219/check.py <workspace> <epub-filename>`
to check the archive, XML, navigation, images and sample assertions.

## Whole-book draft — 19 December 2026

The local scan took 57 minutes for 712 pages. It marked 598 pages clean
and flagged 131 blocks on 114 pages. These are model decisions, not an
accuracy measurement. I kept every flag and built with `--allow-unreviewed`.
The 20 sample pages retained their text and figure bytes except for the
indentation of two continuation lines on pages 422 and 423.

The full run exposed problems outside the samples. Two solutions titles
were classified as subheadings despite a large number centered above them.
The decoder also supplied plausible text for blank pages and described a
faint illustration as empty code. I replayed an 11-page subset to test
the importer changes: it restored both headings and used source images
for the suspect regions. The shared renderer now handles more notation,
including radicals, intervals, sets and binomial coefficients.

Separately, I applied targeted corrections to 68 pages in the local draft.
These include the hints headings, misread zeros and Big-O labels, a missing
quadratic formula, crossed-out rows on pages 546–547, and the back cover.
I checked page images, the PDF text layer and surrounding text as appropriate.
These edits are specific to this scan. A new scan will not reproduce all of
them. The local `preflight-1219/review-full.mjs` records the edits and
`preflight-1219/before-full-review/` holds the original pages and EPUB.

The rebuilt draft has 52 navigation entries, 194 image references and 174
cross-page joins. The archive and sample checks passed. `coverage.mjs`
accounted for every page with body content. I checked the four exceptions:
2, 709 and 711 are blank and 238 has only running matter. This was not
a line-by-line review. In particular, compare code punctuation, equations
and diagrams to the scan even on pages marked clean.

```sh
pnpm start review books/ctci-local/full-1219 --port 4321
```
