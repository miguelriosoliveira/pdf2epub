# Local OCR comparison

Three local OCR engines processed the same 712-page scanned technical PDF on an Apple M6 with 32 GB of unified memory running macOS 27.2.1. The table reports elapsed OCR time for the whole PDF and correctness checks on the same 20 selected pages. MinerU was scored both before and after targeted repairs.

This benchmark used hand-selected crops and manual repairs. The default CLI workflow selects crops automatically and leaves unresolved disagreements for review.

| Workflow                                                | OCR wall time | Prose | Code lines | Big O notation | Table checks | Figures kept | Pages with a failed check |
| ------------------------------------------------------- | ------------: | ----: | ---------: | -------------: | -----------: | -----------: | ------------------------: |
| Apple Vision                                            |        5m 40s | 37/38 |      24/50 |            6/8 |          0/4 |          5/6 |                     15/20 |
| Tesseract                                               |       54m 40s | 38/38 |      47/50 |            6/8 |          0/4 |          0/6 |                     11/20 |
| MinerU Standard                                         |    1h 06m 04s | 38/38 |      48/50 |            3/8 |          4/4 |          5/6 |                      4/20 |
| MinerU with targeted GLM-OCR and source figure recovery |    1h 06m 12s | 38/38 |      50/50 |            8/8 |          4/4 |          6/6 |                      0/20 |

On eight additional pages, all workflows passed 14/14 prose checks. Apple Vision passed 11/28 code checks, Tesseract passed 26/28, and both MinerU variants passed 28/28. These checks were written from the source before comparing the outputs and their pages were outside the repair set.

On seven identical diagnostic crops, GLM-OCR passed 12/12 text checks in 7.66 seconds and Tesseract passed 8/12 in 1.75 seconds. The combined MinerU time includes the measured GLM-OCR pass for those crops. The figure recovery used a source image already present in the MinerU export. Its placement and the application of OCR corrections were manual.

## How to read the results

- The 20-page sample included prose, nested code, side-by-side code, notation, tables, and diagrams. Code checks preserved case, punctuation, operators, and token spacing after normalization of horizontal spaces, printed line numbers, and smart quotes. Exact indentation was outside the scoring. The notation checks accepted equivalent LaTeX and distinguished `O` from `0`. Table checks required the expected structure and selected cell relationships. Figure checks required a usable image of the source diagram.
- The targeted repairs used findings from the original 20 pages. A zero in the final column means that all selected checks passed on those pages. The rest of the PDF still needs spot checks, and the run did not measure manual review time. The legacy engines' confidence rules flagged 613 pages for Vision and 511 for Tesseract. Those counts are workflow signals.
- The installed engines ran locally, one at a time, with the same input PDF. Vision and Tesseract.js 7.0.0 used the existing technical profile at 220 DPI, with English language data already downloaded. MinerU 4.2.3 used Standard with forced OCR, Torch/MPS, and MinerU2.5-Pro-2605 Q8 GGUF through llama.cpp on Metal. GLM-OCR BF16 used MLX-VLM 0.8.0. Setup, inspection, manual repairs, and EPUB packaging were outside the OCR timings. Both legacy EPUB drafts and the repaired MinerU EPUB passed package, XML, navigation target, and image reference checks.

## Recommendation

Use MinerU Standard with targeted GLM-OCR on this Mac for technical scans where code, tables, and diagrams matter. MinerU took about 11½ minutes longer than Tesseract for 712 pages and produced usable table structures and nearly all sampled figures in the initial pass. The crop checks support using GLM-OCR for ambiguous notation and operators. Vision is the fastest draft option when a reader can spend time checking code. Measure representative pages on each machine and repeat the correctness checks on other PDFs before choosing a default.
