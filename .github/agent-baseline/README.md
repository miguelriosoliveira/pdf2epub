# Agent confidence baseline

`tasks.yml` is the versioned input for the first confidence baseline. It records
eight recent pull requests across documentation, features, maintenance,
regression, dependency, testing and governance work.

The initial values are intentionally conservative:

- regressions mean known post-merge regressions observed when the baseline was
  captured;
- critical findings mean unresolved critical findings at merge;
- human interventions currently count the explicit human merge as one;
- cost remains `null` with a required `costReason` because historical agent cost
  was not instrumented;
- `evidenceRef` points to the source PR.

Generate the report without timestamps or environmental output:

```bash
pnpm agent:governance baseline \
  --input .github/agent-baseline/tasks.yml \
  --output .github/agent-baseline/report.json
```

The generated report is a first observation, not an authorization to merge.
Only a future policy or reviewed shadow period can promote a task class.

When adding future observations, record a numeric `costUsd` whenever usage data
exists. Otherwise keep it `null` and state the reason; never substitute zero for
an unknown cost.

Validate governance workflow changes with a docs-only pull request. The canary
must show a low-risk classification, protected-environment approval and a
successful completion bound to the pull request's head and base revisions.
