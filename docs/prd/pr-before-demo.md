> Superseded by `docs/prd/run-redesign.md`.
# PR before demo: open the PR first, then record the demo

| | |
| --- | --- |
| Status | Implemented |
| Date | 2026-11-21 |
| Product spec | [`cloud-product.md`](cloud-product.md) (6.7, 7.11) |
| Builds on | [`run-demo.md`](run-demo.md) |
| Architecture | [`../architecture.md`](../architecture.md) (5.7) |

## Problem

The demo step ([`run-demo.md`](run-demo.md)) runs before the PR is made: the runner records the demo, then bundles, then reports `finished`, and only then does the worker push and open the PR. So the demo holds up the user's finished, checked work, which is why it has a hard 10-minute cap.

10 minutes is too short for a real app. Installing a pnpm monorepo alone takes about 1.5 minutes. Starting a database, seeding data and logging in can use up the rest before anything is recorded, and the demo is then skipped with `timeout`. The demo is one of the product's most valuable parts, so skipping it this often makes the product much worse. But simply raising the cap would make the PR wait even longer.

Separately, a run that got a `soft_stop` (15 minutes before its compute limit) never gets a demo, even when every task finished.

## Goals

1. A fully done run opens its PRs as soon as the work is checked and bundled, **before** the demo. Their description says the demo is being recorded.
2. Then the demo is recorded, and every PR's description is updated with the demo, or with why there is none. `.gx/demo.md`, when it changed, is pushed to the PR branch as a follow-up commit.
3. The demo gets a real time budget: the run's remaining compute plus 15 minutes of grace past the limit, **at most 40 minutes**.
4. While the demo records, the run shows as **Done · recording the demo** (a new status, `recording_demo`). It no longer takes one of the user's run slots, and it becomes `done` when the demo ends.
5. The user is notified twice: when the PRs are ready ("the demo is being recorded"), and when the demo is ready (or skipped).
6. A run that finished every task after a `soft_stop` records a demo too.

## Workflow

```mermaid
sequenceDiagram
  participant R as Runner (sandbox)
  participant S as Server
  participant W as Worker (publish jobs)
  participant G as GitHub
  R->>R: Latest base, checks, setup file, bundles
  R->>S: finished (outcome done, demoPending)
  S->>S: Run status recording_demo, demo deadline
  S->>W: publish_prs
  W->>G: Push, open PRs ("Recording the demo…")
  S-->>R: record_demo (budgetMs)
  R->>R: Demo agent records (within budget)
  R->>S: demo_finished (result, .gx/demo.md per repo)
  S->>W: publish_demo
  W->>G: Commit .gx/demo.md, update PR descriptions
  W->>S: Run done, notify "demo ready", destroy sandbox
```

```mermaid
stateDiagram-v2
  wrapping_up --> recording_demo: finished (done, demo pending)
  wrapping_up --> done: finished (done, no demo pending)
  wrapping_up --> partial: finished (partial)
  recording_demo --> done: publish_demo, or demo deadline passed
```

## Decisions

