# PRD: Run redesign, the remaining work (slices 6–8)

Parent PRD: `docs/prd/run-redesign.md` (requirements R1–R20, test plan T1–T26). Decision log: `docs/grill/runs.md`. Where this PRD and the parent disagree, the parent wins, except where a decision below says otherwise. This PRD only selects, orders and pins down what is left.

Base: branch `gx/run_01a21f0aeaa77e318b461e84eedc2585-s5` (head `210dede`), which holds slices 1–5 (tasks 1–15, PRs #48–#52).

## Problem

The first run of the run redesign (`run_01a21f0aeaa77e318b461e84eedc2585`) built slices 1–5: the smaller product, the state machine, events and error kinds, honest checks and planning, one sandbox per job, checkpoints and the watchdog. Slice 6 failed at 11:01 UTC on 2026-11-28: the engine was cut off 9 minutes into task 16 while slice 5's demo agent recorded in the same sandbox. Slices 7 and 8 never ran.

So on `-s5` today:

- **Two publishing paths are still there.** `publishRepo` and `publishPrsJob` in `apps/server/src/modules/prs/jobs.ts` publish an unsliced run. `publishSlice` and the copied stacking code in `slice-publish.ts` publish a sliced run. `settings.slicePrs` / `runs.slice_prs` still choose between them (`modules/sandboxes/slice-mode.ts`), and the runner's wrap-up (`apps/runner/src/phases/wrap-up.ts`, `wrap-up-slices.ts`) still publishes too.
- **Demos still run inside the slice sandbox** (`apps/runner/src/phases/slice-demos.ts`), after the PR, through `publish_demo`, `runs.pr_publish` and `runs.demo_deadline_at`. That is how slice 6 died: a demo agent stopped "its" server and killed the slice engine.
- **GitHub trouble is only half handled.** The 401 hold exists (`prs/github-hold.ts`, `deadlines/github-hold.ts`). There is no 6 h retry of 5xx/429/network errors with "GitHub is having trouble, retrying", and no fake GitHub route to cause them (`/_gx/fail-pushes`, `/_gx/push-commit`).
- **A Claude subscription run can't use slice sandboxes.** The login lives only in the main sandbox and nothing relays it, so slice and demo sandboxes have no way to call Claude.
- **A Codex subscription run has no mode at all** for building slices in its main sandbox, and no app lock.
- **Cancel, resume, notifications and docs are partly built.** `modules/runs/resume.ts`, MCP `resume_run`, the **Resume run** button and the 10 notification kinds exist, but their refusal messages and the rest of R9/R14/R16/R17 are not checked end to end (T13, T14). `get_run_status` lacks `end.kind`/`end.cause`, per-slice sandbox state, baseline failures and `compute.limitMs`. Phones have no full-screen task view. `docs/runs.md` is a stub with an "Implementation status" note.

## Goals

1. **One publishing path** (task 16, parent R8, R12): every run publishes through `publishSlice(runId, sliceId)` from the slice's stored code bundle. A one-slice run publishes as a plain run.
2. **Demo first** (task 17, parent R4, R12, R13): each passed slice gets a demo sandbox. Its PR opens ready with the demo already in the body, or "No demo: <reason>" after one retry.
3. **GitHub errors never cost the user a run** (task 18, parent R2, R5, R12, R20): 5xx/429/network errors are retried for up to 6 h, a 401 waits for reconnect, and a branch someone else pushed to gets a new numbered branch.
4. **One sign-in per Claude subscription run** (task 19, parent R4–R6): slice and demo sandboxes reach Claude through a relay tunnel to the main sandbox. A lost main sandbox asks for sign-in again.
5. **Codex subscription runs work** (task 20, parent R4): every slice is built in the main sandbox, one at a time, under an app lock.
6. **Cancel and resume** (task 21, parent R2, R9, R11, R16, R17): a cancelled run can be resumed for free, on the same run id and PRs, for 7 days.
7. **Final notifications, Needs you, `get_run_status` and the phone task view** (task 22, parent R14, R16, R17).
8. **Docs that match the code** (task 23, parent R19).

## Diagram

Publishing a passed slice (task 16–18), and the relay in Claude subscription mode (task 19):

```mermaid
sequenceDiagram
  participant S as Server
  participant M as Main sandbox
  participant G as Gateway
  participant SL as Slice sandbox
  participant D as Demo sandbox
  participant GH as GitHub
  M->>G: GET /relay/v1/tunnel (run token)
  SL->>G: POST /anthropic/v1/messages
  G->>M: request through the tunnel
  M->>G: answer (login added inside M)
  G->>SL: answer
  SL->>S: slice_finished + code bundle in storage
  S->>D: create demo sandbox (bundle, saved commands)
  D->>S: demo_finished + media
  Note over S,D: demo fails: 1 retry in a new sandbox, then "No demo"
  S->>S: publish_slice job reads the bundle
  S->>GH: push gx/run[-sN] on the parent branch or base SHA
  GH-->>S: 5xx/429: retry 1, 2, 4 … 30 min, up to 6 h
  GH-->>S: 401: publish_state waiting_for_github
  S->>GH: open PR ready, demo in body
  S->>GH: rewrite Stack sections of the other PRs
```

A slice's `publish_state` (task 16–18):

```mermaid
stateDiagram-v2
  [*] --> pending: slice passed or failed with merged tasks
  pending --> published: PR opened
  pending --> retrying: GitHub 5xx, 429 or network
  retrying --> published: push succeeded
  retrying --> failed: 6 h passed
  pending --> waiting_for_github: GitHub 401
  retrying --> waiting_for_github: GitHub 401
  waiting_for_github --> pending: GitHub reconnected
  waiting_for_github --> failed: 7 days passed
  published --> [*]
  failed --> [*]
```

## Decisions

| Decision | Why |
| --- | --- |
| Build on `gx/run_01a21f0aeaa77e318b461e84eedc2585-s5`, not on `main` | Slices 1–5 are open as PRs #48–#52 and not merged yet; tasks 16–23 build on their code. |
| Schema changes go in new migrations `0024_*.sql` and up, made with `pnpm --filter @graph-execution-cloud/db db:generate`; `0019_run_redesign.sql` to `0023_*` are not edited | Slices 2–5 already added 0020–0023 after 0019; rewriting them would change the files of PRs #48–#52. This replaces the "regenerate 0019" line of the remaining-work draft. |
| Finish what exists instead of rebuilding it | `resume.ts`, `resume_run`, the Resume button, the notification kinds, `github-hold.ts`, `BranchChangedError` and `docs/runs.md` exist on `-s5`. Tasks change them to match this PRD and delete what is left over. |
| `publishSlice(runId, sliceId)` is a server job (`publish_slice`) that reads the bundle from storage | No sandbox is needed to publish, so publishing survives a lost sandbox, and a GitHub outage holds no sandbox open. |
| The runner no longer publishes anything | One publishing path. The wrap-up only reports slice results and uploads bundles. |
| Demos run only in demo sandboxes (except Codex subscription mode), never in the slice sandbox | This is the fix for what killed slice 6. |
| Demo retry: once, in a new demo sandbox; deadline 40 min each | Parent R5 and R13. |
| Publish retry waits: 1, 2, 4, 8, 16, 30, 30 … min, for up to 6 h from the first failure of that slice | Parent R12. |
| A 401 holds only that slice's publishing; the run moves to `waiting_for_github` only from `opening_prs`, when every remaining publish is held | Parent R2 "Slices publish while others build". |
| A foreign commit on `gx/<run>[-s<seq>]`: publish to `gx/<run>-<n>` (`-s<seq>-<n>` for a slice), with `n` the next free number from 2 | Never force-push over a user's commit (parent R12). |
| The relay is a WebSocket on the egress gateway's existing Node `http` server (`apps/server/src/egress/start.ts`), `GET /relay/v1/tunnel`, handled on its `upgrade` event with the `ws` package (added to `apps/server` and `apps/runner`) | No new service; the gateway is not Fastify. The main sandbox dials out, so no inbound port is needed in the sandbox. |
| The relay probe is a watchdog check: one test call through the tunnel per minute; 2 failures in a row = main sandbox lost (`check: relay_down`) | Parent R5. |
| Codex subscription mode: the server sends the main sandbox the next slice (once its parent passed), then that slice's demo, as commands, one at a time | Parent R4: the ChatGPT login can't be relayed. |
| App lock: a file lock (`/tmp/gx-app.lock`, `O_EXCL` create with the holder's PID, freed on exit, stale locks with a dead PID taken over) that every tester and demo agent takes before starting the app; each agent kills only the process groups it started; no `pkill`, `fuser -k` or kill by port anywhere in `apps/runner` | It stops agents killing each other's processes, the failure of slice 6. |
| Resume refusals use exactly: "This run isn't cancelled.", "This run was cancelled more than 7 days ago.", "This run has no saved work to resume." | Pinned by the remaining-work draft. Today's code says different text. |
| A user cancel sends no notification | Parent R9, R14. |
| Every timed rule uses `deps.clock`; specs use `TestClock`, live checks use `POST /_gx/clock/advance` | No test sleeps for real time. |

## Non-goals

- Anything slices 1–5 built (tasks 1–15), except where a task here must change it to fit (for example deleting `publishRepo`). Fixes to slices 1–5 go through review of PRs #48–#52.
- Merging PRs #48–#52 or opening the PRs for this work. The run's result lands on the current branch; the owner opens the PRs.
- Changes to the graph-execution engine itself.
- Reusing a Claude sign-in across runs.
- Relaying the Codex ChatGPT login.
- Loki/Grafana dashboards; email or Slack alerts.
- A new design for the run page beyond the states and items listed here.
- Migrating existing runs: the migrations delete them.
- Making the repo's own `pnpm test` parallel-safe inside sandboxes, or moving the fixed dev ports.

## User stories

- As a user, I want each slice's PR to open with its demo already in it, so that I can review a slice the moment it passes. Slice 2 of 3 passes, a demo sandbox records it, then PR `gx/<run>-s2` opens ready, targeting `gx/<run>-s1`, with the video in the body. I get one `pr_ready` and no second body rewrite.
- As a user, I want a one-slice run to look like a normal run, so that slices never confuse me. A 3-task unsliced run opens `gx/<run id>`, and neither the body nor the page says "Slice 1 (1/1)".
- As a user, I want GitHub outages handled for me, so that a 502 from GitHub doesn't cost me a run. The first 3 pushes answer 502, the page shows "GitHub is having trouble, retrying", then the PR opens and the run ends Done. After 6 h of failures the run ends Failed, refunded, with one `ops_alert` (`opening_prs_deadline`).
- As a user whose GitHub access expired, I want the PRs to open by themselves once I reconnect. Building goes on, then the run shows Waiting for GitHub with **Reconnect GitHub**. After I reconnect, the PR opens and the run ends Done.
- As a user who changed the run's branch by hand, I want my commit kept. I push "manual edit" to `gx/<run id>`; on resume, gx opens a new PR on `gx/<run id>-2` that says the old branch was changed by someone else.
- As a Claude subscription user, I want to sign in once per run. A 2-slice run shows one sign-in card, slice sandboxes reach Claude through the main sandbox's relay, and `env` in a slice container shows no login.
- As a Claude subscription user whose main sandbox died, I want to be asked to sign in again and have the run go on, not fail.
- As a Codex subscription user, I want a sliced run to work, even though everything happens in one sandbox.
- As a user who cancelled by mistake, I want to resume the same run within 7 days for free. I cancel after task 1 merges and get a draft PR plus **Resume run**, "Available until <date>". Resuming takes the same run id to Done, the same PR becomes ready, and Usage shows one run.
- As a phone user, I want to tap a task and see it full screen: its place in the graph, transcript, diff and decisions. The run page stays a summary.
- As a coding agent, I want `resume_run` and a richer `get_run_status`, so that I can resume runs and explain their state. `resume_run` on a run cancelled 8 days ago answers `409 not_resumable` "This run was cancelled more than 7 days ago."
- As the owner, I want `docs/runs.md` to describe how runs work as built, and the old PRDs to say they are superseded.

## Requirements

Order: slice 6 (tasks 16, 17, 18), then slice 7 (19, 20), then slice 8 (21, 22, then 23). Task 16 comes first because 17, 18, 19 and 22 build on it. 18 and 20 build on 17's demo flow; 20 also on 19's change to `slice-mode.ts`. 21 builds on 18. 23 is last, because it describes the code as built.

### Task 16: one publishing path (`apps/server/src/modules/prs/`, parent R8, R12)

- Merge `publishRepo` and `publishPrsJob` (`prs/jobs.ts`), and the end-of-run `publishSlicePrs` (`prs/slice-publish.ts`), into the per-slice path that already exists: `publishSliceJob` / `publishSliceRepo` in `prs/slice-publish.ts`, run by the Graphile job `publish_slice` (payload `{ runId, sliceSeq }`, as today). Name its core `publishSlice(deps, runId, sliceSeq)`. Delete the `publish_prs` job, `publishPrsJob`, `publishRepo`, `publishSlicePrs`, `SLICE_PUBLISH_WAITS` / `SLICE_PUBLISH_WAIT_MS` and `runs.finished_payload` if nothing else reads it. `finishSlicedRun` (`runner-api/handlers/slice-finished.ts`) ends the run once every slice has finished building and every `publish_slice` is done, instead of queuing `publish_prs`.
- The runner never pushes or opens PRs today (it only bundles and uploads), and that stays. What goes is the runner's unsliced path: `wrapUpPhase`'s per-repo `bundleRepo` / `finish` / `recordDemoAfterPrs` (`apps/runner/src/phases/wrap-up.ts`) and the `slicePrs` switches in `plan.ts`, `run.ts` (`slicesRunnable`), `slices.ts` (`isSlicedBuild`) and the planners (`agents/real-planner.ts`, `agents/fake-planner.ts`, `agents/types.ts`). Every run is a sliced build with at least one slice.
- It reads the slice's code bundle from storage (`slice_repos.bundle_key`, set by the `slice_ready` handler). It needs no live sandbox. It clones the base through the existing `prs/git.ts` helpers, applies the bundle, and pushes:
  - one-slice run: `gx/<run id>`, built on the run's start base SHA;
  - sliced run: `gx/<run id>-s<seq>`, built on the parent slice's branch, or the start base SHA for a root slice.
- PR per slice:
  - passed slice: a ready PR (opened in task 17 after the demo; in this task, as soon as the slice passed);
  - failed or unfinished slice with merged tasks: one draft PR with those tasks and the reason;
  - skipped slices: listed in the body of the run's last PR and on the page (as today in `description.ts`);
  - after each open, the Stack section of the run's other PRs is rewritten (sliced runs only).
- A one-slice run has no slice wording anywhere: not in the branch, the title, the body (`description.ts`), the page (`SlicesSection.tsx` hides itself) or `get_run_status` (`slices` is `null`).
- `slice_repos.publish_state` (one per slice and repo: `pending`, `published`, `retrying`, `waiting_for_github`, `failed`) is the only publishing state. The run moves to `opening_prs` only when no slice is left to build, and from there to `done` / `partial` when every slice's `publish_state` is `published` (or nothing was publishable).
- The planner always returns slices (`apps/runner/src/phases/plan.ts`; the real planner already rejects "The plan has no slices.", the fake planner gives one slice holding every task). A one-slice run's branch is already `gx/<run>` (`modules/runs/tasks.ts`); keep it.
- The settings toggle is already gone. Delete the columns `users.slice_prs` (`packages/db/src/schema/accounts.ts`) and `runs.slice_prs` (`schema/runs.ts`), `slicePrs` in the runner config contract (`packages/contracts/src/runner.ts`, `runner-api/config.ts`), and every server read of it (`runs/service.ts` `sliceList`, `runs/state.ts`, `sandboxes/slice-jobs.ts`, `handlers/tasks-planned.ts`, `finished.ts`, `slice-finished.ts`). `buildsInSliceSandboxes` in `modules/sandboxes/slice-mode.ts` becomes `run.accessMode === 'api_key'` (task 19 widens it). `get_run_status` / the run page show `slices: null` for a one-slice run. Schema change in a new migration `0024_*.sql`.
- `grep -rn "publishRepo\|slicePrs\|slice_prs" apps packages --include=*.ts --include=*.tsx` prints nothing.
- Spec: `prs/slice-publish.spec.ts` covers the one-slice case (branch `gx/<run>`, no "Slice" text), a stacked case (slice 2 targets `gx/<run>-s1`, both Stack sections list both PRs) and a failed-slice case (draft PR with the merged tasks, child listed as skipped).

### Task 17: demo first (`apps/server/src/modules/sandboxes/`, `apps/runner/src/phases/`, parent R4, R12, R13)

- When a slice passes, the server creates a demo sandbox (`sandboxes.job = 'demo'`, `slice_id` set) from `modules/sandboxes/jobs.ts`. Its config: the slice's code bundle, the saved setup commands, the slice's PRD excerpt. The runner gets a new entry, `apps/runner/src/phases/demo-job.ts`. It runs install, then the existing demo agent (`phases/demo.ts`), runs the secret checks on the media (`demo-media.ts`), uploads the media (`demoStep` already does), reports `demo_finished` with its `sliceSeq` and its `DemoResult` (the existing contract, `packages/contracts/src/runner.ts`) and exits. The runner picks the demo job's phases in `runRunner` (`apps/runner/src/phases/index.ts`) when `config.job === 'demo'`, as it does for slice jobs (`isSliceJob`); `sliceSetupPhase` / `installRepo` (`phases/slice-job.ts`) are the pattern for its install step, and `buildSliceConfig` (`runner-api/slice-config.ts`) for its config.
- `demo_finished` handler (`runner-api/handlers/demo-finished.ts`): with media, queue `publish_slice`, which opens the PR ready with the demo in its first body. With a failure, create one new demo sandbox (retry). After the second failure, queue `publish_slice` with "No demo: <reason>" in the body, and send one `demo_skipped` notification, "No demo for <slice title>: <reason>".
- The demo sandbox has a 40-minute deadline in the watchdog (`modules/deadlines/watchdog.ts`). A trip counts as a failed demo (`ops_alert`, `check: step_deadline`, `job: demo`).
- The run stays `running` while other slices build, whatever the demo or the publish of a passed slice is doing. `opening_prs` starts only after the last slice has finished building.
- One `pr_ready` notification per published slice PR. No `demo_ready` and no second body rewrite.
- Delete: `publish_demo` (job and `publishDemoJob`, `publishSliceDemo`, `pushDemoFile` in `prs/jobs.ts`), `runs.demo_deadline_at`, `runs.pr_publish`, `modules/deadlines/demo.ts`, the demo step in the slice sandbox (`sliceDemoPhase` in `apps/runner/src/phases/slice-job.ts`), the main sandbox's slice demos (`apps/runner/src/phases/slice-demos.ts` and its calls in `run.ts` and `wrap-up.ts`), the old unsliced demo command `record_demo { budgetMs }` (sent in `runner-api/handlers/finished.ts`, handled in `apps/runner/src/commands/index.ts`, `ctx.state.demoBudgetMs`, its enum value and contract entry), and their specs. Schema change in a new migration. Task 20 reuses the name `record_demo` with a new payload, so remove it completely here.
- Fake engine: `demoFails: n` (parent R20) makes the first `n` demo sandboxes of the run fail with reason "fake demo failure".
- Specs: the `demo-finished` handler spec (media → PR ready with the demo, one fail → one new demo sandbox, two fails → "No demo: fake demo failure" and one `demo_skipped`); the watchdog spec for the 40-minute demo deadline.

### Task 18: GitHub errors (`apps/server/src/modules/prs/`, `modules/github/`, `packages/testing/src/fake-github/`, parent R2, R5, R12, R20)

- **5xx, 429 and network errors** in `publish_slice` (push or any PR API call): `publish_state = 'retrying'`. Reschedule the job at 1, 2, 4, 8, 16, 30, 30 … minutes after each failure (`deps.clock`, Graphile `run_at`). Store the first failure's time on the slice's repo row (`slice_repos.publish_failing_since`, new column, next to `publish_state` and `publish_error`). The run page shows "GitHub is having trouble, retrying" on the slice, and on the run while it is `opening_prs` (`GitHubHoldBanner.tsx`).
- **After 6 h** from `publish_failing_since`: `publish_state = 'failed'`. The run ends `failed` (`internal_error`), or `partial` when another slice was published. Either way it is refunded, with one `ops_alert` `{ check: 'opening_prs_deadline' }`. The parent's 6 h `opening_prs` deadline in the watchdog uses the same rule.
- **401 / revoked**: keep `prs/github-hold.ts`, reworked onto `publish_slice`. The slice's `publish_state` becomes `waiting_for_github`, the connection is marked revoked (`modules/github/revocation.ts`), and other slices keep building. When nothing is left to build and every remaining publish is held, the run moves `opening_prs → waiting_for_github`, with notification `github_needed` "Reconnect GitHub to get your pull requests" and reminders on days 1, 3 and 6. The page shows **Reconnect GitHub** and no Retry publishing. Reconnecting (`modules/github/` reconnect) sets every held slice back to `pending`, queues `publish_slice` for each, and moves held runs back to `opening_prs`. After 7 days: `partial`, `github_revoked`, refunded.
- **A branch changed by someone else**: before pushing, compare the remote branch's head with what gx pushed last (`BranchChangedError`, `madeByGx`). If someone else pushed, never force-push. Publish to `gx/<run id>-<n>` (for a slice, `gx/<run id>-s<seq>-<n>`), with `n` the next free number from 2. Open a new PR whose body starts with "The branch `<old branch>` was changed by someone else, so this is a separate pull request." The old branch keeps its commits.
- Fake GitHub (`packages/testing/src/fake-github/index.ts`, dev only):
  - `POST /_gx/fail-pushes { count, status }`: the next `count` pushes answer `status` (502, 503 or 429).
  - `POST /_gx/push-commit { repo, branch, message }`: adds a commit by user `someone-else` to that branch.
  - `/_gx/revoke-tokens` stays as is.
- Specs: fake-github spec for both routes; `publish_slice` spec with `TestClock` for 3 × 502 → `published`, endless 502 + 6 h → `failed` and one alert, 401 → `waiting_for_github` → reconnect → `published`, and a foreign commit → `gx/<run>-2` with the text.

### Task 19: login relay (`apps/server/src/egress/`, `apps/runner/src/relay/`, `modules/deadlines/`, parent R4–R6)

- Gateway: `GET /relay/v1/tunnel` on the egress gateway's HTTP server (`egress/start.ts`), as a WebSocket upgrade (`ws`). Auth: the run token of the run's live main sandbox, the same check `egress/auth.ts` does for other routes. Any other sandbox, or a run in another mode, gets `403`. One tunnel per run; a new tunnel replaces the old one, which is closed.
- Gateway: for a Claude subscription run, `/anthropic/*` from a slice or demo sandbox is sent down the run's tunnel as one framed request (id, method, path, headers without auth, body) and the streamed answer is sent back as it arrives. With no tunnel open: `503` with code `relay_unavailable`. Runner agents treat it as an `ours` error and retry the call.
- The gateway logs only run id, sandbox id, method, path and status, as today. It never logs or stores headers or bodies of relayed calls.
- Runner (main sandbox): new `apps/runner/src/relay/tunnel.ts`. After sign-in succeeds, it opens the tunnel and reconnects with backoff when it drops. For each relayed request, it reads the Claude login from Claude Code's own credentials file in the main sandbox, adds it, calls `api.anthropic.com` (in fake mode, the fake Anthropic) and streams the answer back. The login never goes into events, logs, checkpoints, the gateway or the database.
- Claude subscription runs now build in slice sandboxes like API-key runs: the predicate in `modules/sandboxes/slice-mode.ts` becomes "every run except a Codex subscription run" (`!(provider === 'codex' && accessMode === 'subscription')`), and every caller of it keeps working. In the runner, `mainJobPhase` (`apps/runner/src/phases/index.ts`) no longer builds slices for a Claude subscription run: after planning, the main sandbox reports `job_finished` for planning and stays up only as the relay, until the server shuts it down at run end.
- Slice and demo sandboxes of a Claude subscription run get `ANTHROPIC_BASE_URL=<gateway>/anthropic` and `ANTHROPIC_AUTH_TOKEN=<their run token>` (placeholder), and no login (`modules/sandboxes/jobs.ts`).
- Fake sign-in (`apps/runner/src/phases/sign-in/`) writes the login `fake-claude-login` into the credentials file, so tests can check it appears nowhere else.
- Fake mode must exercise the relay: in a Claude subscription run, the fake agents of slice and demo sandboxes make one `POST /anthropic/v1/messages` through the gateway per task (as `apps/runner/src/agents/fake-llm.ts` already does for Codex API-key runs), and fail as `ours` when it fails. The fake Anthropic (`packages/testing/src/fake-anthropic.ts`) also accepts `Authorization: Bearer fake-claude-login`, which is what the relay adds.
- The re-sign-in notification text is exactly "Sign in again to continue your run" (`SIGN_IN_AGAIN_TEXT` in `modules/sandboxes/recovery.ts`).
- Watchdog (`modules/deadlines/watchdog.ts`): for a Claude subscription run after planning, it sends one test call through the tunnel every minute. 2 failures in a row means the main sandbox is lost (`ops_alert`, `check: relay_down`). Then: pause the slice sandboxes, create a new main sandbox, move the run `recovering → signing_in`, send notification `sign_in_needed` "Sign in again to continue your run", and resume the slices once the new tunnel is open. The usual 30-minute sign-in deadline applies: past it, end `cancelled` with merged work published (`sign_in_timeout`, refunded).
- Fake engine: `crashSandbox: { job: 'main', times: 1 }` works for this case (parent R20).
- Specs: `egress.spec.ts` (tunnel auth, replacing a tunnel, forwarding, `503 relay_unavailable`, and no `fake-claude-login` in gateway logs or relayed request headers on the gateway side); a runner `relay/tunnel.spec.ts` (adds the login, streams, reconnects); the watchdog spec for `relay_down`.

### Task 20: Codex subscription mode (`apps/server/src/modules/sandboxes/`, `apps/runner/src/`, parent R4, T21)

- When the run's provider is `codex` and its access mode is subscription, the server creates no slice or demo sandboxes. After planning, it sends the main sandbox a `build_slice { sliceSeq }` command for the next slice whose parent passed (root slices first, in `seq` order), and after that slice passes, a `record_demo { sliceSeq }` command. Only one command runs at a time. The slice flow, the demo retry, publishing and the deadlines are the same as in other modes. The slice and demo deadlines apply to the step in the main sandbox.
- Today a subscription run builds all slices inside the main sandbox with the runner's local `SliceScheduler` (`apps/runner/src/phases/run.ts`, `slices.ts`). For a Codex subscription run that is replaced by the server's commands: the runner builds exactly the slice a `build_slice` names, reports `slice_finished` with its bundle as a slice sandbox would, and records exactly the demo a `record_demo` names, reporting `demo_finished`. Both handlers start the work in the background so the command loop keeps polling (`apps/runner/src/commands/index.ts`).
- App lock: new `apps/runner/src/app-lock.ts`, plus a small CLI in the demo kit (`apps/runner/src/agents/demo-kit/gx-app.mjs`: `start -- <command>` and `stop`). `start` takes `/tmp/gx-app.lock`: an `O_EXCL` create holding the PID, waiting while another live PID holds it, and taken over when its PID is dead. It then starts the command in its own process group and records the group. `stop` kills only that group and frees the lock. The demo, joint-test and joint-fix prompts (`apps/runner/src/agents/prompts/demo.md`, `joint-test.md`, `joint-fix.md`) tell the agent to start and stop the app only through it. There is no `pkill`, `fuser -k` or kill by port in `apps/runner/src` today; a spec keeps it that way (it greps the source).
- `get_run_status` for such a run lists one sandbox, job `main`.
- A watchdog trip on the main sandbox replaces it from its checkpoint. The run goes `recovering → signing_in` and asks for the Codex sign-in again (`sign_in_needed`).
- `FEATURE_CODEX` stays `false` by default in production; `pnpm dev` sets it to `true`.
- Specs: `app-lock.spec.ts` (a second holder waits; a stale lock is taken over; stopping kills only the holder's group, and a process started by someone else survives); a slice-jobs spec for Codex mode (no slice sandbox is created; slice 2's `build_slice` is sent only after slice 1's demo and publish were queued).

### Task 21: cancel and resume (`apps/server/src/modules/runs/`, `apps/server/src/mcp/tools/`, `apps/client/src/pages/run/`, parent R2, R9, R11, R16, R17)

- Cancel (`modules/runs/cancel.ts`, through `moveRun` only): set `runs.cancel_requested_at`.
  - With merged work: stop the slice sandboxes, publish passed slices normally, put the rest into one draft PR, then `cancelled` (`user_cancelled`, charged).
  - Without merged work: `cancelled` at once (`user_cancelled`, refunded).
  - From `waiting_for_github`: `cancelled`, refunded, nothing published.
  - No notification in any case.
- Resume (`modules/runs/resume.ts`): `POST /api/v1/runs/:id/resume` (session cookie) and MCP `resume_run { runId }`. It answers `200 { run: { id, status: 'starting' } }`, or `409` `not_resumable` with exactly one of these messages:
  - "This run isn't cancelled." (status isn't `cancelled`, or end reason isn't `user_cancelled`);
  - "This run was cancelled more than 7 days ago." (`endedAt` more than 7 days before `deps.clock.now()`);
  - "This run has no saved work to resume." (no checkpoint).
- Resume uses the same run row: `moveRun(cancelled → starting)`, clears `cancel_requested_at`, `end_*` and `ended_at`, and creates a new main sandbox (sign-in again in subscription mode). Slices resume from their checkpoints with the remaining budget; passed and published slices are not rebuilt. Existing PRs are updated in place: a draft becomes ready when its slice passes. Resume is free: no second charge (the ledger already allows one charge and one refund per run, `usage_ledger_run_entry_unique`), and Usage shows one entry for the run. Slice checkpoints (`slices.checkpoint_ref`) count as saved work, and are kept for 7 days like `runs.checkpoint_ref` (`modules/maintenance/checkpoints.ts` handles both).
- Purge: checkpoints of a cancelled run are deleted 7 days after it ended (`purge_old_data` in `modules/maintenance/purge.ts` and `checkpoints.ts`, on `deps.clock`). After that, the button and the action are gone.
- The server sends `resumableUntil` (ISO date, or `null` when the run can't be resumed: not a user cancel, past 7 days, or no checkpoint) in the run detail (`packages/contracts/src/runs.ts`, `modules/runs/service.ts`). The client stops computing it itself (`apps/client/src/api/runs.ts`).
- Dashboard: **Resume run** ("Pick up where it stopped. Free.") with "Available until <date>" only while `resumableUntil` is in the future (`RunStateCard.tsx`); hidden otherwise. The cancel confirm text and the MCP `cancel_run` description say the run ends Cancelled (not "partly done") and can be resumed for 7 days.
- `tools/list` returns exactly `whoami`, `start_run`, `get_run_status`, `list_runs`, `submit_sign_in_code`, `answer_questions`, `cancel_run`, `resume_run`. `POST /api/v1/runs/:id/retry`, `/continue` and `/publish/retry` answer 404.
- Specs: `resume.spec.ts` with `TestClock` (each refusal message, the 7-day edge, same run id, no second charge); `cancel.spec.ts` (with and without merged work, no notification); `mcp.spec.ts` (exact tool list); `CancelRun.spec.tsx` / `RunStateCard.spec.tsx` (button shown and hidden).

### Task 22: notifications, Needs you, `get_run_status`, phone task view (`apps/server/src/modules/notifications/`, `apps/server/src/mcp/tools/get-run-status.ts`, `apps/client/src`, parent R14, R16, R17)

- Notification kinds are exactly `input_needed`, `reminder`, `sign_in_needed`, `compute_80`, `pr_ready`, `demo_skipped`, `run_partial`, `run_failed`, `github_needed`, `daily_limit` (`packages/contracts/src/notifications.ts`). Remove any code, template (`email-template.ts`, `channels/push.ts`, `defaults.ts`), client item (`NotificationItem.tsx`) or spec for other kinds.
- "Needs you" (`pages/Notifications.tsx`, `components/NotificationBell.tsx`, `components/AppShell.tsx`) lists only open items: unread notifications of the needs-you kinds (`input_needed`, `reminder`, `github_needed`, `sign_in_needed`). The item is closed (`read_at` set) when its action is done: answering a question (`modules/questions/service.ts` `answerQuestions`) closes the `input_needed` and `reminder` notifications with that `question_id`; signing in closes the run's `sign_in_needed`; reconnecting GitHub closes the user's `github_needed`. The badge (`unreadCount` in `modules/notifications/service.ts`) counts only open needs-you items.
- `get_run_status` adds:
  - `end: { kind, cause, detail }`;
  - per slice, `sandbox: { job, state, restarts }` (`null` when the slice has none) and `publishState`;
  - `baselineFailures: [{ repo, tests }]`;
  - `compute.limitMs`;
  - a run-level `sandboxes: [{ job, sliceSeq, state }]`.

  Also add `statusLabel` (the dashboard label of the status, e.g. "Opening PRs"). `end` keeps its existing fields and adds `kind` and `cause`; `baselineFailures` is gathered from `run_repos.baseline_failures`; `sandbox.restarts` comes from `sandboxes.restarts`. Delete leftovers of removed features from its output (`publishing.failed`, `tasks[].retryVerdict`). The shape:

  ```json
  {
    "status": "opening_prs", "statusLabel": "Opening PRs",
    "end": { "kind": "ours", "cause": "opening_prs_deadline", "detail": "Failed: this was our fault. You weren't charged." },
    "slices": [{ "seq": 2, "sandbox": { "job": "slice", "state": "recovering", "restarts": 1 }, "publishState": "retrying" }],
    "baselineFailures": [{ "repo": "acme/api", "tests": ["auth.spec"] }],
    "compute": { "limitMs": 360000000 }
  }
  ```

- Phone and one-column layouts: today a task can't be opened there (`MobileTask` in `RunMobileSummary.tsx` is a plain list item). Tapping a task opens a full-screen task view (new `pages/run/TaskScreen.tsx`, reusing `TaskPanel.tsx`'s tabs): the graph with the task highlighted (`components/TaskGraph.tsx`, which already takes `selectedId`), then transcript, diff and the task's decisions, with a back button. It is a route, `/runs/:runId/tasks/:seq` (`apps/client/src/router.tsx`), so the browser's back works too. The run page (`RunMobileSummary.tsx`) stays a summary. Wide layouts keep the side panel.
- Settings › Runs shows autonomy "Ask me" / "Decide for me" only.
- Specs: notifications service spec (answering removes the item and decrements the count); `get-run-status` spec for each new field; `TaskScreen.spec.tsx` (opens on tap in one-column layout, back returns to the summary).

### Task 23: docs (`docs/`, parent R19)

- `docs/runs.md`: remove the "Implementation status" note and cover, as built:
  - the steps (start → sign-in → setup → plan → run → publish → end);
  - the 13 statuses and the transition table;
  - the 3 error kinds;
  - the deadline table;
  - the sandbox jobs and the Codex exception with the app lock;
  - the relay;
  - publishing (demo first, GitHub retries, the 401 hold, foreign commits);
  - cancel and resume;
  - the payment rule;
  - what the user can do at each step.
- Update `docs/architecture.md` (sandboxes per job, relay, watchdog, checkpoints, one publish path), `docs/data_models.md` and `docs/erd.md` (columns added and removed in 0019–0024+, removed tables), and `TESTING.md`. In `TESTING.md`, remove the retry instructions, and explain how to try resume, `crashSandbox`, `/_gx/kill-run`, `/_gx/clock/advance`, `/_gx/fail-pushes` and `/_gx/push-commit`.
- The six old PRDs (`docs/prd/run-retry.md`, `plans-and-prd-gate.md`, `pr-before-demo.md`, `stacked-slices.md`, `smarter-slice-separation.md`, `cloud-product.md`) already start with "Superseded by `docs/prd/run-redesign.md`."; keep them so. Remove the stale retry, Continue, Retry publishing, `publish_demo` and retry-hold passages from `docs/architecture.md` and `docs/data_models.md`, and fix `docs/erd.md` (no `slices.attempts`, `tasks.attempt`, `retry` question kind, "continued from" link or `run_repos.checks`; add `run_repos.baseline_failures`, the `sandboxes` job columns and `slice_repos.publish_failing_since`).

### Everywhere

- Follow `AGENTS.md`: targeted specs while working, `pnpm typecheck` and `pnpm test` once at the end.
- Every new deadline, retry wait and window uses `deps.clock`. No spec sleeps for real time.
- Every dev-only route (`/_gx/*`) exists only in the dev server and fake GitHub, never in production builds.
- No new required environment variables.

## Acceptance criteria

- [ ] `pnpm typecheck`, `pnpm lint` and `pnpm test` pass.
- [ ] `grep -rn "publishRepo\|slicePrs\|slice_prs" apps packages --include=*.ts --include=*.tsx` prints nothing.
- [ ] `grep -rn "publish_demo\|demo_deadline_at\|pr_publish\|demo_ready" apps packages --include=*.ts --include=*.tsx` prints nothing.
- [ ] `grep -rnE "pkill|fuser -k" apps/runner/src` prints nothing.
- [ ] The new migrations are numbered from `0024`, `0019`–`0023` are unchanged, and `pnpm --filter @graph-execution-cloud/db db:generate` produces no new file afterwards.
- [ ] A one-slice run's branch is `gx/<run id>` and its PR body has no "Slice" wording.
- [ ] A slice's PR opens with its demo in the body; one `pr_ready` per slice; no second body rewrite (T3).
- [ ] `demoFails: 2` gives "No demo: <reason>", one `demo_skipped` and a run that ends Done (T24).
- [ ] 3 × 502 pushes show "GitHub is having trouble, retrying", then the run ends Done (T15). Endless 502 plus 6 h gives Failed, refunded, and one `opening_prs_deadline` alert (T16).
- [ ] A revoked token gives Waiting for GitHub with **Reconnect GitHub**; reconnecting opens the PR and the run ends Done (T17).
- [ ] A foreign commit leads to `gx/<run id>-2` with the "changed by someone else" text, and the old branch keeps the commit (T18).
- [ ] A Claude subscription run with 2 slices has one sign-in, and no slice container holds `fake-claude-login` (T19). A lost main sandbox leads to Recovering, then Signing in, then Done (T20).
- [ ] `/anthropic/*` from a subscription run with no tunnel answers `503 relay_unavailable`.
- [ ] A Codex subscription run with 2 slices uses only the main sandbox; slice 1's demo and PR are done before slice 2 starts (T21).
- [ ] Cancel and resume keep the same run id and PR, and Usage counts one run (T13). After 7 days + 1 minute, resume answers `409 not_resumable` "This run was cancelled more than 7 days ago." and the button is gone (T14).
- [ ] Notification kinds are exactly the 10 listed; answering a question removes it from Needs you and from the badge count.
- [ ] `get_run_status` has `end.kind`, `end.cause`, per-slice `sandbox` and `publishState`, `baselineFailures` and `compute.limitMs`.
- [ ] In a one-column layout, tapping a task opens the full-screen task view.
- [ ] `tools/list` returns exactly the 8 tools (T23); `/retry`, `/continue` and `/publish/retry` answer 404.
- [ ] `docs/runs.md` covers every item of task 23 and has no "Implementation status" note; `grep -L "Superseded by" docs/prd/{run-retry,plans-and-prd-gate,pr-before-demo,stacked-slices,smarter-slice-separation,cloud-product}.md` prints nothing.

## Test plan

Every scenario starts the app as `TESTING.md` describes: `pnpm install`, then `pnpm dev` with `ENGINE=fake` (dashboard on 4200, server on 3000, fake GitHub on 4100, fake Anthropic on 4101). You sign up and connect GitHub as `octo-dev`, and runs go on `acme/api` unless a scenario says otherwise. API-key mode (`sk-ant-valid-dev` saved in Settings › AI access) is the default; T19 and T20 remove the key, and T21 uses Codex with no key. PRDs have the required headings plus the `<!-- gx-fake: … -->` scenario shown. Read "refunded" from `get_run_status` (`run.refunded`) and from the Usage page.

These are the parent PRD's cases that this work makes pass. Each step and expected result is the parent's, repeated here so the tester needs only this file.

### T3 — Sliced run, one PR per slice with its demo
- **Steps:** start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "parent": 1, "tasks": 1}], "slowTask": {"seq": 2, "ms": 60000}} -->`; watch the run page and fake GitHub's PRs.
- **Expected:** slice 1's PR opens, with its demo in the body, while slice 2 is still building, and the run stays Running the whole time. Slice 2's PR targets slice 1's branch. Both bodies have a Stack section listing both PRs. One `pr_ready` per PR, no `demo_ready`. The run ends Done.

### T13 — Cancel with work, then resume
- **Steps:** start a run with `<!-- gx-fake: {"tasks": 3, "slowTask": {"seq": 3, "ms": 300000}} -->`; after task 1 is merged, press Cancel run and confirm; then press **Resume run**.
- **Expected:** after the cancel, the run is Cancelled with a draft PR, no notification, and **Resume run** with "Available until <date 7 days later>". After resuming, the same run id goes Starting → … → Done and the same PR becomes ready. The Usage page shows one entry for the run.

### T14 — Resume window closes after 7 days
- **Steps:** start and cancel a run as in T13; `curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 604860000}'`; call MCP `resume_run` with the run id; open the run page.
- **Expected:** `409 not_resumable` with "This run was cancelled more than 7 days ago."; the page has no Resume button.

