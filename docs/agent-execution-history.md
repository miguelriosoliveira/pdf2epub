# Agent execution history and telemetry

Issue #64 needs a privacy-safe view of selected agent runs, not a second copy of
their transcripts. This document records the harness inventory reported for
the current work and the history and telemetry surfaces verified on 2026-12-29.
On 2026-12-30, the maintainer confirmed they are the only active maintainer
for this repository. This inventory is repository-scoped and makes no broader
organization-wide claim. Hostnames, account identifiers, model prompts, and
private service addresses are not recorded here.

## Maintainer inventory

“Local” describes where the client runs. The model or provider can still run in
cloud. A GUI/CLI label describes the maintainer's usual surface, not every
supported way to launch that harness.

| Harness or client                           | Reported use                                       | Client location                                        | Backend / dependency                                                          | Version observed here                                                       |
| ------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Codex through T3                            | Main Codex surface; Codex CLI is used occasionally | Local T3 environment; exact machine name not supplied  | Model service is cloud-hosted                                                 | T3 build and Codex version were not available                               |
| GitHub Copilot, personal and company scopes | CLI exists; GUI is used more often                 | Local GUI/CLI; exact run target is not recorded        | GitHub-hosted services; IDE/session storage depends on surface                | CLI `1.0.130-15`                                                            |
| Google Antigravity (`agy`)                  | CLI exists and is used                             | Local CLI/GUI client; exact run target is not recorded | Google-hosted service                                                         | CLI `1.6.4`                                                                 |
| Cursor, company account scope               | CLI exists; GUI is used more often                 | Local client; each run's local/cloud target is unknown | Cursor-hosted services for cloud-backed features                              | `cursor-agent` `2026.12.23-045d656`                                         |
| OpenCode                                    | Active client option for Bedrock through LiteLLM   | Local CLI                                              | LiteLLM is reachable only while Zscaler is connected; Bedrock is cloud-hosted | Version command could not complete because it could not write its local log |
| Pi                                          | Active client option for Bedrock through LiteLLM   | Local CLI                                              | LiteLLM is reachable only while Zscaler is connected; Bedrock is cloud-hosted | CLI `1.10.0`                                                                |

The known machine inventory is “the local T3 environment” and the local client
installations above. No maintainer supplied a hostname or a separate machine
name, so this project does not claim that all tools run on one particular host
or that all maintainers use the same set. A harness's cloud model endpoint does
not make its local UI or CLI a cloud machine.

## Native history and telemetry by harness

