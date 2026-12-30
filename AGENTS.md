# pdf2epub

Run project commands from this repository root. The canonical checks are
`pnpm lint:check`, `pnpm typecheck`, and `pnpm test:cov`.

For issue grounding, vertical delivery, TDD, verification, delivery evidence,
independent review, and pre-push quality gates, follow
[`docs/agent-implementation-workflow.md`](docs/agent-implementation-workflow.md).
Skills add only task-specific procedures.

`pnpm sonar:scan` uses the project-local scanner. Run `pnpm test:cov` first and
provide `SONAR_TOKEN` for local scans. CI supplies branch or pull request
context automatically. For a local pull request scan, pass
`sonar.pullrequest.key`, `sonar.pullrequest.branch`, and `sonar.pullrequest.base`
through `SONAR_SCANNER_JSON_PARAMS`; the local scanner otherwise analyzes the
default branch. See the shared workflow for the command shape.

The independent-review and pre-push procedure is indexed at
[`docs/agent-implementation-workflow.md#independent-review-and-pre-push-quality-gate`](docs/agent-implementation-workflow.md#independent-review-and-pre-push-quality-gate).

Agent governance commands are documented in `docs/agent-governance.md`.
Use `pnpm agent:governance classify`, `verify-evidence`, and `baseline` to
classify paths, reject stale evidence, and reproduce the confidence baseline.