### T15 — GitHub errors are retried
- **Steps:** `curl -X POST localhost:4100/_gx/fail-pushes -H 'content-type: application/json' -d '{"count": 3, "status": 502}'`; start a run with `<!-- gx-fake: {"tasks": 1} -->`; advance the clock 1 minute at a time while it shows Opening PRs.
- **Expected:** the run shows Opening PRs with "GitHub is having trouble, retrying", then ends Done with its PR.

### T16 — Publishing gives up after 6 hours
- **Steps:** `curl -X POST localhost:4100/_gx/fail-pushes -H 'content-type: application/json' -d '{"count": 1000, "status": 502}'`; start a run with `<!-- gx-fake: {"tasks": 1} -->`; when it shows Opening PRs, advance the clock 6 h (`{"ms": 21600000}`).
- **Expected:** within 2 minutes the run ends Failed with "Failed: this was our fault. You weren't charged."; `refunded: true`; the server log has one `ops_alert` with `"check":"opening_prs_deadline"`.

### T17 — GitHub access lost
- **Steps:** start a run with `<!-- gx-fake: {"tasks": 1, "slowTask": {"seq": 1, "ms": 60000}} -->`; while it runs, `curl -X POST localhost:4100/_gx/revoke-tokens`; then reconnect GitHub in Settings › GitHub.
- **Expected:** after the revoke, the run stays Running until the task is merged, then shows Opening PRs, then Waiting for GitHub with **Reconnect GitHub** and no Retry publishing button. After reconnecting, the PR opens and the run ends Done.

