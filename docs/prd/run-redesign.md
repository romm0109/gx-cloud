# PRD: Run redesign: one state machine, one job per sandbox, no user retries

Source: the grilling log `docs/grill/runs.md` (every decision there was made by the owner). Where this PRD and older PRDs disagree, this PRD wins.

## Problem

A run has grown, PRD by PRD, into something nobody can reason about, and runs fail for reasons nobody can see.

- **Too many moving parts.** 16 run statuses, 8 task states, 6 slice states, 11 end reasons, 6 refund reasons, 5 ways to bring a run back (recovery, live retry, retry after the end, Continue, Retry publishing), 2 publishing engines, an AI PRD check, a retry question, attempts, verdicts.
- **The user is asked to fix our failures.** When our system breaks, the run ends and the user gets a Retry button.
- **State has no single owner.** The status column, searches over the event log (`cancelWasRequested`, `reopenedSinceRecovery`, `resumeTarget`), and the runner's own `state.json` all hold parts of the truth. `transitionRun` silently ignores refused moves; `reopenRun` and `resumePublishingForRun` bypass it.
- **Runs fail or hang silently.** Verified in the code:
  - one refused event batch freezes the runner forever (`apps/runner/src/api.ts:225-258`), so the error that explains the failure never arrives;
  - merge conflicts are "resolved" by `FakeConflictResolver` (`git checkout --ours`), silently dropping the other side (`apps/runner/src/agents/index.ts:72`);
  - after a retry the compute stop never fires again (`apps/server/src/modules/deadlines/compute.ts:41`);
  - a `publish_prs` job that exhausts its attempts leaves the run in `wrapping_up` forever;
  - one bad arbiter reply kills the whole run; the slice scheduler swallows its own errors; an expired approval waits forever;
  - checkpoints tar the whole work folder (dependencies included) into memory and fail silently above 2 GB.
- **Slices break each other.** Every slice's engine, the tester and the demo agent share one sandbox and the same fixed ports; stopping "their" server kills the others (exit 143, 5 demos skipped in the last report).
- **Wrong checks.** When a repo's tests already fail on the base, the run silently falls back to "light" checks; typecheck runs before build and reports fake errors (TS6305).

## Goals

1. **Our failures are ours.** The system retries its own failures quietly; if it still can't recover, the run ends Failed (or Partly done when some slices already passed) and is refunded either way, and an `ops_alert` log line names the step, the check and the real cause. No Retry button, no Continue.
2. **One owner of state.** The server's database holds the state of the run, its slices, its tasks and each of its sandboxes. Sandboxes report facts and decide nothing. Every status move goes through one function and one transition table; a refused move is an error.
3. **Nothing hangs silently.** Every step has a deadline and a server watchdog checks every run and every sandbox every minute.
4. **One job per sandbox.** A main sandbox for sign-in, setup and planning (and, in Claude subscription mode, as the login relay); one sandbox per slice; one sandbox per demo. No shared ports. Exception: a Codex subscription run builds every slice in its main sandbox, one slice at a time, with one app user (tester or demo) at a time (R4).
5. **A smaller product.** 13 run statuses; 2 autonomy levels; no AI PRD check, no Rejected status, no PRD notes, no retry hold, no run attempts (`run_attempts`, `runs.attempt`; task restarts inside a run stay, R9), no Continue, no Retry publishing, no tour, no preview/mock fallback on real runs.
6. **Honest checks.** Baseline failing tests are recorded and only new failures count; checks always run install, build, lint, test in that order.
7. **One publishing path.** Every run is a set of slices; an unsliced run is one slice and shows no slice wording.

## Diagram

The run's main flow (server-owned). The full table, including every cancel and failure move, is in R2.

```mermaid
stateDiagram-v2
  [*] --> starting
  starting --> signing_in: subscription
  starting --> setting_up: API key
  signing_in --> setting_up
  setting_up --> planning
  planning --> waiting_for_you: question or approval
  waiting_for_you --> planning
  planning --> running
  running --> waiting_for_you: question
  waiting_for_you --> running
  running --> opening_prs
  opening_prs --> waiting_for_github: access lost
  waiting_for_github --> opening_prs: reconnected
  starting --> recovering
  signing_in --> recovering
  setting_up --> recovering
  planning --> recovering
  running --> recovering
  recovering --> signing_in: main sandbox lost
  recovering --> setting_up
  recovering --> planning
  recovering --> running
  opening_prs --> done
  opening_prs --> partial
  running --> cancelled: cancel, no work
  opening_prs --> cancelled: cancel with work
  cancelled --> starting: resume within 7 days
  starting --> failed
  setting_up --> failed
  planning --> failed
  running --> failed
  recovering --> failed
  opening_prs --> failed
  waiting_for_github --> partial: 7 days
  done --> [*]
  partial --> [*]
  failed --> [*]
```

Who does what in a run (Claude subscription mode, two slices):

```mermaid
sequenceDiagram
  participant U as User
  participant S as Server
  participant M as Main sandbox
  participant G as Gateway
  participant S1 as Slice 1 sandbox
  participant D1 as Demo 1 sandbox
  participant S2 as Slice 2 sandbox
  U->>S: start (PRD headings checked)
  S->>M: create main sandbox
  M->>U: sign-in link (via server)
  U->>M: code (via server)
  M->>S: setup result, plan
  M->>G: open relay tunnel
  S->>S1: create, slice 1, saved commands
  S1->>G: LLM calls
  G->>M: through the tunnel
  M->>G: answer (login added)
  S1->>S: facts, checkpoints, slice passed, code bundle
  S->>D1: create demo sandbox for slice 1
  S->>S2: create, slice 2 on slice 1 code
  D1->>S: demo media
  S->>S: open slice 1 PR from storage
  S2->>S: slice passed, code bundle
  S->>S: demo 2, PR 2, run done
  S->>M: shutdown
```

## Decisions

