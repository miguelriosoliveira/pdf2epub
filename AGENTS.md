# pdf2epub

Run project commands from this repository root. The canonical checks are
`pnpm lint:check`, `pnpm typecheck`, and `pnpm test:cov`.

For issue grounding, vertical delivery, TDD, verification, and delivery
evidence, follow
[`docs/agent-implementation-workflow.md`](docs/agent-implementation-workflow.md).
Skills add only task-specific procedures.

`pnpm sonar:scan` uses the project-local scanner. Run `pnpm test:cov` first and
provide `SONAR_TOKEN` for local scans; CI authenticates before using the same
command.

Agent governance commands are documented in `docs/agent-governance.md`.
Use `pnpm agent:governance classify`, `verify-evidence`, and `baseline` to
classify paths, reject stale evidence, and reproduce the confidence baseline.

When reviewing a pull request, comment `@coderabbitai review`. A local
`coderabbit review` is opportunistic: run it when the CLI and quota are
available, and skip rate-limit or availability failures without blocking the
required checks.

## Pull request review loop

For implementation work, use at most five review/fix rounds before a pull
request. A round reviews the net diff, fixes every actionable finding, and
reruns the canonical checks. Stop only after the checks pass or only issues
requiring a user decision remain. Do not report a PR as ready while findings
are still actionable.

If actionable findings remain after the five-round limit, add them to the pull
request description under a clear heading such as `## Still unresolved` and
include a warning such as "Not yet resolved; requires additional review/fix
rounds." Keep this list updated until every item is fixed or explicitly
accepted by the user.

Run `pnpm sonar:scan` locally after `pnpm test:cov` and before the first push
or any later push containing implementation changes. Require the Sonar scan
to report no new issues, or explicitly document any accepted exception.

Use the CodeRabbit CLI as a final pre-push review only when the branch is
already ready to send: canonical checks pass, the local Sonar scan is clean,
and the remaining diff has been reviewed. Its usage is rate-limited, so do not
spend a run on an unfinished branch or on routine intermediate iterations.

For pull request review comments, reply briefly to each actionable thread
after its fix is verified. State what changed and the relevant validation; if a
finding is rejected or deferred, explain why in that thread. Resolve threads
only when explicitly authorized.
