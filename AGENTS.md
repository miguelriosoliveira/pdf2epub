# pdf2epub

Run project commands from this repository root. The canonical checks are
`pnpm lint:check`, `pnpm typecheck`, and `pnpm test:cov`.

`pnpm sonar:scan` uses the project-local scanner. Run `pnpm test:cov` first and
provide `SONAR_TOKEN` for local scans; CI authenticates before using the same
command.

When reviewing a pull request, comment `@coderabbitai review`. A local
`coderabbit review` is opportunistic: run it when the CLI and quota are
available, and skip rate-limit or availability failures without blocking the
required checks.
