# Agent implementation workflow

Use this workflow for repository work in any agent harness. It is the shared
source for implementation behavior; `AGENTS.md` and skills only index it or
add task-specific procedures.

## Ground the task

Read the current issue and comments, parent and child relationships, linked
pull requests, relevant code, tests, and documentation. Distinguish confirmed
requirements from remembered summaries and historical conclusions.

Resolve only decisions that can change scope, behavior, compatibility, privacy,
or acceptance. Record:

- the user-visible outcome;
- prerequisites and evidence that already exists;
- exclusions and unresolved questions;
- applicable commands and environments.

**Completion:** the task, current state, dependencies, and unanswered product
decisions are explicit and supported by repository evidence.

## Keep implementation lessons scoped

Record a significant decision or reusable gotcha in
[`agent-learning.md`](agent-learning.md) when it may help a future change.
Routine or mechanical changes do not need a lesson entry. An observation starts
as contextual or a candidate; it does not change shared guidance by itself.

Promote, revise, or supersede shared guidance only after explicit maintainer
review and either independent recurring evidence or a demonstrated structural
constraint. Record the evidence, scope, counterexamples, affected guidance, and
review rationale. At periodic epic checkpoints and before workflow changes,
review the affected entries and record whether each was retained, updated,
promoted, or superseded, with a reason.

**Completion:** observations remain bounded to their evidence, and any shared
guidance change has a review record that explains its scope and limits.

## Specify the destination

Before implementation, define:

- observable acceptance behavior and negative cases;
- affected interfaces, modules, persisted formats, and migrations;
- test seams and what each verifies or leaves manual;
- proportional product verification;
- compatibility constraints and intentional exclusions.

The destination must describe the repository as it exists, not an imagined
architecture. `refine-user-story` owns issue refinement and issue mutation;
implementation may consume its result without repeating that work.

**Completion:** every acceptance criterion is testable and has a named
verification path.

## Shape vertical slices

For medium or large work, define ordered vertical slices before parallel work.
Each slice must state:

| Field         | Requirement                                           |
| ------------- | ----------------------------------------------------- |
| User value    | One independently useful observable outcome           |
| Prerequisites | Earlier slices or external work that must exist       |
| Scope         | Required files and behaviors                          |
| Exclusions    | Related work owned by another slice or deferred       |
| Verification  | Focused automated and product evidence for this slice |

A slice crosses the layers needed for its outcome. A horizontal task such as
"write all tests" or "implement all models" is not a slice. Parallelize only
after prerequisites and file ownership are unambiguous; otherwise work
bottom-up or in a short, verifiable PR stack.

Representative task shapes:

| Task             | Critical workflow adaptation                                                           |
| ---------------- | -------------------------------------------------------------------------------------- |
| Feature          | Add an observable test first, then verify the real user path and artifact              |
| Bug              | Reproduce the reported symptom with a failing regression before changing code          |
| Issue refinement | Produce testable criteria and exclusions; mutate the issue only after approval         |
| Documentation    | Verify references and commands; mark product verification not applicable with a reason |

**Completion:** every slice is independently understandable, ordered, scoped,
and verifiable.

## Implement with TDD

For each new or repaired behavior:

1. write one public-behavior regression test;
2. run it and confirm RED for the expected reason;
3. make the smallest correct implementation;
4. run focused checks and reach GREEN;
5. refactor and rerun without changing behavior.

Prefer observable outputs over call-count or implementation-detail assertions.
Documentation, mechanical changes, and already-covered behavior may use the
proportional checks that exercise the changed boundary instead.

**Completion:** each changed behavior has a failing-before and passing-after
test, or the evidence explicitly explains the applicable exception.

## Verify and record delivery

Review the net diff against the destination and exclusions. Run affected tests,
the canonical project checks from `AGENTS.md`, and the product verifier when
CLI, workspace, review, publication, packaging, or OCR behavior changed.
Inspect generated artifacts rather than treating command exit alone as proof.

Create delivery evidence for the exact reviewed content. Version 2 records:

- the task kind, issue or task reference, and title;
- current `headSha`, the selected base ref's `baseSha`, and a clean
  working-tree binding;
- applicable checks and review findings;
- product verification command, artifact reference, or an explicit reason it
  does not apply;
- unresolved risks with a concrete next action;
- the final outcome and a short summary.

Use the current policy fields and this shape:

```json
{
	"version": 2,
	"workingTreeStatus": "clean",
	"task": {
		"kind": "feature",
		"reference": "#123",
		"title": "Observable task title"
	},
	"headSha": "<40 or 64 hexadecimal characters>",
	"baseSha": "<40 or 64 hexadecimal characters>",
	"policyVersion": 1,
	"policySha256": "<SHA-256 of the head policy>",
	"risk": "low",
	"checks": [
		{ "name": "pnpm lint:check", "status": "passed" },
		{ "name": "pnpm typecheck", "status": "passed" },
		{ "name": "pnpm test:cov", "status": "passed" }
	],
	"findings": [],
	"productVerification": {
		"status": "passed",
		"command": "pnpm verify:pdf2epub",
		"evidence": ".cache/verify-pdf2epub/<run>/evidence.json",
		"summary": "The real CLI and EPUB flow passed."
	},
	"unresolvedRisks": [],
	"decision": "eligible-for-shadow",
	"outcome": {
		"status": "completed",
		"summary": "The requested behavior is verified."
	}
}
```