| Decision | Why |
| --- | --- |
| Three error kinds: OURS, USER, WORK | Each kind has one handler: OURS is retried by the system, USER gets a clear "fix this", WORK gets attempts then "not done". |
| No Retry, no Continue, no Retry publishing | The user must never retry a run our system failed. Only a cancelled run can be resumed (same run, free, 7 days). New work = new run. |
| Server owns all state; sandboxes report facts | One source of truth; a replacement sandbox is told what it is and which checkpoint to resume. |
| Refused transition = error + `ops_alert` | Silent refusals hid bugs. |
| Event log is history only | No decision may read `run_events`. Facts become columns. |
| Events never block | One bad event must not freeze a run; it is skipped and alerted. |
| Step deadlines + 1-minute watchdog | Every hang becomes an OURS error with a named cause. |
| Main sandbox + one sandbox per slice + one per demo | Ends shared ports and killed processes; each sandbox has one job and can be restarted alone. |
| Claude subscription login stays in the main sandbox; others relay through it | The login is never stored by our server or database. |
| Codex subscription runs keep everything in the main sandbox | The Codex ChatGPT login can't be relayed reliably; slices run one after another there, and only one app user (tester, demo) at a time. |
| API-key runs: main sandbox exits after planning | The gateway already adds the key; no relay needed. |
| Checkpoints = git bundles + small state file | Small, fast, never over 2 GB; dependencies are reinstalled on restore. |
| Budget counts only while a graph builds | Setup, planning and demos are bounded by step deadlines, not by the user's budget. |
| Keep the heading check, drop the AI PRD check and its toggle | The heading check is instant and free; the AI check ran after sign-in and needed the Rejected status. |
| 2 autonomy levels: `ask` and `decide` | "Balanced" had rules nobody could explain. |
| Expired question: the arbiter picks the recommended option | No run is cancelled and no task dropped by an unanswered question. Exception: an expired approval cancels with a refund. |
| No test priorities | Every test in the test plan must pass. |
| Never merge the newer base | PRs are built on the base the run started from; GitHub shows conflicts. Removes the base merge. |
| Real AI conflict resolver, only for sibling slices | The planner keeps overlapping slices parent/child; the resolver handles what slips through. The fake resolver and the 120-order merge simulation are removed. |
| Demo first, then the PR | One "ready" moment per slice; no second PR-body rewrite. |
| One publishing path | An unsliced run is one slice. |
| Alerts are logs only (`ops_alert`) | Loki/Grafana will read them later; no email. |
| Wipe existing run data in the migration | No real users yet. |

## Non-goals

- Changes to the graph-execution engine itself (the "fix with nothing to change counts as failure" bug and giving each slice's reviewer/fixer only its slice's part of the PRD). Those are done in the engine's own repo and published as a new engine version; this run only passes each slice's engine its slice's part of the PRD (see Requirements › Slices).
- Making this repo's own `pnpm test` pass inside a sandbox (cause 4 of the failure report) beyond what the baseline-tests rule covers.
- Sign-in once and reuse across runs.
- Loki/Grafana dashboards; email or Slack alerts.
- Migrating existing runs: they are deleted.
- A new design for the run page beyond the removals and states listed here.
- Rewriting the sample-run tour (it is removed).

## User stories

- As a user, I want gx Cloud to retry its own failures without asking me, so that I never see a Retry button and I'm refunded when it can't recover.
- As a user, I want a start with a PRD that's missing a required section refused at once with the section named, so that I can fix it before anything runs.
- As a user, I want to sign in once per run, so that a run using several sandboxes doesn't ask me again and again.
- As a user whose repo's tests already fail on main, I want the run to ignore only those tests and list them in the PR, so that the checks still protect the rest.
- As a user, I want one clear run status from a short list (Starting, Signing in, Setting up, Planning, Waiting for you, Running, Recovering, Opening PRs, Waiting for GitHub, Done, Partly done, Cancelled, Failed), so that I always know where my run is.
- As a user who doesn't answer a question within 3 hours, I want the run to go on with the recommended answer and the PR to say so, so that my run doesn't stall.
- As a user of a sliced run, I want each slice's PR to open with its demo as soon as the slice passes, so that I can start reviewing early.
- As a user who cancelled by mistake, I want to resume the same run within 7 days for free, so that finished work isn't lost.
- As a user whose GitHub access expired, I want my PRs to open by themselves once I reconnect, so that I don't have to do anything else.
- As the owner, I want every failure of ours logged as one `ops_alert` line with run, sandbox, step, check and cause, so that I can find its cause.
- As a coding agent, I want exactly `start_run`, `get_run_status`, `list_runs`, `answer_questions`, `submit_sign_in_code`, `cancel_run`, `resume_run` and `whoami`, so that there's no retry, continue or retry-publishing path to choose from.

## Requirements

### R1. Run statuses, end reasons, refunds (`packages/contracts/src/runs.ts`, `packages/db/src/schema/enums.ts`)

- `RUN_STATUSES` becomes exactly: `starting`, `signing_in`, `setting_up`, `planning`, `waiting_for_you`, `running`, `recovering`, `opening_prs`, `waiting_for_github`, `done`, `partial`, `cancelled`, `failed`. The db enum is generated from the contracts list (one list, no hand copy).
  - Removed: `checking_prd`, `rejected`, `awaiting_approval` (now `waiting_for_you`), `wrapping_up` (now `opening_prs`), `recording_demo`, `awaiting_github` (now `waiting_for_github`).
  - Active (takes a run slot): `starting` … `opening_prs`. `waiting_for_github` takes no slot. Ended: `done`, `partial`, `cancelled`, `failed`.
