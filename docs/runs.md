# How a run works

Decided in `docs/grill/runs.md`, specified in `docs/prd/run-redesign.md`. This page describes the code as it is built. It replaces the run sections of the older docs and of the superseded PRDs.

## The steps

1. **Start.** You start a run from your coding agent (MCP `start_run`); the dashboard has no way to start one. The PRD's required headings are checked at once, free. A PRD that misses one is refused with `422 prd_incomplete`, naming the section. No run is created and nothing is charged.
2. **Sign-in** (Claude or Codex subscription only). You sign in once per run, in the run's main sandbox. API-key runs skip this step. The 30 minutes start with the first sign-in link. You get a reminder at 15 minutes. Nobody signed in after 30 minutes: the run ends `cancelled` (`sign_in_timeout`) and you aren't charged.
3. **Setting up.** The main sandbox clones the repos and runs install, build, lint and test, in that order. Tests that already fail on the untouched repo are the *baseline* (`run_repos.baseline_failures`): only new failures count, and the PR lists the baseline. If the repo doesn't install or build, the run ends `failed` with the command and its last output (`setup_failed`, kind `user`), refunded: the message says "You weren't charged." before the output
4. **Planning.** The planner makes tasks, test cases and slices. It may ask up to 3 rounds of questions. Every test case must pass. Every plan has at least one slice. With task approval on, you approve the plan first.
   - Two account settings decide how a run is split: **Split features into stacked PRs** (`slicePrs`, on by default) and **PR size** (`prSize`: `bigger`, the default, or `smaller`). PR size shows only while the toggle is on.
   - Each run stores both when it starts (`runs.slice_prs`, `runs.pr_size`), from the settings or from `start_run`'s optional `slicePrs` / `prSize`. Changing a setting applies to new runs only. Recovery and resume read the run's own values.
   - Off: the planner gets no slice rules and returns tasks and test cases only. The runner wraps every task in one slice, so the run has one task graph, one demo and one PR per repo. It behaves as a plain one-slice run (branch `gx/<run id>`, no Slices section).
   - On with `bigger`: the gentle slice rules. An ordinary feature is one PR; the planner splits only when parts are really separate. On with `smaller`: the earlier slice rules.
   - Over-splitting is guidance only. No code check rejects a plan for small slices or many PRs.
   - The run page and the plan approval show "One PR" or "N stacked PRs": what the plan did, not the setting.
5. **Running.** Each slice is built on its parent slice's code, or on the base for a root slice. A slice starts once its parent passed. A task that ends not done restarts from scratch with its earlier failure reasons, up to 3 attempts (`MAX_TASK_ATTEMPTS`). A failed slice skips its children; independent slices go on. Questions go to you (autonomy "Ask me") or to the arbiter (autonomy "Decide for me").
6. **Publishing.** When a slice passes, its demo is recorded in a demo sandbox. Then its PR opens, Ready, with the demo already in the body. The run stays `running` while other slices build. When nothing is left to build, the run moves to `opening_prs` until the last publish is done.
7. **End.** `done`, `partial`, `cancelled` or `failed`, with an end kind (`runs.end_kind`) and a plain-text message.

## Run statuses

| Status | Label | Meaning |
| --- | --- | --- |
| `queued` | Queued | Every sandbox slot is taken (`MAX_SANDBOXES`): the run waits for one. The page says "Waiting for a free sandbox: N ahead of you". No step clock runs, no compute counts, nothing is charged. |
| `starting` | Starting | The run exists; its main sandbox is being created. |
| `signing_in` | Waiting for sign-in | A subscription run waits for you to sign in. |
| `setting_up` | Setting up | Install, build, lint, test and the baseline. |
| `planning` | Planning | The planner makes tasks, test cases and slices. |
| `waiting_for_you` | Waiting for you | A question or the plan approval is open and nothing can go on without it. The answer takes the run back to the step that asked (`planning` or `running`). The sandboxes are paused (on OpenShift the main sandbox keeps running, see below) and compute doesn't count. |
| `running` | Running | Slices are building (and their demos and PRs are made as they pass). |
| `recovering` | Recovering | The main sandbox was lost; a new one restores the last checkpoint. |
| `opening_prs` | Opening PRs | Nothing is left to build; the last publishes are being done. |
| `waiting_for_github` | Waiting for GitHub | Every remaining publish waits for you to reconnect GitHub. No sandbox, no run slot, no compute. |
| `done` | Done | Every slice passed and every PR is published. |
| `partial` | Partly done | Some work is published, some isn't. |
| `cancelled` | Cancelled | You cancelled it (or nobody signed in, or the plan approval expired). |
| `failed` | Failed | Nothing could be delivered. |

The labels are `RUN_STATUS_LABELS` (`packages/contracts/src/runs.ts`). Active (takes a run slot): `queued` to `opening_prs` (`ACTIVE_RUN_STATUSES`). `waiting_for_github` is neither active nor ended (`HOLDING_RUN_STATUSES`). Ended: `done`, `partial`, `cancelled`, `failed`.

The run status describes the whole run. A slice that is publishing or retrying shows it on the slice (`slice_repos.publish_state`), not as the run status.

### Transitions

Every move goes through `moveRun` and the `RUN_TRANSITIONS` table (`apps/server/src/modules/runs/state.ts`). `moveRun` is the only writer of `runs.status`. A move not in the table throws `InvalidTransition` and logs an `ops_alert` (`check: invalid_transition`).