| Decision | Why |
| --- | --- |
| The PRs open before the demo, with a `## Demo` section that says it's being recorded. The section is replaced when the demo ends. | The user's work is never held up by the demo, so the demo can take as long as it needs. The reviewer knows a demo is coming. |
| A new run status `recording_demo`, shown as **Done · recording the demo**. It is neither active nor ended: it takes no run slot and doesn't show in the "active" filter, but the sandbox, the run token and the live event stream keep working. It becomes `done` when the demo ends. | The user's work is done and the next run can start right away. The runner still needs to talk to the server. |
| Only runs whose PRs are fully done get `recording_demo`. Partial runs end as today, with no demo. | Unchanged from `run-demo.md`: a half-built feature makes a misleading demo. |
| A run that got a `soft_stop` but finished every task records a demo. A `hard_stop` or a cancel still means no demo (the run is partial). | A soft stop only means "start no new task". If every task finished, the feature is complete and worth showing. |
| Demo budget: `min(40 min, remaining compute + 15 min)`. Remaining compute is `limitMs − usedMs` when the run finishes, never below 0. The **server** computes it and sends it to the runner with the `record_demo` command. | The user asked for "the rest of the limit, plus 15 minutes of grace, at most 40 minutes". The server is the one that knows compute, so it's the only source of the number. |
| The demo's time counts toward the run's compute, which may go up to 15 minutes past the limit. The compute deadline checker doesn't send `soft_stop` or `hard_stop` to a `recording_demo` run. | The demo is part of the run. The 15-minute grace is the one place a run may go over its limit, so a run that ended near its limit still gets a demo. |
| No partial results: a demo that reaches its budget is skipped with reason `timeout`, as today. | Kept simple. A half-recorded demo isn't shown. |
| The server is the backstop. If `demo_finished` hasn't arrived 2 minutes after the demo deadline, the server ends the demo itself: `skipped`, `timeout`, then the same PR update, notification and `done`. | The sandbox may die or hang. A run must never stay in `recording_demo` forever. |
| `.gx/demo.md` is no longer in the bundle. The runner uploads its content (scrubbed) after the demo. The worker adds it as one commit, `Add gx demo file` or `Update gx demo file`, on top of the PR branch. | The bundle is pushed before the demo exists. One small follow-up commit is easy to review. |
| The follow-up commit is pushed only when the PR branch's head is still the commit gx pushed and the PR is open. Otherwise it is skipped (logged, and noted in the PR's Demo section). The description is always updated. | Never overwrite the user's own pushes. A merged or closed PR keeps its history. The next run writes the file again. |
| Two notifications: `pr_ready` when the PRs open (its text says the demo is being recorded), and a new kind `demo_ready` when the demo ends, with the result. | The user can start reviewing right away, and learns when the demo is there to watch. |
| A run without a `.gx/demo.md` change and with no demo pending (partial runs) has the same PR flow as today. | Smallest change to what already works. |

## Non-goals

- Partial demo results (keeping the videos recorded before the budget ran out).
- Stopping or cancelling a demo that is recording. Cancel isn't offered on a `recording_demo` run.
- Recording a demo for partial runs.
- Recovering a lost sandbox during `recording_demo` (no new sandbox is started). The server's backstop ends the demo instead.
- Re-recording a demo on request.
- Changing what the demo agent records or how media is processed (see `run-demo.md`). The demo agent's tools (`gx-demo.mjs`) are covered by that spec's runner and already exist.

## User stories

- As a user, my PR opens as soon as the work is checked, without waiting for a demo, and I can start reviewing right away.
- As a reviewer, I see in the PR that a demo is being recorded and where to follow it. When it's ready, the PR's Demo section shows the GIF and the examples without me doing anything.
- As a user, I get a "demo ready" notification and can watch it on the run page.
- As a user, I can start my next run while the last one is still recording its demo.
- As a user whose app is slow to start, I still get a demo, because the agent has up to 40 minutes.
- As a user whose run finished near its compute limit, I still get a demo, within 15 extra minutes.
- As a user who pushed to the PR branch while the demo recorded, my commits are never overwritten.

## Requirements

### Contracts (`packages/contracts/src/`)