- `waiting_for_you` is set only when nothing in the run can progress without the user: an open approval, or open questions that block every remaining task. While other work can go on, the run stays `running` and the page shows the open questions.
- `END_REASONS` becomes: `compute_limit`, `user_cancelled`, `sign_in_timeout`, `approval_expired`, `github_revoked`, `setup_failed` (USER: the repo doesn't install/build), `internal_error` (OURS), `account_deleted`. Removed: `question_expired`, `sign_in_link_missing` (now retried, then `internal_error`), `recovery_failed` (now `internal_error` with the cause).
- Every ended run stores `end_kind` (`ours` | `user` | `work` | `none`) and `end_cause` (plain text, secrets redacted).
- Charging (`REFUND_REASONS` replaced by one rule in `modules/usage`): a run is charged only when it delivered work. Refunded: `failed`; `cancelled` with no merged task; `sign_in_timeout`; `approval_expired`; `github_revoked`; any run whose `end_kind` is `ours`, even when it ends `partial` (a slice lost to our failure while other slices passed ends `partial`, refunded). Charged: `done`, `partial` (`end_kind` `work`, or `compute_limit`), `cancelled` with merged work.
- Task states stay; slice states stay (`pending`, `running`, `testing`, `passed`, `failed`, `skipped`). `retry_verdict`, `failure_cause` on tasks stay as display only.

### R2. One state machine (`apps/server/src/modules/runs/state.ts`, new)

- One function `moveRun(tx, runId, to, patch)` is the only writer of `runs.status`. It checks `RUN_TRANSITIONS`, which is exactly this table (the diagram shows the main flow only):

  | From | To |
  | --- | --- |
  | `starting` | `signing_in`, `setting_up`, `recovering`, `cancelled`, `failed` |
  | `signing_in` | `setting_up`, `planning`, `running`, `recovering`, `opening_prs`, `cancelled`, `failed` |
  | `setting_up` | `planning`, `recovering`, `cancelled`, `failed` |
  | `planning` | `waiting_for_you`, `running`, `recovering`, `cancelled`, `failed` |
  | `waiting_for_you` | `planning`, `running`, `recovering`, `opening_prs`, `cancelled`, `failed` |
  | `running` | `waiting_for_you`, `opening_prs`, `recovering`, `cancelled`, `failed` |
  | `recovering` | `signing_in`, `setting_up`, `planning`, `running`, `opening_prs`, `cancelled`, `failed` |
  | `opening_prs` | `waiting_for_github`, `done`, `partial`, `cancelled`, `failed` |
  | `waiting_for_github` | `opening_prs`, `partial`, `cancelled`, `failed` |
  | `cancelled` | `starting` (resume, R9) |
  | `done`, `partial`, `failed` | none |

  Which move each end takes:
  - **Cancel by the user** from any active status: no merged task → `cancelled` (`user_cancelled`, refunded) at once; merged work → `opening_prs` (publish passed slices, a draft for the rest), then `cancelled` (`user_cancelled`, charged). From `recovering` the same rule applies, using the merged tasks the server has. From `waiting_for_github` → `cancelled` (`user_cancelled`, refunded, nothing published).
  - **Sign-in timeout** (`signing_in`, also the re-sign-in after a lost main sandbox): merged work → `opening_prs` then `cancelled`; else `cancelled`. End reason `sign_in_timeout`, refunded.
  - **Approval expiry** (`waiting_for_you`): `cancelled`, `approval_expired`, refunded.
  - **OURS error past its retries, or USER error** from any active status: `failed` (`internal_error` or `setup_failed`), refunded. When some slices already passed, an OURS loss goes `opening_prs` → `partial` (refunded) instead.
  - **Compute limit** (`running`, `waiting_for_you`): `opening_prs` → `partial` (`compute_limit`, charged).
  - **GitHub hold over 7 days**: `waiting_for_github` → `partial` (`github_revoked`, refunded).
  - **OURS error during the GitHub wait** (for example a publish job that crashes for another reason): `waiting_for_github` → `failed` (`internal_error`, refunded).
- **Slices publish while others build.** The run status describes the whole run, not one slice: while at least one slice is still pending, building or testing, the run stays `running` (or `waiting_for_you`), even while a passed slice's demo records or its PR is being opened, retried after GitHub errors, or held because GitHub access was lost. Those per-slice states are shown on the slice (`publish_state`: `pending`, `published`, `retrying`, `waiting_for_github`, `failed`), not as the run status. The run moves to `opening_prs` only when no slice is left to build, and to `waiting_for_github` only from `opening_prs`, when every remaining publish is held by a GitHub 401. So no move from `running` to `opening_prs` or `waiting_for_github` and back is ever needed.
- A refused move throws `InvalidTransition` and writes an `ops_alert` (R10). `endRun` calls it. `reopenRun`, `resumePublishingForRun`'s direct status writes and every other `update(runs).set({status})` are deleted.
- Facts that were searched in `run_events` become columns on `runs`: `cancel_requested_at`, `resume_status` (where a recovery resumes), `step_started_at` (for deadlines, R5), `compute_used_ms`, `compute_counting_since`. `cancelWasRequested`, `reopenedSinceRecovery`, `resumeTarget` and every other read of `run_events` that decides behaviour are deleted. `run_events` is written for history and the live feed only.
- The server owns sandbox state too (R4): each sandbox row says its job and state; the runner's `state.json` is only part of its checkpoint.
- Lock order everywhere: run → sandbox → questions. No provider (sandbox platform, GitHub) call inside a transaction that holds a run lock.

### R3. Error kinds (`packages/contracts/src/runner.ts`, `apps/runner/src/errors.ts`)

- The runner's `error` event becomes `{ kind: 'ours' | 'user' | 'work', step, cause, detail? }`. Every throw in the runner is classified at the point it is caught; an unclassified error is `ours`. No error is labelled `setup_failed` unless it is the R7 "repo doesn't install/build" case.
- Server routing:
  - **ours** → retry the step inside the sandbox once when the step allows it; else replace the sandbox from its last checkpoint (max 2 replacements per sandbox job per run); then end `failed` (`internal_error`), refunded, `ops_alert`.
  - **user** → end with the message the error carries (e.g. the command and its output), refunded.
  - **work** → never ends the run by itself; it marks tasks/slices (R8).
- Agent replies that are invalid, time out or crash are `ours`.

### R4. Sandboxes: one job each (`packages/db/src/schema/runs.ts` `sandboxes`, `apps/server/src/modules/sandboxes/`)

- `sandboxes` gains `job` (`main` | `slice` | `demo`), `slice_id` (nullable), `step_deadline_at`, `restarts` (smallint). `generation` stays per (run, job, slice). A run can have many live sandboxes.
- **Main sandbox** (one per run): sign-in, setup, planning. Then:
  - Claude subscription: stays up as the login relay (R6) until the run ends.
  - API key (Claude or Codex): exits after planning.
  - Codex subscription: stays up and builds every slice itself, one slice at a time, and runs tester and demo agents there under an app lock (only one process that starts the app at a time; each agent kills only processes it started).
- **Slice sandbox**: created by the server when the slice's parent slice passed (or at once for root slices). The server's config tells it: the slice, its tasks, its part of the PRD (R8), the saved setup commands, the base: either the run's base SHA or the parent slice's code bundle from storage. It clones, applies, runs install, builds the slice (one engine run per repo of the slice), runs the slice's tests, uploads the slice's code bundle, reports `slice_finished`, and exits.
- Codex subscription runs are the one exception to one job per sandbox (see above); everything else in this PRD applies to them unchanged.
- **Demo sandbox**: created when a slice passed. Gets the slice's code bundle and the saved commands, runs install and the demo agent, uploads the media, reports `demo_finished`, exits.
- Multi-repo: a slice sandbox holds every repo the slice touches; joint tests run there.
- Sandboxes are destroyed when their job ends; on run end every remaining sandbox is destroyed.
- The local `docker` and process providers support several sandboxes per run.

### R5. Deadlines and the watchdog (`apps/server/src/modules/deadlines/`)

- Step deadlines, measured from `step_started_at` (or the sandbox's `created_at`):

  | Step / job | Limit | On trip |
  | --- | --- | --- |
  | any sandbox: hello after create | 5 min | ours |
  | any sandbox: silent (no event or heartbeat) | 2 min | ours |
  | signing_in | 30 min, reminder at 15 min | end `cancelled`, `sign_in_timeout`, refunded |
  | setting_up | 60 min | ours (or user if a command failed, R7) |
  | planning | 45 min, not counting time with an open question | ours |
  | an open question | 3 h, reminders as today | arbiter picks the recommended option (approval: end `cancelled`, `approval_expired`, refunded) |
  | running (slice sandbox) | the run's compute budget (R9) | wrap up merged work, `partial`, `compute_limit` |
  | running: no progress (no task, check, merge or slice event) | 20 min | ours |
  | demo sandbox | 40 min | demo retried once, then "no demo" |
  | recovering | 20 min | ours |
  | opening_prs | 6 h | end `failed`, refunded |
  | waiting_for_github | 7 days, reminders on day 1, 3, 6 | end `partial`, `github_revoked` |
  | relay (main sandbox, Claude subscription) | a test call through the tunnel every minute; 2 failures | treat as main sandbox lost |

- Every agent call has its own timeout (keep today's: setup agent 30 min, planner 30 min, arbiter 15 min, demo 40 min; conflict resolver 15 min).
- One job `watchdog` runs every minute (replacing `check_dead_sandboxes` and the per-deadline checkers' scattered state). For each non-ended run: each live sandbox is checked against the rows above; the run's step is checked; and the run must have at least one live sandbox or one pending job, otherwise ours (`check: no_worker`). Exempt: `waiting_for_github`, which needs no sandbox or job (it waits for the user to reconnect; its own 7-day deadline ends it), and `waiting_for_you` while its sandboxes are paused. For each ended run, any live sandbox is destroyed.
- A trip on a slice or demo sandbox: kill it, create a replacement from that slice's latest checkpoint, `restarts + 1`; after 2 restarts the slice fails as ours (children skipped; run ends `partial` refunded if any slice passed, else `failed`).
- A trip on the main sandbox in Claude subscription mode after planning: pause slice sandboxes, create a new main sandbox, status `recovering` → `signing_in`, notification `sign_in_needed` ("Sign in again to continue your run"); 30 min, else end `cancelled` with merged work published (refund per R1).
- Every trip writes one `ops_alert`.

### R6. Login relay (Claude subscription) (`apps/server/src/egress/`, `apps/runner/src/relay/`, new)

- After sign-in, the main sandbox opens an outgoing WebSocket to the gateway, `GET /relay/v1/tunnel` with its run token. The gateway keeps one tunnel per run.
- Slice and demo sandboxes in Claude subscription mode get `ANTHROPIC_BASE_URL=<gateway>/anthropic` and a placeholder `ANTHROPIC_AUTH_TOKEN` (their run token). The gateway, for a subscription run, forwards each such request down the run's tunnel instead of to Anthropic.
- The main sandbox reads the Claude login from its own Claude Code credentials file, adds it, calls `api.anthropic.com`, streams the answer back. It refreshes the login itself. The login never leaves the main sandbox: not in events, logs, checkpoints, the gateway or the database.
- No tunnel for the run → the gateway answers `503 relay_unavailable`; the agent call fails as ours and is retried.
- The gateway logs only run id, sandbox id, method, path, status, as today.

### R7. Setup (`apps/runner/src/phases/setup.ts`)

- Order of commands is always install, build, lint, test, in the main sandbox and in every engine validation config (`buildEngineConfig`).
- Install or build fails on the untouched repo: the setup agent is asked once more for corrected commands; if they fail too, error `user` with the failing command and its last 50 lines of output, plus "Add `.gx/setup.json` with working commands". Refunded.
- Tests: run each test command on the untouched repo and record, per repo, the failing test identifiers (or the whole command when the runner can't split it) as the **baseline**. The baseline goes to the server (`setup_result.baselineFailures`) and into every slice's engine config: a validation run passes when it fails nothing outside the baseline. No `lighter_checks`, no light-checks fallback.
- Tests that need a secret the repo doesn't have are skipped without a question: they count as baseline failures, and the PR lists them with the secret that would enable them. The `setup` question kind is removed.
- The setup is saved per repo on the server (as today) and passed to every slice and demo sandbox; they run install only.
- `.gx/setup.json` is still added to the PR when the setup agent wrote the commands.

### R8. Planning and slices (`apps/runner/src/phases/plan.ts`, `apps/server/src/modules/runs/`)

- Planner: tasks, test cases and slices. Up to 3 rounds of clarifying questions. Test cases have no priority: drop `must`/`should` from `packages/contracts/src/test-plan.ts`, the planner prompt and the `/gx-prd` skill (`apps/server/src/modules/prd/skill/SKILL.md`); every case must pass.
- Planner rule: two slices that change the same files must be parent and child, never siblings. `sliceProblems` rejects a plan that breaks it (the planner is asked again, once; then ours).
- Each slice carries its part of the PRD (`slices.prd_excerpt`): the goals, requirements and tests that belong to it. A slice sandbox passes only that excerpt (plus the PRD's Problem and Non-goals) to its engine as the spec, so its reviewer and fixer judge only that slice.
- A plan with one slice is shown and published as a plain run: no "Slice 1 (1/1)", branch `gx/<run>` not `gx/<run>-s1`, no slice wording in the PR or page.
- Task approval: setting stays, off by default. Feedback re-plans. Expiry ends the run `cancelled` (`approval_expired`), refunded. The hang in `plan.ts:163` is fixed: the server ends the run; the sandbox doesn't wait.
- Autonomy: `AUTONOMY_LEVELS = ['ask', 'decide']`. `ask`: every decision goes to the user. `decide`: the arbiter decides and logs a decision. `decisionAllowed` and `balanced` are removed; existing settings rows map `balanced` → `ask`, `full` → `decide`.
- Remove `settings.slicePrs` and `settings.prdCheck` and their UI.

### R9. Running (`apps/runner/src/phases/run.ts`, `slices.ts`, `escalations.ts`)

- A task that ends not done after the engine's rounds is restarted from scratch with its earlier failure reasons in its prompt, while budget remains, up to 3 attempts in total. Then it is `not_done` and the PR says why.
- A failing end-to-end test gets up to 3 fix rounds (as today); then the slice fails. Joint (multi-repo) tests get the same 3 fix rounds.
- A failed slice skips its child slices. The run ends `partial`: passed slices have normal PRs; the failed slice's merged tasks go into one draft PR; skipped slices are listed.
- Escalations: each is handled on its own task so other tasks keep running. The arbiter's call is wrapped: invalid reply or error → retried once; after 2 failures, a question is built without AI from the engine's reason and evidence with options `continue_as_planned` (recommended), `drop_task`, and free text, and goes to the user even under `decide`; if it expires, the task is dropped (`not_done`). `decision_made` is emitted only after `resolve` succeeds.
- Retry hold removed: `retry-hold.ts`, the `retry` question kind, `retry`/`finish_without_retry` commands, `idle` → retry hold.
- Compute: budget counts wall time while at least one slice sandbox is in its build/test step (`compute_counting_since` set when the first starts, cleared when none is). 80% → notification `compute_80`. At the limit → `hard_stop` to every slice sandbox: wrap up merged work, run ends `partial` (`compute_limit`). `soft_stop` is removed. The "stop sent" check is per run and per budget, not "ever sent" (fixes `compute.ts:41`).
- Sandbox death mid-run: the watchdog replaces it (R5); the page shows `recovering` for that slice ("Recovering slice 2"); the run status is `recovering` only when the main sandbox is being replaced or no slice can progress.
- Cancel: `cancel_requested_at` is set; with merged work, slice sandboxes stop, passed slices publish normally, the rest goes to a draft PR, then `cancelled`; without merged work, `cancelled` at once and refunded. No notification on a user cancel.
- Resume a cancelled run (new): allowed when `status = cancelled`, `end_reason = user_cancelled`, ended less than 7 days ago, and checkpoints exist. Same run row: `moveRun(cancelled → starting)`, `cancel_requested_at` cleared, a new main sandbox (sign-in again in subscription mode), then slices resume from their checkpoints with the remaining budget; existing PRs are updated (drafts become ready when their slice passes). Free. No note. After 7 days the checkpoints are deleted and the action is gone.
- Remove `FakeConflictResolver` from production. A real `ConflictResolver` agent (strong model, 15 min) is used only when sibling slices still conflict when a child is built on both: it merges, then the slice's checks run again; if it fails, the slice fails as ours. `merge-order.ts` and the restack of siblings (`restackOverlapping`, `slice_restacked`, `restacked_onto`) are removed.
- Never merge the newer base: remove `updateBase`, `baseConflictUnresolved` and the "merge latest base" step. PRs are built on the run's start base SHA.
- Sandbox agents run with claude.ai connectors off (Claude Code started with no MCP servers configured: `--strict-mcp-config` with an empty config, or the equivalent setting).
- `bringIn` failing to fast-forward is an ours error, never a warning. The slice scheduler's errors are ours errors, never swallowed. A command handler that throws is acknowledged with an error and reported, never re-polled forever.

### R10. Events, heartbeats, alerts (`apps/runner/src/api.ts`, `apps/server/src/runner-api/routes.ts`)

- Runner: every event is validated against its schema before it is queued; strings over their limit are shortened with `…` (e.g. `progress.message` to 300 chars), an engine graph over 512 KB is dropped with an ours error. A batch the server refuses with 400 is dropped (not resent) and an `error` event (ours) is queued.
- Server: applies each event of a batch in its own savepoint; an event that fails to parse or apply is skipped and recorded as an `ops_alert`; the rest of the batch is applied. Batches are idempotent by `seq` as today.
- Heartbeats use their own route, `POST /runner/v1/heartbeat`, never queued behind event batches.
- `ops_alert`: one structured JSON log line at level `error` with `{ event: 'ops_alert', runId, sandboxId, job, step, check, kind, cause }`, secrets redacted. `check` is one of `hello_timeout`, `silent`, `exited`, `step_deadline`, `no_progress`, `opening_prs_deadline`, `relay_down`, `no_worker`, `invalid_transition`, `bad_event`, `checkpoint_failed`, `agent_invalid`, `error_event`, `run_failed`. Written for: every ours error, every watchdog trip, every refused transition, every skipped event, every failed checkpoint, every `failed` run. No email.

### R11. Checkpoints (`apps/runner/src/checkpoint.ts`)

- A checkpoint is one `git bundle` per repo of the sandbox (every branch the run made, not dependencies or build output) plus `state.json` (task and slice states, answers, test results, engine run ids). Streamed to storage with a presigned URL (never read fully into memory). Taken after setup, after planning, after each merged task, on slice state changes, and every 5 minutes.
- Restore: clone through the gateway, apply the bundles, run install from the saved setup, restore `state.json`, continue. Tasks the server lists as merged stay merged; in-progress tasks restart.
- A failed checkpoint is an ours error (`ops_alert`) and retried at the next trigger; three in a row → ours, replace the sandbox.
- Checkpoints are deleted when a run ends, except a `cancelled` run's, kept 7 days for resume.

### R12. Publishing (`apps/server/src/modules/prs/`)

- One path: `publishSlice` for every run. `publishRepo` (the unsliced path) and the copied stacking code in `slice-publish.ts` are merged into it. An unsliced run publishes as one slice with no slice wording.
- Per slice: slice passes → demo sandbox → `demo_finished` (or "no demo") → push `gx/<run>[-s<seq>]` built on its parent's branch (or the start base) → open the PR as ready, with the demo in its body → rewrite the Stack section of the run's other PRs. The demo is in the first body; there is no second rewrite and no `recording_demo`.
- The code comes from storage (the slice's bundle); no sandbox is needed to publish.
- GitHub 5xx, rate limit, network: the `publish_slice` job retries with growing waits (1, 2, 4 … min, capped at 30 min) for up to 6 h; the slice's `publish_state` is `retrying` and the page says "GitHub is having trouble, retrying" (on the slice, and on the run when the run is `opening_prs`). After 6 h: end `failed`, refunded, `ops_alert`.
- GitHub 401 / revoked: the slice's `publish_state` becomes `waiting_for_github` while other slices keep building (the run stays `running`); once nothing is left to build, the run moves `opening_prs` → `waiting_for_github` (no sandbox needed), notification "Reconnect GitHub to get your pull requests" with reminders (R5). Reconnecting queues publishing for every waiting run. After 7 days: end `partial`, `github_revoked`. No "Retry publishing" button, route or MCP tool.
- Someone else pushed to the run's branch: never overwrite. Publish to `gx/<run>-<n>` (next free number) and open a new PR whose body says "The branch `<old>` was changed by someone else, so this is a separate pull request."
- Cancelled or partial: passed slices get normal PRs; the unfinished slice's merged tasks go into one draft PR.

### R13. Demo (`apps/runner/src/phases/demo.ts`, demo sandbox)

- One demo per passed slice, in its own demo sandbox (R4), before the slice's PR opens.
- A failed demo is retried once in a new demo sandbox; then the PR says "No demo: <reason>" and notification `demo_skipped` ("No demo for <title>: <reason>") is sent. The run can still be `done`.
- Secret checks on media stay.

### R14. Notifications (`packages/contracts/src/notifications.ts`, `apps/server/src/modules/notifications/`)

- Kinds: `input_needed`, `reminder`, `sign_in_needed`, `compute_80`, `pr_ready` (per slice PR), `demo_skipped`, `run_partial`, `run_failed`, `github_needed`, `daily_limit`. Removed: `prd_rejected`, `demo_ready`, `question_expired`.
- No notification when the user cancelled.
- "Needs you" lists only open items. Answering a question marks its notification read and removes it from the list; the badge counts only open actions.

### R15. Removals

Delete the code, routes, contracts, tables/columns, UI and tests for:
- the AI PRD check: `phases/prd-check.ts`, `agents/real-prd-checker.ts`, `runner-api/handlers/prd-checked.ts`, `prd-rejected.ts`, `runs.rejection`, `runs.prd_warnings`, PRD notes UI, `prdCheck` setting and toggle (the heading precheck in `modules/prd/precheck.ts` stays, always on);
- retry: `modules/runs/retry.ts`, `attempts.ts`, `run_attempts` table, `runs.attempt`, the retry bonus, `RetryDialog`, `RetryHoldCard`, `RetryTasksButton`, `AttemptsList`, `phases/retry.ts`, `retry-hold.ts`, MCP `retry_run`, REST `POST /runs/:id/retry`;
- Continue: `modules/runs/continue.ts`, `phases/continue.ts`, `continued_from_run_id`, MCP `continue_run`, the Continue button, `test-fix.ts`;
- Retry publishing: `retryPublishing`, `POST /runs/:id/publish/retry`, MCP `retry_publishing`, the Retry publishing button (reconnect stays);
- `soft_stop`, `balanced` autonomy, `slicePrs`, test priorities (pausing a sandbox while the run waits for the user stays);
- `FakeConflictResolver` outside tests, `merge-order.ts`, sibling restack, `updateBase`;
- `?preview=` switcher (`runPreview.ts`) and the mock-data fallback on `/runs/:id` (`RunPage.tsx:151`), the sample-run tour (`pages/tour/`) and its onboarding entry.

### R16. Dashboard (`apps/client/src`)

- Status labels for the 13 statuses (`data/status.ts`). The phase strip: Starting, Sign-in, Setting up, Planning, Running, Opening PRs, Done.
- End messages (run page, `get_run_status.end.detail`, notifications):
  - `internal_error`: "Failed: this was our fault. You weren't charged." plus the cause.
  - `setup_failed`: "Your repo doesn't install or build here: `<command>` failed. Add `.gx/setup.json` with working commands." plus the last 50 lines.
  - `compute_limit`: "The run reached its compute limit. Finished work is in the pull requests."
  - `approval_expired`: "The plan wasn't approved in time. You weren't charged."
  - `sign_in_timeout`: "Nobody signed in within 30 minutes. You weren't charged."
  - `user_cancelled`: "You cancelled this run."
  - `github_revoked`: "GitHub access wasn't reconnected within 7 days."
- Failed: User-caused ends show the message and what to fix. No Retry, no Continue.
- Cancelled within 7 days: **Resume run** button ("Pick up where it stopped. Free.") and "Available until <date>". After 7 days: no button.
- Opening PRs while GitHub is retrying: "GitHub is having trouble, retrying". Waiting for GitHub: **Reconnect GitHub**.
- Baseline: the run page and the PR list "N tests already failed before the run" with the names.
- Phone and one-column layouts: tapping a task opens a full-screen task view (graph with the task highlighted, transcript, diff, decisions); the run page stays a summary.
- Settings: autonomy shows "Ask me" / "Decide for me"; no slices toggle, no PRD check toggle.

### R17. MCP tools (`apps/server/src/mcp/tools/`)

- Tools: `whoami`, `start_run`, `get_run_status`, `list_runs`, `submit_sign_in_code`, `answer_questions`, `cancel_run`, `resume_run` (new: `{ runId }`; errors `409 not_resumable` with a message saying why: not cancelled, older than 7 days, or no checkpoint).
- `get_run_status` shows the new statuses, `endKind`, `endCause`, per-slice sandbox state and baseline failures.

### R18. Data (`packages/db/migrations/`)

- One migration `0019_run_redesign.sql`: delete every row of `runs` and everything that references them (cascade: sandboxes, tasks, slices, questions, decisions, events, notifications about runs, usage charges for runs); then apply the schema changes in R1–R12. No data mapping (no real users yet).

### R19. Documentation

Write down everything decided, so the owner can read how runs work:
- New `docs/runs.md`: how a run works, in plain language, step by step (start, sign-in, setup, plan, run, publish, end), with the status list, the three error kinds, the deadline table, the sandbox jobs and the login relay, the payment rule, and what the user can do at each step. It replaces the run sections of older docs.
- Update `docs/architecture.md` (sandboxes per job, relay, watchdog, checkpoints, one publish path), `docs/data_models.md` and `docs/erd.md` (new columns and removed tables), `TESTING.md` (remove the retry instructions; add how to try resume, a slice-sandbox crash and the GitHub retry with the fakes).
- Add a line at the top of each superseded PRD (`run-retry.md`, `plans-and-prd-gate.md` §7.3, `pr-before-demo.md`, `stacked-slices.md`, `smarter-slice-separation.md`, `cloud-product.md` Continue sections): "Superseded by `docs/prd/run-redesign.md`."
- Keep `docs/grill/runs.md` as the decision log.

### R20. Fakes for testing (`apps/runner/src/agents/scenario.ts`, fake engine, fake GitHub)

The fake engine scenario (`<!-- gx-fake: {…} -->`) gains: `crashSandbox: { job: 'main' | 'slice' | 'demo', sliceSeq?, times }` (the sandbox process exits), `badEvent: true` (one over-long progress message), `failTaskAttempts` (as today, now counted across in-run restarts), `baselineFailingTests: [names]`, `demoFails: n`, `arbiterInvalid: n`, `slowTask: { seq, ms }` (that task takes `ms` of wall time before merging), `escalateTask: seq` (that task escalates once, with category `spec`). The fake Claude sign-in writes the login `fake-claude-login` so tests can check it never leaves the main sandbox. `get_run_status` lists the run's sandboxes with their job. The dev server gains `POST /_gx/kill-run {runId}` (dev only), which destroys every sandbox of the run, marks them `destroyed` in the database and deletes the run's pending jobs, so the run has no live sandbox and no job and the watchdog's `no_worker` check can be tested. Fake GitHub gains `POST /_gx/fail-pushes {count, status}` to answer 5xx/429 to the next pushes, and `POST /_gx/push-commit {repo, branch, message}` to add a commit by another user to a branch. The dev server (`apps/server/src/dev.ts`, never in production) gains `POST /_gx/clock/advance {ms}`, which moves `deps.clock` forward so deadlines, expiries and the 7-day resume window can be tested without waiting.

## Success criteria

- [ ] `RUN_STATUSES` has exactly the 13 statuses of R1; `pnpm typecheck` and `pnpm test` pass; no source file outside tests mentions `checking_prd`, `rejected`, `recording_demo`, `awaiting_approval`, `wrapping_up`, `awaiting_github`.
- [ ] `grep -rn "update(runs)" apps/server/src | grep status` finds only `modules/runs/state.ts`.
- [ ] A refused transition throws `InvalidTransition` and logs one `ops_alert` line (unit test).
- [ ] `grep -rln "from(runEvents)" apps/server/src --include=*.ts | grep -v spec` prints only `apps/server/src/modules/events/stream.ts`.
- [ ] MCP `tools/list` returns exactly `whoami`, `start_run`, `get_run_status`, `list_runs`, `submit_sign_in_code`, `answer_questions`, `cancel_run`, `resume_run`.
- [ ] `POST /api/v1/runs/:id/retry`, `/continue` and `/publish/retry` answer 404.
- [ ] Starting with a PRD missing its Test plan section answers `422 prd_incomplete` and creates no run.
- [ ] A batch with a 400-char `progress` message: the runner sends it shortened, the run goes on, later events arrive.
- [ ] A batch with one invalid event: the server applies the others and logs one `ops_alert`.
- [ ] A killed slice sandbox is replaced within 3 minutes and the slice finishes; after 2 more kills the slice fails, the run ends `partial` or `failed` with `refunded: true`, and `ops_alert` names the check.
- [ ] A run with no live sandbox and no pending job is caught by the watchdog within 2 minutes.
- [ ] A Claude subscription run with 2 slices shows one sign-in; slice sandboxes' env and files contain no login.
- [ ] A checkpoint upload never reads the whole file into memory and contains no `node_modules`.
- [ ] A repo whose tests fail on the base: the run uses its tests, passes tasks that break nothing new, and the PR body lists the baseline failures.
- [ ] Checks run in order install, build, lint, test (engine config test).
- [ ] An unanswered escalation question after 3 h: the recommended option is applied and appears in the PR's Decisions.
- [ ] An unanswered approval after 3 h: run `cancelled`, `approval_expired`, `refunded: true`.
- [ ] A one-slice run's PR branch is `gx/<run id>` and its body has no "Slice" wording.
- [ ] A slice's PR opens with its demo already in the body; there is one `pr_ready` per slice and no `demo_ready`.
- [ ] GitHub 5xx on push: the run stays `opening_prs` with "GitHub is having trouble, retrying" and publishes when the fake recovers.
- [ ] A cancelled run shows **Resume run**; resuming continues the same run id and updates the same PRs; after 7 days `resume_run` answers `409 not_resumable`.
- [ ] Settings show autonomy "Ask me" / "Decide for me" and no slices or PRD-check toggles.
- [ ] `/runs/run_7f3c2a91?preview=failed` never shows mock data; `/tour` answers not found.
- [ ] `docs/runs.md` exists and covers every item of R19; superseded PRDs carry the superseded line.

## Test plan

Every scenario starts the app as `TESTING.md` describes: `pnpm install`, then `pnpm dev` with `ENGINE=fake` (dashboard on 4200, fake GitHub on 4100, fake Anthropic on 4101), signed up and connected to GitHub as `octo-dev`, running on `acme/api` unless stated. Unless a scenario says otherwise, the Anthropic API key `sk-ant-valid-dev` is saved in Settings › AI access, so runs use API-key mode and go straight from Starting to Setting up with no sign-in (T19 and T20 remove the key to test subscription mode; T21 uses Codex with no key). PRDs used in the steps have all 7 required headings plus the `<!-- gx-fake: … -->` scenario shown. "Refunded" and "charged" are read from `get_run_status` (`run.refunded: true` / `false`) and from the run's entry on the Usage page ("Refunded" / "1 run").

This run's own test plan still uses today's format, where each scenario carries a priority; every scenario here is `must`, so all must pass. R8 removes priorities for runs built after this change.

### T1 — Plain run end to end
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. In the dashboard, start a run on `acme/api` with `<!-- gx-fake: {"tasks": 2} -->`.
  3. Watch the run page until it ends.
- **Expected:** the status goes Starting → Setting up → Planning → Running → Opening PRs → Done; one PR on branch `gx/<run id>` with no "Slice" wording and the demo in its body; one `pr_ready` notification; `refunded: false`.

### T2 — Missing heading refused
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Call MCP `start_run` with a PRD that has no `## Test plan`.
  3. Call `list_runs`.
- **Expected:** `422` with code `prd_incomplete` and a message naming "Test plan"; `list_runs` shows no new run.

### T3 — Sliced run, one PR per slice with its demo
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "parent": 1, "tasks": 1}], "slowTask": {"seq": 2, "ms": 60000}} -->`.
  3. Watch the run page and the fake GitHub's PRs.
- **Expected:** slice 1's PR opens, with its demo in the body, while slice 2 is still building and the run status stays Running the whole time; slice 2's PR targets slice 1's branch; both PR bodies have a Stack section listing both PRs; the run ends Done.

### T4 — Task restarts, then not done
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 3, "failTask": 2} -->`.
  3. Open task 2 on the run page after the run ends.
- **Expected:** task 2 shows "Attempt 3 of 3" and Not done with its reason; the run ends Partly done; the PR is a draft with tasks 1 and 3 and explains task 2; the page has no Retry and no Continue button; `refunded: false`.

### T5 — Task passes on a later attempt
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 2, "failTask": 1, "failTaskAttempts": 2} -->`.
- **Expected:** task 1 is merged on attempt 3; the run ends Done.

### T6 — Failed slice skips its children
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "parent": 1, "tasks": 1}, {"seq": 3, "tasks": 1}], "failTask": 1} -->`.
- **Expected:** slice 1 Failed, slice 2 Skipped, slice 3 Passed with a ready PR; the run ends Partly done and lists slice 2 as skipped.

### T7 — Slice sandbox crash recovers
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}], "crashSandbox": {"job": "slice", "sliceSeq": 1, "times": 1}} -->`.
  3. Watch the run page and the server log.
- **Expected:** the page shows "Recovering slice 1", then the slice continues without redoing task 1; the run ends Done; the server log has exactly one line with `"event":"ops_alert"`, and it has `"check":"exited"` and `"job":"slice"`.

### T8 — Crash past the limit fails as ours
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}], "crashSandbox": {"job": "slice", "sliceSeq": 1, "times": 3}} -->`.
- **Expected:** the run ends Failed; the page says "Failed: this was our fault. You weren't charged." with the cause; `refunded: true`; the Usage page shows "Refunded"; the log has exactly three `ops_alert` lines with `"check":"exited"` and one with `"check":"run_failed"`.

