# Spec: run metrics for the evaluation harness

| | |
| --- | --- |
| Status | Implemented on branch `claude/eval-metrics`, not reviewed yet |
| Date | 2026-12-11 |
| Jira | KAN-126 (harness), KAN-127 (gx vs Claude Code / Codex), KAN-128 (arbiters), KAN-129 (planner), KAN-130 (merge conflicts), KAN-131 (time and tokens) |
| Builds on | [`../runs.md`](../runs.md), [`../data_models.md`](../data_models.md), [`../architecture.md`](../architecture.md) |

## 1. Goal

An evaluation harness, in its own repo, starts gx Cloud runs on a fixed set of open-source tasks through the public interface (MCP `start_run`) and compares them with plain Claude Code and Codex. After each run it reads back what the run cost and what it did. This spec covers only the gx Cloud side: what each run records, and **one read endpoint plus one MCP tool** that return it for a finished (or live) run. The harness, the task set and the scorers are out of scope.

The endpoint returns **raw facts**, not scores: the harness computes slice size, overlap, conflict rate, cost per task and so on.

## 2. What is recorded, and where

```mermaid
flowchart LR
  subgraph SBX["Sandbox (runner)"]
    OA["Our agents<br/>setup · planner · arbiter · conflict resolver<br/>demo · joint tester · joint fixer"]
    EN["Engine CLI (graph-execution 2.0.8)<br/>task · fixer · merge resolver · reviewers · tester · summarizer"]
    WU["Slice wrap-up<br/>parent merge · slice diff"]
  end
  OA -- "CLI JSON result / turn.completed" --> AU["agent_usage event"]
  EN -- "stdout: [label] {result line}" --> AU
  EN -- "stdout: merge conflict / merged" --> MR["merge_recorded event"]
  WU --> MR
  WU -- "files" --> SR["slice_ready / slice_finished<br/>repos[].files"]
  AU --> SRV["Server /runner/v1/events"]
  MR --> SRV
  SR --> SRV
  SRV --> AC[("agent_calls")]
  SRV --> RM[("run_merges")]
  SRV --> TA[("task_attempts")]
  SRV --> SLR[("slice_repos.diff_files")]
  AC & RM & TA & SLR --> EP["GET /api/v1/runs/:id/metrics<br/>MCP get_run_metrics"]
```

