# PRD: Lost slice sandboxes and run logs

| | |
| --- | --- |
| Status | Draft |
| Date | 2026-11-30 |
| Builds on | [`cloud-product.md`](cloud-product.md) §7.13 Recovery; [`stacked-slices.md`](stacked-slices.md) |

## 1. Problem

In run `run_01a2275f9c0d799fbc54f56b69232492` (2026-11-29), task 5 showed **running / Coding for 9 h 39 min**, from 20:51Z until the user cancelled the run at 06:30Z. Its agent worked for about 9 minutes. The user was charged about 9.6 hours of compute for slice 3.

What happened (all times UTC):

1. The user cancelled the run at 15:02 and continued it at 19:32. The new main sandbox was **generation 2** (`gx-…-g2`).
2. At 20:49 slice 3 started. Its sandbox (`gx-…-slice-6d479389e207-g1`) and the slice 2 demo sandbox (`gx-…-demo-6d4616caf3e0-g1`) were the first of their kind, so both were **generation 1**.
3. At 21:00 the hourly `clean_orphan_sandboxes` job ran. It compares every sandbox with the **highest generation of the whole run** (`apps/server/src/modules/maintenance/orphans.ts`, `newestGeneration` keyed by `runId` only, and `owned()`). 1 ≠ 2, so it destroyed both live sandboxes (`destroyed_at` 21:00:18 and 21:00:27) and marked their rows `destroyed`. It wrote no run event.
4. Nothing noticed:
   - `checkSandboxes` (`apps/server/src/modules/deadlines/watchdog.ts`) reads only rows that are `creating`/`running` with `destroyed_at` null. The swept row was neither.
   - The run's `no_progress` trip (20 minutes) calls `carriers()`. For a login-relay run with no live slice sandbox it returns `[]` (`if (usesLoginRelay(run)) return [];`), so the trip does nothing.
   - `checkNoWorker` acts only when the **whole run** has no live sandbox. The main g2 sandbox was alive (it holds the login relay), so it never fired.
   - No limit exists on how long a task, a slice or a `running` run may take.
5. The server's own logs from that night are gone. The server logs to stdout, and Docker deletes a container's logs when a deploy recreates the container. The job did log `destroyed an orphan sandbox`, but nobody can read that line now. The cause above comes from the code, the `sandboxes` rows and the Docker journal, not from a server log.

The rule that the sweeper got wrong is already right elsewhere: `checkSandboxes`, `claim()` and `replaceSandbox()` all compare generations within the same `(run_id, job, slice_id)`.

## 2. Goals

1. The orphan sweeper never destroys the newest sandbox of a `(run, job, slice)` while its run is live. It still destroys older generations, and sandboxes of ended runs, even when a run never ends.
2. When a slice that is still building loses its sandbox for any reason, the watchdog notices within a few minutes and starts the slice again from its last checkpoint, with the existing recovery (`replaceSandbox`).
3. A task that stays in progress for more than 2 hours writes one warning log. Nothing stops the task.
4. The server's logs survive a deploy and are kept for 14 days.
5. One search for a run id in the logs shows the run's whole story: state changes, sandboxes, commands, watchdog and sweeper decisions, recoveries, checkpoints, sign-in, compute charging.
6. Every sandbox row says who destroyed it and why.

## 3. Flow

```mermaid
flowchart TD
  W["watchdog, every minute"] --> R{"run running and<br/>builds in slice sandboxes?"}
  R -- no --> X["skip"]
  R -- yes --> S["each slice in running,<br/>testing or recovering"]
  S --> N{"newest slice sandbox<br/>creating, running or paused?"}
  N -- yes --> OK["slice OK"]
  N -- no --> J{"replacement job queued<br/>for this slice?"}
  J -- yes --> OK
  J -- no --> G{"sandbox gone for<br/>more than 2 minutes?"}
  G -- no --> WAIT["wait for next round"]
  G -- yes --> A["warn log + ops_alert<br/>slice_no_worker"]
  A --> RS["replaceSandbox(newest, no_worker)"]
  RS --> L["sandbox lost, tasks reset,<br/>slice recovering, charge paused"]
  L --> NEW["new sandbox, generation + 1,<br/>restores slice checkpoint"]
```

## 4. Decisions