| From | Allowed moves |
| --- | --- |
| start | `starting`, or `queued` when no sandbox slot is free |
| `queued` | `starting` (its sandbox request is granted), `cancelled` (refunded), `failed` |
| `starting` | `signing_in`, `setting_up`, `recovering`, `opening_prs` (a resumed run with merged work, cancelled again), `cancelled`, `failed` |
| `signing_in` | `setting_up`, `planning`, `running`, `recovering`, `opening_prs`, `cancelled`, `failed` |
| `setting_up` | `planning`, `recovering`, `opening_prs` (as from `starting`), `cancelled`, `failed` |
| `planning` | `waiting_for_you`, `running`, `recovering`, `opening_prs` (as from `starting`), `cancelled`, `failed` |
| `waiting_for_you` | `planning`, `running`, `recovering`, `opening_prs`, `cancelled`, `failed` |
| `running` | `waiting_for_you`, `opening_prs`, `recovering`, `cancelled`, `failed` |
| `recovering` | `signing_in`, `setting_up`, `planning`, `running`, `opening_prs`, `cancelled`, `failed` |
| `opening_prs` | `waiting_for_github`, `done`, `partial`, `cancelled`, `failed` |
| `waiting_for_github` | `opening_prs`, `partial`, `cancelled`, `failed` |
| `cancelled` | `starting` (resume) |
| `done`, `partial`, `failed` | none |

`moveRun` also sets `runs.step_started_at`, the clock of the step deadlines. Compute counts only in `running`, while a slice builds.

## Three error kinds

| Kind | Meaning | Handler |
| --- | --- | --- |
| `ours` | Our system failed: a sandbox lost, silent or past its deadline, a GitHub outage longer than 6 h, a bad agent reply. | Retried quietly. A lost sandbox is replaced from its last checkpoint, at most 2 times per job (`MAX_RECOVERIES`). Then the run ends `failed` (or `partial` when something was published), refunded, with an `ops_alert`. |
| `user` | Something you must fix: the repo doesn't install or build. | The run ends `failed` with the command and its output; refunded. |
| `work` | The work itself failed: a task, a test case. | Never ends the run by itself. It marks tasks and slices; the run ends `partial`. |

When a run ends, a task that was still being worked on shows as "Not done" and a slice still being built as "Stopped". Their rows keep their state, so a resume can go on from them.

A run stopped because the account ran out of working hours ends `cancelled` with reason `out_of_hours` and end kind `none`; the old `compute_limit` end reason still has end kind `work`. A run that ended without a failure has end kind `none`. Every end with a reason or a kind stores a plain-text cause (`runs.end_cause`; by default the end message). `get_run_status` returns the kind and cause as `end.kind` and `end.cause`.

There is no Retry, no Continue and no Retry publishing. Only a cancelled run can be resumed.

## Deadlines and the watchdog

The `watchdog` job runs every minute (Graphile crontab). Its parts are each isolated so one failure doesn't skip the others: `deadlines`, `ended_runs`, `lifetime`, `sandboxes`, `steps`, `dead_workers`, `no_worker`, `slice_no_worker`, `long_tasks`, `relay`, `publish_retries`, `grant_sandboxes` and `sandbox_queue` (`apps/server/src/modules/deadlines/watchdog.ts`). The deadline checkers (`modules/deadlines/checkers.ts`) also run on their own every 15 seconds. Every limit reads `deps.clock`.

| Step / job | Limit | On trip |
| --- | --- | --- |
| sandbox: hello after create | 5 min (`SANDBOX_BOOT_TIMEOUT_SECONDS`) | ours (`hello_timeout`): the sandbox is replaced |
| sandbox: silent (no event or heartbeat) | 2 min (`DEAD_SANDBOX_AFTER_SECONDS`) | ours (`silent`): replaced. Not checked while the run is `waiting_for_you`. |
| sandbox: process exited | the provider says `stopped` or `missing` | ours (`exited`): replaced |
| sandbox: lifetime (`lifetime` part) | 48 h since the sandbox was created (`SANDBOX_MAX_LIFETIME_SECONDS`), boot grace or not | ours (`lifetime`): destroyed with `destroy_reason` `lifetime` and replaced from the latest checkpoint through the usual recovery (`MAX_RECOVERIES` applies). The runner's own `timeout` ends it too if the server doesn't. |
| demo sandbox | 40 min (`DEMO_TIMEOUT_MS`, `sandboxes.step_deadline_at`) | a failed demo attempt (`step_deadline`, `job: demo`): one more demo sandbox, then "No demo" |
| `signing_in` | 30 min from the first link (`SIGN_IN_WINDOW_MS`), reminder at 15 (`sign_in_reminder`) | `cancelled`, `sign_in_timeout`, refunded |
| `signing_in` with no link | 10 min after hello (`SIGN_IN_LINK_DUE_MS`) | ours: the sandbox is replaced, then `failed` |
| `setting_up` | 60 min | ours (`step_deadline`) |
| `planning` | 45 min (time with an open question is `waiting_for_you`, not planning; the 45 min start again with the answer) | ours (`step_deadline`) |
| an open question | the plan's answer window, 3 h by default | the recommended option is applied, recorded as an arbiter decision ("No answer in 3 hours.") |
| the plan approval | the same window | `cancelled`, `approval_expired`, refunded |
| `running` | the account's hour balance (`balanceOf`, `modules/usage/balance.ts`: hours granted in `hour_grants` minus the hours used in `usage_days`; `modules/deadlines/compute.ts`); one `low_balance` notification under 1 hour left. Not checked on the `internal` plan. | every working run of the user stops (`stopRunForHours`): it saves its work and ends `cancelled`, `out_of_hours`, charged; one `no_balance` notification. A run that starts building with nothing left (it was planning or waiting for you when another run used the hours up) stops the same way. It can be resumed for 30 days. |
| `running`: no progress | 20 min with no task, check, merge or slice event | ours (`no_progress`): the building sandboxes are replaced |
| `recovering` | 20 min | ours (`step_deadline`); then `failed` |
| `opening_prs` | 6 h | `failed` (or `partial` with a published PR), refunded, `opening_prs_deadline`. Skipped while every publish left is `retrying`: that retry has its own 6 h. |
| `waiting_for_github` | 7 days (`GITHUB_HOLD_MS`); reminders on days 1, 3 and 6 | `partial`, `github_revoked`, refunded |
| login relay (Claude subscription) | one test call per minute; 2 failures in a row (`RELAY_MAX_FAILURES`) | main sandbox lost (`relay_down`): Recovering, then Signing in |
| no worker | an active run with no live sandbox and no pending job | ours (`no_worker`): a replacement from the latest checkpoint |