| Need | Source | Storage |
| --- | --- | --- |
| **Time** (KAN-131) | Run steps: the `run.status` run events (`moveRun` writes one per move, with its time). Slices: `slice.state` run events. Tasks: `tasks.started_at` / `finished_at` and, new, one row per attempt. Sandboxes: `sandboxes.created_at` / `destroyed_at` per job. Agent calls: `duration_ms` where the CLI reports it. Billing time: `usage_days`. | Existing tables, plus **`task_attempts`** (new) and `agent_calls.duration_ms` (new). |
| **Tokens** (KAN-131) | Every CLI call of our own agents (`runAgent`) and every engine agent call, from the CLI's own usage report. | **`agent_calls`** (new), one row per CLI call. |
| **Merge conflicts** (KAN-130) | Engine task merges (into the engine's integration branch, from its stdout) and the runner's parent-slice merge (`mergeResolving`). | **`run_merges`** (new), one row per merge. |
| **Planner output** (KAN-129) | `slices`, `tasks` (with `diff_files`), the plan settings on `runs`; new: the files each slice changed per repo. | Existing, plus **`slice_repos.diff_files`** (new). |
| **Arbiter / escalation decisions** (KAN-128) | `escalations`, `questions`, `decisions` (already complete: who, action, reasoning, time), plus retries and give-ups. | Existing, plus **`task_attempts`** (new) for retries. |
| **Outcome** | `runs` end fields, `runs.test_plan`, `slice_repos` (branch, PR, `pushed_sha`, publish state, `test_cases`). | Existing. |

### 2.1 Tokens: what the CLIs report

| CLI | Where | Fields |
| --- | --- | --- |
| Claude Code (`-p --output-format json` for our agents, `stream-json` in the engine) | The `{"type":"result", …}` object, once per call | `usage.input_tokens`, `usage.output_tokens`, `usage.cache_read_input_tokens`, `usage.cache_creation_input_tokens`, `total_cost_usd`, `duration_ms`, `num_turns`, `modelUsage` (keyed by model id) |
| Codex (`codex exec --json`) | The `{"type":"turn.completed","usage":{…}}` line, once per call | `input_tokens`, `cached_input_tokens`, `output_tokens` (no model, no cost, no duration) |

`parseAgentUsage` (`apps/runner/src/agents/usage.ts`) reads both. Codex's `input_tokens` already includes `cached_input_tokens`; Claude's `input_tokens` excludes the cache. To make the two comparable, **`inputTokens` is stored as the uncached input** for both (Codex: `input_tokens - cached_input_tokens`), `cacheReadTokens` as the cached input, `cacheWriteTokens` as Claude's cache creation (0 for Codex).

**Our own agents.** `runClaude` / `runCodex` already parse the CLI output. They now also read the usage (on success and on a failed call that still printed it) and pass it to `runAgent`, which times the call and reports it through a sink the runner sets at start (`setAgentUsageSink`), as an `agent_usage` event. The role is the call's `step` (`setup`, `planner`, `arbiter`, `conflict_resolver`, `demo`, `joint_tester`, `joint_fixer`).

**Engine agents.** The engine's provider adapters pass any line they don't recognise through unchanged, so the Claude `result` line and the Codex `turn.completed` line reach the engine's output. The engine prints every agent's output on its stdout with a prefix that names the agent (`dist/runner/run.js`, `dist/agents/*.js`), and the runner already reads that stdout line by line (`failureLineReader`). The new `engineOutputReader` (`apps/runner/src/engine/engine-output.ts`) reads the same stdout:

| stdout line | Role | Task |
| --- | --- | --- |
| `[<taskId>] <line>` | `task` (fix rounds run the same agent: counted as `task`) | `<taskId>` |
| `[resolver <taskId>] <line>` | `merge_resolver` | `<taskId>` |
| `[fixer <label>] <line>` | `fixer` | none |
| `[<role> <label>] <line>` (`reviewer`, `tester`) | that role | none |
| `task <id>: merge conflict in a, b; running the resolver` | starts a conflicted merge | `<id>` |
| `task <id>: resolver <reason>; retry N/M` | counts a resolver attempt | `<id>` |
| `task <id>: merged` | the merge is in: `clean`, or `resolved` after a conflict | `<id>` |
| `task <id> failed: …` during a conflicted merge | `unresolved` | `<id>` |

Stdout is the source rather than the `logs/<label>.log` files the transcript follows, because (a) the merge resolver writes into the task's own log file (`label: task.id`), so the file can't tell the two apart, and (b) stdout is never read twice: an engine run resumed in the same sandbox (`--resume`, same run folder) starts a new process with fresh stdout, while a new log follower would read the run's log files again from the start.

A Codex line carries no model: the engine run's `--model` (the run's light model) is recorded, or `null` when the engine used the provider's default.

### 2.2 What the engine can't give without changes

Recorded as `gaps` in the response (section 5) so the harness knows what is missing:

1. **The failure summarizer's tokens.** `summarizeFailure` (`dist/agents/summarizer.js`) drains its agent's events without printing them. Its output reaches only `logs/summary-<node>.log`. Needed in the engine: print it with a `[summarizer <label>]` prefix like the other agents, or write a per-call usage record (below).
2. **Duration of engine agent calls on Codex.** Codex reports no duration. Claude's `result` line has `duration_ms`, so Claude calls have it.
3. **Conflicted files of engine merges are exact, but the side of a resolver retry isn't.** The `merge conflict in …` line lists the files; nothing says which hunks the resolver changed.
4. **Long result lines.** A Claude `result` line holds the agent's final message. Lines over 1 MB (`MAX_ENGINE_LINE_CHARS`) are dropped by the line reader, losing that call's usage. Not seen in practice.
5. **Exact attribution of engine retries.** `withRetries` inside the engine (`config.attempts`) retries an agent without a line the runner can tie to a usage line; each retry's usage is still counted (one `result` line per CLI call), under the same task and role.