| Decision | Why |
| --- | --- |
| The sweeper keys the newest generation by `(run_id, job, slice_id)`, the same rule as `checkSandboxes`, `claim()` and `replaceSandbox()`. | The user chose this over "never destroy a live row of a live run": a run that never ends must still lose its older sandboxes. One rule in the whole server. |
| The sweeper's "create in flight" exception also matches by `(run_id, job, slice_id, generation)`, not by `(run_id, generation)`. | The same bug in the exception: an in-flight slice g1 create would match a main g1 row. |
| A sandbox the sweeper destroys while its row is still `creating`, `running` or `paused` in a live run writes a `warn` log and a `sandbox.lost` run event (`reason: orphan_sweep`). | After the fix this should never happen. If it does, it must be visible on the run page and in the logs, not silent. |
| The lost-slice check reuses `replaceSandbox(tx, deps, newest.id, 'no_worker')`. | It already accepts a `destroyed` row for `no_worker`, marks it `lost`, writes `sandbox.lost`, resets the tasks, sets the slice `recovering`, pauses the charge, queues a new generation and stops after `MAX_RECOVERIES`. No new recovery path. |
| The check waits 2 minutes after the sandbox's `destroyed_at` (or `updated_at` for a `lost` row) before it acts. | A normal hand-over (slice finished, replacement queued) can leave a building slice without a live sandbox for a moment. `replaceSandbox` also returns `none` for a passed slice whose bundle is saved. |
| A new ops alert check, `slice_no_worker`, separate from `no_worker`. | Different cause and scope: one slice, not the whole run. Easy to count. |
| `carriers()` is unchanged. | The new check covers the case it skips. Changing `carriers()` would also change the `no_progress` trip for relay runs. |
| The 2-hour task warning is a `warn` log (`event: task_long_running`), not an `ops_alert` and not a stop. | The user wants to know, not to stop the work. `ops_alert` is level `error` and means "ours, broken". |
| The warning is written once per task attempt, recorded in a new column `tasks.long_warned_at`. | The server may run several workers. A column is the only shared memory. A retry clears it with `started_at`. |
| The limit is a config value, `TASK_WARN_AFTER_MINUTES`, default 120. | Easy to change without a deploy of code. |
| Server logs go to stdout **and** to a daily file under a new `LOG_DIR` (default `.data/logs`), with [`pino-roll`](https://github.com/mcollina/pino-roll) pinned to an exact version. Files older than 14 days are deleted by `pino-roll`'s `limit`. | Docker deletes a container's stdout logs on recreate. The data volume survives. `pino-roll` is from the pino authors and does rotation and retention. |
| `appendRunEvent` writes one `info` log line per event with the run id, task id, type and data. A module-level logger is set once in `createDeps` (`setRunEventLogger`). | Every state change already goes through `appendRunEvent`. Logging there covers all of them with one change, without passing a logger to every caller. |
| Each log line about a run carries the fields `runId`, and when they apply `sliceSeq`, `taskId`, `sandboxId`, `generation`, `job`. Ids are the database uuids. | One `grep <uuid>` shows the run. The names are the ones the code already uses. |
| New column `sandboxes.destroy_reason`, a text enum, set by every caller that destroys a sandbox. | The database then answers "who killed it" even when logs are gone. |

## 5. Non-goals

- Stopping or failing a task after a time limit.
- A UI for the long-task warning or for the logs.
- Shipping logs to Loki or another log service.
- Changing the run-level `no_progress` trip or `carriers()`.
- Fixing the checkpoint restore that timed out after 20 minutes (g3 of the same run) or the sign-in timeout that ended the continuation (g4). They are separate follow-ups.
- Refunding the compute of run `01a2275f`.
- Logs inside the runner (`apps/runner`). Only the server changes.

## 6. User stories

- As a gx user, when a slice sandbox dies in the middle of a task, the slice starts again by itself from its last checkpoint within a few minutes, and I am not charged for the time it had no sandbox.
- As a gx user who continued a cancelled run, my new slice sandboxes are not destroyed because the main sandbox has a higher generation.
- As the operator, when a task has been in progress for more than 2 hours, I find one `task_long_running` warning in the logs with the run, slice and task.
- As the operator, after a deploy, I can still read last night's server logs for a run, and I can see which code path destroyed each of its sandboxes.

## 7. Requirements

### 7.1 Orphan sweeper (`apps/server/src/modules/maintenance/orphans.ts`)

- Select `job` and `sliceId` in `activeRows` and in `byProviderId`.
- Replace `newestGeneration` (keyed by `runId`) with a map keyed by `` `${runId}:${job}:${sliceId ?? ''}` ``.
- `owned()` for a sandbox with a row: `LIVE.has(row.status)` and `row.generation` equals the newest generation of the row's own key.
- `owned()` for a sandbox without a row (create in flight): match a `creating` row with `providerSandboxId === null`, younger than `CREATE_IN_FLIGHT_MS`, with the same run, generation, job and slice. `deps.sandboxes.list()` returns `job` and `sliceId` next to `runId` and `generation`:
  - Docker (`apps/server/src/providers/sandbox/docker.ts`): add labels `gx_job` and `gx_slice` at create, next to `gx_generation`, and read them in `list()`. A container without the labels (made before this change) has `job: null`: keep it if any live row of its run has its generation, as today.
  - Every other provider and the test fake return the same shape.
- When the sweeper destroys a sandbox whose row is still `creating`, `running` or `paused` and whose run is live:
  - `deps.logger.warn({ runId, sandboxId, job, sliceId, generation, providerId }, 'clean_orphan_sandboxes: destroyed a live sandbox of a live run')`.
  - `appendRunEvent` type `sandbox.lost`, data `{ generation, job, sliceSeq, reason: 'orphan_sweep' }`.
  - Set `destroy_reason = 'orphan_sweep'`.
- At the end of each sweep, one `info` log: `{ listed, destroyed, kept }`, message `clean_orphan_sandboxes done`. Each kept or destroyed sandbox gets a `debug` log with the reason (`newest`, `older_generation`, `ended_run`, `no_row`, `create_in_flight`).

### 7.2 Lost slice check (`apps/server/src/modules/deadlines/watchdog.ts`)

- New part `['slice_no_worker', () => checkSliceNoWorker(deps)]` in `watchdog()`, after `no_worker`.
- New config `SLICE_NO_WORKER_GRACE_SECONDS`, default 120 (`apps/server/src/config.ts`).
- `checkSliceNoWorker` finds, in one query, the slices where:
  - the run's status is `running` and `buildsInSliceSandboxes(run)`;
  - the slice's state is `running`, `testing` or `recovering`, and `githubHeldAt` is null;
  - the newest `job = 'slice'` sandbox of the slice (highest generation) has a status other than `creating`, `running` or `paused`, or has `destroyed_at` set;
  - that sandbox's `coalesce(destroyed_at, updated_at)` is older than the grace;
  - no graphile job other than `HOUSEKEEPING_JOBS` has a payload with this `runId` and this `sliceId`.
- A slice that has no slice sandbox row yet is left to `scheduleSlices`, as today.
- For each slice, in its own transaction:
  1. Lock the run and the slice and check again (state, newest sandbox, no queued job). Do nothing if anything changed.
  2. `opsAlert` with `check: 'slice_no_worker'`, `kind: 'ours'`, `job: 'slice'`, `step: 'running'`, cause `Slice <seq> has no live sandbox and no pending job.`
  3. `deps.logger.warn({ runId, sliceSeq, sandboxId, generation, sandboxStatus, destroyReason }, 'slice lost its sandbox')`.
  4. `replaceSandbox(tx, deps, newest.id, 'no_worker')`. Log its result (`replaced`, `held`, `failed`, `none`) at `info`.
- Add `'slice_no_worker'` to `OPS_ALERT_CHECKS` (`apps/server/src/lib/ops-alert.ts`).
- One failing slice must not stop the check for the others (`try`/`catch` per slice, `logger.error`).

### 7.3 Long-task warning

- New column `tasks.long_warned_at timestamptz null`, in the next numbered migration in `packages/db/migrations/`.
- Every place that sets `tasks.started_at` to null (retries, `replaceSandbox`, `resetLostMerges`, reopen) also sets `long_warned_at` to null.
- New config `TASK_WARN_AFTER_MINUTES`, default 120.
- New watchdog part `['long_tasks', () => warnLongTasks(deps)]`:
  - finds tasks of active runs with state `running`, `validating` or `merging`, `started_at` older than the limit, and `long_warned_at` null;
  - for each, sets `long_warned_at = now` with a conditional update (`where long_warned_at is null`) and, only when that update changed a row, writes:
    `deps.logger.warn({ event: 'task_long_running', runId, taskId, taskSeq, sliceSeq, state, step, attempt, startedAt, minutes }, 'task running for more than <N> minutes')`.
  - It changes nothing else.

### 7.4 Persistent server logs

- New config `LOG_DIR`, default `.data/logs`. New config `LOG_KEEP_DAYS`, default 14.
- `createLogger(level, logDir?)` (`apps/server/src/lib/logger.ts`): `pino.multistream` of stdout and a `pino-roll` stream at `<LOG_DIR>/server` with `frequency: 'daily'`, `dateFormat: 'yyyy-MM-dd'`, `mkdir: true` and `limit: { count: LOG_KEEP_DAYS }`. The redact paths apply to both streams.
- Tests keep logging to memory: no file stream when `NODE_ENV=test` or `LOG_DIR` is empty.
- `docs/deployment.md`: add `LOG_DIR` and `LOG_KEEP_DAYS` to the settings table. Say that a Docker deploy must set `LOG_DIR` to a folder inside a mounted volume (for example the volume that holds `STORAGE_DIR`), how long the logs are kept, and how to search one run: `grep <run uuid> server.*.log`.

### 7.5 Run flow logs

- `apps/server/src/modules/events/service.ts`: `setRunEventLogger(logger)` stores a module-level logger. `createDeps` calls it. `appendRunEvent` writes `logger.info({ runId, taskId, eventType, data }, 'run event')` after the insert. Without a logger (some tests) it writes nothing. `data` goes through the same redact paths.
- `destroySandboxRow` (`apps/server/src/modules/sandboxes/slice-jobs.ts`) takes a required `reason: DestroyReason`, puts it in the `destroy_sandbox` job payload and sets `destroy_reason`. The `destroy_sandbox` job (`apps/server/src/modules/sandboxes/jobs.ts`) and `destroyEndedRunsSandboxes` set it too.
- New column `sandboxes.destroy_reason text null` with a check constraint on these values: `run_ended`, `slice_finished`, `job_finished`, `demo_over`, `replaced`, `relay_restart`, `orphan_sweep`, `run_deleted`, `account_deleted`. Every caller of `destroySandboxRow` and `destroyAtProvider` passes one.
- New or changed log lines, each with the fields from §4:

  | Where | Level | Message |
  | --- | --- | --- |
  | sandbox create job | info | `sandbox create requested` / `sandbox created` (with `providerId`, ms) |
  | runner `hello` handler | info | `sandbox said hello` |
  | `destroy_sandbox` job, `destroyEndedRunsSandboxes`, sweeper | info | `sandbox destroyed` with `reason` |
  | `replaceSandbox`, `recoverRun` | warn | `recovering slice` / `recovering run` (already exist: add `reason`, `check`, `sandboxId`) and their outcome |
  | runner command insert and ack | info / debug | `runner command sent` / `runner command acked` with `type`, `commandId`, ms to ack |
  | each watchdog trip | warn | already `a sandbox tripped the watchdog`: add `cause` |
  | `tripRunStep` with no target | info | `run step limit passed, nothing to replace` with `check`, `status` |
  | checkpoint saved / restore requested / restore finished | info | with `bytes` and ms when the runner reports them |
  | sign-in started, reminder sent, finished, expired | info | with `signInExpiresAt` |
  | compute counting paused / resumed | info | with `usedMs` |
- No log line holds a secret, a sign-in code, an email or a token. `LOG_REDACT_PATHS` covers the new fields.

## 8. Acceptance criteria

### Sweeper

- [ ] A test in `orphans.spec.ts`: a live run with main g2 (`running`), a slice sandbox g1 (`running`) and a demo sandbox g1 (`running`). `cleanOrphanSandboxes` destroys none of them.
- [ ] A test: a live run with slice g1 `destroyed` and slice g2 `running` for the same slice, and a provider that still lists both. The sweeper destroys g1 and keeps g2.
- [ ] A test: a live run with an older main g1 still listed and main g2 `running`. The sweeper destroys g1.
- [ ] A test: an ended run with a listed sandbox. The sweeper destroys it and sets `destroy_reason = 'orphan_sweep'`.
- [ ] A test: an in-flight slice g1 create (row `creating`, no provider id) is kept while main g2 is live.
- [ ] A test: when the sweeper destroys a row that was still `running` in a live run, a `sandbox.lost` event with `reason: 'orphan_sweep'` and a `warn` log are written.

### Lost slice check

- [ ] A test: a relay run in `running`, main sandbox live, slice 3 `running` with task 5 `running`, its slice sandbox `destroyed` 3 minutes ago, no queued job. After `watchdog(deps)`:
  - the sandbox row is `lost`, and a `sandbox.lost` event exists;
  - task 5 is `not_started` with `attempt` + 1;
  - slice 3 is `recovering`, and a new slice sandbox of generation + 1 is queued;
  - one `ops_alert` with `check: 'slice_no_worker'` was logged.
- [ ] The same setup with the sandbox destroyed 1 minute ago: nothing changes.
- [ ] The same setup with a queued `create_sandbox` job for that slice: nothing changes.
- [ ] The same setup with `restarts >= MAX_RECOVERIES`: the slice is `failed` (existing `replaceSandbox` behaviour).
- [ ] Running the watchdog twice writes one alert and one replacement.

### Long-task warning

- [ ] A test: a task `running` for 121 minutes writes one `task_long_running` warning. A second watchdog round writes none. The task's state is unchanged.
- [ ] A test: after a retry clears `started_at`, the warning can be written again for the new attempt.
- [ ] A test: a task `running` for 119 minutes writes nothing.

### Logs

- [ ] With `LOG_DIR` set, starting the server creates a file in `<LOG_DIR>` whose name starts with `server.` and holds the date, with JSON lines, and stdout gets the same lines.
- [ ] A test: `appendRunEvent` with a logger set writes one `run event` line with `runId`, `eventType` and `data`.
- [ ] A test: a sign-in code in a runner command payload is `[redacted]` in the file.
- [ ] Every call of `destroySandboxRow` passes a `reason`. `pnpm typecheck` fails if one is missing.
- [ ] `pnpm build`, `pnpm typecheck`, `pnpm lint` and `pnpm test` pass.
