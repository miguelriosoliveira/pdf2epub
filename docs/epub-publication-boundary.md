# EPUB publication decision boundary

The `decideEpubPublication` module is the public boundary between a generated
EPUB artifact and its publication decision. Callers render the requested
workspace, then the boundary owns evidence inspection, package verification,
policy evaluation and the optional draft rerender.

## Ranked recurring failures

The order below is based on existing regressions and publication integration
evidence, not on severity estimates invented for this refactor:

1. **Invalid packaged assets or archive structure.** Pre-change tests already
   covered missing assets, corrupt packages, and the rule that an invalid
   archive cannot be exported as a draft:
   `rejects missing local figure assets with CoveragePolicyError...` and
   `never allows draft export when the packaged archive itself is invalid`.
2. **Packaged content diverging from canonical source evidence.**
   `blocks a normal build when the finished EPUB diverges from publishable
   source evidence` demonstrates that the approved Markdown can differ from the
   final package.
3. **Stale, damaged or missing coverage evidence.**
   `blocks normal export on damaged or stale coverage evidence and never trusts
   derived coverage/report.json` demonstrates the stale authority failure.
4. **Review and fallback bypasses.**
   `does NOT allow --allow-unreviewed...` and `blocks normal export on a
   fallback-disabled run...` show the two bypass classes that already violated
   policy expectations.

The result-state assertion added by this change is preventive coverage for the
new boundary, not a fifth historically observed recurring failure. There is no
invented frequency claim: the sequence ranks the existing regression classes by
the first concrete blocker that can make an artifact unsafe to publish.

## Contract

The caller supplies:

- the workspace path, publication flags, optional fallback availability and
  inventory override;
- a renderer that receives the current inspection, manifest, freshly loaded
  pages and generated draft notices;
- the renderer returns EPUB bytes, expected asset bytes, chapter count and
  stitched-paragraph count.

The boundary owns loading the manifest and pages after workspace reconciliation,
so the caller cannot render from a stale pre-refresh snapshot.

The boundary returns a discriminated result:

- `allowed: true` with `publishable`, `draft-only` or `legacy-unverified`;
- `allowed: false` with `blocked`.

`draft-only` results include a second, package-verified artifact containing the
generated notices. `blocked` results are never written by the caller.

## Verification

`test/coverage/publication.test.ts` tests invalid-package blocking, the
two-render draft contract and inconsistent decision rejection. The existing
coverage and EPUB integration tests continue to cover complete, legacy,
stale/damaged, missing-asset and packaged-divergence outcomes.
