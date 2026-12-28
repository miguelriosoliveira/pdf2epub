# pdf2epub

Convert image-scanned PDF books into **EPUB 3** ebooks with local OCR and per-page Markdown for side-by-side review.

See the [OCR comparison](docs/ocr-comparison.md) for measured runtime and transcription quality, and the [roadmap](ROADMAP.md) for planned improvements.

## How It Works

1. **MinerU Standard** reads the scanned pages and exports text, code, tables, and figures in reading order.
2. **GLM-OCR** re-reads selected source regions, including ambiguous complexity notation and code with easily confused operators. It can correct a confirmed `0`/`O` substitution. Other disagreements are flagged, with the proposed text available under **Compare OCR** in the review UI.
3. **EPUB build** packages the page Markdown and source figures. Review flagged pages first, or use `--allow-unreviewed` to build a draft.

A `clean` page passed the app’s review rules. GLM-OCR checks selected regions, so clean pages can still contain errors or omissions. Spot-check the conversion against the PDF, especially code, tables, figures, and reading order.

The earlier OCR and layout pipeline is available through `--engine macos-vision` and `--engine tesseract`. It reconstructs layout from OCR lines and scores blocks using OCR confidence, dictionary coverage, and garble heuristics. The optional `fix-flagged` command and **Repair** button can send flagged crops and nearby context to a configured cloud provider.

---

## Requirements

- **Node.js** `>=26.13.0`
- **pnpm** `>=12`
- **Apple Silicon macOS** and Python 3.12 for the default local MinerU + GLM-OCR setup below.

## Installation

```bash
pnpm install
```

### Local MinerU and GLM-OCR

Install the Python runtimes once from the project root. The first default scan checks the model caches and downloads any missing weights from Hugging Face before processing the PDF. Allow several gigabytes of disk space and an internet connection for that download. Scans with both models cached run offline.

```bash
python3.12 -m venv .cache/mineru
.cache/mineru/bin/pip install 'mineru[torch]==4.2.3'

python3.12 -m venv .cache/glm-ocr
.cache/glm-ocr/bin/pip install 'mlx-vlm==0.8.0'
```