### T9 — A bad event doesn't freeze the run
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 1, "badEvent": true} -->`.
- **Expected:** the run ends Done; the activity feed shows the long progress line cut at 300 characters ending with `…`.

### T10 — Baseline failing tests
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 1, "baselineFailingTests": ["auth.spec"]} -->`.
- **Expected:** the task passes; the run page and the PR body say "1 test already failed before the run: auth.spec".

### T11 — Expired question decided by the arbiter
- **Priority:** must
- **Steps:**
  1. Start the app; in Settings › Runs choose "Ask me".
  2. Start a run with `<!-- gx-fake: {"tasks": 2, "escalateTask": 1} -->`.
  3. When the question appears in Needs you, call `curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 10800000}'`.
- **Expected:** within 2 minutes the question is closed, the recommended option is applied, the run continues and the PR's Decisions section lists it.

### T12 — Expired approval cancels
- **Priority:** must
- **Steps:**
  1. Start the app; turn on task approval in Settings › Runs.
  2. Start a run with `<!-- gx-fake: {"tasks": 1} -->`; don't approve.
  3. Advance the clock 3 h (as in T11).
- **Expected:** the run ends Cancelled with "The plan wasn't approved in time"; no PR; `refunded: true`.

### T13 — Cancel with work, then resume
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 3, "slowTask": {"seq": 3, "ms": 300000}} -->`.
  3. After task 1 is merged, press Cancel run and confirm.
  4. Press **Resume run**.
- **Expected:** after step 3 the run is Cancelled with a draft PR, no notification, and **Resume run** with "Available until <date 7 days later>"; after step 4 the same run id goes Starting → … → Done and the same PR becomes ready; the Usage page shows one entry for the run, "1 run", not two.

### T14 — Resume window closes after 7 days
- **Priority:** must
- **Steps:**
  1. Start the app; start and cancel a run as in T13.
  2. Advance the clock by 7 days + 1 minute (`{"ms": 604860000}`).
  3. Call MCP `resume_run` with the run id; open the run page.
- **Expected:** `409 not_resumable` with "This run was cancelled more than 7 days ago."; the page has no Resume button.

### T15 — GitHub errors are retried
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. `curl -X POST localhost:4100/_gx/fail-pushes -H 'content-type: application/json' -d '{"count": 3, "status": 502}'`.
  3. Start a run with `<!-- gx-fake: {"tasks": 1} -->`.
- **Expected:** the run shows Opening PRs with "GitHub is having trouble, retrying", then ends Done with its PR.

### T16 — Publishing gives up after 6 hours
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. `curl -X POST localhost:4100/_gx/fail-pushes -H 'content-type: application/json' -d '{"count": 1000, "status": 502}'`.
  3. Start a run with `<!-- gx-fake: {"tasks": 1} -->`; when it shows Opening PRs, advance the clock 6 h.
- **Expected:** within 2 minutes the run ends Failed with "Failed: this was our fault. You weren't charged."; `refunded: true`; one `ops_alert` with `"check":"opening_prs_deadline"`.

### T17 — GitHub access lost
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 1, "slowTask": {"seq": 1, "ms": 60000}} -->`.
  3. While it runs, `curl -X POST localhost:4100/_gx/revoke-tokens`.
  4. Reconnect GitHub in Settings › GitHub.
