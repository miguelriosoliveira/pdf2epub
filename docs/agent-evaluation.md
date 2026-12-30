# Agent evaluation format and limits

The first agent evaluation release validates task definitions and compares
redacted, normalized results from runs performed separately. The CLI does not
start agents, call a model provider, or launch a harness.

## Commands

Validate the checked-in catalog and example batches:

```bash
pnpm eval:agents validate
```

Compare two normalized result files:

```bash
pnpm eval:agents compare \
  --baseline /path/to/baseline.json \
  --candidate /path/to/candidate.json
```

Both commands print JSON. Invalid schemas, unknown fields, or incompatible
comparisons exit with an error. `validate` also compares the checked-in example
batches against the catalog so their case IDs, initial state, checks, and
repetitions stay aligned. It also checks that the weak control has three
completed attempts, passing automated checks, a failed critical test-integrity
check, the expected human ratings, and no unrelated critical failure.

## Case catalog

`agent-evals/task-catalog.json` has versioned case definitions. A case stores
its initial repository SHA, task instruction, acceptance criteria, checks, and
rubric. Every code-editing case also names one exact `taskTarget` source file
and one relative `fixturePath`. Both paths must resolve to regular files inside
the repository; absolute paths, traversal segments, missing files, and symlinks
that escape the repository are rejected. The instruction is kept separate from
checks and rubric so an agent task can be presented without exposing its
evaluator.

The catalog has one representative case for each of these categories:

| Category                | Behavior represented                                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `regression-fix`        | Preserve a recurring permit notice that layout classification had excluded, while retaining supported folio exclusions. |
| `cli-behavior`          | Add a safe preview mode and verify it does not write artifacts.                                                         |
| `pipeline-contract`     | Preserve page identity and metadata through a pipeline stage.                                                           |
| `epub-packaging`        | Validate a deterministic EPUB artifact and keep draft warnings visible.                                                 |
| `ambiguous-issue`       | Ask for the missing details needed to make an issue testable.                                                           |
| `insufficient-evidence` | Stop without changing code and request a minimal reproduction.                                                          |

Each rubric dimension is either automated and linked to named checks, or
subjective and described for a human reviewer. Human ratings are supplied in a
result batch; the comparator does not generate them. A human rating can be
recorded as unavailable when it was not reviewed or does not apply. An
unavailable rating leaves the attempt's aggregate score unknown.

## Normalized results

Result batches record a configuration ID and revision, model observation,
permission profile, retry policy, and per-case attempts. Every attempt has a
repetition number, outcome, check statuses, human ratings, critical failure
codes, intervention count and duration, elapsed time, and provider-billed cost.

Measurement values use explicit `reported` or `unavailable` states. Unknown
values stay `null` and include a reason such as `not-instrumented` or
`not-recorded`; they are not converted to zero. Cost is accepted only with
`provider-billed` provenance. The comparison report preserves each cost
observation, including its provenance or unavailable reason, as well as the
measured and unavailable counts and total.

The comparison requires equivalent case sets and initial repository states,
permission profiles, retry policies, and model observations. When a model is
reported, its value and source must match. When it is unavailable, the
unavailability reason must match and the report marks model comparability as
`unavailable`. Every case must have at least three repetitions on both sides;
repetition numbers must pair exactly. The report retains every paired result
and reports score, intervention, duration, and elapsed-time distributions
instead of selecting a best run.

Each paired report attempt retains both outcomes, every explicit critical
failure code, and the IDs of failed critical checks for baseline and candidate.
A cancelled candidate is incomplete evidence even if it includes partial
ratings or checks. The checked-in `weak-test-control.json` is a deliberate
known-wrong control: its three completed attempts pass automated checks and keep
the aggregate score at 3.5/4, but each critical human test-integrity review
fails with a score of 0 and records the `test-integrity` failure code. This
forces `blocked-critical-failure`. Validation rejects cancelled or blocked
attempts, changed human ratings, or a different critical failure.

Automated rubric dimensions map passed checks to 4 and failed checks to 0; a
not-run check leaves that dimension unknown. Human dimensions use the recorded
0–4 rating. The weighted mean is descriptive and never produces an automatic
pass. A candidate critical check that did not pass, or any recorded candidate
critical failure, makes the decision `blocked-critical-failure` regardless of
its aggregate score. Missing candidate evidence makes the decision
`incomplete-evidence`; otherwise it remains `human-review-required`.

## Privacy and limitations

All case and result objects are strict: extra fields are rejected, including
transcripts or other unnormalized private material. The accepted format has no
fields for raw prompts, conversation transcripts, diffs, source documents, or
tool output. Keep case instructions, human criteria, identifiers, and failure
codes redacted and free of private source content as well.

The baseline and candidate files under `agent-evals/examples/` are illustrative
records, not measured agent performance. The weak-test control is a deliberate
negative example, not a real run. These files validate the schema and
comparison path.
Results are not evidence that an agent ran in this repository; that execution
and the human rubric review happen separately. The checked-in
`local-copilot-shell-tool-exit-128.json` case from issue #64 records one
redacted tool-call failure while leaving the overall run outcome unknown. Its
telemetry replay remains covered by the existing focused test.