A pending job only counts as someone working when it can still run: one that failed permanently (`attempts >= max_attempts`) or is locked (`locked_by`) by a Graphile worker with no fresh heartbeat doesn't stop `no_worker` or `slice_no_worker`. Each worker process keeps one `worker_instances` row per Graphile worker id (and its pool id) and refreshes `heartbeat_at` every 30 s; a clean shutdown deletes its rows (`apps/server/src/worker/instances.ts`). A worker whose heartbeat is more than 2 minutes old (on `deps.clock`) was killed (SIGKILL, a crash): `freeDeadWorkerLocks` unlocks its jobs with Graphile's `forceUnlockWorkers` and deletes its row, so a job such as `publish_slice` runs again within 2 minutes instead of after Graphile's own 4-hour lock timeout. It runs when a worker process boots and in the watchdog's `dead_workers` part every round, boot grace included, and never frees the calling process's own workers.

The sandbox cap (`apps/server/src/modules/sandboxes/admission.ts`): at most `MAX_SANDBOXES` sandboxes (rows in `creating`, `running` or `paused`, across all runs; `0` means no cap) exist at once. Every sandbox is asked for with `requestSandbox(tx, deps, kind, payload, { jobKey })`, which records a `sandbox_requests` row and runs the admission under `pg_advisory_xact_lock`: pending requests go by priority (0 `recovery`: `recoverRun`, `replaceSandbox`, `no_worker`, lifetime; 1 `started`: slices, demos, relay restart, GitHub-wait restarts, resumed runs, cold-pause resumes; 2 `new_run`: `start_run`'s first main sandbox), then oldest first. A request is granted while a slot is free, a new run only while more than `SANDBOX_NEW_RUN_HEADROOM` are; the main sandbox of a Claude subscription run (the login relay, which lives until its run ends) is granted only while such sandboxes hold fewer than `MAX_SANDBOXES` - 1 slots, so a slot is always left for the slices they wait for, and while it waits the requests behind it go on (with `MAX_SANDBOXES=1` there is no slot to spare: a Claude subscription run needs at least 2); granting inserts the sandbox row (`creating`, so the next count sees it) and queues `create_sandbox` with the stored payload. A request of an ended run, or a slice or demo request of a cancelled run, is cancelled instead. `grant_sandboxes` (one job key) runs the admission again whenever a sandbox is destroyed or lost and when a run ends, and the watchdog runs it every round. A queued run (or a slice whose sandbox waits for a slot) isn't charged for the wait: a new run has no step clock until its grant moves it to `starting`, and a started run's step clock skips the time its request waited. On the run page a slice waiting for a slot shows "Waiting for a free sandbox". A run or slice with a pending request isn't `no_worker` or `slice_no_worker`, and the `sandbox_queue` part writes one `sandbox_queue_long` alert per hour while a request has waited more than 15 minutes.

For `BOOT_GRACE_SECONDS` (3 min) after the server process boots (`deps.bootedAt`), the watchdog trips no `silent`, `exited`, `hello_timeout`, `relay_down`, `no_worker` or `slice_no_worker` (no alert, no replacement, no relay failure counted); the deadlines, the step limits, `ended_runs`, long tasks and publish retries still run. After it, a sandbox's quiet time counts from `max(last_seen_at, bootedAt)`, so a sandbox that was quiet only because the server was down (a deploy) isn't replaced; the runner retries its hello for 30 minutes.

The step limits are `STEP_LIMITS_MS`. `ended_runs` destroys any sandbox an ended run left behind.

Every trip writes exactly one `ops_alert`: a JSON log line at level `error` with `{ event: 'ops_alert', runId, sandboxId, job, step, check, kind, cause }`, secrets redacted (`apps/server/src/lib/ops-alert.ts`). A sandbox marked `lost` is never checked again, so a kill never alerts twice. A run that ends `failed` also writes one (`check: run_failed`).

## Sandboxes: one job each

Each sandbox row has a job (`sandboxes.job`, `SANDBOX_JOBS`):

| Job | What it does | Lives until |
| --- | --- | --- |
| `main` | Sign-in, setup, planning. | API-key runs: the end of planning. Claude subscription: the end of the run, as the login relay. Codex subscription: the end of the run, building every slice. |
| `slice` | One per slice (`sandboxes.slice_id`). Gets the slice, its tasks, its part of the PRD, the saved setup commands and its base (the run's base SHA, or the parent slice's code bundle). Builds the slice, uploads its code bundle per repo and reports `slice_finished`. | The slice's end. |
| `demo` | One per passed slice. Gets the slice's code bundle and the saved setup commands, installs, records the demo, uploads the media and reports `demo_finished`. | The demo's end, or 40 min. |

A replaced sandbox gets the next `generation` for its (run, job, slice). `sandboxes.restarts` counts the replacements. Only the newest generation's run token works.

Each destroyed sandbox records why in `sandboxes.destroy_reason` (`DESTROY_REASONS`): `run_ended`, `slice_finished`, `job_finished`, `demo_over`, `replaced`, `relay_restart`, `orphan_sweep`, `run_deleted`, `account_deleted`, `lifetime` (the watchdog destroyed it at its 48 h lifetime) and `cold_pause` (below).

### Waiting without pause (cold pause)

OpenShift can't pause a sandbox (`capabilities.pause` `none`, `apps/server/src/modules/sandboxes/pause-jobs.ts`). There:

- The main sandbox of every run, Claude subscription or API key, keeps running while the run waits on you: not paused, not destroyed. Compute still doesn't count, and your answer reaches that same sandbox.
- Only slice and demo sandboxes, paused while the login relay is down, are cold-paused: a slice saves its pause checkpoint, then the row is marked `destroyed` with `destroy_reason` `cold_pause` and the sandbox is destroyed.
- When the relay is back, the next generation of the same slice starts through the sandbox queue and restores the checkpoint (a demo starts over). It isn't a recovery: no Recovering, no `ops_alert`, `restarts` and task attempts untouched.

On a provider that can pause (`docker`, `local`), the sandboxes are paused and resumed in place.

The server's database owns the state of runs, slices, tasks and sandboxes. Sandboxes report facts and decide nothing. `run_events` is history and the live feed only.

### Codex subscription runs

A ChatGPT login can't be relayed, so a Codex subscription run builds everything in its main sandbox (`buildsInMainSandbox`, `apps/server/src/modules/sandboxes/slice-mode.ts`). The server creates no slice or demo sandboxes. It sends the main sandbox one step at a time (`modules/sandboxes/main-slices.ts`):

- `build_slice { sliceSeq }` for the next pending slice whose parent passed, root slices first, in `seq` order. Its `slice_finished` ends the step.
- `record_demo { sliceSeq }` for a passed slice whose demo isn't in, before the next build. Its `demo_finished` ends the step. A failed first attempt gets one more `record_demo`, then "No demo". The step has the demo's 40-minute deadline.

A step is in progress while its command has no `runner_commands.finished_at`. Demos, retries, publishing and deadlines are the same as in other modes. `get_run_status` lists one sandbox, job `main`. A lost main sandbox is replaced from its checkpoint; the run goes `recovering → signing_in` and asks for the Codex sign-in again.

**The app lock.** The tester and demo agents share that one sandbox, so only one of them may have the app up at a time. They start and stop the app only through the demo kit's CLI (`apps/runner/src/agents/demo-kit/gx-app.mjs`):

- `node gx-app.mjs start -- <command>` takes `/tmp/gx-app.lock`: a file created with `O_EXCL` that holds a PID. It waits while a live process holds it (10 minutes by default) and takes it over when that process is dead. It starts the command in its own process group and records the group.
- `node gx-app.mjs stop` kills only the process groups it started (SIGTERM, then SIGKILL after 5 s) and frees the lock.

Each agent stops only its own process group. Nothing in `apps/runner/src` kills by name or by port (no `pkill`, no `fuser -k`); a spec greps the source to keep it so. The runner's own side of the lock is `apps/runner/src/app-lock.ts`.

## The login relay (Claude subscription)

A Claude subscription run builds in slice and demo sandboxes like an API-key run. They reach Claude through the main sandbox, which holds the run's one login:

1. After sign-in, the main sandbox opens a WebSocket tunnel to the egress gateway: `GET /relay/v1/tunnel`, with its run token (`apps/runner/src/relay/tunnel.ts`). It reconnects with backoff (1, 2, 4 … 30 s) when it drops. Only the main sandbox of a Claude subscription run may open it; any other sandbox gets `403 relay_not_allowed`. A new tunnel replaces the old one.
2. Slice and demo sandboxes have `ANTHROPIC_BASE_URL=<gateway>/anthropic` and their own agent token as a placeholder `ANTHROPIC_AUTH_TOKEN`. They hold no login. The tunnel itself takes only the main sandbox's run token: an agent token gets `403 run_token_required`.
3. The gateway sends each `/anthropic/*` call down the run's tunnel as one framed request, without the auth headers, cookies or hop-by-hop headers (`apps/server/src/egress/relay.ts`).
4. The main sandbox reads the login from Claude Code's own credentials file, adds it, calls Anthropic and streams the answer back. That is why the main sandbox of a subscription run is never cold-paused: it keeps running while the run waits, even on OpenShift.

The login never leaves the main sandbox: it isn't in events, logs, checkpoints, the gateway or the database. The gateway logs only the run id, sandbox id, method, path and status of a relayed call, never its headers or body.

With no tunnel open, the gateway answers `503 relay_unavailable`. The agents treat it as an `ours` error and retry the call.

The watchdog sends one test call through the tunnel per minute, while the run is `running`, `waiting_for_you` or `opening_prs` and has a live slice or demo sandbox. A failure is counted in `runs.relay_failures`; an answer resets it. Two failures in a row mean the main sandbox is lost (`relay_down`): the slice sandboxes are paused (cold-paused on OpenShift), a new main sandbox is created, and the run goes `recovering → signing_in` with the notification "Sign in again to continue your run". The slices resume once the new tunnel is open. The usual 30-minute sign-in deadline applies.

## Reviewers

Each repo's reviewers have two layers: our instructions (set in the repo's settings) and the repo's own `.md` file, which the engine reads itself. When a run is created, the server copies the repo's reviewers as an engine reviewers file onto `run_repos.reviewers` (null when the repo has no `repo_reviewers` rows, so the engine uses its built-ins) and checks it. An invalid file refuses the run with `reviewers_invalid` before any credit is used. The runner config sends that stored snapshot to every sandbox (main, slice, demo). Retries and recovery reuse it; edits apply to the next run. A reviewer set to *advice* is listed in the PR and never fixed; one set to *block* has its blockers and majors fixed.

