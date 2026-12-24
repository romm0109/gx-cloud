> Superseded by `docs/prd/run-redesign.md`.
# PRD: Retry inside a run

| | |
| --- | --- |
| Status | Approved |
| Date | 2026-11-24 |
| Builds on | [`cloud-product.md`](cloud-product.md) §6.8 Continue, §7.2 GitHub, §7.3 Sign-in, §7.13 Recovery, §7.16 Limits; [`stacked-slices.md`](stacked-slices.md) §7.5–§7.9; [`pr-before-demo.md`](pr-before-demo.md) |

## 1. Problem

A run that fails part of its work can't be retried. The only way forward is **Continue**: a new run with a new charge, a fresh sandbox and a new sign-in. And one failure late in a run can throw away all of its finished work.

Run `run_01a204bd7c007b8ba16faf163bbaf39a` ("Run page polish, live transcripts, PR demo GIFs and the onboarding tour", 18 tasks in 10 slices, 2026-11-22) shows every part of this:

1. **Two slices failed, and nobody can tell why.** Tasks 11 and 13 ended `not_done` in the engine; task 12 never started because it depends on 11. Slices 7 and 8 failed. The engine only reports the status `failed`. The reason (and the engine's own AI failure summary, with a verdict like "a retry is likely to work") stays in the sandbox and is lost.
2. **No retry while the run was live.** The sandbox, the worktrees and the engine state of slices 7 and 8 were all there, and compute was left (4.3 h used of 100 h). The engine already supports resuming a failed task (`--resume` puts `failed` tasks back to `pending` with fresh attempts), but nothing in gx uses it for that.
3. **0 of 10 PRs.** All publishing happens in one `publish_prs` job at the very end, after every slice demo has been recorded one after the other (22:09 → 23:49). Its first push got a GitHub 401. The job treats that as "access revoked", doesn't retry, and **cancels** the run (`apps/server/src/modules/prs/jobs.ts`, `isRevoked`). 8 passed slices and their bundles sit in storage with no way to publish them.
4. **Continue would have lost the 8 passed slices.** A continuation counts every slice that passed in the source run as "kept" (`keptSliceSeqs` in `apps/server/src/modules/runs/continue.ts`), and `publishSlicePrs` publishes a kept slice only when it has a `pushed_sha` (`apps/server/src/modules/prs/slice-publish.ts`). These 8 were never pushed, so they would never get a PR.
5. **The continuation never showed a sign-in link.** On `hello` the server moves a subscription run to `signing_in` and starts the 30‑minute deadline (`apps/server/src/runner-api/routes.ts`). The runner first downloads and unpacks the source run's whole checkpoint, and only then starts the sign-in (`apps/runner/src/main.ts`). The download has no timeout and is held in memory (`apps/runner/src/api.ts` `download`). On a 10-slice run the checkpoint is large. The link never came, and the run was cancelled `sign_in_timeout` at 08:17. A recovery has the same order of steps, so it has the same risk.

The same problems apply to normal (unsliced) runs: failed tasks can't be retried in the same run, a 401 while publishing cancels the run, and a recovery's sign-in deadline also starts before its restore.

## 2. Goals

1. **Retry a failed slice inside the same run**, while the run is live and after it has ended, for as long as the run has compute left. The run's **first retry adds 1.5 h of compute** to the run's limit, so a failure (most often on gx's side) never costs the user a run or their own compute.
2. **Retry the failed tasks of a normal run** in the same way: one retry covers all of its failed tasks.
3. **Show why** a slice or task failed: the engine's cause and its retry verdict, on the run page and in MCP.
4. **Let the user add an optional note** with a retry. Without a note the failed work resumes as it was; with a note the failed tasks start over with the note in their spec.
5. **Publish each slice as soon as it passes**, so one late failure can't cost the PRs of slices that already passed. Failed slices never get a PR.
6. **A GitHub 401 holds the run instead of cancelling it.** The work stays, the user reconnects GitHub, and publishing resumes on its own (or with **Retry publishing**). This applies to sliced and normal runs.
7. **Sign-in after a continuation, a retry or a recovery always shows its link.** The deadline starts when the link is shown, and restoring a checkpoint has a time limit and shows its progress.
8. **Fix the Continue bug**: a passed slice that was never pushed gets published.
9. **Show the run's attempts** on the run page: each retry, what it covered, how it ended and how much compute it used.
10. **Offer retry in the gx MCP server** (`retry_run`), with `get_run_status` saying what can be retried.

## 3. Workflow

```mermaid
stateDiagram-v2
  [*] --> Building
  Building --> SlicePassed: slice tasks merged, tests pass
  SlicePassed --> Publishing: publish_slice job
  Publishing --> Building: Ready PR opened, demo added later
  Publishing --> GitHubHold: GitHub 401
  GitHubHold --> Publishing: GitHub reconnected or Retry publishing
  Building --> SliceFailed: tasks not done or must case failed
  SliceFailed --> Building: Retry while other slices run
  Building --> RetryHold: nothing left to run, some slices failed
  RetryHold --> Building: Retry, with optional note
  RetryHold --> WrapUp: Finish without them, or the answer window ends
  Building --> WrapUp: every slice passed
  WrapUp --> Ended: done or partial
  WrapUp --> GitHubHold: publish blocked
  Ended --> Reopened: Retry after end, compute left
  Reopened --> SignIn: new sandbox
  SignIn --> Restore: link shown, user signed in
  Restore --> Building
  GitHubHold --> Ended: 7 days without GitHub
```

A normal (unsliced) run follows the same states, with "the run's failed tasks" in place of "failed slices" and one PR per repo published at wrap-up (§7.6).

## 4. Decisions

| Decision | Why |
| --- | --- |
| On a sliced run the retry unit is the **slice**, not the task. | A slice is what gets a PR and what has to pass as a whole. Each slice is already one engine run with its own saved state (`<workdir>/slices/s<seq>`), so it can be resumed on its own. |
| On a normal run one retry covers **all of the run's failed tasks** (and the tasks that depend on them). | The engine's `--resume` resets every `failed` task of an engine run at once. Retrying one task alone would need engine changes. |
| A retry can happen **live** (same sandbox) and **after the end** (the same run reopens in a new sandbox). | Live is cheap: the worktrees and engine state are there. After the end, Continue's restore code already exists. Both together cover every case where compute is left. |
| A live run that has failed slices and nothing left to run **waits for a retry** before wrap-up, for the plan's answer window (Free 3 h, Pro/Max 24 h). When the window ends, it finishes without them. | Same rules as an open question: an existing concept, an existing notification and existing pause plumbing. |
| The wait is a **question** of a new kind, `retry`. | Questions already pause the sandbox (`idle` → `prepare_pause`), stop compute, notify, expire on the answer window and resume the sandbox when answered (`apps/server/src/runner-api/handlers/idle.ts`, `modules/questions/`). |
| A failed slice can also be retried **while other slices are still running**. It starts again as soon as agents are free. | The scheduler already starts pending slices when agents are free. Waiting until the end would waste time for nothing. |
| The run's **first retry**, live or after the end, **adds 1.5 h** (`RETRY_BONUS_MS`) to the run's compute limit, **once per run**. Later retries use what is left. | A failure is most often on gx's side, so the user shouldn't pay for the retry with their own compute or another run. Once per run keeps unlimited retries from meaning unlimited compute. |
| Retry is allowed while the compute **available for a retry** is at least **30 min** (`RETRY_MIN_COMPUTE_MS`): the run's remaining compute (`limits.computeMs + retry_bonus_ms − compute used`), plus 1.5 h when the bonus hasn't been granted yet. So the first retry is always possible, even on a run that used all its compute. Waiting for a retry doesn't count as compute. | This is the user's "if there's compute". 30 min is enough for one slice to make progress. A shorter retry would almost always hit the compute limit. Waiting time is idle, like sign-in and questions. |
| A retry after the end is **free**: no new charge and no new run counted for the day. It does need a free active-run slot. | It is the same run and uses the same compute budget. The active-run limit stays, because the reopened run uses a sandbox. |
| There is **no cap** on retries. The failure verdict warns when a retry is unlikely to help. | The compute gate is the real limit. A fixed cap would block a retry that has a good chance. |
| **Without a note**, the failed engine run **resumes** (`--resume --run <id>`). **With a note**, the failed tasks start over in a new engine run, with the note added to their spec under `## Note from the user`. | The engine can only resume when the task text is unchanged. A note changes the text, so those tasks can't resume. A new engine run over the remaining tasks is what Continue already does. |
| The failure reason comes from the engine's `failure:info` summary, which the headless CLI prints as `task <id> failed: <cause> (retry: <verdict>)`. | That line is already on the CLI's output. Nothing in the engine has to change. |
| A sliced run **publishes each slice when it passes** (`publish_slice` job), before its demo. The demo is added to the PR when it's recorded. | A failure later in the run can no longer cost the PRs of slices that already passed. Adding the demo later is what `publish_demo` with `sliceSeq` already does. |
| **Failed slices never get a PR**, not even a draft, and not on a cancel. Their work stays in the run until it's retried or deleted after 30 days. | The user's choice: a PR means work that passed. Today's drafts for failed slices go away. |
| A normal run **keeps its draft PR** when it ends partly done, and a successful retry makes it Ready. | A normal run has a single PR for everything, so the draft is the only place to see its merged tasks on GitHub. |
| Publishing on a sliced run is **serialized per run** (one job queue per run). | A child's PR stacks on its parent's published commit, so the parent's job must finish first. |
| A GitHub 401 sets the connection to `revoked` but **no longer cancels the run**. Building goes on; only publishing waits. | The sandbox doesn't need the user's GitHub token: it fetches through the server's git proxy with the run token, and a failed fetch already falls back to the run's base (`updateBase`). |
| A run that has finished its work but can't publish goes to a new status, **`awaiting_github`**. It takes no run slot and has no sandbox. It ends `partial` with `github_revoked` after **7 days** (`GITHUB_HOLD_MS`). Retry publishing stays available until the 30-day purge. | Once the work is bundled the sandbox isn't needed. A clear status shows in the runs list and `get_run_status`. 7 days gives the user time without leaving the run in limbo. |
| Reconnecting GitHub **starts publishing again by itself** for every run that waits on GitHub. | That's what the user would do next anyway. **Retry publishing** stays for when it fails again. |
| An after-end retry of a slice whose **parent PR was merged** on GitHub **re-stacks it on the base branch**: its branch merges the latest base, and its PR points at the base. | The parent's commit is now in the base. Stacking on a merged branch would show the parent's changes again or confuse GitHub. |
| A retry is recorded as a row in a new table, **`run_attempts`**. Attempt 1 is the original run. The run page lists every attempt. | The user wants one run with its history, not a new run each time. |
| On a run that can be retried, the run page shows **Retry** where it showed **Continue**. Continue stays in the API and in MCP, and gets the kept-slice fix. | Retry covers what Continue did for failed work, without the new charge. Removing Continue isn't needed for this change. |
| **Sign-in comes first** on a continuation, a retry or a recovery: the runner sends the link right after `hello`, before it downloads the checkpoint. The download then runs while the user signs in. | The user's 30 minutes are spent on something they can act on. The restore no longer races the deadline. |
| The **sign-in deadline starts at the first link**, not at `hello`. If no link arrives within **10 min** of `hello`, the run ends `failed`/`sign_in_link_missing` and is refunded. | A slow sandbox can no longer use up the user's sign-in time, and a broken one ends with a clear reason instead of a silent 30-minute wait. |
| Checkpoint downloads **stream to disk**, have a **20 min** time limit (`CHECKPOINT_RESTORE_TIMEOUT_MS`), and report progress on the Activity feed. | No more multi-GB buffers in memory and no more silent hangs. |
| A run that holds for a retry, or waits on GitHub, **can still be cancelled**. A cancel publishes nothing new for failed slices, and the PRs that are already open stay. | Same as cancelling a run that waits on a question. |

## 5. Non-goals

- Retrying a single task inside a slice, or a single task of a normal run.
- Retrying a run that ended `done` or `rejected`, or a slice that `passed` or was `skipped` (a skipped slice runs again when its parent is retried and passes).
- Retrying after the 30-day purge (`run_purged`), or on a run with no checkpoint.
- Making checkpoints smaller (for example leaving out `node_modules`). A recovery resumes without re-running setup (`setupPhase` skips it), so leaving out dependencies would break recovery. This is a separate change.
- Changing the engine: no new retry API in graph-execution. gx uses `--resume`, a new engine run and the existing CLI output.
- Removing Continue, or merging it into Retry in the API.
- Draft PRs for failed slices, or for a cancel on a sliced run.
- Watching PRs after the run (still out of scope as in `stacked-slices.md`), apart from checking the parent PR's state when a retry starts.
- Retry from REST for third-party clients beyond what the dashboard uses (`POST /runs/:runId/retry` is a dashboard route, like `/continue`).
- Explaining *why* GitHub revoked a token. gx can only see the 401.

## 6. User stories

- As a user, when a slice fails I see why (the engine's cause) and whether a retry is likely to help, so I can decide whether to retry.
- As a user, I retry a failed slice from the run page while the rest of the run is still building, and it starts again as soon as agents are free.
- As a user, when everything else is done and some slices failed, the run waits for me (as for a question) instead of wrapping up, and tells me so with a notification.
- As a user, I can add a note to a retry ("the 375 px check fails because of the Demo card's `pre` block") and the failed tasks start over with it.
- As a user, after a run ended partly done I press **Retry** on the same run page. The run reopens with 1.5 h of extra compute on its first retry. No new run and no new charge.
- As a user whose run failed because of an error on gx's side, my first retry gets 1.5 h of compute on top of my run's limit, so the error costs me nothing.
- As a user of a normal run, I retry all its failed tasks with one button, and my draft PR turns Ready when they pass.
- As a reviewer, each slice's PR opens as soon as the slice passes, so I can start reviewing while the run goes on.
- As a user whose GitHub access broke during a run, I don't lose my run: it waits, I reconnect GitHub, and the PRs open.
- As a user continuing or retrying a subscription run, I get the sign-in link within a minute, and my 30 minutes start when I see it.
- As a user, I see every attempt of a run and what each one did.
- As an agent using the gx MCP server, I see in `get_run_status` which slices can be retried and how much compute is left, and I retry with `retry_run`.

## 7. Requirements

### 7.1 Data model (`packages/db/src/schema/`)

- `enums.ts`
  - `RUN_STATUSES` gains `awaiting_github`. It is in neither `ACTIVE_RUN_STATUSES` nor `ENDED_RUN_STATUSES` nor `LIVE_RUN_STATUSES` (no sandbox, no run slot). Add `HOLDING_RUN_STATUSES = ['recording_demo', 'awaiting_github']` and use it wherever code today special-cases `recording_demo` as "neither active nor ended".
  - `QUESTION_KINDS` gains `retry`.
  - New `ATTEMPT_TRIGGERS = ['start', 'live', 'after_end']` and `PUBLISH_STATES = ['pending', 'published', 'blocked', 'failed']`.
- `runs.ts`, table `runs`
  - `github_blocked_at tstz null`: set when publishing got a GitHub 401, cleared when publishing starts again.
  - `github_hold_until tstz null`: set on entering `awaiting_github` (now + `GITHUB_HOLD_MS`).
  - `finished_payload jsonb null`: the `PublishPrsPayload` built from the last `finished` event (today it lives only in the job). **Retry publishing** reads it.
  - `attempt smallint not null default 1`: the current attempt number.
  - `retry_bonus_ms integer not null default 0`: compute added by retries. Set to `RETRY_BONUS_MS` (5 400 000, 1.5 h) by the run's first retry, never again. The run's compute limit is `limits.computeMs + retry_bonus_ms` everywhere it is checked (the compute-limit stop, the 80% warning, the run view's `compute.limitMs`).
- New table `run_attempts`
  - `id`, `run_id` (cascade), `n smallint` (unique per run, 1 = the original run), `trigger` (`ATTEMPT_TRIGGERS`), `slice_seqs smallint[] null` (the slices retried; null = all failed slices, or the failed tasks of a normal run), `note text null`, `bonus_ms integer not null default 0` (compute this attempt added to the run's limit), `started_at`, `ended_at null`, `compute_ms integer not null default 0`, `ended_status text null`, `end_reason text null`, `end_detail text null`.
  - Attempt 1 is inserted with the run (`trigger = 'start'`). A backfill migration inserts attempt 1 for every existing run, with its current end fields.
  - When a run is reopened, the run's end fields are copied into the attempt that ended and the run's `status`, `end_reason`, `end_detail`, `ended_at` are cleared.
- `slice_repos` gains `bundle_key text null`, `final_base_sha text null`, `base_conflict_unresolved boolean not null default false`, `setup_file_added boolean not null default false`, `publish_state text null` (`PUBLISH_STATES`), `publish_error text null`.
- `slices` gains `failure_reason text null` (the slice's `slice_state` reason, today only in events) and `attempts smallint not null default 0` (how many times it was retried).
- `tasks` gains `failure_cause text null` (≤ 500 chars, redacted) and `retry_verdict text null` (`likely_to_work | unlikely_to_help | unclear`).

### 7.2 Contracts (`packages/contracts/src/`)

- `runner.ts`, events:
  - `task_failure`: `{ engineTaskId: string, cause: string (1..500), verdict: 'likely_to_work' | 'unlikely_to_help' | 'unclear' | null }`.
  - `slice_ready`: `{ sliceSeq: number, repos: FinishedSliceRepo[] }`. The slice's branches are bundled and uploaded (upload kind `slice_bundle`). Sent before its `slice_state` `passed`.
  - `retry_hold`: `{ sliceSeqs: number[] | null }`. Nothing is left to run and some work failed; `sliceSeqs` is null on a normal run. The server opens the `retry` question (§7.6).
- `runner.ts`, commands:
  - `retry`: `{ attempt: number, sliceSeqs: number[] | null, note: string | null }`. `sliceSeqs` null = every failed slice (sliced run) or the failed tasks (normal run).
  - `finish_without_retry`: `{}`. Ends a `retry_hold` wait without retrying: the user chose **Finish without them**, the question expired, or compute is too low.
- `RunnerConfig` gains `retry?: { attempt: number, sliceSeqs: number[] | null, note: string | null, checkpointUrl: string, mergedParentSeqs: number[] }` for a retry after the end (§7.7). `continueFrom` stays for Continue.
- `CHECKPOINT_UPLOAD_KINDS` (or the equivalent upload-kind enum) gains `slice_bundle`.
- `runs.ts` (API):
  - `RunView.retry`: `{ available: boolean, reason: string | null, computeLeftMs: number, bonusMs: number, slices: { seq: number, title: string, cause: string | null, verdict: string | null }[], tasks: { seq: number, title: string, cause: string | null, verdict: string | null }[] }`. `reason` says why it's unavailable (one of the messages in §7.15). `computeLeftMs` is the compute available for a retry (the bonus included while it's unused); `bonusMs` is what the next retry adds (5 400 000 or 0).
  - `RunView.attempts`: `{ n, trigger, sliceSeqs, note, startedAt, endedAt, computeMs, endedStatus, endReason, endDetail }[]`, oldest first.
  - `RunView.publishing`: `{ blocked: boolean, holdUntil: string | null, failed: { sliceSeq: number | null, repo: string, error: string }[] }`.
  - Task view gains `failureCause`, `retryVerdict`; slice view gains `failureReason`, `attempts`, `publishState` per repo.
  - `RetryRunBody`: `{ sliceSeqs?: number[], note?: string (≤ 2000 chars) }`; `RetryRunResponse`: `{ run: RunView, attempt: number }`.
  - `RunStatus` gains `awaiting_github`.

### 7.3 Failure reasons (runner)

- `apps/runner/src/engine/graph-execution-api.ts`: parse the CLI's output lines `task <id> failed: <cause> (retry: <verdict>)` (printed by the engine's `startUi` for `failure:info` with `status: ready`) into a new `GeEvent` `{ type: 'task_failure', taskId, cause, verdict }`. Parse with an anchored regex on each output line. A line that doesn't match is ignored. Keep only the latest per task.
- `real-engine.ts` turns it into the runner event `task_failure`. The cause is redacted with `ctx.secrets` and cut to 500 characters.
- A task that ends `not_done` without a summary reports nothing. The UI shows *"The engine didn't say why."*
- `fake-engine.ts` emits `task_failure` for `failTask` with cause `Fake failure` and verdict `likely_to_work`, so the feature can be tested locally.
- Server handler `task-failure.ts`: stores `tasks.failure_cause` and `retry_verdict`. Ignored for an unknown task.
- `slice-state.ts` handler: stores the `reason` of a `failed`/`skipped` state in `slices.failure_reason`.

### 7.4 Live retry on a sliced run (`apps/runner/src/phases/slices.ts`)

- The `retry` command reaches `SliceScheduler.retry(sliceSeqs, note, attempt)`:
  - Every listed slice must be `failed`; others in the list are ignored. With `sliceSeqs` null, every `failed` slice is retried.
  - For each retried slice: its `not_done`/`dropped` tasks go to `not_started` (`task_state`), the slice and every `skipped` descendant go to `pending` (`slice_state` with no reason). `slices.attempts` goes up by 1 on the server.
  - **No note:** the slice's next launch resumes its engine run (`--resume --run <id>` in `sliceDir(ctx, seq)`): the engine puts its `failed` tasks back to `pending` with fresh attempts.
  - **With a note:** the slice's next launch is a new engine run in the same slice folder, over the slice's tasks that aren't merged, with the note appended to each failed task's spec as `\n\n## Note from the user\n<note>\n`. The merged tasks stay on the slice branch, as in a continuation.
  - Skipped descendants build from scratch on their parent once it passes, as today.
- The scheduler starts retried slices like any pending slice (agents shared as today, `planStarts`).
- **Hold:** when no slice is running, none can start, at least one slice is `failed`, the run isn't stopping (`ctx.state.stopReason` unset) and the server didn't say compute is too low (the `retry_hold` answer, below), the scheduler emits `retry_hold { sliceSeqs }` and waits. It does **not** emit `finished` yet.
  - On `retry`: as above, and the wait ends.
  - On `finish_without_retry`: the scheduler finishes as today (`finished` once).
  - A `cancel`, `soft_stop` or `hard_stop` ends the wait at once and the run wraps up as today for that stop.
- While waiting, the runner sends `idle` after `retry_hold`. The server pauses the sandbox as for a question (§7.6).
- A retry of a slice that is still `running` or `testing`, or `passed`, is refused by the server (§7.7) and never reaches the runner.

### 7.5 Live retry on a normal run (`apps/runner/src/phases/run.ts`)

- When the engine reports `finished` and some tasks are `not_done` (not `dropped` by an expired question, not from a stop), the run phase emits `retry_hold { sliceSeqs: null }` and waits as in §7.4.
- On `retry`: the `not_done` tasks go to `not_started`. Then:
  - **No note:** the run phase starts the engine again with `--resume --run <engine run id>` (the same call a recovery uses).
  - **With a note:** a new engine run over the tasks that aren't merged, with the note added to each failed task's spec as in §7.4.
  - The run phase then waits for the engine as usual. It can hold again after that engine run.
- On `finish_without_retry`: wrap-up as today (a draft PR with the merged work).

### 7.6 The `retry` question (`apps/server/src/modules/questions/`, `runner-api/handlers/retry-hold.ts`)

- Handler `retry_hold`: when the run is `running` and the compute available for a retry (§7.7) ≥ `RETRY_MIN_COMPUTE_MS`, opens a question of kind `retry`:
  - Prompt, sliced: *"Slice 7 and slice 8 failed. Retry them, or finish the run without them?"* (list every failed slice by seq; for one: *"Slice 7 failed. …"*). Normal run: *"Task 11 and task 13 weren't finished. Retry them, or finish the run without them?"*
  - Reason: each failed slice or task with its cause, or *"The engine didn't say why."*
  - Options: `retry` *"Retry"* (detail: *"Start the failed work again. Add a note to tell the agents what to change."*, and while the bonus is unused: *" This first retry adds 1.5 h of compute to the run."*) and `finish` *"Finish without them"* (sliced detail: *"Open no PR for them. You can retry later while the run has compute left."*; normal-run detail: *"Open a draft PR with the finished work. You can retry later while the run has compute left."*).
  - Recommended: `retry`, unless every verdict is `unlikely_to_help`; then `finish`. `recommendationReason` quotes the verdicts.
  - Expires after the plan's `answerWindowMs`, like other questions. When it expires, the server sends `finish_without_retry`.
- When compute is too low the handler opens no question and sends `finish_without_retry`, so the run wraps up at once. The Activity feed says *"Not enough compute left to retry (less than 30 min), finishing the run"*.
- Answering with `retry` (from the dashboard, `answer_questions` or `retry_run`) does what `POST /runs/:runId/retry` does (§7.7): it records the answer, the note is the answer's free text, and the server sends the `retry` command. It doesn't send `answers` for this question.
- Answering with `finish` records the answer and sends `finish_without_retry` (not `answers`).
- The usual idle path applies: `idle` with an open `retry` question stops compute and pauses the sandbox, and an answer resumes it (`idle.ts` already checks `hasOpenQuestion`).
- Notification `retry_wanted` (in-app and email like a question): *"<run title>: slice 7 failed. Retry it or finish the run."* linking to the run.

### 7.7 Retry from the server (`apps/server/src/modules/runs/retry.ts`, new)

- `retryRun(deps, userId, runId, { sliceSeqs?, note? })`:
  - **Refusals** (`AppError`, the messages in §7.15): run not found (404); status `done` or `rejected` (409 `run_not_retryable`); purged or without a checkpoint (410 `run_purged`, as Continue); nothing failed to retry (409 `nothing_to_retry`); a listed slice not `failed` (409 `slice_not_retryable`, names the slice); compute available for a retry below `RETRY_MIN_COMPUTE_MS` (409 `not_enough_compute`, only possible once the bonus was used); the run is in `starting`, `signing_in`, `checking_prd`, `setting_up`, `planning`, `recovering`, `wrapping_up` or `recording_demo` (409 `run_busy`); after the end, no free active-run slot (409, the same error `startRun` gives for the active-run limit); GitHub not connected or revoked (409 `github_not_connected` / `github_revoked`, as a run start).
  - **Bonus:** in the same transaction as the attempt row, when `runs.retry_bonus_ms = 0`, set it to `RETRY_BONUS_MS` and record it on the attempt (`run_attempts.bonus_ms`). The Activity feed says *"Retry started with 1.5 h of extra compute"*. A live run that was close to its compute limit gets the new limit before the `retry` command is sent, so the compute-limit stop doesn't fire mid-retry.
  - **Live** (status `running` or `awaiting_approval` with failed work, or an open `retry` question): inserts `run_attempts` (`trigger = 'live'`), sets `runs.attempt`, answers any open `retry` question with `retry`, and sends the `retry` command. If the sandbox is paused, it's resumed the way an answer resumes it.
  - **After the end** (status `partial`, `cancelled`, `failed`, or `awaiting_github` with failed work): in one transaction, copies the run's end fields into the attempt that ended, inserts the new attempt (`trigger = 'after_end'`), clears the run's end fields, sets the status to `starting`, and creates a sandbox the way a run start does, with `RunnerConfig.retry` set. **No charge is inserted** and the run doesn't count toward `runsPerDay`.
  - `mergedParentSeqs`: for each retried slice, the server reads the state of its nearest published ancestor's PR (`getPullRequestState`). The ancestors whose PRs are merged are listed (§7.8).
  - Idempotent per minute like `/continue` (`idempotencyKey` `dashboard:<runId>:retry:<minute>`).
- Route `POST /api/v1/runs/:runId/retry` (`routes.ts`), body `RetryRunBody`, 200 with `RetryRunResponse`.
- **Compute:** remaining compute = `runs.limits.computeMs + runs.retry_bonus_ms − used`, where used is what the run view shows today (`compute.usedMs`). Compute available for a retry = remaining, plus `RETRY_BONUS_MS` while `retry_bonus_ms = 0`. It is the same budget across attempts. Each attempt's `compute_ms` is what it added. The compute-limit stop (`hard_stop` `compute_limit`) works as today across attempts.
- **Runner, after the end** (`apps/runner/src/phases/retry.ts`, new, reusing `continue.ts`):
  1. Sign-in first (§7.11).
  2. Restore the run's own latest checkpoint (`retry.checkpointUrl`), keeping its slices, slice states and engine folders. Unlike `restoreContinuation`, the run state isn't reset: tasks and slices keep their states, then the retried ones change as in §7.4/§7.5.
  3. Setup runs again (new sandbox), planning is skipped, unanswered questions aren't re-asked (they belong to the same run and stay as they ended).
  4. A retried slice whose parent is in `mergedParentSeqs` **re-stacks on the base**: in each repo where that parent was its stack parent, the slice branch merges the latest `origin/<base>` (`mergeResolving`, as `updateBase`), and its PR base is set to the base branch when published (`updatePullRequest` with `base`). A skipped descendant starts from the latest base.
  5. A `passed` slice whose `slice_repos` have no `pushed_sha` (never published) is bundled again from its branch and sent as `slice_ready`, so it gets its PR (this is how `run_01a204bd…`'s 8 slices get published).
  6. The rest runs as in §7.4/§7.5, including the hold.
- Continue (`continue.ts`) is unchanged apart from §7.12.

### 7.8 Per-slice publishing (sliced runs)

- **Runner** (`slices.ts`, `wrap-up-slices.ts`): when a slice's tasks are merged and no `must` case failed, before its `slice_state` `passed`:
  1. For each repo where the slice stacks on the base (`stackParent` undefined): `updateBase` and the setup file (`addSetupFile`) as the wrap-up does today.
  2. A child slice needs no merge: its parent passed before it started and doesn't change afterwards.
  3. Bundle the slice's branches (one `git bundle` per repo the slice changed), upload as `slice_bundle`, emit `slice_ready { sliceSeq, repos }`, then `slice_state passed`. Children become ready only after this.
  4. Queue the slice's demo as today (`SliceDemos.start`).
- The sliced wrap-up no longer merges or bundles passed slices; it only waits for the demos and emits `finished` with the slices' final states. A compute-limit stop or a cancel works as today (no merge).
- **Server**, handler `slice-ready.ts`: stores `bundle_key`, `final_base_sha`, `base_conflict_unresolved`, `setup_file_added` on the slice's `slice_repos`, sets `publish_state = 'pending'`, and queues `publish_slice { runId, sliceSeq }` in the job queue `publish:<runId>` (graphile-worker `queueName`, so a run's publish jobs run one at a time and in order).
- **Job `publish_slice`** (`apps/server/src/modules/prs/slice-publish.ts`, split out of `publishSlicePrs`): for each of the slice's `slice_repos` with a bundle:
  - Fetch the base, the bundle and the parent's published commit, build the squashed commit (the `filterTree` rules), push `gx/<run-id>-s<seq>`, open the PR **Ready**, set `pushed_sha`, `pr_number`, `pr_url`, `pr_state`, `publish_state = 'published'`.
  - It stacks on the nearest ancestor with `publish_state = 'published'` in that repo, else on the base. A parent still `pending` or `blocked`: the job leaves the slice `pending` and does nothing. The parent's job re-queues its children's jobs when it publishes.
  - Then rewrite the Stack section of every published PR of the run (`stackSection`).
  - A continuation or a retry updates an existing PR as `publishSlicePrs` does today (fast-forward, `BranchChangedError` when someone else pushed).
  - A 401 / git auth failure: §7.10. Any other error: the job's normal retries. After the last one, `publish_state = 'failed'`, `publish_error` = the error message (redacted). The run page shows it with **Retry publishing**.
- **`publish_prs` on a sliced run**: waits (re-queues itself after 30 s, up to 20 times) while any passed slice is `pending`. It publishes no failed or skipped slice, not even as a draft, and not on a cancel. It rewrites every Stack section and ends the run: `done` when every slice passed and published, else `partial`. A partly done sliced run's notification: *"<title> ended partly done: <n> pull requests. Slice 7 and slice 8 didn't finish; retry them from the run page."* With 0 PRs: *"<title> ended partly done. No slice finished."*
- `publish_demo` with `sliceSeq` (unchanged) adds the slice's demo to its PR once recorded. When the PR doesn't exist yet (publish blocked), the demo is stored and written when the PR opens, as today for a demo that ends before its PRs.

### 7.9 Normal (unsliced) runs

- Publishing stays one PR per repo at wrap-up (`publish_prs`). A partly done run keeps its **draft** PR. A retry that then passes makes it **Ready** (`updatePullRequest` with `draft: false`, as a continuation does today).
- §7.3 (failure reasons), §7.5 (live retry), §7.6 (question), §7.7 (retry after the end), §7.10 (GitHub hold) and §7.11 (sign-in and restore) apply in full.

### 7.10 GitHub hold (`apps/server/src/modules/prs/jobs.ts`, `slice-publish.ts`, `github/revocation.ts`)

- `handleGitHubRevoked` sets the connection to `revoked` and notifies (*"GitHub access was revoked. Reconnect GitHub so your runs can open their pull requests."*, deduped per day), but **no longer ends any run**. `withGitHub` still throws `409 github_revoked` to its caller.
- In `publish_prs`, `publish_slice` and `publish_demo`, a 401 / `isGitAuthFailure` / `github_revoked` (including the early `getGitHubToken` failure):
  - calls `handleGitHubRevoked`;
  - sets `runs.github_blocked_at = now`, and the slice repo's `publish_state = 'blocked'` (`publish_slice`);
  - stores the payload in `runs.finished_payload` (`publish_prs`);
  - if the run's work is over (`publish_prs`, or `publish_demo` on `recording_demo`): moves the run to `awaiting_github` with `github_hold_until = now + GITHUB_HOLD_MS` (7 days) and asks the sandbox to shut down after its final checkpoint (it has none to wait for in `recording_demo`). The Activity feed says *"GitHub access was revoked. Reconnect GitHub and the pull requests will open."*;
  - if the run is still building (`publish_slice` on a live run): the run goes on, and the run page shows the banner (§7.13).
  - The job ends without a retry.
- `finished` on a run with `github_blocked_at` set: `publish_prs` is queued as usual. It fails fast on the token and moves the run to `awaiting_github`.
- **Reconnect** (`github/service.ts` callback, after the connection is `active` again): queue `resume_publishing { userId }`. For each of the user's runs with `github_blocked_at` set (`LIVE_RUN_STATUSES`, `awaiting_github`, or `partial`/`cancelled` with `end_reason = 'github_revoked'` and a `finished_payload`): clear `github_blocked_at`, re-queue `publish_slice` for every `blocked` or `failed` slice repo, and for a run whose work is over, move it to `wrapping_up` and queue `publish_prs` from `finished_payload`.
- **Retry publishing:** `POST /api/v1/runs/:runId/publish/retry` does the same for one run. 409 `github_not_connected` / `github_revoked` when the connection isn't active; 409 `nothing_to_publish` when no slice is `blocked`/`failed` and the run isn't waiting on GitHub. It costs no compute and works after the end until the purge.
- **Deadline** `deadlines/github-hold.ts` (every minute, like `sign-in.ts`): an `awaiting_github` run past `github_hold_until` ends `partial` with `end_reason = 'github_revoked'`, detail *"GitHub access was revoked, so the pull requests couldn't be opened. Reconnect GitHub, then press Retry publishing."* Notification `run_partial`.
- **Cancel** an `awaiting_github` run: ends `cancelled`, `user_cancelled`. PRs that are already open stay.
- `end-details.ts`: `github_revoked` → the deadline text above.

### 7.11 Sign-in and restore (`apps/runner/src/main.ts`, `checkpoint.ts`, `api.ts`, `runner-api/routes.ts`)

- **Order:** with `config.continueFrom`, `config.retry` or `config.restore`, on a subscription run the runner runs `signInPhase` **before** downloading the checkpoint. The download starts at once in the background (to a temp file) and the restore waits for both. `signInPhase` doesn't run again in `runPhases`. A cancelled run (`cancelRequested`) still skips sign-in.
- **Deadline:** on `hello`, the server sets `signInExpiresAt = null` and `signInLinkDueAt = now + SIGN_IN_LINK_DUE_MS` (10 min). The first accepted `sign_in_url` sets `signInExpiresAt = now + SIGN_IN_WINDOW_MS` (30 min) (later links don't move it). `deadlines/sign-in.ts` also ends a `signing_in` run with no link past `signInLinkDueAt`: status `failed`, `end_reason = 'sign_in_link_missing'`, refunded, detail *"The workspace didn't show a sign-in link in time. It doesn't count toward today's limit. Try again."* New column `runs.sign_in_link_due_at tstz null`.
- **Ignored links:** `sign_in_url` events refused by `isSignInUrl` or because the run isn't `signing_in` are counted in a progress line *"The sign-in link couldn't be shown (it pointed to an unexpected address)"*, so a refused link no longer looks like a silent wait.
- **Download:** `api.download(url, file, { timeoutMs })` streams the response to a file (no `arrayBuffer`). `restoreCheckpoint` takes a file path. The time limit is `CHECKPOINT_RESTORE_TIMEOUT_MS` (20 min) for the download and the unpacking together. Past it, the runner sends `error` (`infrastructure`, *"Restoring the saved work timed out"*). The run then ends as an infrastructure error does today (refunded).
- **Progress:** Activity feed lines *"Restoring the saved work (1.8 GB)"* (size from `content-length`, when known) and *"Restored the saved work"*. Runner log lines `checkpoint download started` / `checkpoint restored` with bytes and milliseconds.
- `checkpoint_saved` gains `sizeBytes`. The server logs it, and the run page shows nothing new.

### 7.12 Continue: kept slices (`apps/server/src/modules/prs/slice-publish.ts`, `apps/runner/src/phases/continue.ts`)

- A slice counts as kept only when it `passed` in the source run **and** each of its `slice_repos` with changes has a `pushed_sha` (`keptSliceSeqs` takes the run's `slice_repos` into account).
- A passed slice that isn't kept is treated as passed (no engine run, no demo), but the runner bundles its branch again and sends `slice_ready`, so it is published (§7.8).

### 7.13 Run page (`apps/client/src/pages/run/`)

- **`SlicesSection.tsx`**: a failed slice shows its reason (`failureReason`), each failed task's cause and verdict (*"A retry is likely to work"*, *"A retry is unlikely to help"*, *"It's unclear whether a retry will help"*), the number of retries (*"Retried 2 times"*), and a **Retry** button. Retry opens a small dialog: the slice's title, the causes, a note field (*"Note for the agents (optional)"*, ≤ 2000 chars) and the buttons **Retry slice 7** and **Cancel**. While the run's bonus is unused, the dialog says *"This first retry adds 1.5 h of compute to the run."* While compute is too low, the button is disabled with the §7.15 reason as its title. A slice whose publishing is `blocked`/`failed` shows *"PR not opened: <reason>"*.
- **Normal run** (`TaskPanel.tsx` / `RunStateCard.tsx`): with `not_done` tasks and `retry.available`, a **Retry failed tasks** button with the same dialog (*"Retry 2 tasks"*).
- **Retry question card**: the `retry` question shows as a question card with the failed slices or tasks, their causes, the note field and the buttons **Retry** and **Finish without them**, and the time left (*"Finishes by itself in 2 h 51 min"*).
- **`RunStateCard.tsx`**, after the end: **Retry** replaces **Continue** when `retry.available`. Otherwise, the card keeps today's actions and shows `retry.reason` under them.
- **GitHub banner** (live runs with `publishing.blocked`, and `awaiting_github`): *"GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves."* with **Reconnect GitHub** (to `/settings#github`) and **Retry publishing**. On `awaiting_github` it also shows *"The run waits until <date>."*
- **Attempts** (new `AttemptsList.tsx`, under the Activity feed): one row per attempt: *"Attempt 2 · retry after the end · slices 7, 8 · ended partial · 1 h 12 min compute"*, its note (collapsed), and the end detail. Hidden while the run has a single attempt.
- `RunMobileSummary.tsx`: the same Retry button and banner at 375 px, no horizontal overflow.
- Status pill for `awaiting_github`: *"Waiting for GitHub"*.

### 7.14 MCP (`apps/server/src/mcp/tools/`)

- New tool `retry_run` (`retry-run.ts`): input `{ runId: string, slices?: number[], note?: string }`. Description: *"Retry the failed work of a gx Cloud run, in the same run: the failed slices (all, or the ones in `slices`) of a sliced run, or the failed tasks of a normal run. Works while the run waits for a retry, while other slices still build, and after the run ended partly done, cancelled or failed, as long as the run has at least 30 minutes of compute left. The run's first retry adds 1.5 hours of compute, so it is always possible. No new run and no new charge. A subscription run that already ended needs a new sign-in: call get_run_status for the link. `note` is added to the failed tasks' instructions; they then start over instead of resuming."* Returns the run status (as `get_run_status`) and the attempt number. Errors are the §7.15 messages.
- New tool `retry_publishing` (`retry-publishing.ts`): input `{ runId }`. *"Open the pull requests of a run that couldn't publish because GitHub access was revoked. Reconnect GitHub first."*
- `get_run_status`: adds `retry` (as `RunView.retry`), `attempts`, `publishing`, and per task `failureCause`/`retryVerdict`, per slice `failureReason`/`attempts`/`publishState`. Its `message` (`runs/service.ts` next-step text): on an open `retry` question: *"Slice 7 failed: <cause>. Ask the user whether to retry it (retry_run, optionally with a note) or finish without it (answer_questions with option finish)."* On `awaiting_github`: *"GitHub access was revoked, so the pull requests couldn't be opened. Ask the user to reconnect GitHub in Settings; the PRs then open by themselves, or call retry_publishing."* After the end with `retry.available`: *"…You can retry the failed work in this run with retry_run (<n> min of compute left, including the 1.5 h the first retry adds)."*
- `list_runs` filter `needs` includes runs with an open `retry` question and `awaiting_github` runs.
- `answer_questions` accepts the `retry` question: option `retry` (its free text is the note) or `finish`.

### 7.15 Messages

| Code | Status | Message |
| --- | --- | --- |
| `run_not_retryable` | 409 | *"Only a run with failed work can be retried. This run is done."* (or *"…was rejected by the PRD check."*) |
| `nothing_to_retry` | 409 | *"Nothing in this run failed, so there's nothing to retry."* |
| `slice_not_retryable` | 409 | *"Slice 4 can't be retried: it passed."* (or *"…it is still building."*, *"…it was skipped. Retry the slice it builds on."*) |
| `not_enough_compute` | 409 | *"This run has 12 min of compute left. A retry needs at least 30 min, and this run already used its extra 1.5 h."* |
| `run_busy` | 409 | *"This run is setting up right now. Try again when it's building or has ended."* (the status in words) |
| `nothing_to_publish` | 409 | *"This run has no pull requests waiting to be opened."* |
| `run_purged` | 410 | as Continue |
| `sign_in_link_missing` | end reason | §7.11 |

### 7.16 Docs

- `docs/architecture.md`: the retry flows (live, after the end), the `retry` question, per-slice publishing, `awaiting_github`, sign-in before restore.
- `docs/data_models.md` and `docs/erd.md`: `run_attempts`, the new columns, `awaiting_github`, the question kind.
- `docs/prd/stacked-slices.md`: a note at the top that §7.6–§7.7 (publish at the end, drafts for failed slices) are replaced by this PRD's §7.8.
- `docs/prd/cloud-product.md` §6.8: a pointer to Retry. Continue stays.

### 7.17 Tests

- Unit tests next to each changed module (`*.spec.ts`, Vitest), following the existing specs: `slices.spec.ts` (retry, hold, skipped descendants become pending, resume vs new engine run with note), `run.spec.ts` (unsliced hold and retry), `graph-execution-api.spec.ts` (parsing `task … failed: … (retry: …)`), `retry.spec.ts` (server refusals, live vs after end, no charge, attempts), `slice-publish.spec.ts` (`publish_slice`, ordering, stacking on a published parent, `mergedParentSeqs` retarget), `jobs.spec.ts` (401 → `awaiting_github`, not cancelled), `revocation.spec.ts` (no run ended), `sign-in.spec.ts` / `routes` (deadline from the first link, link-missing deadline), `checkpoint.spec.ts` (streamed download, timeout), `continue.spec.ts` (an unpushed passed slice is published).
- E2E with the fake engine and fake GitHub (`apps/server/test/e2e/slices-harness.ts`): the scenario of `run_01a204bd…`: 10 slices, 2 fail, then a 401 at the first push → the run waits on GitHub → reconnect → 8 Ready PRs → retry after the end with a note → slices 7 and 8 pass → 10 PRs, run `done`, 2 attempts.
- Client specs: `SlicesSection.spec.tsx`, `RunStateCard.spec.tsx`, the retry dialog, `AttemptsList.spec.tsx`, the GitHub banner.

## 8. Success criteria

### Failure reasons

- [ ] A task that the fake engine fails (`failTask`) shows *"Fake failure"* and *"A retry is likely to work"* on the run page and as `failureCause` / `retryVerdict` in `get_run_status`.
- [ ] A real-engine output line `task 11 failed: the 375 px check timed out (retry: unclear)` becomes a `task_failure` event with that cause and verdict `unclear`.
- [ ] A `not_done` task without a summary shows *"The engine didn't say why."*
- [ ] A failed slice's `slice_state` reason is stored and shown as `failureReason`.

### Live retry, sliced run

- [ ] While slices 1–3 still run and slice 4 has failed, pressing **Retry** on slice 4 returns 200. Slice 4 and its skipped children go to `pending`, slice 4 starts again when an agent is free, and `run_attempts` gets a `live` row for slice 4.
- [ ] Without a note, the slice's engine is started with `--resume --run <id>`. With a note, a new engine run starts and each failed task's spec ends with `## Note from the user` and the note.
- [ ] When no slice can run and slice 7 failed, the run doesn't wrap up. A `retry` question *"Slice 7 failed. Retry it, or finish the run without it?"* opens, a `retry_wanted` notification is sent, compute stops counting and the sandbox is paused.
- [ ] Answering **Retry** resumes the sandbox and slice 7 runs again. Answering **Finish without them** wraps up, and slice 7 gets no PR.
- [ ] When the question expires after the plan's answer window, the run wraps up without slice 7.
- [ ] On a run that used its first-retry bonus and has less than 30 min of compute left, no question opens, the Activity feed says *"Not enough compute left to retry (less than 30 min), finishing the run"*, and the run wraps up.
- [ ] Retrying a `passed` slice returns 409 `slice_not_retryable` *"Slice 4 can't be retried: it passed."*

### Live retry, normal run

- [ ] A normal run whose engine ends with tasks 11 and 13 `not_done` holds with *"Task 11 and task 13 weren't finished. Retry them, or finish the run without them?"*.
- [ ] **Retry** resumes the engine with `--resume`, tasks 11 and 13 go back to `not_started`, and their dependents run once they merge.
- [ ] **Finish without them** opens one draft PR with the merged work, as today.

### Retry after the end

- [ ] On a run that ended `partial` with failed slices, the run page shows **Retry** instead of **Continue**, and `get_run_status` has `retry.available: true` and `bonusMs: 5400000`, even when the run used all its compute.
- [ ] The run's first retry (live or after the end) raises `compute.limitMs` by 5 400 000 and records `bonus_ms: 5400000` on its attempt; the second retry adds nothing (`bonusMs: 0`).
- [ ] A live run at 99% of its compute that is retried for the first time doesn't hit the compute-limit stop at the old limit.
- [ ] `POST /api/v1/runs/:runId/retry` returns 200. The same run goes to `starting`, keeps its id and URL, `runs.attempt` is 2, and `run_attempts` has attempt 1 (with the old end status and reason) and attempt 2 (`after_end`).
- [ ] No charge row is added and the run doesn't count toward the day's runs. With the active-run limit reached, the call returns the active-run-limit error.
- [ ] The compute shown on the run page continues from what attempt 1 used. A compute-limit stop happens at the run's limit across both attempts.
- [ ] A retried slice whose parent PR was merged on GitHub is published with its PR based on the base branch, and its branch contains the latest base.
- [ ] A normal run's draft PR turns Ready when its retried tasks all merge and the run ends `done`.
- [ ] `POST …/retry` on a `done` run returns 409 `run_not_retryable`, and on a purged run returns 410 `run_purged`.
- [ ] Retrying `run_01a204bd…`'s situation in the E2E harness (8 passed slices never pushed, 2 failed) publishes the 8 passed slices and retries the 2 failed ones.

### Per-slice publishing

- [ ] When a slice passes, its Ready PR opens before its demo is recorded, and the demo GIF is added to the PR when the demo ends.
- [ ] A child slice's PR targets its parent's branch, which was published first. The Stack section of every published PR lists every published slice.
- [ ] A failed slice gets no PR, not even a draft, including when the run is cancelled.
- [ ] A run where every slice passed ends `done`. With a failed slice it ends `partial` and the notification says *"…Slice 7 and slice 8 didn't finish; retry them from the run page."*
- [ ] Two slices that pass at the same moment are published one after the other (one publish job per run at a time).

### GitHub hold

- [ ] A GitHub 401 while publishing a slice on a live run doesn't end the run: building goes on, the slice's `publish_state` is `blocked`, and the run page shows *"GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves."*
- [ ] A 401 in `publish_prs` moves the run to `awaiting_github` (pill *"Waiting for GitHub"*), not `cancelled`. The sandbox is stopped and the run takes no active-run slot.
- [ ] Reconnecting GitHub publishes every blocked slice and ends the run as its work warrants, with no user action.
- [ ] **Retry publishing** (`POST /api/v1/runs/:runId/publish/retry`, and MCP `retry_publishing`) does the same. With GitHub still revoked it returns 409 `github_revoked`.
- [ ] After 7 days in `awaiting_github` the run ends `partial` / `github_revoked` with the §7.10 detail, and **Retry publishing** still works until the purge.
- [ ] The daily GitHub check finding a revoked token notifies the user and ends no run.

### Sign-in and restore

- [ ] A continuation, a retry after the end and a recovery of a subscription run show the sign-in link before the checkpoint is downloaded. In the fake-engine E2E, the link arrives within 60 s of `hello` even when the checkpoint download is made to take 5 min.
- [ ] `signInExpiresAt` is 30 min after the first link, not after `hello`.
- [ ] A sandbox that sends no link within 10 min of `hello` ends the run `failed` / `sign_in_link_missing`, refunded, with *"The workspace didn't show a sign-in link in time. It doesn't count toward today's limit. Try again."*
- [ ] A checkpoint download that exceeds 20 min ends the run with *"Restoring the saved work timed out"*, refunded.
- [ ] The Activity feed shows *"Restoring the saved work (<size>)"* and *"Restored the saved work"*. The runner never holds the whole archive in memory (`api.download` writes to a file).

### Continue fix

- [ ] Continuing a run whose passed slices were never pushed opens PRs for those slices; `keptSliceSeqs` returns only slices with a `pushed_sha` in each changed repo.

### MCP

- [ ] `retry_run` with `{ runId, slices: [7], note }` retries slice 7 live or after the end, and returns the status and attempt number. Refusals return the §7.15 messages.
- [ ] `get_run_status` includes `retry`, `attempts` and `publishing`, and its `message` names the next step for an open `retry` question and for `awaiting_github`.
- [ ] `list_runs` with filter `needs` lists runs with an open `retry` question and runs in `awaiting_github`.
- [ ] `answer_questions` with option `retry` and a free-text note on a `retry` question retries with that note.

### Checks

- [ ] `pnpm typecheck` and `pnpm test` pass, including the new specs in §7.17 and the E2E scenario.
- [ ] At 375 px the run page with a failed slice, the retry dialog, the GitHub banner and the attempts list has no horizontal scroll.

## 9. Test plan

End-to-end scenarios, run against the app as `TESTING.md` describes (fake engine, fake GitHub). The same cases are in `.agents/tasks/test-plan.json`.

### P1 (must): A failed task shows why it failed and whether a retry may help

1. Start the app as TESTING.md describes (pnpm dev, fake engine, fake GitHub) and log in
2. Start a run on acme/api with slicing off in Settings, using a PRD that contains <!-- gx-fake: {"tasks": 3, "failTask": 2, "failTaskAttempts": 1, "taskSeconds": 1} -->
3. Wait until task 2 is not done and the run shows the retry question
4. Open the run page and call get_run_status (MCP) or GET /api/v1/runs/<runId>

**Expected:** Task 2 shows the cause "Fake failure" and "A retry is likely to work"; the API has failureCause "Fake failure" and retryVerdict "likely_to_work" for task 2

### P2 (must): Retry a failed slice during the run

1. Start a sliced run on acme/api with a PRD containing <!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 2}], "failTask": 1, "failTaskAttempts": 1, "taskSeconds": 3} -->
2. When slice 1 fails, press Retry on slice 1 on the run page and enter a note
3. Wait for the run to end

**Expected:** POST /api/v1/runs/<runId>/retry returns 200 with attempt 2; slice 1 builds again and passes; the attempts list shows attempt 2 with the note; compute.limitMs grew by 5400000 once

### P3 (must): The run waits for a retry, and Finish without them opens no PR for the failed slice

1. Start a sliced run with <!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1}], "failTask": 2, "taskSeconds": 1} -->
2. Wait until slice 1 passed and slice 2 failed
3. Check the run page, then answer the retry question with Finish without them