### T18 — Branch changed by someone else
- **Steps:** start and cancel a run as in T13 so a draft PR exists; `curl -X POST localhost:4100/_gx/push-commit -H 'content-type: application/json' -d '{"repo": "acme/api", "branch": "gx/<run id>", "message": "manual edit"}'`; resume the run.
- **Expected:** the run opens a new PR on `gx/<run id>-2` whose body says "The branch `gx/<run id>` was changed by someone else, so this is a separate pull request."; `gx/<run id>` still has the "manual edit" commit.

### T19 — One sign-in, no login in slice sandboxes
- **Steps:** start the app with `SANDBOX_PROVIDER=docker` (TESTING.md › Real runs in Docker) and no Anthropic key saved; start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1}]} -->`; complete the fake sign-in; while slices run, `docker exec <slice container> sh -c 'env; grep -r fake-claude-login /work || true'`.
- **Expected:** one sign-in card for the whole run; slice agents' calls succeed; the `docker exec` prints no `fake-claude-login`; the run ends Done.

### T20 — Main sandbox lost
- **Steps:** start the app as in T19; start a run with `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}], "crashSandbox": {"job": "main", "times": 1}} -->`; sign in; when the page asks to sign in again, complete the fake sign-in.
- **Expected:** the run shows Recovering, then Signing in with "Sign in again to continue your run"; after signing in, the slice resumes and the run ends Done.

### T21 — Codex subscription run with two slices
- **Steps:** start the app (`pnpm dev` sets `FEATURE_CODEX=true`) with no OpenAI key saved; start a run with provider Codex and `<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "parent": 1, "tasks": 1}]} -->`; finish the fake Codex sign-in (`touch .data/fake-sign-in/<run id>.done`).
- **Expected:** `get_run_status` lists one sandbox, job `main`; slice 1 passes, its demo records and its PR opens before slice 2 starts building; the run ends Done.

### T22 — Compute budget and `get_run_status` fields
- **Steps:** start a run with `<!-- gx-fake: {"tasks": 2, "slowTask": {"seq": 2, "ms": 600000}} -->`; while task 2 runs, read `compute.limitMs` from `get_run_status` and advance the clock by 81% of it; then by another 20%.
- **Expected:** `get_run_status` has `compute.limitMs`, per-slice `sandbox` and `publishState`. After the first advance, a `compute_80` notification arrives. After the second, the run ends Partly done with "The run reached its compute limit", task 1's work is in a draft PR, `refunded: false`, and `end.kind` / `end.cause` are set.

### T23 — Removed surfaces
- **Steps:** open Settings › Runs; call MCP `tools/list`; `curl -X POST localhost:4200/api/v1/runs/<any run id>/retry -b 'gx_session=<cookie>'`.
- **Expected:** autonomy "Ask me" / "Decide for me" and no slices or PRD-check toggles; `tools/list` returns exactly the 8 tools; the retry route answers 404.

### T24 — Demo fails twice
- **Steps:** start a run with `<!-- gx-fake: {"tasks": 1, "demoFails": 2} -->`.
- **Expected:** the PR body says "No demo: fake demo failure"; one `demo_skipped` notification; the run ends Done.

### T27 — Needs you and the phone task view
- **Steps:** in Settings › Runs choose "Ask me"; start a run with `<!-- gx-fake: {"tasks": 2, "escalateTask": 1} -->`; open Needs you, note the badge count, answer the question; then set the browser to 390×844 and tap task 2 on the run page.
- **Expected:** after answering, the question is gone from Needs you and the badge count drops by one. On the phone width, tapping task 2 opens a full-screen view with the graph (task 2 highlighted), transcript, diff and decisions; back returns to the run summary.