What the engine should add (one change covers 1, 2 and 5): append one JSON line per agent call to `<runDir>/usage.jsonl`, `{ label, role, taskId?, model, startedAt, endedAt, exitCode, usage }`, written by the provider wrapper (`teeOutput`). The runner would then read that file instead of parsing stdout.

### 2.3 Merges

| Kind (`run_merges.kind`) | What | Recorded by |
| --- | --- | --- |
| `task_into_integration` | The engine merges a finished task's branch into its integration branch (the slice's branch in the repo). Conflicts go to the engine's merge resolver. | The runner, from the engine's stdout (2.1). Key `engine:<engine run id>:<task id>`: a resumed engine run that merges the task again updates the same row. |
| `parent_into_slice` | A child slice whose branch lacks its parent's final branch (after a recovery) merges it in `prepareSlice` with our conflict resolver (`mergeResolving`). | The runner, in `mergeResolving`. |

`outcome`: `clean` (no conflict), `resolved` (conflict, resolver succeeded), `unresolved` (conflict, resolver gave up), `failed` (the merge failed for another reason). Today no gx path merges a newer base into a run (the run builds on its start base, runs.md "Publishing"), and publishing pushes one squashed commit, so there is no `base_update` merge to record. The kind list is a `CHECK`, so adding one later is a one-line migration.

### 2.4 Retries and give-ups (KAN-128)