**Expected:** Before the answer the run is still running with an open question "Slice 2 failed. Retry it, or finish the run without it?"; after it the run ends partial, slice 1 has a Ready PR on the fake GitHub and slice 2 has no PR

### P4 (must): A passed slice's PR opens while the run is still building

1. Start a sliced run with <!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1, "parent": 1}], "taskSeconds": 20} -->
2. As soon as slice 1 is passed and slice 2 is running, list the PRs of acme/api on the fake GitHub (GET http://127.0.0.1:4100/api/repos/acme/api/pulls with the dev token from TESTING.md)

**Expected:** Slice 1's PR (branch gx/<run-id>-s1) is open and not a draft while slice 2 still runs; after the run, slice 2's PR targets gx/<run-id>-s1

### P5 (must): A GitHub 401 holds the run and reconnecting publishes

1. Start a run on acme/api with <!-- gx-fake: {"tasks": 2, "taskSeconds": 10} -->
2. While tasks run, revoke the fake GitHub tokens: curl -X POST http://127.0.0.1:4100/_gx/revoke-tokens
3. Wait for the run to finish its work, check its status, then connect GitHub again in Settings

**Expected:** The run is not cancelled: its status is awaiting_github (pill "Waiting for GitHub") with the banner "GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves."; after reconnecting, the PR opens and the run ends done

### P6 (must): Retry after the end reopens the same run at no charge

1. Run P3's scenario but answer Finish without them so the run ends partial
2. Note today's runs used on the Usage page, then press Retry on the ended run page
3. Finish the sign-in if asked, and wait for the run to end

**Expected:** The URL and run id stay the same, no new run appears in the runs list, today's runs used doesn't change, the run ends done with a PR for slice 2, and the attempts list shows attempt 1 (partial) and attempt 2 (retry after the end)

### P7 (should): A continuation shows its sign-in link right away

1. Start a subscription (Codex) run as TESTING.md describes and cancel it after a task merged
2. Continue it and watch the run page and get_run_status

**Expected:** The sign-in link and code appear within 60 s of the workspace connecting; signIn.expiresAt is about 30 min after the link appeared, not after the workspace connected

### P8 (should): A normal run's draft PR turns Ready after a successful retry

1. With slicing off, start a run with <!-- gx-fake: {"tasks": 2, "failTask": 2, "failTaskAttempts": 1} -->
2. Answer the retry question with Finish without them; check the PR on the fake GitHub
3. Press Retry on the ended run and wait for it to end

**Expected:** After the first end the PR is a draft; after the retry the run ends done and the same PR is no longer a draft

### P9 (should): MCP shows what can be retried and retries

1. With an API key from Settings, call get_run_status on a run with a failed slice (from P3, before answering)
2. Call retry_run with { runId, slices: [2], note: "try again" }

**Expected:** get_run_status includes retry (available true, computeLeftMs, bonusMs 5400000, the failed slice with its cause), attempts and publishing; retry_run returns attempt 2 and the slice runs again

## 10. Implementation notes

Where the code ended up differing from the text above. The code is the reference; the docs (`docs/architecture.md` §5.9, `docs/data_models.md`) describe it.

- **Notification:** the `retry` question notifies as a normal `input_needed` question (its prompt as the text). There is no `retry_wanted` notification kind.
- **Live retry statuses:** a live retry needs `running`. `awaiting_approval` is refused with `run_busy`, and so is a normal run whose agents are still working; its failed tasks are retried at the hold.
- **Notes:** a normal-run retry with a note still resumes the engine (`resume: true`); the note goes into the failed tasks' specs and the engine starts a new run when the tasks changed. On a sliced run the note goes on every unmerged task of the slice.
- **Idempotency:** no idempotency key. The same slices and note again within the minute of the latest attempt return that attempt.
- **`RunnerConfig.retry`** also carries `unpublishedSliceSeqs`. `mergedParentSeqs` is computed when the new sandbox's config is built (`runner-api/config.ts`), not in `retryRun`. A reopen is marked by a `run.status` event (`reason: 'retry'`), not a column.
- **Refusals:** a purged ended run gets 410 `run_purged` before the busy check; naming slices on a normal run is 400 `invalid_request` ("This run has no slices.").
- **Reopen** also clears `github_blocked_at`, `github_hold_until`, `demo_deadline_at` and the sign-in fields, and acknowledges the old sandbox's unread commands. Resuming publishing on a run that ended `github_revoked` writes `wrapping_up` back directly.
- **Sliced wrap-up** merges and bundles nothing (failed slices never get a PR); `publish_prs` waits only while a `publish_slice` job for the run is still queued. Slice bundles are `^<run base> <slice branch>`.
- **Restore failure** ends the run at once, even while the user is still signing in. Answers to re-asked questions that arrive during the sign-in are kept and applied after the restore.
- **Fake engine:** `failTaskAttempts` counts failures on every start, not only on a resume, so a retry with a note (a new engine run) passes too.
- **Not covered by an automated test:** the "link within 60 s while the checkpoint takes 5 min" end-to-end; the runner specs check the order instead. The sign-in countdown on the run page counts from 30:00 until the first link arrives.