- `runs.ts`: `RUN_STATUSES` gains `recording_demo`, between `wrapping_up` and `done`. It is in neither `ACTIVE_RUN_STATUSES` nor `ENDED_RUN_STATUSES`. A new list `LIVE_RUN_STATUSES = [...ACTIVE_RUN_STATUSES, 'recording_demo']` holds the statuses whose sandbox is still working. Same in `packages/db/src/schema/enums.ts`, with a migration for the `CHECK` constraint.
- `demo.ts`:
  - `DEMO_STATUSES` gains `recording`. A `DemoView` with `status: 'recording'` has `reason`, `detail` and `manifestKey` null and empty lists. It is stored on the run while the demo records.
  - `DemoView` gains `budgetMs: number | null` (the budget the demo got) and `demoFileSkipped: string | null` (why `.gx/demo.md` wasn't pushed, in words).
  - `DEMO_REASON_TEXT.timeout` becomes `recording ran out of time`. The detail says how long, for example `Stopped after 40 minutes.`
- `runner.ts`:
  - The `finished` event gains `demoPending: z.boolean()`, true when the runner will record a demo. The per-repo `demoFileChanged` is removed from `finished`, and `finished.demo` is removed.
  - A new command `record_demo` with payload `{ budgetMs: number }`.
  - A new event `demo_finished` with `{ demo: DemoResult, repos: [{ runRepoId, demoFileKey: string | null }] }`. `demoFileKey` is the uploaded `.gx/demo.md` when it is new or changed, else null.
  - `UPLOAD_KINDS` gains `demo_file` (with `runRepoId`).
- `notifications.ts`: `NOTIFICATION_KINDS` gains `demo_ready` (and the db enum, with a migration). Notification settings treat it like `pr_ready`.

### Runner (`apps/runner/src/phases/`)

- `wrap-up.ts`, `wrapUpPhase`:
  1. latest base for every repo (unchanged);
  2. for each repo: `addSetupFile`, then `bundleRepo` (no `addDemoFile` here any more);
  3. `finish` with `demoPending: recordsDemo(ctx)`;
  4. when `demoPending`: wait for the `record_demo` command (at most 10 minutes; without it, log a warning and stop: the server's backstop ends the demo), then run `demoStep` with that budget, then report `demo_finished`.
- `demo.ts`:
  - `recordsDemo(ctx)` is `outcomeOf(ctx).outcome === 'done' && !ctx.state.stopReason`, so a soft stop no longer prevents the demo.
  - `demoStep` takes the budget as an argument and uses it in place of `DEMO_TIMEOUT_MS`. `GX_DEMO_TIMEOUT_MS`, when set, still replaces it (for tests). The process tracker, the cap and the revert of the agent's changes are unchanged.
  - After the step, for each repo whose `.gx/demo.md` is new or differs from `HEAD` (`demoFileDiffers`), upload the scrubbed content as `demo_file`, without committing it in the sandbox.
- Progress lines: unchanged, and `Recording the demo (up to <N> minutes)` replaces `Recording the demo`.

### Server (`apps/server/src/`)

- `runner-api/handlers/finished.ts`:
  - With `outcome: 'done'` and `demoPending: true`, it computes `budgetMs = clamp(limitMs − usedMs, 0) + 15 min`, capped at 40 min. It stores `runs.demo = { status: 'recording', budgetMs, … }` and `runs.demo_deadline_at = now + budgetMs`, sends `record_demo { budgetMs }`, and queues `publish_prs` as today, with `demoPending: true` in the payload. Compute keeps counting (it is not stopped here when a demo is pending).
  - Otherwise unchanged.
- `modules/prs/jobs.ts`, `publish_prs`:
  - When `demoPending`, the run ends with status `recording_demo` instead of `done`. This is a new transition: not `endRun`, which ends the run and destroys its sandbox. The `pr_ready` text gains ` The demo is being recorded.`
  - The `## Demo` section, while recording:

    ```markdown
    ## Demo

    Recording the demo… This section is updated when it's ready, in at most <N> minutes. [Follow it on the run page](<run url>#demo).
    ```
- A new handler `runner-api/handlers/demo-finished.ts`: ignored unless the run is `recording_demo`. It reads the manifest as `finished` does today (`demoView`), stores `runs.demo`, stops compute, and queues `publish_demo` with the `demoFileKey`s (`jobKey: publish_demo:<runId>`).
- A new job `publish_demo` (`modules/prs/demo-jobs.ts`):
  1. For each repo with a `demoFileKey`: clone the PR branch, check that its head is the commit gx pushed (`runRepos.pushedSha`, stored by `publish_prs`) and the PR is open, then commit the file (`Add gx demo file` when the branch doesn't have it, else `Update gx demo file`, with the same author as the PR commit) and push. Otherwise set `demo.demoFileSkipped`: `the branch changed after gx pushed it` or `the pull request was already merged or closed`.
  2. Update every PR's description with the final `## Demo` section (as in `run-demo.md`). The "Review and test notes" line about `.gx/demo.md` is added only when it was pushed.
  3. End the run with `endRun`: status `done`, with its usual end and sandbox destroy. Notify `demo_ready`: `<title>: the demo is ready.` when recorded, `<title>: no demo (<reason text>).` when skipped (`dedupeKey: demo_ready:<runId>`).
  - GitHub revoked: description update and push are skipped, and the run still ends `done`.
- `modules/deadlines/demo.ts` (new checker): selects `recording_demo` runs with `demo_deadline_at + 2 min <= now`. It stores the demo as `skipped` / `timeout` / `Stopped after <N> minutes.`, stops compute, and queues `publish_demo` with no files.
- `modules/deadlines/compute.ts`: compute keeps counting for `recording_demo` runs, but sends no `soft_stop`/`hard_stop` to them and no `compute_80` notification.
- Every user of the status lists moves to the right one:
  - `LIVE_RUN_STATUSES` (sandbox still working): `lib/auth.ts` (the run token stays valid), `events/stream.ts` (the stream stays open), `sandboxes/jobs.ts`, `maintenance/orphans.ts` (not an orphan), `account/delete.ts` (destroy it).
  - `ACTIVE_RUN_STATUSES` (unchanged; a run slot, cancel, pause, recovery, expiry, reminders): `usage/routes.ts`, `runs/cancel.ts`, `sandboxes/pause-jobs.ts`, `sandboxes/recovery.ts`, `deadlines/expiry.ts`, `deadlines/reminders.ts`, `github/revocation.ts`.
- `runs/service.ts`: list filter `finished` includes `recording_demo`. `RunDetail.status` can be `recording_demo`.
- Migration in `packages/db`: `runs.demo_deadline_at timestamptz null`, `run_repos.pushed_sha text null`, the status and notification kind constraints. Update `docs/data_models.md` (or `docs/erd.md`).

### Run page (`apps/client/src/`)

- `data/status.ts`: `recording_demo` shows as **Done · recording the demo**, styled like done.
- `DemoCard`: when `demo.status === 'recording'`, it shows `Recording the demo…` with the progress lines and `Up to <N> minutes.` When the demo ends, it shows the result (live, through the event stream). When `demoFileSkipped` is set, it shows `.gx/demo.md wasn't added: <reason>.`
- The run page shows the PRs while recording. Cancel is hidden.

### Docs

- `docs/architecture.md` 5.7 and `docs/prd/cloud-product.md` 6.7: the PR opens before the demo, the new status, and the demo budget.
- `docs/prd/run-demo.md` decisions about "the last step before the PR" and the 10-minute cap: point to this spec.

## Acceptance criteria

- [ ] A fully done run opens its PRs before the demo starts. The PR description's Demo section says `Recording the demo… This section is updated when it's ready, in at most <N> minutes.` and links to `<run url>#demo`.
- [ ] While the demo records, the run's status is `recording_demo`, the run page says **Done · recording the demo** and shows the PRs, and the user can start another run even when their plan allows one active run.
- [ ] When the demo is recorded, every PR's Demo section is replaced with the GIF and examples (as in `run-demo.md`), the run becomes `done`, and a `demo_ready` notification says `<title>: the demo is ready.`
- [ ] When the demo is skipped, the PR says `No demo: <reason>.` with the detail, the run becomes `done`, and `demo_ready` says `<title>: no demo (<reason text>).`
- [ ] When `.gx/demo.md` is new or changed, the PR branch gets one more commit, `Add gx demo file` (or `Update gx demo file`), with only that file.
- [ ] When the user pushed to the PR branch during the demo, or merged or closed the PR, no `.gx/demo.md` commit is pushed, the user's commits are untouched, and the Demo section says why.
- [ ] `record_demo` carries `min(40 min, remaining compute + 15 min)`: 40 minutes for a run with 1 hour left, 15 minutes for a run at its limit, 20 minutes for a run with 5 minutes left.
- [ ] A demo that reaches its budget is killed, with no demo process left running, and the PR says `No demo: recording ran out of time.` with `Stopped after <N> minutes.`
- [ ] When the sandbox dies during the demo, the server ends it 2 minutes after the deadline: the PR says `No demo: recording ran out of time.` and the run becomes `done`.
- [ ] A run that got a `soft_stop` but finished every task records a demo. A hard-stopped or cancelled run ends partial with no demo and no `recording_demo` status, as today.
- [ ] The demo's time counts toward the run's compute, going over the limit by at most 15 minutes, and no `soft_stop`, `hard_stop` or `compute_80` is sent to a `recording_demo` run.
- [ ] The runner's events are accepted, and the live event stream stays open, while the run is `recording_demo`. The sandbox is destroyed when the run becomes `done`.
- [ ] Partial runs open their draft PRs exactly as today.
- [ ] Runner and server tests cover each path above with `ENGINE=fake` (recorded, skipped, timeout, sandbox lost, branch changed, PR merged), and `pnpm test` and `pnpm typecheck` pass.
