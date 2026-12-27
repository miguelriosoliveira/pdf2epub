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

## Skill ownership

Introduce a new skill only for an observed repeated failure or coordination
problem that needs a distinct, reusable procedure. The skill must have:

- an independent trigger branch that is likely to recur;
- a rubrics-based purpose with observable completion;
- representative passing and failing cases;
- one clear owner that does not duplicate this workflow or another skill.

Prefer a plain document when the material is reference-only or discoverable
through an existing skill. Do not create a skill solely to name a checklist.
