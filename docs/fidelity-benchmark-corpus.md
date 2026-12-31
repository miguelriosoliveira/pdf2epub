# Held-out fidelity benchmark corpus

The private corpus and annotation manifest must stay outside this repository. The
benchmark runner rejects a manifest, PDF, report path, or configured temporary
root inside the checkout so private reference text and source paths cannot enter
Git or public CI artifacts. OCR subprocesses inherit the safe per-book workspace
as their temporary directory.

Use a private directory on the local machine, for example
`/private/pdf2epub-fidelity/`, with the licensed PDFs and `manifest.json`. Keep
the PDFs unchanged after annotating them. The runner verifies each PDF's SHA-256
before it runs the default `mineru` scan and exports an EPUB from a fresh
temporary workspace. It does not repair OCR or select a different engine.
MinerU and GLM-OCR inference are local; first use can download model files.

## Corpus requirements

The frozen manifest has at least eight distinct books, English and Portuguese,
fiction and nonfiction, code in at least two languages, mathematics, footnotes,
multiple columns, degraded scans, native-text PDFs, and scanned PDFs. It marks at
least three whole-book holdouts: a technical scan, a prose scan, and a native or
mixed-text book.

For every book, have reviewers identify at least twenty body-page candidates from
the PDF before running the converter. The frozen `randomSeed` and book ID
deterministically select ten of those candidates by SHA-256 ordering. The manifest
rejects random page audits that do not match that selection. Independently select
ten difficult pages from the PDF; keep the two samples disjoint. Each audited page
needs a complete inventory of meaningful regions, bounding boxes, and reading
order. A second reviewer confirms the body-page candidate pool, page order, and
ambiguous characters; `pageAudits` records the latter checks. Each book needs at
least 10,000 reference prose characters, the full reviewed chapter
list, and manually recorded tables, code, math, figures, and visual marks where
they occur. Preserve the printed text, including errors in the source.

Record one authorization entry per PDF with the original license or permission
evidence URL and set `automatedProcessingAllowed` only after confirming that the
license permits this local OCR/evaluation use. "Free to download" alone is not
permission. Do not use sources whose terms expressly prohibit AI processing
without written permission.

Example command after preparing the private manifest:

```sh
pnpm eval:fidelity --manifest /private/pdf2epub-fidelity/manifest.json \
  --report /private/pdf2epub-fidelity/report.json
```

After the implementation is committed and the local MinerU runtime is installed,
run `pnpm eval:fidelity --print-runtime` and copy its JSON object to the version-2
manifest's `runtimeLock`. The runner rejects a
changed checkout, implementation hash, pdf2epub/Node versions, platform,
architecture, MinerU executable source/version, GLM Python executable
source/version, `mlx-vlm` version, or GLM model/revision before it reads any
PDF. This locks the conversion and scoring implementation before the baseline
starts.

Use opaque book IDs; do not put titles in them because IDs appear in the report.
The JSON report contains book IDs, file hashes, per-book measurements, and
random/difficult sample breakdowns, not titles, PDF paths, or reference text.
Its source revision records an implementation SHA-256 over the tracked diff and
benchmark implementation files. The runtime records the detected MinerU CLI
version, GLM Python executable source and version, installed `mlx-vlm` version,
and GLM checkpoint revision. The runner stops before reading PDFs if it cannot
identify any required runtime version. It includes selectable
prose coverage, character accuracy, exact code/math and
table-cell counts, intact figures, visual marks, structural findings, flagged
and missed content errors, image fallbacks, navigation, review minutes, wall time,
and peak process-tree memory. A flagged error is a compared annotated region
whose packaged output differs from reference and whose matching workspace block
was marked for review; a missed error differs without that flag. Keep the report
private too: IDs, hashes, split metadata, and measurements are part of the
private corpus record.

Every book must supply `reviewMinutes`, the human time spent on its page
annotations, full chapter list, and second review. The manifest validates the
required holdout types, source features, page samples, and explicit
automated-processing authorization before conversion starts. Ordinary build
success is a release check. When an ordinary build fails, the runner may create a
separate draft artifact solely to produce diagnostic scores; that holdout still
fails. The runner fails when a holdout misses the release thresholds from epic #8.