## Checkpoints

A checkpoint is one `git bundle` per repo (every branch the run made, no dependencies or build output) plus the runner's `state.json`, as one `tar.gz` streamed to storage (`apps/runner/src/checkpoint.ts`). It is saved after setup, after planning, after each merged task, every 5 minutes while tasks run, and before a pause.

- The main sandbox's checkpoint is `runs.checkpoint_ref`; each slice sandbox's own is `slices.checkpoint_ref`.
- A replacement restores it: it clones, applies the bundles, reinstalls dependencies and goes on. A subscription run signs in first and downloads the checkpoint while you sign in (20 minutes at most, `CHECKPOINT_RESTORE_TIMEOUT_MS`).
- Checkpoints are deleted when a run ends, except a cancelled run's, which are kept 7 days for resume (30 days for `out_of_hours`; `modules/maintenance/checkpoints.ts`).

## Publishing

There is one path for every run: the server job `publish_slice { runId, sliceSeq }`, whose core is `publishSlice` (`apps/server/src/modules/prs/slice-publish.ts`). It needs no sandbox: it reads the slice's code bundle from storage (`slice_repos.bundle_key`), applies it on its base, filters what may never reach a PR (dependencies, build output, `.env*`, files over 5 MB, the repo's test secret values) and pushes one squashed commit. A run's publish jobs run one at a time, in order, in the queue `publish:<runId>`, so a parent is always published before its children. The runner never pushes or opens PRs.