- **Expected:** after step 3 the run stays Running until the task is merged, then shows Opening PRs and Waiting for GitHub with **Reconnect GitHub** and no Retry publishing button; after step 4 the PR opens and the run ends Done.

### T18 — Branch changed by someone else
- **Priority:** must
- **Steps:**
  1. Start the app; start and cancel a run as in T13 so a draft PR exists.
  2. `curl -X POST localhost:4100/_gx/push-commit -H 'content-type: application/json' -d '{"repo": "acme/api", "branch": "gx/<run id>", "message": "manual edit"}'`.
  3. Resume the run.
- **Expected:** the run opens a new PR on `gx/<run id>-2` whose body says "The branch `gx/<run id>` was changed by someone else, so this is a separate pull request."; `gx/<run id>` still has the "manual edit" commit.

### T19 — One sign-in, no login in slice sandboxes
- **Priority:** must
- **Steps:**
  1. Start the app with `SANDBOX_PROVIDER=docker` (TESTING.md › Real runs in Docker) and no Anthropic key saved, so the run uses a Claude subscription.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1}]} -->`; complete the fake sign-in.
  3. While slices run, `docker exec <slice container> sh -c 'env; grep -r fake-claude-login /work || true'`.
- **Expected:** one sign-in card for the whole run; slice agents' calls succeed; step 3 prints no fake login token; the run ends Done.

### T20 — Main sandbox lost
- **Priority:** must
- **Steps:**
  1. Start the app as in T19.
  2. Start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}], "crashSandbox": {"job": "main", "times": 1}} -->`; sign in.
  3. When the page asks to sign in again, complete the fake sign-in.
