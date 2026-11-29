# Roadmap

## Current focus

The first [OCR comparison](docs/ocr-comparison.md) measured MinerU Standard with targeted GLM-OCR alongside the existing Apple Vision and Tesseract paths. It checked code split across pages, side-by-side examples, mathematical notation, tables, and diagrams. Keep source PDFs and generated books in a local `books/` workspace.

Benchmark the default MinerU + GLM-OCR workflow on several user-provided PDFs with different scan quality, layouts, and programming languages. Compare against reviewed source pages and measure missed content, code punctuation and indentation, reading order, figures, elapsed time, and the corrections a reader still needs to make. Include plain prose and older scans alongside the difficult technical examples.

## After the workflow is proven

- Expand crop selection to detect side-by-side code separated by a visible gutter and source lines the parser omitted. Benchmark the triggers against reviewed pages.
- Time a representative 10–20 page sample on each machine. Estimate the duration of the full parse and targeted second pass, and show the estimate before starting a long job.
- Save progress in resumable page batches. Keep the model loaded across batches where practical, and limit concurrency and page buffers on memory-constrained machines.
- Measure the Apple Vision and Tesseract paths across more PDFs for users who prefer a faster draft or need to run on other hardware.