**Demo first.** When a slice passes, the server creates its demo sandbox (`modules/sandboxes/demo-jobs.ts`). The PR waits for the demo:

- Recorded: the PR opens **Ready** with the demo in its first body. One `pr_ready` notification per Ready PR, and no second body rewrite.
- Failed: one more demo sandbox. Failed twice (or nothing to show): the PR opens with "No demo: <reason>." in the body, and you get one `demo_skipped`: "No demo for <slice title>: <reason>".

**Branches and PRs.**

- A one-slice run is a plain run: branch `gx/<run id>`, on the run's start base SHA, with no slice wording in the branch, title, body or page. `get_run_status` shows `slices: null`.
- A sliced run: branch `gx/<run id>-s<seq>`, on the parent slice's branch, or on the base for a root slice. Its PR targets that branch. After each open, the **Stack** section of every other PR of the run is written again.
- A failed or unfinished slice with merged tasks gets one **draft** PR with those tasks and why it isn't done. A slice whose sandbox was lost for good (`MAX_RECOVERIES`) gets it too: its last checkpoint holds the merged tasks, and `publish_slice` takes the slice's branch out of it (`modules/prs/checkpoint-bundle.ts`). A skipped slice gets no PR; the run's last PR and the page list it.
- PRs are built on the base the run started from. A newer base is never merged in.

**Publish states** (`slice_repos.publish_state`, one per slice and repo): `pending`, `published`, `retrying`, `waiting_for_github`, `failed`. The run moves to `opening_prs` only when no slice is left to build, and ends when nothing is `pending` or `retrying` and no `publish_slice` waits.

**GitHub having trouble.** A 5xx, a 429 or a network error, on the push or on any PR call:

- The slice's repos go `retrying`. The first failure's time is kept in `slice_repos.publish_failing_since`, and the count in `publish_retries`.
- The job runs again after 1, 2, 4, 8, 16, 30, 30 … minutes (`publishRetryWaitMs`), for up to 6 hours (`PUBLISH_RETRY_MS`). The wait is queued on real time and its due time on `deps.clock` goes in the payload; the watchdog runs a retry once that due time passed (`runDuePublishRetries`).
- The page shows "GitHub is having trouble, retrying" on the slice, and on the run while it is `opening_prs`.
- After 6 hours the repos are `failed`, one `ops_alert` is written (`check: opening_prs_deadline`), and the run ends `failed` (or `partial` when another PR was published). Both are `ours`, so refunded. Child slices that waited for it are queued and stack on what is published below it.