## Candidate sources

These are candidates, not a frozen corpus. Sample pages of the two added
nonfiction scans were inspected for footnotes, multiple columns, and scan
condition. Those spot checks support candidate selection only; a candidate counts
for the final corpus after its full edition and PDF hash are recorded and a second
reviewer confirms the relevant pages.

| Candidate                                           | Coverage to inspect                                                            | License evidence and source                                                                                                                                                              |
| --------------------------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| _The Adventures of Huckleberry Finn_ (1884 edition) | English fiction scan; 497 pages                                                | [Commons file and public-domain scan marking](https://commons.wikimedia.org/wiki/File:The_Adventures_of_Huckleberry_Finn_(1884).pdf)                                                     |
| _Dom Casmurro_ (1899)                               | Portuguese fiction scan; 413 pages                                             | [Commons file and US/Brazil public-domain status](https://commons.wikimedia.org/wiki/File:Dom_Casmurro-1899.pdf)                                                                         |
| _Life on the Mississippi_ (1883)                    | English nonfiction scan; 636 pages                                             | [Commons file and public-domain mark](https://commons.wikimedia.org/wiki/File:Life_on_the_Mississippi_(IA_cu31924022606317).pdf)                                                         |
| _Calculus Made Easy_                                | English technical scan and mathematics; 296-page scan                          | [Wikisource text and public-domain statement](https://en.wikisource.org/wiki/Calculus_Made_Easy), [Wikisource PDF file](https://en.wikisource.org/wiki/File:Calculus_Made_Easy.pdf)      |
| _Cálculo I_                                         | Portuguese mathematics PDF; 180 pages                                          | [Commons file and CC BY-SA 3.0/GFDL license notices](https://commons.wikimedia.org/wiki/File:C%C3%A1lculo_I.pdf)                                                                         |
| _A Byte of Python_                                  | Python code; current official PDF release                                      | [Official book page, CC BY-SA 4.0, and PDF release link](https://python.swaroopch.com/)                                                                                                  |
| _JavaScript_ (Wikibooks print version)              | JavaScript code; PDF edition                                                   | [Commons file and CC BY-SA 4.0 license](https://commons.wikimedia.org/wiki/File:JavaScript.pdf)                                                                                          |
| _A First Course in Linear Algebra_ (2021A)          | English mathematics and a candidate native-text PDF                            | [eCampusOntario 2021A record, PDF, and CC BY 4.0 terms](https://openlibrary-repo.ecampusontario.ca/xmlui/handle/123456789/896?show=full)                                                 |
| _The Book of Nature_ (1837)                         | English nonfiction scan; sample pages show bottom notes and low-contrast paper | [Commons scan and public-domain status](https://commons.wikimedia.org/wiki/File:The_book_of_nature_(IA_0036764.nlm.nih.gov).pdf)                                                         |
| _The Works of William Paley_                        | English nonfiction scan; sample pages show two columns and discolored paper    | [Commons scan, two-column description, condition notes, and public-domain status](https://commons.wikimedia.org/wiki/File:The_works_of_William_Paley_(IA_worksofwilliampal00inpale).pdf) |

## Annotation format

`manifest.json` is strict JSON. Each book records its private absolute `pdfPath`,
SHA-256, page count, language, book role, holdout kind when applicable, features,
code languages, complete chapter list, second-review confirmation, page audits,
annotations, review minutes, and authorization evidence. Annotation `referenceText` is copied
from the printed PDF by the reviewers, not from converter output. Coordinates use
normalized page values from 0 to 1. Table cells include row/column coordinates,
spans, exact text, and explicit empty cells. Figures and visual marks retain
their own boxes.

The manifest is frozen before scoring (`frozenAt` and `randomSeed`). If any PDF
changes, create a new split ID, update its hash, and repeat the annotation review
for that edition.
