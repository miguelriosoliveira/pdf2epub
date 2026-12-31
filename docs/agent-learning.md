# Implementation learning records

Use this document to retain decisions and reusable gotchas without turning an
isolated incident into shared policy. Add an entry only when the decision or
observation may help another implementation. Routine and mechanical changes do
not need entries. Do not copy raw transcripts, prompts, or telemetry here.

## Record format

Each entry records:

- **Context:** what happened and where it was observed.
- **Decision:** what was done or what remains under consideration.
- **Rationale:** why that decision fits the available evidence.
- **Supporting evidence:** links to the observed occurrence and relevant PRs,
  commits, tests, or other artifacts.
- **Scope:** the paths, tools, versions, workflow, or conditions this applies to.
- **Counterexamples and limits:** where the observation is known not to apply,
  and what has not been established.
- **Status:** `contextual`, `candidate`, `shared`, `superseded`, or
  `not-promoted`.
- **Guidance:** affected shared guidance, if any.

`contextual` describes an isolated or environment-specific observation. Keep its
conclusion within the stated scope. `candidate` means further evidence or review
is needed. A `shared` lesson must identify the guidance it changes. Use
`superseded` when a newer record replaces it and `not-promoted` when a review
finds insufficient grounds for broader guidance.

## Review and promotion

A lesson does not promote itself. Before changing shared guidance, a maintainer
must explicitly review the evidence and record the rationale. Promotion,
revision, or supersession requires either independent recurring evidence or a
demonstrated structural constraint. The review names the scope and
counterexamples, points to the exact guidance changed, and explains why the
evidence supports that change. Several comments or fixes from the same incident
are not independent occurrences.

At periodic epic checkpoints and before workflow changes, review the affected
entries and guidance. Add a checkpoint decision for each reviewed entry using
one of these dispositions: `retained`, `updated`, `promoted`, or `superseded`.
Include the date or checkpoint, evidence reviewed, and rationale. Keep an entry
contextual or mark it `not-promoted` when evidence does not meet the promotion
bar.

## Entry template

```markdown
### <short lesson title>

- **Context:**
- **Decision:**
- **Rationale:**
- **Supporting evidence:**
- **Scope:**
- **Counterexamples and limits:**
- **Status:** contextual | candidate | shared | superseded | not-promoted
- **Guidance:**

#### Checkpoint review

- **Date or checkpoint:**
- **Disposition:** retained | updated | promoted | superseded
- **Evidence reviewed:**
- **Rationale:**
```

## Example: one CLI compatibility finding

### GitHub CLI pagination flags in the shadow-review command

- **Context:** During review of PR #83, GitHub CLI 2.102.1 rejected the
  `gh api --paginate --slurp --jq ...` invocation used to fetch changed files.
- **Decision:** The command now uses `--paginate --slurp` without `--jq`; the
  TypeScript caller flattens the returned pages and keeps the file-count check.
- **Rationale:** This fixes the reported CLI invocation while preserving the
  incomplete-page guard.
- **Supporting evidence:** [CodeRabbit finding](https://github.com/miguelriosoliveira/pdf2epub/pull/83#discussion_r5106653065)
  and [the fix and regression coverage](https://github.com/miguelriosoliveira/pdf2epub/pull/83#discussion_r5106713818).
- **Scope:** The changed-file fetch in `scripts/agent-governance.ts`, observed
  with GitHub CLI 2.102.1.
- **Counterexamples and limits:** This is one command and one reported CLI
  version. It does not establish that other commands or versions reject the
  same flag combination.
- **Status:** `contextual`; this finding alone does not change shared guidance.
- **Guidance:** None.

#### Checkpoint review

- **Date or checkpoint:** 2026-12-31, while changing the workflow for issue #84.
- **Disposition:** `retained` as contextual.
- **Evidence reviewed:** The PR #83 finding and its linked fix.
- **Rationale:** One version-specific invocation is not independent recurring
  evidence and does not demonstrate a repository-wide constraint. Keep the fix
  in its owning command; do not add a general CLI rule.
