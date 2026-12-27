---

name: verify-pdf2epub
description: Verify pdf2epub CLI, review UI and packaged EPUB behavior with deterministic offline fixtures. Use when changing scan, status, review, build, workspace, packaging, coverage publication or agent-facing verification steps.
---

# Verify pdf2epub

Follow Verify and record delivery in
[`docs/agent-implementation-workflow.md`](../../../docs/agent-implementation-workflow.md).
This skill owns the pdf2epub-specific product verifier and artifact
interpretation; it does not replace focused tests or the canonical checks.

## Purpose

Prove behavior through the real `scan`, `status`, `review`, and `build` handlers
without requiring a private PDF or OCR model download. This skill complements
unit tests; it does not replace targeted tests for the changed subsystem.

## Fast deterministic verification

From the repository root, run:

```bash
pnpm verify:pdf2epub
```

The command:

1. injects a deterministic OCR provider and exercises the public `scan` handler;
2. runs `status` against the generated workspace;
3. starts the actual review server and checks its HTML, overview, page, preview
   and source-image routes;
4. runs `build` and validates the generated EPUB package, OPF, spine, navigation
   and referenced assets;
5. removes its temporary workspace;
6. writes SHA-bound `evidence.json`, a run log, review HTML and the EPUB below
   `.cache/verify-pdf2epub/`.

Read [the feature map](../../../docs/verify-pdf2epub-feature-map.md) when a route,
selector, workspace field or artifact changes.

## Interpret the result

The command fails on a failed flow, unavailable route, invalid archive, package
error, stale check or cleanup problem. Do not convert a failed run into a pass by
using `--allow-unreviewed`, `--draft`, or by weakening publication checks.

Evidence records:

- `headSha` and merge-base `baseSha`;
- clean/dirty status and a SHA-256 identity for the tracked diff and untracked
  files executed by the run;
- duration and captured output for each flow;
- EPUB package status, spine, navigation and asset counts;
- exact paths to the run log, review HTML, evidence and EPUB;
- whether the verifier-owned temporary workspace was removed.

If a command must be rerun after a commit, base update or working-tree change,
use the new evidence. Never reuse an artifact bound to older content.

## Proportional checks

- For CLI, workspace, EPUB or publication changes, run the deterministic command
  plus affected tests and the canonical project checks.
- For review UI changes, open the saved review artifact in a browser and capture a
  current screenshot when visual layout or interaction changed. Preserve the
  screenshot with the run evidence.
- For real OCR/model integration changes, run `pnpm test:vision` on macOS or the
  applicable opt-in model integration. The deterministic fixture does not prove
  OCR quality.
- For coverage or publication changes, also run the targeted coverage tests and
  `pnpm eval:coverage`.

## Safe cleanup and debugging

The default run deletes only its generated temporary directory. `--keep-workspace`
preserves that exact task-owned path and prints it for inspection. Never point
cleanup at a user `books/` directory, source PDF or unrelated workspace.

```bash
pnpm verify:pdf2epub --keep-workspace
```

## Maintenance

When a public command, review route, stable control, manifest field or EPUB
structure changes:

1. update the feature map in the same change;
2. update the verifier or explain why that capability is intentionally manual;
3. keep the synthetic fixture redistributable and independent of private PDFs;
4. add a focused regression test for the changed verification boundary;
5. rerun this skill, affected tests and the applicable canonical checks.