Any other error is retried 5 times (`PUBLISH_SLICE_ATTEMPTS`); then that repo is `failed` with a redacted `publish_error`, and the run ends the same way as after 6 hours (`failed`, or `partial` with a published PR; refunded).

**GitHub access lost (401, or the user disconnected GitHub).** Neither ends a run that has started building (`modules/prs/github-hold.ts`):

- The slice's repos go `waiting_for_github`, the GitHub connection is marked revoked and `runs.github_blocked_at` is set. Other slices keep building.
- A demo that fails while the connection is revoked (its sandbox can't clone) isn't a failed attempt: it waits the same way, and reconnecting starts it again from attempt 1.
- A slice whose sandbox can't clone waits (`slices.github_held_at`) instead of being replaced, and no new slice sandbox starts. Reconnecting starts it again from its checkpoint.
- A main sandbox's clone fails only while the run sets up: nothing is built yet, so the run ends `failed` (`github_revoked`), refunded, and says to reconnect GitHub and start it again.
- When nothing is left to build and every remaining publish waits, the run moves `opening_prs → waiting_for_github` for 7 days (`runs.github_hold_until`). You get one `github_needed`, "Reconnect GitHub to get your pull requests", and reminders on days 1, 3 and 6. The sandboxes are shut down.
- The page shows **Reconnect GitHub**. Reconnecting queues `resume_publishing`: every waiting slice repo is `pending` again, its `publish_slice` is queued, and a waiting run moves back to `opening_prs`.
- After 7 days the run ends `partial` (`github_revoked`), refunded.

**Repo access lost (404/403).** A 404 for the repo, or a 403 for missing push access, while publishing or cloning holds the run the same way, but the connection stays connected (`modules/prs/repo-access-lost.ts`, `modules/prs/repo-access.ts`):

- The run's hold reason is `repo_access_lost` with the repo's full name (`runs.github_hold_reason`, `runs.github_hold_repo`) and `runs.github_blocked_at` is set. Publishing: the slice's repos go `waiting_for_github`. Cloning (the egress git proxy gets the 404/403): the sandbox's clone fails, the runner's `clone` error isn't treated as ours (no `ops_alert`, no recovery), and once the sandbox is gone its slice waits (`slices.github_held_at`) instead of being replaced. While the repo is lost no new slice sandbox starts. A main sandbox's clone fails only while the run sets up: nothing is built yet, so the run ends `failed` (`repo_access_lost`), refunded.
- When nothing else builds, the run moves to `waiting_for_github` for 7 days, with one `github_needed` ("We lost access to `<owner/repo>`. Restore access within 7 days to get your PRs.", linking to the run; its email and push aren't titled "Reconnect GitHub") and reminders on days 1, 3 and 6. Reconnecting GitHub doesn't close it.
- The page shows that sentence with **Try again** (`POST /api/v1/runs/:id/retry-github`): it checks the access with the user's token and answers `409 repo_access_lost` while it's still lost. The hourly `check_repo_access` does the same check. Once access is back, the run goes on as after a reconnect (`resumePublishingForRun`): waiting publishes are queued and held slices build again from their checkpoints.
- After 7 days the run ends `partial` (`repo_access_lost`, "Access to `<owner/repo>` wasn't restored within 7 days."), refunded. **Try again** still publishes until the purge; the banner then drops the 7-day promise.
- Known limitation: a run has one hold reason and one repo. A revoked connection wins (a lost repo doesn't replace `github_revoked`); a repo still lost after a reconnect holds the run again, with a new 7-day window.

**A branch someone else changed.** Before pushing, gx compares the remote branch's head with what it pushed last (`madeByGx`). It never force-pushes over a commit it didn't make. It publishes to the next free `<branch>-<n>`, from 2: `gx/<run id>-2`, or `gx/<run id>-s<seq>-2` for a slice. The new PR's body starts with "The branch `<old branch>` was changed by someone else, so this is a separate pull request." The old branch and its PR keep their commits (`slice_repos.replaced_branch`).

**A PR that was merged or closed.** Before it updates a slice's PR, gx reads its state on GitHub. A merged or closed PR gets no more work, whether its branch is still there or was deleted: the slice's new work goes to the next free `<branch>-<n>`, on top of what gx pushed for the old PR, with a new PR. Its body starts with "Pull request #<n> was already merged, so this is a separate pull request." (or "already closed"). A merged PR that already has all of the slice's work stays the slice's PR. A slice stacked on one whose PR was merged or closed targets the nearest slice below it with an open PR, else the base branch. After a squash merge the new PR also lists the changes that were merged, because GitHub compares commits.

## Cancel and resume

**Cancel** (dashboard or MCP `cancel_run`, `apps/server/src/modules/runs/cancel.ts`) sets `runs.cancel_requested_at`. It never sends a notification. The run always ends `cancelled` (`user_cancelled`):

| When | What happens | Charged? |
| --- | --- | --- |
| No task merged yet | `cancelled` at once. | No |
| A task merged | The run moves to `opening_prs`. The building sandboxes stop and bundle their merged work. Passed slices publish as usual; an unfinished slice's merged tasks become one draft PR; slices that hadn't started are skipped. Then `cancelled`. | Yes |
| Already `opening_prs` | The publishes go on; the run ends `cancelled` after them. | Yes, with merged work |
| `waiting_for_github` | `cancelled` at once; nothing more is published. PRs already open stay. | No |

**Resume** (`POST /api/v1/runs/:runId/resume`, MCP `resume_run`, the **Resume run** button; `modules/runs/resume.ts`). It is allowed when the run was cancelled by you, because the AI provider stayed unavailable (`ai_unavailable`) or because you ran out of hours (`out_of_hours`); less than 7 days ago (`RESUME_WINDOW_MS`), or 30 days for `out_of_hours` (`OUT_OF_HOURS_RESUME_WINDOW_MS`); and has saved work (a run or slice checkpoint, or a published slice). It is also refused like a start: `active_run_limit`, `no_hours`, `low_hours` unless `acceptLowHours`, `github_not_connected` or `github_revoked`, and, for a run that uses your API key, `claude_access_missing` or `codex_access_missing` when there is no valid key. The run stays cancelled and can be resumed once that is fixed. When the cancel gave the run's hours back, today's are used again on a resume, and the hour checks count them. Otherwise it answers `409 not_resumable` with exactly one of:

- "This run isn't cancelled." (not `cancelled`, or ended for another reason);
- "This run was cancelled more than 7 days ago." (30 days for `out_of_hours`);
- "This run has no saved work to resume."

A resume keeps the same run id. It moves `cancelled → starting`, clears the cancel and the end fields, and creates a new main sandbox, which restores the checkpoint (a subscription run signs in again). The slices the cancel stopped go back to `pending` and restore their own checkpoints. Passed and published slices aren't rebuilt. Open PRs are updated in place: a draft becomes Ready when its slice passes. A PR you merged or closed in the meantime is replaced by a new one with the new work (see above). A planning question or plan approval that was open at the cancel is asked again, with a full answer window; one you had already answered keeps its answer. Resume adds no charge; the slices it builds use hours as usual.

The run detail and `get_run_status` carry `resumableUntil` (the cancel time + 7 days, or + 30 days for `out_of_hours`, ISO), or `null` when the run can't be resumed. After that the purge deletes the checkpoints, and the button is gone.

## Notifications

There are 13 kinds (`NOTIFICATION_KINDS`, `packages/db/src/schema/enums.ts`). Two of them, `compute_80` and `daily_limit`, belong to the old daily limit: nothing sends them any more, and they stay so old rows still read.

| Kind | When | Needs you |
| --- | --- | --- |
| `input_needed` | A question or the plan approval waits for you. | Yes |
| `reminder` | A question is still open (after a third of its window, and 30 min before it ends), or a run still waits for GitHub (days 1, 3 and 6). | Yes |
| `sign_in_needed` | A sign-in link is ready, the 15-minute reminder, or "Sign in again to continue your run" after a lost main sandbox. | Yes |
| `github_needed` | A run waits for GitHub: "Reconnect GitHub to get your pull requests". | Yes |
| `compute_80` | Not sent any more (the old daily limit). | No |
| `pr_ready` | One per Ready PR. | No |
| `demo_skipped` | A slice's PR opened without a demo. | No |
| `run_partial` | The run ended partly done. | No |
| `run_failed` | The run failed. | No |
| `daily_limit` | Not sent any more (the old daily limit). | No |
| `low_balance` | A working run's user has less than 1 hour left, once per latest grant. | No |
| `no_balance` | The hours ran out: a working run saved its work and stopped, or a start was refused with `no_hours`. | No |
| `hours_added` | An operator added hours and a run stopped for hours can now be resumed. | No |

A user cancel sends none, and a cancelled run sends no `pr_ready`.

**Needs you** (and the bell's badge) shows only open items: unread notifications of the four needs-you kinds (`NEEDS_YOU_KINDS`). An item closes (`read_at` is set) when its action is done:

- answering a question closes its `input_needed` and `reminder` notifications;
- signing in closes the run's `sign_in_needed`;
- reconnecting GitHub closes your `github_needed`.
- opening it (clicking it in the bell or on the Notifications page) closes it too.

Mark all read closes every other kind and leaves needs-you items open.

## Payment

There are no payments. Each account has an hour balance: the hours granted to it (`hour_grants`: a 10-hour free trial once per GitHub account, `TRIAL_HOURS`, and hours an operator adds with `apps/server/scripts/grant-hours.ts`) minus the hours its runs used (`usage_days`). A run uses hours only while it is `running` and a slice builds; waiting for you, for a sandbox slot or for the AI provider uses none. Time lost to our own failures uses none either: when a sandbox is lost, hours count only up to its last report, and when the server was down, a run whose sandboxes couldn't report for more than `DEAD_SANDBOX_AFTER_SECONDS` counts up to their last report and again from the server's start (`skipDowntime`, `modules/runs/downtime.ts`). A start or a resume is refused with `no_hours` when nothing is left, and with `low_hours` under 1 hour unless the agent passes `acceptLowHours`. The `internal` plan has no balance checks.

A run's hours are given back when it delivered nothing (`isRefunded`, `apps/server/src/modules/usage/service.ts`):

- **Refunded:** any run whose `end_kind` is `ours`, even when it ends `partial`; every `failed` run; `cancelled` or `partial` with no merged task; `sign_in_timeout`; `approval_expired`; `github_revoked`; `repo_access_lost`; a cancel while `waiting_for_github`.
- **Charged:** `out_of_hours`, always; `done`; `partial` with merged work (`work` or `compute_limit`); `cancelled` with merged work.

A recovery or a resume adds no charge of its own; the hours a resumed run then builds for are counted as usual.

## What you can do, step by step

| Status | What you can do |
| --- | --- |
| Starting, Setting up, Planning | Wait, or **Cancel run** (free before any task merged). |
| Waiting for sign-in | Open the link and sign in. Claude: paste the code into **Sign-in code** (or `submit_sign_in_code`). Codex: enter the shown code on the sign-in page; the run goes on by itself. |
| Waiting for you | Answer the questions, or approve the plan (or send feedback). |
| Running | Answer questions, read each slice's PR as it opens, or cancel: merged work is published and the run ends Cancelled. |
| Recovering | Wait. A subscription run then asks you to sign in again. |
| Opening PRs | Wait. "GitHub is having trouble, retrying" needs nothing from you. |
| Waiting for GitHub | **Reconnect GitHub** in Settings; the PRs then open by themselves. Or cancel (refunded). |
| Cancelled (within 7 days, 30 when out of hours) | **Resume run** ("Pick up where it stopped. Free.", "Available until <date>"). |
| Done, Partly done, Failed | Read the PRs and the end message. |

On a phone or another one-column layout, the run page is a summary. Tapping a task opens a full-screen task view (`/runs/:runId/tasks/:seq`, `apps/client/src/pages/run/TaskScreen.tsx`): the graph with the task highlighted, then its Summary, Transcript and Diff tabs and its decisions. The back button, or the browser's back, returns to the run summary. Wide layouts keep the side panel.

## For coding agents

The MCP server offers exactly 9 tools: `whoami`, `start_run`, `get_run_status`, `list_runs`, `submit_sign_in_code`, `answer_questions`, `cancel_run`, `resume_run`, `get_run_metrics`. The old routes `POST /api/v1/runs/:runId/retry`, `/continue` and `/publish/retry` answer 404.

`start_run` takes optional `slicePrs` (boolean) and `prSize` (`bigger` / `smaller`). Pass them only when the user asks; otherwise the account settings apply.

`get_run_status` returns the run summary (`status`, `refunded`, `compute: { usedMs, limitMs, counting, warning }`, …) plus:

| Field | What it is |
| --- | --- |
| `statusLabel` | The dashboard label, e.g. "Opening PRs". `phase` is the longer label. |
| `end` | `{ status, reason, kind, cause, detail, refunded, notDone, dropped }`, or `null` while the run is active. |
| `slices` | Per slice: `seq`, `title`, `parentSeq`, `state`, `prs` (each with its own `publishState` and `publishError`), `publishState` (the least advanced of its repos) and `sandbox: { job, state, restarts }` (or `null`). `null` on a one-slice run. |
| `sandboxes` | Every sandbox of the run: `{ job, sliceSeq, state }`. |
| `slicePrs`, `prSize` | The split settings the run started with. |
| `baselineFailures` | `[{ repo, tests }]`: per repo, the tests that already failed before the run. |
| `publishing` | `{ blocked, holdUntil, retrying }`: waiting for GitHub, and GitHub having trouble. |
| `resumableUntil` | Until when `resume_run` works (ISO), or `null`. |
| `signIn`, `openQuestions`, `tasks`, `decisions`, `prs`, `message` | The sign-in link and code, the open questions, the tasks and decisions, the PR links, and what to do next. |

### Run metrics

`get_run_metrics { runId }` and `GET /api/v1/runs/:runId/metrics` (the dashboard session or an API key, `Authorization: Bearer gx_…`; owner only) return what a run cost and did, as raw data for an evaluation harness: time per status, slice, task and attempt; every agent call's tokens and cost, summed per task, slice, role and model; every merge with its conflicted files and outcome; slices and tasks with the files each changed; escalations, questions, decisions, retries and give-ups with who decided; the outcome; and `gaps`, what couldn't be measured. Shape: `RunMetrics` (`packages/contracts/src/metrics.ts`, `schemaVersion: 1`). Spec: [`prd/eval-metrics.md`](prd/eval-metrics.md).

### Transcript tab

The Transcript tab shows readable steps, parsed on the server at read time. It opens at the newest step, follows a live task, and shows `N new steps ↓` when you have scrolled up. Scrolling up loads earlier steps back to the first one (100 per page, with no 2,000-line limit). **Download raw log** (`GET /runs/:runId/tasks/:taskId/transcript/raw`) gives the raw lines.

### Activity line

While an agent works, the activity line under the task's title shows the step and the agent's latest action, such as `Coding · Running pnpm typecheck`. The runner works it out with the same parser as the transcript (`ActivityTracker` from `@graph-execution-cloud/shared`, in `apps/runner/src/engine/activity-relay.ts`) and sends it only when it changes, at most once per task every 2 seconds. It's sent without a step, so the run's Activity feed gets no line per action. Checks output never changes it, and it stops when the task finishes.