- **Expected:** the run shows Recovering, then Signing in with "Sign in again to continue your run"; after step 3 the slice resumes and the run ends Done.

### T21 — Codex subscription run with two slices
- **Priority:** must
- **Steps:**
  1. Start the app (`FEATURE_CODEX=true` is set by `pnpm dev`), with no OpenAI key saved.
  2. Start a run with provider Codex and `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "parent": 1, "tasks": 1}]} -->`.
  3. Finish the fake Codex sign-in (`touch .data/fake-sign-in/<run id>.done`).
- **Expected:** the run uses only its main sandbox (`get_run_status` lists one sandbox, job `main`); slice 1 passes, its demo records and its PR opens before slice 2 starts building; the run ends Done.

### T22 — Compute budget
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 2, "slowTask": {"seq": 2, "ms": 600000}} -->`.
  3. While task 2 runs, read `compute.limitMs` from `get_run_status` and advance the clock by 81% of it; then advance it by another 20%.
- **Expected:** after the first advance a `compute_80` notification arrives; after the second the run ends Partly done with "The run reached its compute limit"; task 1's work is in a draft PR; `refunded: false`.

### T23 — Removed surfaces
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Open `/runs/run_7f3c2a91?preview=failed`, `/tour` and Settings › Runs.
  3. Call MCP `tools/list`; `curl -X POST localhost:4200/api/v1/runs/<any run id>/retry -b 'gx_session=<cookie>'`.
- **Expected:** no mock run (not found), `/tour` not found; Settings show autonomy "Ask me" / "Decide for me" and no slices or PRD-check toggles; `tools/list` returns exactly the 8 tools of R17; the retry route answers 404.

### T24 — Demo fails twice
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 1, "demoFails": 2} -->`.
- **Expected:** the PR body says "No demo: <reason>"; one `demo_skipped` notification; the run ends Done.

### T25 — Arbiter fails
- **Priority:** must
- **Steps:**
  1. Start the app; in Settings › Runs choose "Decide for me".
  2. Start a run with `<!-- gx-fake: {"tasks": 2, "escalateTask": 1, "arbiterInvalid": 2} -->`.
  3. Answer the question from Needs you with "Continue as planned".
- **Expected:** a question with "Continue as planned" (recommended), "Drop this task" and a free-text field appears in Needs you; after step 3 the run continues and ends Done.

### T26 — A run nobody is working on is caught
- **Priority:** must
- **Steps:**
  1. Start the app.
  2. Start a run with `<!-- gx-fake: {"tasks": 1, "slowTask": {"seq": 1, "ms": 600000}} -->`.
  3. While it is Running, `curl -X POST localhost:3000/_gx/kill-run -H 'content-type: application/json' -d '{"runId": "<run id>"}'`.
- **Expected:** within 2 minutes the server log has exactly one `ops_alert` with `"check":"no_worker"`; the watchdog starts a replacement sandbox from the latest checkpoint, the page shows "Recovering" and the run then ends Done.
