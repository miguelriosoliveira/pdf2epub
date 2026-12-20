---

name: refine-user-story
description: Refine pdf2epub GitHub issues and epics into implementation-ready user stories. Use when asked to refine an issue, break down an epic or story, define precise acceptance criteria, grill the product intent into shared understanding, or refine the next issue.
---

# Refine pdf2epub user stories

## 1. Ground the story

Read the current issue, comments, parent and child relationships, linked pull requests, relevant code and tests, `README.md`, and `ROADMAP.md`. Follow the repository instructions currently present in the checkout.

Use remembered or prior-generated summaries as leads, not requirements.

**Completion criterion:** The current issue state, user outcome, known dependencies, and implementation evidence are accounted for.

## 2. Resolve product boundaries

Ask focused questions about decisions that change scope or acceptance:

- who receives the value,
- required and optional behavior,
- failure and edge cases,
- compatibility and data-preservation expectations,
- offline, performance, privacy, and manual-review constraints,
- work deliberately left out of scope.

Batch related questions. Continue until every material boundary has an answer. Use the `grilling` skill when the user explicitly requests relentless questioning.

**Completion criterion:** No disputed requirement is hidden by an implementation assumption.

## 3. Shape independently deliverable work

Keep the parent story outcome-focused. Split children only when each child has:

- one deliverable outcome,
- explicit prerequisites,
- independently meaningful verification,
- a concise scope boundary.

Order prerequisites before consumers. Preserve the existing issue hierarchy unless the user requests a different structure.

**Completion criterion:** The proposed work is dependency-ordered and each child can be understood, implemented, and verified independently.

## 4. Draft the issue

Use this structure:

```md
As a <user>, I want <outcome> so that <value>.

## Acceptance criteria

- [ ] Observable behavior...
- [ ] Relevant edge and negative cases...
- [ ] Compatibility or preservation requirements...

**Verify:** concrete automated or manual scenarios and applicable project checks.

**Excluded:** work intentionally delegated elsewhere or deferred.
```

Acceptance criteria must be testable without prescribing an implementation design. Include only project checks applicable to the story.

**Completion criterion:** The draft states a reader-visible outcome, testable behavior, verification, and explicit exclusions.

## 5. Confirm and publish

Present the proposed decomposition or issue body before mutation. Create or update issues only after approval.

Before moving to another story, verify completion from current code, tests, pull requests, and issue evidence rather than closure alone.

**Completion criterion:** Every resulting issue is independently understandable, correctly ordered, verifiable, and explicitly bounded.