| Harness                           | History, export, and retention                                                                                                                                                                                                                                                                                                         | Useful metadata                                                                                                                                                                                           | Gaps and handling                                                                                                                                                                                                                                                                                                                                                                                                             |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex CLI                         | The CLI writes `~/.codex/history.jsonl` by default; `[history].persistence` can be `save-all` or `none`, and `history.max_bytes` can discard oldest history. Rollout JSONL files and local metadata also exist. No six-month time guarantee is documented.                                                                             | Session/run IDs, model, timestamps, messages, and tool activity can be available in native files.                                                                                                         | Native history contains conversation content. Do not copy it wholesale. T3's own run-history export and retention behavior was not established here. [Codex history configuration](https://github.com/openai/codex/blob/main/codex-rs/config/src/types.rs)                                                                                                                                                                    |
| GitHub Copilot                    | CLI and Copilot app session records are stored under `~/.copilot/session-state/`; IDE locations differ. Local sessions can sync to GitHub by default, subject to account policy and settings. Deletion of local and synced data are separate. No six-month guarantee was established for the maintainer's settings.                    | CLI session list/info and session history can expose IDs, timestamps, tools, file changes, tokens, and session details; CLI can export HTML or session JSONL.                                             | GUI is the primary surface, and its exact IDE/storage location is unknown. Session records can include prompts and responses; exports require manual review and are not ingested. [GitHub session data](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/session-data), [Copilot CLI session data](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli/chronicle)      |
| Google Antigravity (`agy`)        | CLI exposes session commands, usage, and hooks. Actual hook configuration and local history retention are unknown; no six-month guarantee was confirmed.                                                                                                                                                                               | Hooks can identify conversations and tool calls, but hook payloads may include the last user input, transcript path, and tool results. Usage commands can report quota, which is not per-run token usage. | Do not enable hooks for telemetry without a separate privacy decision. Never record quota as token use. [Antigravity hooks](https://antigravity.google/docs/hooks/?tab=cli), [CLI reference](https://antigravity.google/docs/cli/reference/)                                                                                                                                                                                  |
| Cursor                            | Hooks exist on GUI and CLI surfaces. Native export and retention periods for this maintainer's GUI sessions are unconfirmed.                                                                                                                                                                                                           | Hooks may observe prompts, agent responses, shell/MCP activity, and file operations. A local audit-hook example can retain sensitive content.                                                             | Do not install or enable audit hooks for this task. GUI run location can be local, cloud, or remote, and was not provided per run. [Cursor hooks announcement](https://cursor.com/changelog/1-7)                                                                                                                                                                                                                              |
| OpenCode                          | Session list/export/delete commands and session metadata are available; local session data uses a local database. Sanitized export redacts some transcript/file data but still represents a session export. No automatic retention period was confirmed.                                                                               | Session metadata can include IDs, model, timestamps, token totals, duration, and cost.                                                                                                                    | Keep native exports out of the repo. Use only a manually assembled normalized event; don't treat a sanitized transcript as a transcript-free artifact. [OpenCode CLI](https://opencode.ai/docs/cli/)                                                                                                                                                                                                                          |
| Pi                                | Sessions are JSONL in `~/.pi/agent/sessions/`; the CLI supports session export/import and interactive deletion. No six-month retention guarantee was confirmed.                                                                                                                                                                        | Session stats include tool counts, token use, cost, and context usage; tool completion includes tool name and duration. Provider-reported totals can be distinguished from catalog estimates.             | Session JSONL contains prompts, responses, tool arguments/results, and file data. Do not copy it into fixtures. Accept cost only with provider-billed provenance. [Pi session format](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/session-format.md), [Pi usage](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/usage.md)                                              |
| LiteLLM to Bedrock                | The maintainer's LiteLLM configuration and log retention are not accessible from this checkout. Current LiteLLM docs say request/response content is not stored in spend logs by default, but other callbacks can receive it; the deployed proxy configuration is unknown.                                                             | Response usage may be available. Spend-log costs can be computed from LiteLLM's model-price map, so they are not automatically authoritative provider-billed costs.                                       | Do not query or change proxy configuration. Store no prompt/response data. Use token totals or cost only when the record source establishes provider-reported usage or billing. [LiteLLM UI logs](https://docs.litellm.ai/docs/proxy/ui_logs), [cost tracking](https://docs.litellm.ai/docs/proxy/cost_tracking)                                                                                                              |
| ai-memory MCP in this environment | Lifecycle hooks capture bounded session observations; `memory_read_session_observations` can read prompt/tool/stop observations. The retention sweep leaves observation pruning disabled by default; token-call tool-context pruning is also disabled by default. Effective server settings for a six-month period were not available. | Useful source for session IDs, tool calls, observed failures, and session-level token totals for connected harnesses.                                                                                     | A check in this session returned tool events with `outcome: unknown` and no reliable per-tool duration. Observation bodies can contain command output and file excerpts. Use only to identify a candidate and manually export minimized fields; never bulk-copy raw observations. It does not provide verified CPU, resident/peak memory, or machine concurrency metrics and does not cover unconnected GUI/harness sessions. |

These are capabilities and gaps, not claims that local settings are currently
enabled. A missing value stays `unavailable` with a reason. `agy usage` quota,
catalog-priced LiteLLM cost, and estimated token values are not run-level,
provider-billed measurements.

## Normalized event contract

`src/agent-governance/telemetry.ts` validates a versioned run or tool-call event.
Every observation is either `{ "status": "reported", "value": ..., "source": ... }`
or `{ "status": "unavailable", "value": null, "reason": "..." }`. Strict
objects reject unknown fields, including prompt, transcript, message, tool
argument, and tool output fields. Token records require provider-reported
provenance. A reported cost requires `source: "provider-billed"`.

The contract stores the prompt revision identifier as `promptRevision`, plus
skill and configuration revision identifiers; it never stores the contents of
those instructions. `waitDurationMs` measures time the agent or tool waited
before it started, such as a queue or provider wait. `executionDurationMs` is
the wall time of the agent run or tool call. `subprocessDurationMs` separately
captures a child process such as the product CLI, so its runtime is not
confused with agent wait time or total agent/tool duration. Every duration is
unavailable unless its source can measure it. Resource fields cover process
CPU, peak/resident memory, and active concurrency. Unknown measurements stay
unavailable.

The focused telemetry test stores and reads a synthetic normalized run event
for each inventoried harness: Codex through T3, GitHub Copilot, Google
Antigravity, Cursor, OpenCode, and Pi. These fixtures verify the shared event
contract and private store path only. They are not native exports and do not
claim that every harness exposes the same fields. Unreported values, including
resource use, tokens, and cost, remain `unavailable` in each fixture.

The CLI has no native harness adapter and installs no hooks. It accepts a
selected JSON event on stdin and requires an explicit absolute store directory
outside the repository:

```bash
pnpm agent:telemetry record \
  --store-dir "$HOME/Library/Application Support/pdf2epub/agent-telemetry" \
  --repository-root "$PWD" < /path/to/selected-event.json

pnpm agent:telemetry list \
  --store-dir "$HOME/Library/Application Support/pdf2epub/agent-telemetry" \
  --repository-root "$PWD"
```

The parent directory must already exist. On POSIX, the store and `events`
directory must be private (`0700` or stricter) and event files are written
private (`0600`). The CLI refuses Windows until equivalent private ACL checks
are implemented. Storage has no automatic purge and is outside the checkout;
maintainers should keep useful metadata for at least 183 days where the source
supports it, document native exceptions above, then use an explicit
`delete-before` command when deletion is wanted. Files already removed by a
native harness or provider cannot be recovered by this store.

For failure export, select a stored failed event and supply an abstract task
summary, failure category, verification command, and expected behavior. The
export contains only those fields, harness name, source head SHA, source event
type and status, the source exit-code observation, and an overall run outcome.
Reported exit codes retain their value and provenance; unavailable exit codes
use a fixed reason so source identifiers cannot leak through diagnostic text.
For a `tool-call` failure, the overall run outcome stays `unknown` unless a
separate run-level event establishes it. The export omits event, session, and
run IDs. Review the output before placing it in the evaluation suite. Do not
include private task wording, prompt excerpts, tool output, PDFs, derived book
content, account identifiers, personal paths, or credentials.

## Historical failure evidence

The MCP observations identified a candidate from a local Copilot CLI session:
a local shell tool call returned exit code 128 amid transient resource
exhaustion. The history does not establish that the overall agent task failed
or retain the original process configuration and full tool sequence.

The versioned case at `agent-evals/cases/local-copilot-shell-tool-exit-128.json`
is now verified by a controlled CLI replay. The test starts a local Node child
that exits 128, records a minimized tool-call event to a private temporary
store, runs `agent-telemetry export-failure`, and compares the output to the
case. Its independent expected behavior preserves the failed tool-call status
and exit code, keeps the overall run outcome `unknown`, and omits source IDs.
This verifies the observable failure shape and redacted export without paid
services or real resource exhaustion. It does not reproduce the underlying OS
resource-exhaustion cause or claim that the whole agent run failed.

The #64 exportable-case criterion is verified. The exact historical cause is
still unverified; the separate agent-evaluation runner in #58 can consume this
case without treating the tool-call failure as a failed overall run.