For non-product changes, set `productVerification` to `not-applicable` with a
reason. Use `not-run` for an applicable but unexecuted verification and mark the
outcome `needs-user-decision` or `blocked` and the decision `human-review` or
`blocked`. Keep `eligible-for-shadow` for completed deliveries that meet all
requirements. A completed outcome requires passed checks, passed or
not-applicable product verification, and resolved findings.

Validate and bind the evidence with:

```bash
pnpm agent:governance verify-evidence \
  --evidence /path/to/evidence.json \
  --base origin/main \
  --head HEAD
```

The parser still accepts version 1 governance evidence for historical
verification, but new delivery evidence uses version 2. Any commit, rebase,
base update, or policy change invalidates the evidence and requires a new run.

**Completion:** the current SHAs and policy match the verified content, all
applicable checks have explicit status, product artifacts were inspected when
applicable, and remaining risks and outcome are stated.

## Independent review and pre-push quality gate

Use the repository's [pull request template](../.github/PULL_REQUEST_TEMPLATE.md)
to make the goal, one coherent change, verification, unresolved decisions, and
stack easy to assess without session history. Link longer evidence instead of
repeating it in the description. Split independent changes; if a cohesive diff
is large, explain why it could not be split and how to review it.

For implementation work, ask a reviewer separate from the implementer to review
the net diff against the issue and approved plan. Give the reviewer a fresh
context and the exact revision under review; do not make the implementer's
summary a substitute for inspecting the diff.

For each actionable behavior finding, the reviewer supplies a regression test
that exercises the public behavior, runs it against the reviewed revision, and
records the command and failing RED result before the implementation is
changed. The reviewer may create the test in an isolated worktree and return
the patch with the review. The implementer brings the test into the working
branch, confirms the same RED result when needed, fixes the behavior, and
records the passing GREEN result. For documentation or other findings without
a behavior seam, the reviewer cites the source and explains the required
change instead of inventing a test. The reviewer does not implement the fix.

Keep the existing maximum of five review/fix rounds. Each round reviews the net
diff, fixes every actionable finding, and reruns the canonical checks. Stop
when the checks pass or only findings that require a user decision remain. If
the checks still fail or actionable findings remain after round five, stop
without starting another round. Keep the PR unready, record the remaining
findings and check results in its description, and request a user decision. Do
not call a change ready while actionable findings remain. When a review loop is
attached to a pull request, reply briefly to each actionable thread after its
fix is verified, state the change and validation, and explain rejected or
deferred findings. Resolve threads only when explicitly authorized.

When a maintainer wants progress visibility, push a draft PR once the first
coherent slice is ready, even if review and quality gates are still running.
Mark the PR as draft, identify every pending check and known gap in its body,
and do not present it as ready to merge. The early draft push that shares this
first coherent slice is allowed before the gate while checks are still running.
Before the first push for a PR that will be opened ready for review, before the
push that marks a draft PR ready for review, and before every later push with
implementation changes, run `pnpm test:cov` and then the project-local
`pnpm sonar:scan`. Require Sonar to report no new issues, or record the specific
accepted exception.

CI detects its GitHub branch or PR context automatically. A local scan is not
running in that integrated context, so it must pass the matching SonarCloud
parameters explicitly or it will analyze the default branch. For an open PR,
use the PR number and current branch in `SONAR_SCANNER_JSON_PARAMS`:

```bash
SONAR_SCANNER_JSON_PARAMS='{"sonar.pullrequest.key":"123","sonar.pullrequest.branch":"feat/example","sonar.pullrequest.base":"main"}' pnpm sonar:scan
```

For a local branch scan without a PR, use `sonar.branch.name` and
`sonar.branch.target` instead. A changed head, base, or policy invalidates
earlier delivery evidence and requires verification again.

Treat CodeRabbit review capacity as scarce. In the current setup, the CLI and
PR-comment routes have separate short quotas that can vary by account and plan.
First finish the canonical checks, local Sonar scan, independent review, and all
actionable fixes. Then choose one route—the CLI or the PR comment—based on
which has capacity: run local `coderabbit review` or comment
`@coderabbitai review`. Do not call both for the same diff. Complete this
review before asking a maintainer to approve a protected environment or mark
the PR ready, so CodeRabbit findings do not trigger another unnecessary
approval cycle.

If CodeRabbit reports a known cooldown and its review is the only remaining
quality step, wait once for the reported retry interval and then make one
review attempt. Do not retry in a loop or use paid credits without explicit
authorization. If the final attempt remains unavailable, record it as skipped
with the reason; quota or service unavailability is not a code-quality failure
and does not replace the independent review. Keep the PR in draft and ask a
maintainer whether to proceed without a CodeRabbit review. Do not mark the PR
ready or treat the review as passed until a maintainer explicitly chooses to
proceed without it.

## Skill ownership

Introduce a new skill only for an observed repeated failure or coordination
problem that needs a distinct, reusable procedure. The skill must have:

- an independent trigger branch that is likely to recur;
- a rubrics-based purpose with observable completion;
- representative passing and failing cases;
- one clear owner that does not duplicate this workflow or another skill.

Prefer a plain document when the material is reference-only or discoverable
through an existing skill. Do not create a skill solely to name a checklist.