The server writes one `task_attempts` row per task attempt from the events it already gets: `task_state` (`running` starts it, a final state ends it with its `outcome`; `not_started` with a higher `attempt` opens the next one) and `task_failure` (the attempt's `failure_cause` and `retry_verdict`, which `tasks.failure_cause` overwrites). The response then lists:

- **retries**: attempt N+1 of a task, decided by `runner` (the automatic restart, `MAX_TASK_ATTEMPTS` = 3), with the reason = attempt N's failure cause;
- **stops**: a task that ended `not_done` on its last attempt (decided by `runner`, reason its last failure cause), `dropped` by a decision (decided by that decision's `decidedBy`, reason its reasoning), or dropped when its escalation question expired (decided by `timeout`); a slice that `failed` or was `skipped` (decided by `runner`, reason `slices.failure_reason`).

Decisions, escalations and questions are returned as stored. An expired question's decision is stored as `decided_by = 'arbiter'` with "No answer in 3 hours."; the response reports it as `decidedBy: 'timeout'` (its question is `expired`) so the harness can tell the arbiter's own choices from time-outs.

## 3. Data model changes

Migration `packages/db/migrations/0048_cool_forge.sql`, generated with `db:generate`.

### `agent_calls` (new)

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `sandbox_id` | `uuid` → `sandboxes`, set null | The sandbox that reported it |
| `slice_id` | `uuid` → `slices`, cascade, nullable | From the event's `sliceSeq`, else the task's slice, else the sandbox's slice |
| `task_id` | `uuid` → `tasks`, cascade, nullable | From the event's `engineTaskId` |
| `run_repo_id` | `uuid` → `run_repos`, cascade, nullable | |
| `call_key` | `text` | Unique with `run_id`: a repeated event is a no-op |
| `role` | `text` (`AGENT_ROLES`) | `setup`, `planner`, `arbiter`, `conflict_resolver`, `demo`, `joint_tester`, `joint_fixer`, `task`, `merge_resolver`, `fixer`, `reviewer`, `tester`, `summarizer`, `other` |
| `source` | `text`: `runner` / `engine` | |
| `provider` | `text` | |
| `model` | `text`, nullable | Claude: the `modelUsage` key with the most output tokens; Codex: the model the call was given |
| `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` | `bigint`, default 0 | See 2.1 |
| `cost_usd` | `double precision`, nullable | Claude's `total_cost_usd` (an estimate, also on a subscription); null for Codex |
| `duration_ms` | `integer`, nullable | Our agents: timed by the runner. Engine: Claude's `duration_ms`. |
| `turns` | `integer`, nullable | Claude's `num_turns` |
| `ok` | `boolean` | The call succeeded (our agents) or the CLI reported no error (engine) |
| `finished_at` | `timestamptz` | When the runner saw it end |
| `created_at` | `timestamptz` | |

### `run_merges` (new)

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `run_id` (cascade), `sandbox_id` (set null), `slice_id`, `task_id`, `run_repo_id` (cascade, nullable) | | As above |
| `merge_key` | `text` | Unique with `run_id`; a later event with the same key updates the row |
| `kind` | `text` (`MERGE_KINDS`) | `task_into_integration`, `parent_into_slice` |
| `source_ref`, `target_ref` | `text`, nullable | Branch or ref merged, and into what |
| `conflicted` | `boolean` | |
| `conflicted_files` | `jsonb` `string[]`, default `[]` | |
| `outcome` | `text` (`MERGE_OUTCOMES`) | `clean`, `resolved`, `unresolved`, `failed` |
| `resolver_attempts` | `smallint`, default 0 | |
| `detail` | `text`, nullable | Why it failed, redacted |
| `started_at`, `finished_at` | `timestamptz`, nullable | |
| `created_at`, `updated_at` | `timestamptz` | |

### `task_attempts` (new)

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `run_id` (cascade), `task_id` (cascade) | | |
| `attempt` | `smallint` | Unique with `task_id` |
| `started_at`, `finished_at` | `timestamptz`, nullable | |
| `outcome` | `text`, nullable | The task state the attempt ended in (`merged`, `not_done`, `dropped`), null while it runs |
| `failure_cause` | `text`, nullable | Redacted, ≤ 500 characters, like `tasks.failure_cause` |
| `retry_verdict` | `text`, nullable (`RETRY_VERDICTS`) | |

### `slice_repos.diff_files` (new column)

`jsonb`, nullable: `[{ path, added, deleted }]`, the slice's branch against its stack base in that repo (`git diff --numstat <stack base> <slice branch>`), from `slice_ready` / `slice_finished` / `finished` (`FinishedSliceRepo.files`, new and optional). Null when the runner didn't send it (older runners, slices with no branch).

### Deletion and purge

All three tables cascade with the run, so deleting a run deletes them. `purge_old_data` deletes them explicitly with the run's other per-run rows, and clears `slice_repos.diff_files` (file paths count as the user's code, like `tasks.diff_files`). A purged run's metrics answer has `purged: true` and empty lists.

## 4. Runner → server messages

Two new `RunnerEvent`s (`packages/contracts/src/runner.ts`), one optional field:

```ts
ev('agent_usage', {
  key: z.string().min(1).max(200),          // unique per run
  role: z.enum(AGENT_ROLES),
  source: z.enum(['runner', 'engine']),
  provider: Provider,
  model: z.string().max(200).nullable(),
  engineTaskId: z.string().optional(),
  sliceSeq: z.number().int().min(1).optional(),
  runRepoId: z.string().optional(),
  inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens: z.number().int().min(0),
  costUsd: z.number().min(0).nullable(),
  durationMs: z.number().int().min(0).nullable(),
  turns: z.number().int().min(0).nullable(),
  ok: z.boolean(),
}),
ev('merge_recorded', {
  key: z.string().min(1).max(200),
  kind: z.enum(MERGE_KINDS),
  runRepoId: z.string().optional(),
  sliceSeq: z.number().int().min(1).optional(),
  engineTaskId: z.string().optional(),
  sourceRef: z.string().max(500).nullable(),
  targetRef: z.string().max(500).nullable(),
  conflicted: z.boolean(),
  conflictedFiles: z.array(z.string().max(1000)).max(500),
  outcome: z.enum(MERGE_OUTCOMES),
  resolverAttempts: z.number().int().min(0),
  detail: z.string().max(2000).nullable(),
  startedAt: z.iso.datetime({ offset: true }).optional(),
  finishedAt: z.iso.datetime({ offset: true }).optional(),
}),
// FinishedSliceRepo:
files: z.array(z.object({ path, added, deleted })).max(5000).optional(),
```

**Cheap and non-blocking.** On the runner, parsing and emitting are wrapped so a failure only logs a warning; the events join the normal batches (no extra request, no `await`). On the server, each event is applied in its own savepoint (as today), so a failing metric event is skipped and alerted, never failing the batch or the run. An unknown task, slice or repo is recorded with a null link rather than refused.

**Deploy order.** Deploy the server before the runner image. An older server skips the new events with a `bad_event` alert (not an error for the run).

## 5. The read endpoint and MCP tool

- `GET /api/v1/runs/:runId/metrics`, authorized like the other run endpoints: only the run's owner. It accepts the dashboard session **or** an API key (`Authorization: Bearer gx_…`), so a harness can call it with the same key it uses for MCP. Unknown run or another user's run: `404 run_not_found`.
- MCP tool `get_run_metrics { runId }`, returning `{ metrics }`.

Both return `RunMetrics` (`packages/contracts/src/metrics.ts`), `schemaVersion: 1`. Times are ISO strings, durations ms, ids are API ids (`run_…`, `task_…`, `esc_…`, `q_…`, `dec_…`). Readable while the run is live; numbers only grow.

```jsonc
{
  "schemaVersion": 1,
  "runId": "run_…", "title": "…", "status": "done", "purged": false,
  "provider": "claude", "accessMode": "api_key", "autonomy": "decide",
  "models": { "strong": "…", "light": "…" },
  "createdAt": "…", "endedAt": "…",
  "planning": { "slicePrs": true, "prSize": "bigger", "taskApproval": false, "sliceCount": 3, "taskCount": 9 },
  "time": {
    "wallMs": 5400000,                 // createdAt → endedAt (or now)
    "computeMs": 3100000,              // billed working time (usage_days)
    "steps": [{ "status": "planning", "startedAt": "…", "endedAt": "…", "ms": 420000 }],
    "msByStatus": { "planning": 420000, "running": 3600000 },
    "sandboxes": [{ "job": "slice", "sliceSeq": 1, "generation": 1, "createdAt": "…", "destroyedAt": "…", "ms": 1800000, "destroyReason": "slice_finished" }]
  },
  "tokens": {
    "total": { "calls": 42, "inputTokens": 0, "outputTokens": 0, "cacheReadTokens": 0, "cacheWriteTokens": 0, "costUsd": 1.23, "durationMs": 0 },
    "byRole": { "task": { … }, "planner": { … } },
    "byModel": { "claude-…": { … } },
    "calls": [{ "role": "task", "source": "engine", "model": "…", "taskSeq": 3, "sliceSeq": 1, "repo": "o/r", "inputTokens": 0, …, "ok": true, "finishedAt": "…" }]
  },
  "slices": [{
    "seq": 1, "title": "…", "summary": "…", "parentSeq": null, "state": "passed", "failureReason": null,
    "startedAt": "…", "endedAt": "…", "ms": 1800000, "taskSeqs": [1, 2],
    "tokens": { … },
    "repos": [{ "repo": "o/r", "headBranch": "gx/…", "baseRef": "main", "prUrl": "…", "prNumber": 12, "prState": "ready",
                "headSha": "…", "publishState": "published", "files": [{ "path": "src/a.ts", "added": 3, "deleted": 1 }],
                "testCases": [ … ] }]
  }],
  "tasks": [{
    "id": "task_…", "seq": 1, "engineTaskId": "…", "title": "…", "sliceSeq": 1, "repo": "o/r", "dependsOn": [2],
    "state": "merged", "attempt": 1, "startedAt": "…", "finishedAt": "…", "ms": 600000,
    "linesAdded": 10, "linesDeleted": 2, "files": [{ "path": "…", "added": 10, "deleted": 2 }],
    "failureCause": null, "retryVerdict": null,
    "attempts": [{ "attempt": 1, "startedAt": "…", "finishedAt": "…", "ms": 600000, "outcome": "merged", "failureCause": null, "retryVerdict": null }],
    "tokens": { … }
  }],
  "merges": [{ "kind": "task_into_integration", "repo": "o/r", "sliceSeq": 1, "taskSeq": 2, "sourceRef": "…", "targetRef": "…",
               "conflicted": true, "conflictedFiles": ["src/a.ts"], "outcome": "resolved", "resolverAttempts": 1,
               "detail": null, "startedAt": "…", "finishedAt": "…" }],
  "arbitration": {
    "escalations": [{ "id": "esc_…", "taskSeq": 3, "category": "spec", "reason": "…", "status": "resolved", "createdAt": "…", "resolvedAt": "…" }],
    "questions":   [{ "id": "q_…", "kind": "escalation", "prompt": "…", "reason": "…", "status": "answered", "answeredVia": "agent", "createdAt": "…", "answeredAt": "…", "expiresAt": "…", "blocksTaskSeqs": [3] }],
    "decisions":   [{ "id": "dec_…", "decidedBy": "arbiter", "action": "drop_tasks", "summary": "…", "reasoning": "…", "escalationId": "esc_…", "questionId": null, "createdAt": "…", "planChanges": [ … ] }],
    "retries":     [{ "taskSeq": 4, "attempt": 2, "decidedBy": "runner", "reason": "…", "at": "…" }],
    "stops":       [{ "taskSeq": 5, "sliceSeq": null, "kind": "task_not_done", "decidedBy": "runner", "reason": "…", "at": "…" }]
  },
  "outcome": {
    "status": "done", "endReason": null, "endKind": "none", "endCause": null, "endDetail": null, "refunded": false,
    "testPlan": { … },
    "repos": [{ "repo": "o/r", "baseBranch": "main", "baseSha": "…" }],
    "prs": [{ "repo": "o/r", "sliceSeq": 1, "branch": "gx/…", "prUrl": "…", "prNumber": 12, "prState": "ready", "headSha": "…", "publishState": "published" }]
  },
  "gaps": ["…"]
}
```

`gaps` lists what the response can't contain for this run, in plain sentences: the engine limits of 2.2, and "No token usage was recorded for this run" when the run has none (a run from before this change, or a runner image older than the server).

## 6. Choices made (for the owner to review)

1. **Step times come from `run_events`** (`run.status`, `slice.state`) rather than a new table: `moveRun` is the only writer of `runs.status` and already writes one event per move with its time. They are purged with the run after 30 days, like everything else here.
2. **Stdout, not the log files, for engine tokens** (2.1). A runner reading both would double count.
3. **Fix rounds count as `task`.** The engine's fix round runs the same task agent (`runAgent(task, …)`) with the same `[<taskId>]` prefix; nothing on stdout separates them reliably.
4. **`inputTokens` excludes cached input** for both providers (2.1).
5. **REST accepts an API key on this one route.** The other run routes stay session-only. It's a read; the owner check is the same.
6. **No scores.** No slice size or overlap is computed here (KAN-129): the harness gets each slice's and task's files.
7. **Retries come from `task_attempts`, not new runner messages**: the server already sees every attempt change.
8. **An expired question is reported as `decidedBy: 'timeout'`** in the response without changing the stored `decided_by`.
9. **`agent_calls` is written for every run**, not only harness runs: cheap (one small row per CLI call), and useful for cost tracking.

## 7. Not in this change

- The harness, the task set, the scorers (separate repo).
- Showing any of this on the run page.
- Changes to the external engine (2.2 lists what it would need).