The CLI finds these project-local runtimes automatically. For an existing installation, set `PDF2EPUB_MINERU`, `PDF2EPUB_PYTHON`, and `PDF2EPUB_GLM_PYTHON` to the executable paths. If the project-local runtimes are missing, the CLI looks for `mineru-kit` and `python3` on `PATH`. `PDF2EPUB_GLM_MODEL` can point to a local checkpoint. [MinerU model setup](https://opendatalab.github.io/MinerU/usage/model_source/) · [GLM-OCR model](https://huggingface.co/mlx-community/GLM-OCR-bf16)

Apple Vision uses the macOS Xcode Command Line Tools. The Tesseract renderer uses Poppler on other platforms.

---

## Quick Start

Bring a PDF you have permission to process. Keep source PDFs, generated Markdown, extracted images, and EPUBs under `books/`, which Git ignores.

### 1. Scan a PDF into Per-Page Markdown Files

Scan a page range (or omit `--pages` to scan the entire book):

```bash
pnpm start scan ./path/to/book.pdf -o ./books/my-book --pages 1-25 --title "Book Title" --author "Author Name"
```

MinerU uses its own layout and language detection. `--profile` and `--threshold` apply to the legacy engines. `--lang` sets EPUB metadata and supplies a language hint to the legacy engines. Use a separate output directory when comparing engines.

This creates:

- `./books/my-book/book.json` — Book metadata, OCR settings, and review statistics.
- `./books/my-book/pages/page-0001.md` ... `page-0025.md` — One human-editable Markdown file per PDF page.

### 2. Check Review Status & Flagged Pages

Inspect which pages are clean and which pages have low-confidence blocks:

```bash
pnpm start status ./books/my-book
```

### 3. Review Pages (Editor or Local Web UI)

You can edit `pages/page-NNNN.md` directly in Cursor/VS Code, or launch the local split-pane review UI to compare the rendered PDF page (with highlighted bounding boxes) alongside the Markdown editor:

```bash
pnpm start review ./books/my-book --port 4321
```

Then open `http://127.0.0.1:4321` in your browser.

Use **Preview** next to **Edit** to render the current Markdown, including unsaved changes, beside the PDF. Return to **Edit** to keep working and select **Save Markdown** when you’re ready.

Use `#` for an EPUB chapter title and `##` through `######` for headings within that chapter. Ordinary Markdown emphasis, lists, and blockquotes carry through to the EPUB. Write simple exponents as `N^2` or `N^{2}`.

### 4. Repair Flagged Blocks with an LLM (Optional)

First, run with `--dry-run` to see the exact token and USD cost estimate without making any API calls:

```bash
pnpm start fix-flagged ./books/my-book --dry-run
```

To repair flagged blocks using OpenAI (`OPENAI_API_KEY`) or Anthropic (`ANTHROPIC_API_KEY`):

```bash
OPENAI_API_KEY="sk-..." pnpm start fix-flagged ./books/my-book --max-blocks 25
```

### 5. Build the EPUB 3 Book

Once all pages are clean or reviewed (or pass `--allow-unreviewed` to build immediately), compile the workspace into an `.epub` file:

```bash
pnpm start build ./books/my-book -o ./books/my-book/my-book.epub
```

---

## CLI Reference

| Command                                     | Description                                                      | Key Options                                                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm start scan <pdf> -o <dir>`            | Run local OCR and write `pages/page-NNNN.md`                     | `--pages <range>`, `--engine <mineru\|macos-vision\|tesseract>`, `--dpi <num>`, `--lang`, `--title`, `--author`, `--auto-llm`, `--max-llm-blocks <n>` |
| `pnpm start status <bookDir>`               | Show summary of clean, reviewed, and `needs-review` pages        | —                                                                                                                                                     |
| `pnpm start fix-flagged <bookDir>`          | Crop flagged bounding boxes and repair via multimodal LLM        | `--dry-run`, `--page <n>`, `--max-blocks <n>`, `--model <name>`                                                                                       |
| `pnpm start review <bookDir>`               | Launch local side-by-side PDF + Markdown review web UI           | `-p, --port <port>` (default `4321`)                                                                                                                  |
| `pnpm start build <bookDir> -o <file.epub>` | Stitch cross-page paragraphs, split chapters, and package EPUB 3 | `--allow-unreviewed`                                                                                                                                  |

---

## Development Scripts

```bash
pnpm lint        # Format and lint with Biome
pnpm typecheck   # TypeScript strict type-checking
pnpm test        # Run Vitest unit & integration test suite
pnpm test:vision # Run the same generated-PDF integration suite as macOS CI
pnpm verify:pdf2epub # Verify scan, status, review and build with offline fixtures
```

The deterministic product verifier writes SHA-bound evidence, logs, review HTML
and an inspected EPUB under `.cache/verify-pdf2epub/`. See
[`docs/verify-pdf2epub-feature-map.md`](docs/verify-pdf2epub-feature-map.md)
for supported flows, stable controls and maintenance instructions.

On macOS, install the Xcode Command Line Tools (`xcode-select --install`) for Apple Vision.
Run `pnpm test:vision` and `pnpm test:cov` from a regular macOS terminal. The
Codex sandbox can cause Vision to return `nilError` without recognizing any pages.
The integration suite reads the checked-in [`test/fixtures/vision-regressions.pdf`](test/fixtures/vision-regressions.pdf).
Tests do not regenerate or download the fixture. To intentionally change it, edit
[`scripts/generate-vision-fixture.mjs`](scripts/generate-vision-fixture.mjs) and run
`node scripts/generate-vision-fixture.mjs` from the repository root. The script documents
what each page covers, including the negative controls.

On macOS, use `PDF2EPUB_TEST_CTCI=1 pnpm test` to include the book-specific
regressions if you have a local copy at `test/ctci.pdf`. Do not commit the book
to the repository.
