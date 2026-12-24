# E2E suite, the rest: AI usage limits, repo access, resume limits and the e2e suite

This continues the run "E2E suite: real scenarios that agents never run" (`run_01a236fc4939727ea63f027224d15b5b`, spec `docs/prd/e2e-suite.md`, grilling `docs/grill/e2e-tests.md`). That run ended `partial` when the owner's Claude subscription ran out of usage. Its slices 1 and 2 passed (PRs #75 and #76: E2B removed, old server e2e specs deleted, sign-in codes stored, boot grace period, dead worker locks freed). Its slice 3 finished only task 9, the schema and contracts: the `ai_unavailable` and `repo_access_lost` end reasons, `ai_waiting` / `ai_resumed` / `ai_unavailable` runner events, `waiting_for_ai_since` on runs and sandboxes, and `RunDetail.waitingForAiSince`. **This run starts from that branch (`gx/run_01a236fc4939727ea63f027224d15b5b-s3`), so all of that already exists. Build on it, don't redo it.**

> **For the agents of this run only.** AGENTS.md says "Don't write end-to-end tests". This run is the one exception: you write the suite in `apps/e2e/`, and you may run it with `GX_E2E=1` to check your work. The last task adds the lock (section R7), and from then on no agent writes or runs these tests again. Every other rule in AGENTS.md still applies: no `--skip-nx-cache`, targeted specs while working, and `pnpm test` plus `pnpm typecheck` once at the end.
>
> **Never run the real tier** (`pnpm e2e:real`, `GX_E2E_REAL=1`, the `real` Playwright project): it needs the owner's GitHub app, test repos, Claude key and Docker, and it opens real PRs. Write it and typecheck it, and check only that it skips without `GX_E2E_REAL=1` and fails at once when a variable is missing (run with every real variable unset). The owner runs it by hand.

## Problem

- **Running out of AI usage kills a run, and it can't be resumed.** In the run above, the Claude subscription hit its usage limit. Every agent call then failed. Each failure spent one of the task's 3 attempts (`MAX_TASK_ATTEMPTS` in `apps/runner/src/engine/restarts.ts`), the slice failed, the run ended `partial` with no end reason, `end_kind = work`, not refunded, and its checkpoints were deleted. `resumeRefusal` (`apps/server/src/modules/runs/resumable.ts`) only accepts `cancelled` / `user_cancelled`, so the owner couldn't resume when the usage came back. The tasks also showed no failure cause.
- Nothing in the runner or the server recognises an AI provider's 429, 529, 503 or a usage limit. The only 429 handling is for GitHub.
- A subscription's usage limit resets after hours (a 5-hour window, sometimes a weekly one), so a fixed 1-hour wait (the first spec's R4.4) isn't enough.
- The rest of the first spec isn't built yet: lost repo access (R4.5), resume limits (R4.6), setup refunds (R4.7), and the whole e2e suite (R1–R3, R7, R8).

## Goals

1. When the AI provider can't be reached, or the account is out of usage, agents wait instead of failing. No task attempt is spent, compute doesn't count, and the run page says why it waits and until when (R4.4).
2. When the wait would be too long, the run ends `cancelled` / `ai_unavailable` with its checkpoints kept, and the owner can **Resume** it for 7 days (R4.4).
3. Lost repo access holds the run like revoked GitHub (R4.5). Resume checks the start limits (R4.6). A failed setup is refunded (R4.7).
4. The e2e suite from the first spec: `apps/e2e` with the fake and real tiers, every scenario, the README and the lock (R1–R3, R7, R8).

## Workflow

```mermaid
flowchart TD
    Call["Agent calls the AI"] --> Answer{"Answer"}
    Answer -- "2xx" --> Work["Task goes on"]
    Answer -- "429 / 529 / 503 / 502,<br/>refused, usage limit" --> Classify["Runner: AI unavailable,<br/>no attempt spent"]
    Classify --> Reset{"Reset time known?"}
    Reset -- "yes, within 6 h" --> WaitReset["Wait until the reset + 1 min"]
    Reset -- "no" --> Backoff["Backoff 5 s ... 5 min,<br/>up to 1 h in all"]
    Reset -- "yes, over 6 h" --> End
    WaitReset --> Waiting["ai_waiting: compute paused,<br/>page: Waiting for the AI provider"]
    Backoff --> Waiting
    Waiting --> Probe{"AI answers again?"}
    Probe -- "yes" --> Resumed["ai_resumed: tasks restart,<br/>same attempt"]
    Resumed --> Work
    Probe -- "no, limit reached" --> End["ai_unavailable: cancelled,<br/>work published, checkpoints kept"]
    End --> Resume["Owner clicks Resume<br/>within 7 days"]
    Resume --> Work
```

## Decisions

| Decision | Why |
| --- | --- |
| This run's base is the slice 3 branch. Task 9's schema, contracts and migration `0037` are kept as they are, and nothing here adds a second migration for them. | They are done and passed review. A second migration would conflict. |
| A failure is "AI unavailable" when the provider answered 429, 529, 503 or 502, the connection was refused, reset or timed out, or the agent's output says the usage limit was reached. Any other failure is a normal task failure. | These are the provider's problems, not the task's. |
| An AI-unavailable failure never spends a task attempt and never raises an `OursError`. The task restarts from scratch at the same attempt number once the AI answers again. | The task didn't fail. Restarting is how `RestartingEngine` already re-runs tasks; this only stops it counting. |
| When the provider gives a reset time, the runner waits until that time plus 1 minute, if it is at most 6 hours away. Without a reset time, the runner backs off from 5 s, doubling up to 5 min, for up to 1 hour in all. | A subscription limit resets on its own schedule; a blind 1-hour wait ends runs that would finish 2 hours later. 6 hours covers the 5-hour window. |
| A reset more than 6 hours away (a weekly limit) ends the run at once as `ai_unavailable`. | Waiting days in a live sandbox costs us and tells the owner nothing. |
| While the run waits, `waiting_for_ai_since` is set and compute doesn't count. The sandboxes stay up. | The owner isn't charged for waiting, and the run picks up where it was without a restore. |
| `ai_unavailable` ends the run through the user-cancel path: `cancelled`, merged work published (drafts for unfinished slices), checkpoints kept 7 days, the stopped slices recorded in `openSlices`. `end_kind` is `none`, the same as a user cancel. | One path that already works and already keeps everything resume needs. Waiting time was never charged, so there is nothing to refund. |
| `resumeRefusal` accepts `cancelled` with `user_cancelled` or `ai_unavailable`. | That is the whole point: the owner resumes once their usage is back. |
| The reset time is stored on the run (`runs.ai_resets_at`, nullable) and shown on the page and in `get_run_status`. Resume is allowed before it, with a warning. | The owner knows when resuming will work. A warning, not a block, because the reset time can be wrong. |
| Every AI-unavailable failure keeps the provider's message (redacted) as the task's `failureCause` and in the run log. | The first run showed `failureCause: null`; the owner couldn't see why. |
| R4.5, R4.6, R4.7 and R1–R3, R7, R8 are as in the first spec, unchanged except where this spec says. Scenario H3 is replaced by H3 and H4 below. | They were decided in the grilling (`docs/grill/e2e-tests.md`). |

## Non-goals

- **No resume for runs that already ended `partial`.** The first run's checkpoints are gone; its remaining work is this run.
- **No change to `MAX_TASK_ATTEMPTS`, recovery counts or plan limits,** apart from the comment in R4.6.
- **No change to graph-execution (the engine package).** The runner works around it, as it already does for restarts.
- **No CI job** for the e2e suite, **no self-hosted sandbox host**, **client layout tests unchanged**: as in the first spec.
- **No egress allowlist on Docker sandboxes yet.** Until the self-hosted host exists, production has no outbound-network restriction on sandboxes; the README and `docs/deployment.md` must say so.

## User stories

- As a user on a Claude subscription, when my usage runs out mid-run, the run page shows **Waiting for the AI provider: your usage resets at 15:00**, and the run continues by itself after that, without losing work or attempts.
- As a user whose weekly limit ran out, the run stops as **cancelled**, its finished work is in PRs, and I click **Resume run** when my usage is back, within 7 days.
- As a user with an API key, when Anthropic is overloaded for 10 minutes, my run waits and finishes, and I'm not charged for the wait.
- As a user who deleted or renamed a repo mid-run, I see which repo was lost, and I have 7 days to fix it.
- As a user whose repo doesn't build, I see the failing command and its output, and I'm not charged.
- As the owner, I run `GX_E2E=1 pnpm e2e` and see every scenario pass, with the browser checking what a user would see. I run one scenario with `-g "B1"`.
- As an agent, I never run or edit the e2e suite. `pnpm test` and `pnpm typecheck` stay as fast as before.

## Requirements

### R4.4 Agents wait when the AI can't be reached or the usage ran out (C6, H3, H4)

**What exists** (task 9, on the base branch): `END_REASONS` has `ai_unavailable` (`packages/contracts/src/runs.ts`); the runner events `ai_waiting { status?, step? }`, `ai_resumed {}`, `ai_unavailable { waitedMs? }` (`packages/contracts/src/runner.ts`); `runs.waiting_for_ai_since` and `sandboxes.waiting_for_ai_since` (`packages/db/src/schema/runs.ts`, migration `0037`); `RunDetail.waitingForAiSince`; the end message for `ai_unavailable` in `apps/server/src/modules/runs/end-details.ts`; the Usage page label.

**Classify** (runner, new `apps/runner/src/ai-unavailable.ts`)
- `classifyAiFailure(text: string): { unavailable: true; status?: number; resetsAt?: Date } | { unavailable: false }`, a pure function with its own spec. `text` is a task failure's cause, an agent CLI's output tail or an error message.
- It returns `unavailable: true` for:
  - an HTTP status 429, 529, 503 or 502 in an API error (`API Error: 429`, `"type":"rate_limit_error"`, `"type":"overloaded_error"`, `status 529`, …);
  - `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `socket hang up`, `fetch failed`;
  - a usage-limit message: Claude Code's `Claude AI usage limit reached|<unix seconds>`, `You've hit your limit`, `usage limit reached`, `limit reached ∙ resets …` / `· resets …`; Codex's `You've hit your usage limit`, `usage_limit_reached`, `rate_limit_exceeded`;
  - `The run’s login relay is not connected.` (`RELAY_UNAVAILABLE_MESSAGE`).
- `resetsAt` comes from `|<unix seconds>`, a `resets_in_seconds` / `retry-after` value, or a `resets <time>` phrase (`3pm`, `3:30pm`, `15:00`, with an optional `(Europe/Berlin)`-style zone, else UTC; a time already past today means tomorrow). When nothing parses, it is undefined.
- Add fixtures with real-looking outputs of each kind under `apps/runner/src/agents/__fixtures__/ai-unavailable/`.

**Headers, where we see them**
- The gateway's LLM routes (`apps/server/src/egress/llm.ts`) and the login relay's tunnel (`apps/runner/src/relay/tunnel.ts`) see the provider's answer. On a 429, 529 or 503 they read `anthropic-ratelimit-unified-reset` (unix seconds), `retry-after` (seconds) or, for OpenAI, `x-ratelimit-reset-requests`, and record the reset:
  - the gateway, as `runs.ai_resets_at` for the calling run (the latest value wins; never earlier than now);
  - the tunnel, by sending a runner event `ai_limit { status, resetsAt? }` (add it to the runner contract) that the server stores the same way.
- They never log headers or bodies, as today: only method, path, status and the reset time.

**Wait** (runner)
- In `RestartingEngine` (`apps/runner/src/engine/restarts.ts`), a `task_failure` whose `cause` `classifyAiFailure` marks unavailable is recorded as AI-unavailable. In `planRetry`, a task whose latest failure is AI-unavailable restarts **without** incrementing its attempt, and its AI-unavailable cause is not added to `failureNotes`.
- Before starting the next engine run with such tasks, the engine waits (`AiWait`, new class next to `RestartingEngine`, using an injected clock and sleep so specs use fake timers):
  - reset known (from the failure text, or from `ai_resets_at` sent down in the runner config or long poll) and at most 6 h away: wait until it plus 1 minute;
  - unknown: back off 5 s, 10 s, … doubling, capped at 5 min per wait, until 1 h in all for this outage;
  - known and over 6 h away: stop waiting at once.
- Before each retry after a wait, it probes the provider with one tiny call (the same endpoint and credentials the agents use, through the gateway or the relay, `max_tokens: 1`). A probe that is AI-unavailable again counts as another wait round. A probe that answers starts the engine run.
- The same classification and wait apply to the runner's own agent calls (planner, setup agent, arbiter, conflict resolver, joint tester and fixer, demo agent: `apps/runner/src/agents/*.ts` via `cli-process.ts`): an AI-unavailable `AgentCliError` waits and retries the same call instead of failing the step. Engine-level reviewers and fixers fail inside the engine run and are covered by the engine-run retry above.
- Events: `ai_waiting { status, step }` when a wait starts (once per outage), `ai_resumed` when a probe answers, `ai_unavailable { waitedMs }` when it gives up. The runner then stops the engine (`hardStop`) and exits its run phase without a `finished` event; the server ends the run.

**Server**
- New column `runs.ai_resets_at` (`timestamptz`, nullable), in a new migration made with `pnpm --filter @graph-execution-cloud/db db:generate`. Add it to `docs/data_models.md` and `docs/erd.md`.
- `ai_waiting` sets the sandbox's `waiting_for_ai_since` (if not set) and the run's to the earliest of its live sandboxes'. `ai_resumed` clears the sandbox's and recomputes the run's. While the run's is set, compute doesn't count: the compute clock stops as it does for `waiting_for_you`, and starts again when it clears.
- The watchdog doesn't trip `silent` for a sandbox whose `waiting_for_ai_since` is set, as long as it still answers its heartbeat.
- `ai_unavailable` from any sandbox ends the run through `cancelRun`'s path (`apps/server/src/modules/runs/cancel.ts`), with `end_reason = ai_unavailable` instead of `user_cancelled`: building stops, merged work is published (drafts for unfinished slices), `openSlices` is recorded on the `run.status` event, checkpoints are kept. `endKindFor` returns `none` for it.
- The end message (`end-details.ts`) becomes, with `ai_resets_at` set: "The AI provider's usage limit was reached, and it resets at {time, the user's locale, with the date when not today}. Finished work is in the pull requests. Resume the run after that, within 7 days." Without it: "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days."
- `resumeRefusal` accepts `cancelled` with `user_cancelled` or `ai_unavailable`. `NOT_CANCELLED` stays the message for everything else. Resume clears `ai_resets_at` and both `waiting_for_ai_since` columns.
- The checkpoint purge (`apps/server/src/modules/maintenance/checkpoints.ts`) keeps an `ai_unavailable` run's checkpoints exactly like a `user_cancelled` one's. Add a spec for it.
- A task failure that the runner reports as AI-unavailable keeps its redacted cause in `tasks.failure_cause`; the task stays `not_started` (its attempt unchanged) while the run waits.
- `RunDetail` and `get_run_status` gain `aiResetsAt` (ISO or null). The MCP `get_run_status` message, while waiting: "Waiting for the AI provider" plus ", usage resets at {ISO}" when known.

**Run page** (`apps/client/src/pages/run/`)
- While `waitingForAiSince` is set, the status label is **Waiting for the AI provider**, with the line "Your AI usage resets at {time}. The run continues by itself." when `aiResetsAt` is set, or "The AI provider isn't answering. The run continues when it does." when not.
- On an `ai_unavailable` end, the end card shows the end message and the **Resume run** button (it already shows when `resumableUntil` is set). When `aiResetsAt` is in the future, the button's confirm says "Your usage resets at {time}. Resuming before that will wait again."

### R4.5 Lost repo access holds the run like revoked GitHub (F6)

- When publishing or cloning gets a 404 for the repo, or a 403 for missing push access, the repo is held like a revoked connection, with hold reason `repo_access_lost` and the repo's full name.
- The page shows: **We lost access to `<owner/repo>`. Restore access within 7 days to get your PRs.**, with a **Try again** button.
- **Try again** (`POST /api/runs/:id/retry-github`) and an hourly check both run `resume_publishing` once access works again.
- The 7-day end, the reminders and the refund are the same as for `github_revoked`. The end reason is `repo_access_lost` (already in `END_REASONS`, with its end message).

### R4.6 Resume checks the start limits (D2b)

- `resume.ts` calls the same in-transaction checks as start: `active_run_limit`, `no_hours`, and `low_hours` with `acceptLowHours`.
- It returns the same status codes and messages as start.
- Add the comment `// Pro and Max are disabled for now.` next to those plans in `modules/usage/limits.ts`. Their values don't change.

### R4.7 Setup failure is refunded (G2)

- Change `endKindFor` so that `setup_failed` is refunded.
- The message still says the repo is the user's to fix, and still shows the failing command and its output.
- Change the end message from charged to "You weren't charged."

### R1. The `apps/e2e` project

**Package and scripts**
- Package `@graph-execution-cloud/e2e` with `"nx": { "name": "e2e" }`.
- Dependencies: `@playwright/test` (the version `apps/client` uses), `@graph-execution-cloud/testing`, `@graph-execution-cloud/db` and `@graph-execution-cloud/contracts`.
- Nx targets, defined in `package.json`:
  - `e2e`: `playwright test --project=fake`;
  - `e2e-real`: `playwright test --project=real`.

  Neither is cached (`"cache": false`). There is no `test` target.
- `typecheck` stays inferred, so that `pnpm typecheck` covers the suite.
- Root `package.json` scripts: `"e2e": "nx run e2e:e2e"` and `"e2e:real": "nx run e2e:e2e-real"`. Neither sets `GX_E2E`.

**Layout**

```
apps/e2e/
  README.md
  playwright.config.ts      projects: fake, real; workers from GX_E2E_WORKERS (default 2); trace off unless GX_E2E_TRACE=1
  src/
    gate.ts                 test.skip(!process.env.GX_E2E, 'Set GX_E2E=1 to run the e2e suite (see apps/e2e/README.md)')
    stack.ts                startStack(): DB + server child + fakes + Vite; restart(), stop()
    faults.ts               killSandbox, killServer, advanceClock, github/anthropic fault helpers
    pages/                  page objects: SignUpPage, NewRunPage, RunPage
    fake/<group>-<topic>.e2e.ts
    real/happy.e2e.ts
  .auth/                    real-tier GitHub session (in .gitignore)
```

**The gate**
- Every spec file calls the gate from `src/gate.ts` first.
- Without `GX_E2E=1`, Playwright reports every test as skipped and exits 0.
- The real project also skips without `GX_E2E_REAL=1`. It fails at once, naming the missing variable, if any variable from R3 is missing.

**`startStack()` (fake tier)**
- Creates its own Postgres database from the migrated template, with `packages/testing` `postgres.ts`.
- Starts fake GitHub, fake Anthropic and fake OpenAI on free ports.
- Starts the server as a child process (`apps/server/src/dev.ts`, or a small e2e entry next to it) with:
  - `ROLE=all`, `SANDBOX_PROVIDER=local`, `ENGINE=fake`, `GITHUB_MODE=fake`;
  - an advanceable clock, and the dev routes turned on.
- Starts Vite for `apps/client` on a free port, pointed at that server.
- Returns `{ baseURL, apiURL, db, github, anthropic, openai, restart(opts), stop() }`.

**Restarts**
- `restart({ downMs, signal })` sends `signal` (default `SIGTERM`; `SIGKILL` simulates a hard kill) to the server only. Runner processes and the fakes keep running.
- While the server is down, the clock moves forward by `downMs`.
- The new server starts with `GX_CLOCK_START` set to the old clock plus `downMs`.
- `restart` returns once `/health` answers.

**Fault helpers** (`src/faults.ts`). They reuse what already exists:
- the fake engine scenario, in the PRD as `<!-- gx-fake: {...} -->`, with `crashSandbox`, `failTask`, `slowTask`, `demoFails`, `clarify`, `baseConflict`, `baselineFailingTests` and `slices`;
- `/_gx/kill-run` and `/_gx/clock/advance`;
- fake GitHub's `/_gx/revoke-tokens`, `/_gx/fail-pushes` and `/_gx/push-commit`.

  They add whatever is missing:
- `killSandbox(runId, { job, sliceSeq })`: kills one sandbox's process, not the whole run;
- `hangSandbox(...)`: sends SIGSTOP, so the sandbox is alive but silent;
- fake GitHub `/_gx/delete-repo`, `/_gx/remove-push-access` and `/_gx/fail-api {status, untilMs}` (5xx);
- fake Anthropic and fake OpenAI `/_gx/fail {status: 429|529|503, untilMs, resetAt?, message?}` (`resetAt` sets `anthropic-ratelimit-unified-reset` / `retry-after`; `message` sets the error body, e.g. a usage-limit text).

  All of these routes exist only in the fakes and the dev server.

**Browser checks**
- Every scenario signs up through the UI (taking the verification link from the outbox file), connects fake GitHub, starts the run, and checks the run page:
  - the status label;
  - the slice and recovering labels;
  - PR links;
  - the end message.
- The tests wait on page text or API state with `expect.poll` or `toHaveText`. A test never sleeps for a fixed time.

### R2. Fake-tier scenarios

Every row is one Playwright test, named `<ID> <title>` so that `-g "<ID>"` selects it. Every test ends by checking the run page and the run's final row in the DB (`status`, `end_reason`, refund).

| ID | Scenario | Expected |
| --- | --- | --- |
| A1 | One-slice run with an API key | Plans, builds, 1 PR opens, `done`; the page shows the PR link |
| A2 | Sliced run: 2 parallel root slices and a child | The roots build at the same time in separate sandboxes; the child waits for its parent; stacked PRs; `done` |
| A3 | Multi-repo run (2 repos) | One PR per repo per slice; the joint tests run; `done` |
| A4 | Claude subscription run | The page shows the sign-in link; a wrong code is rejected; the right code reaches `running`; slices call Claude through the relay; `done` |
| A5 | Codex subscription run | Device code shown; everything builds in the main sandbox; `done` |
| A6 | Task approval | Waits in `waiting_for_you`; feedback adds a task and a new approval; approve → `done` |
| B1 | Slice 1 passed, the slice 2 sandbox is killed mid-build | The page shows "Recovering slice 2"; slice 2 restarts from its checkpoint and passes; slice 1's PR is unchanged; `done` |
| B2 | The slice 2 sandbox dies 3 times | Slice 2 fails as our fault; its children are skipped; the other slices finish; `partial`, refunded |
| B3 | The main sandbox dies during setup, planning and building (one test each) | `recovering`, then continues from the checkpoint; on the 3rd death: `failed`, "our fault", refunded |
| B4 | The main sandbox dies on a Claude subscription run | The page asks to sign in again; after the code, the run continues to `done` |
| B5 | The demo sandbox dies twice | The PR says "No demo"; the run still ends `done` |
| B6 | A slice sandbox dies after its bundles were saved | The slice counts as finished; nothing is rebuilt |
| B9 | A sandbox hangs (SIGSTOP) | After 2 min of test-clock time it is replaced; the run finishes |
| C1 | Short deploy (SIGTERM, down 30 s) while building | No sandbox is replaced; no task attempt is used; `done` |
| C2 | Long deploy (down 5 min) while building, and the same while waiting for an answer | No sandbox is replaced, no sign-in is asked for, no attempt is used; `done` |
| C3 | Hard kill (SIGKILL) while a PR is publishing | After the restart, the publish finishes within 2 min of test-clock time; `done` |
| C5 | Deploy right after the user pastes the sign-in code | The code is used after the restart; the run reaches `running`; no row is left in `sign_in_codes` |
| C6 | Deploy while API-key agents are calling the AI | The task carries on; its attempt count is unchanged |
| C7 | Deploy while the run waits for an answer; the answer is given after the restart | The run continues to `done` |
| C8 | A migration applied by the restart while runs are active (the test adds a no-op migration in a temporary migrations folder) | Active runs continue to `done` |
| D1 | Cancel in each phase: signing in, setup, planning, waiting, building, opening PRs (one test each) | Building stops; merged work becomes PRs (draft for unfinished slices); `cancelled`; the page offers Resume |
| D2 | Resume a cancelled run | Continues from its checkpoint; stopped slices are reopened; `done` |
| D2b | Resume at the active-run limit, with no hours left, or with 2 h or less left | Refused, with the same messages as start (`active_run_limit`, `no_hours`, `low_hours`) |
| D4 | A question is never answered | When the window closes, the recommended option is applied and the run continues |
| D5 | An approval is never answered | `cancelled` / `approval_expired`, refunded; no Resume |
| D7 | Start at the active-run limit (Free: 3), with no hours, or with 2 h or less left | The page shows the limit message; no run is created |
| D8 | Two runs on the same repo at once, by one user and by two users | Separate branches and PRs; both `done`; one run's saved setup doesn't break the other |
| D9 | Close the page mid-run, then open it again later | The run page shows the current status and history |
| E1 | Hours run out while building | Building stops; merged work is published; `partial` / `compute_limit`, charged |
| E2 | Hours run out while the run is waiting or planning | It stops as soon as it starts building, with the same end as E1 |
| E3 | 80% of the hours used | One `compute_80` notification that day, not two |
| F1 | GitHub access revoked mid-run, then reconnected | `waiting_for_github`; the page asks to reconnect; reconnecting publishes the PRs; `done` |
| F2 | Access revoked and never reconnected | Reminders on days 1, 3 and 6; on day 7: `partial` / `github_revoked`, refunded |
| F3 | GitHub returns 5xx while opening PRs (1 h, then until gx gives up) | Recovers after 1 h and ends `done`; the endless case ends `failed` after 6 h of test-clock time, refunded |
| F4 | Someone pushes to the gx branch | gx doesn't force-push; the PR is opened from `<branch>-2` with an explanation |
| F5 | A parent slice's commit was deleted | The child PR stacks on the base branch |
| F6 | The repo is deleted, or push access removed, mid-run | Held as `repo_access_lost`; the page names the repo; after access is restored and **Try again** is clicked, the PRs open |
| G1 | A task fails all 3 attempts | The slice fails with a draft PR; its children are skipped; its siblings finish; `partial`, charged |
| G2 | The repo doesn't install | `failed` / `setup_failed`; the page shows the command and its output; refunded |
| G4 | A parent slice changed after its child started | The child merges it with the conflict resolver; `done` |
| G5 | Tests already fail before the run starts | The run doesn't blame itself; the PR lists them as already failing; `done` |
| H3 | The AI returns 429/529 with no reset time for 10 min, and in a second test for over 1 h | 10 min: "Waiting for the AI provider", compute paused, then `done` with no attempt used. Over 1 h: `cancelled` / `ai_unavailable`, merged work published, Resume offered; Resume then reaches `done` |
| H4 | A Claude subscription run whose usage runs out: the fake Anthropic answers 429 with `anthropic-ratelimit-unified-reset` 2 h ahead, and in a second test 3 days ahead | 2 h: the page shows "Your AI usage resets at …"; advance the clock past the reset; the run continues to `done` with no attempt used and no compute counted for the wait. 3 days: `cancelled` / `ai_unavailable` at once, the end message names the reset time, Resume offered |

### R3. The real tier

- **Runs:** A1, A2, A3 and A4 from R2, against real services, in one file: `src/real/happy.e2e.ts`.
- **Needs:**
  - Docker running locally, and the runner image built with `pnpm sandbox:image`;
  - the server started with `SANDBOX_PROVIDER=docker ENGINE=real GITHUB_MODE=real`.
- **Variables.** It fails at once, naming the missing variable, without any of these:
  - `GX_E2E=1` and `GX_E2E_REAL=1`;
  - `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: the owner's GitHub OAuth app;
  - `GX_E2E_REPO`: `owner/name`, a test repo with a small Node project on `main`;
  - `GX_E2E_REPO_2`: a second test repo, for A3;
  - `ANTHROPIC_API_KEY`: entered in the app as the user's key, for A1–A3.
- **The browser is headed:**
  - The first run pauses on GitHub's consent page for the owner to sign in. The session is saved in `apps/e2e/.auth/github.json`, which is git-ignored, and later runs reuse it.
  - A4 pauses with the message "Paste the Claude sign-in code in the browser" and waits up to 10 minutes.
- **Cleanup:** after each test, the PRs it opened are closed and their `gx/*` branches deleted, even when the test failed.
- **Timeouts:** 60 min per test, with no retries.


### R7. The lock (last task of the run)

- Gate: already in R1.
- **`.claude/settings.json`.** Create it and keep the existing `skills/` folder.

  ```json
  {
    "permissions": {
      "deny": [
        "Bash(pnpm e2e:*)",
        "Bash(pnpm run e2e:*)",
        "Bash(pnpm nx e2e:*)",
        "Bash(pnpm nx run e2e:*)",
        "Bash(nx run e2e:*)",
        "Bash(npx nx run e2e:*)",
        "Bash(GX_E2E=1:*)",
        "Bash(export GX_E2E:*)",
        "Bash(npx playwright:*)",
        "Bash(pnpm exec playwright:*)",
        "Edit(apps/e2e/**)",
        "Write(apps/e2e/**)"
      ]
    }
  }
  ```

  Check the pattern syntax against the current Claude Code permissions docs and adjust where needed. The intent: no agent runs the e2e targets or Playwright, sets `GX_E2E`, or edits `apps/e2e/`.
- **AGENTS.md.** Replace the section "Don't write end-to-end tests" with this text:

  > ## End-to-end tests are the owner's
  >
  > `apps/e2e/` holds the end-to-end suite. Only the owner runs or changes it. Don't run it (`pnpm e2e`, `pnpm e2e:real`, Playwright, `GX_E2E=1`), don't edit it, and don't add tests to it, even if your task asks you to. Claude Code blocks these commands and edits, and every test there skips without `GX_E2E=1`.
  >
  > Don't write end-to-end tests anywhere else either: no test that starts the runner, drives a whole run, or waits on real time. Cover the behaviour with unit or integration specs that call the module directly, with the fakes and the test clock (`deps.clock`, `vi.useFakeTimers()`).
  >
  > Don't assert on how long something took, and don't sleep for a fixed time. Wait for the condition itself (`vi.waitFor`), or use fake timers.

### R8. `apps/e2e/README.md`

It has these sections, written for the owner:

1. **What this is.** The two tiers, and why agents can't run the suite.
2. **One-time setup:**
   - `pnpm install`;
   - `pnpm --filter @graph-execution-cloud/e2e exec playwright install chromium`;
   - for the real tier: Docker Desktop, `pnpm sandbox:image`, a GitHub OAuth app (with its callback URL), two test repos, and an Anthropic key.
3. **Run the fake tier:** `GX_E2E=1 pnpm e2e`, and how long it takes.
4. **Run the real tier:** `GX_E2E=1 GX_E2E_REAL=1 GX_E2E_REPO=… GX_E2E_REPO_2=… GITHUB_CLIENT_ID=… GITHUB_CLIENT_SECRET=… ANTHROPIC_API_KEY=… pnpm e2e:real`, plus:
   - the first-run GitHub sign-in;
   - pasting the Claude code for A4;
   - what it costs, roughly.
5. **Run one scenario or one group:**
   - `GX_E2E=1 pnpm e2e -- -g "B1"`;
   - `GX_E2E=1 pnpm e2e -- src/fake/b-sandbox.e2e.ts`;
   - `--headed`, `--debug`, and `GX_E2E_TRACE=1` with `npx playwright show-trace`.
6. **Variables.** A table of every variable from R1 and R3, with its default.
7. **The scenario list.** The ID table from R2, with a "real tier" column.
8. **When a test fails:**
   - where the logs are: server log, `runner.log` per sandbox, Playwright report and trace;
   - how to keep the stack running after a failure (`GX_E2E_KEEP=1`).
9. **Changing the suite.** Agents are blocked, so the owner edits `apps/e2e/` by hand. To let Claude Code help in a session, add an `allow` override for that session in `.claude/settings.local.json` and remove it afterwards.
10. **Known gaps.** The scenarios dropped in the grilling, and that sandboxes have no egress allowlist until self-hosting.


## Test plan

**End-to-end**
- The fake-tier scenarios in R2 are the end-to-end test plan. Each has an ID, a scenario and the expected result, and each is checked in the browser and in the DB.
- The real tier (A1–A4, R3) is written but not run by agents. The owner runs it by hand.

**Unit and integration specs**, in the usual `pnpm test` projects and following AGENTS.md:

| Change | What its specs check |
| --- | --- |
| R4.4 classify | `classifyAiFailure` on every fixture: 429, 529, 503, 502, connection errors, Claude and Codex usage-limit texts, the relay message → unavailable, with `resetsAt` parsed from `\|<unix>`, `resets 3pm`, `resets 15:00 (Europe/Berlin)`; a test failure, a type error, a 401 and a 400 → not unavailable. |
| R4.4 wait | With fake timers: an AI-unavailable task failure restarts the task at the same attempt with no failure note; the backoff is 5 s, 10 s, … capped at 5 min and gives up after 1 h; a reset 2 h ahead waits until it plus 1 minute; a reset 7 h ahead gives up at once; the probe decides between another round and the restart; the events are `ai_waiting` once, then `ai_resumed` or `ai_unavailable`. A planner call that fails with a 429 waits and retries instead of failing the step. |
| R4.4 headers | The gateway and the tunnel read `anthropic-ratelimit-unified-reset` and `retry-after` on 429/529/503 and record `ai_resets_at`; they never log headers. |
| R4.4 server | `ai_waiting` / `ai_resumed` set and clear `waiting_for_ai_since` and pause and restart compute; the watchdog doesn't trip `silent` while waiting; `ai_unavailable` ends the run `cancelled` / `ai_unavailable` with `openSlices`, `end_kind = none`, published work and kept checkpoints; `resumeRefusal` accepts it; resume clears the AI columns and reopens the stopped slices; the end message with and without `ai_resets_at`. |
| R4.4 client | The status label and line while waiting, with and without `aiResetsAt`; the Resume confirm before the reset. |
| R4.5 | A 404 or 403 on publish or clone holds the run as `repo_access_lost`; **Try again** and the hourly check resume publishing; the 7-day end is refunded. |
| R4.6 | Resume returns `active_run_limit`, `no_hours` and `low_hours` like start. |
| R4.7 | `setup_failed` is refunded, and the end message says "You weren't charged." |

## Acceptance criteria

**AI usage limits and outages**
- [ ] While the AI returns 429, the run shows "Waiting for the AI provider", compute doesn't count, and the task's attempt count doesn't change.
- [ ] A 429 with `anthropic-ratelimit-unified-reset` 2 h ahead shows "Your AI usage resets at {time}", and the run continues by itself after that time, to `done`.
- [ ] A reset more than 6 h ahead ends the run at once as `cancelled` / `ai_unavailable`, and the end message names the reset time.
- [ ] After 1 h of waiting with no reset time, the run ends `cancelled` / `ai_unavailable`.
- [ ] An `ai_unavailable` run has `resumableUntil` set, keeps its checkpoints, and `POST /api/v1/runs/:runId/resume` (and MCP `resume_run`) resumes it, reopening the slices it stopped.
- [ ] A task that failed because of the AI shows the provider's message as its failure cause.
- [ ] `get_run_status` carries `aiResetsAt`.

**Other behaviour changes**
- [ ] A deleted repo mid-run holds the run as `repo_access_lost`, and the run page shows the repo name and **Try again**.
- [ ] Resuming at the active-run limit returns `409 active_run_limit`. Resuming with no hours left returns `429 no_hours`.
- [ ] A `setup_failed` run is refunded, and its page says "You weren't charged."
- [ ] `modules/usage/limits.ts` has the comment `// Pro and Max are disabled for now.`

**Isolation**
- [ ] `pnpm test` runs no spec from `apps/e2e/`.
- [ ] `pnpm typecheck` covers `apps/e2e` and passes.
- [ ] `pnpm e2e` without `GX_E2E` reports every test as skipped and exits 0.
- [ ] `GX_E2E=1 pnpm e2e` runs every R2 scenario, and all of them pass.
- [ ] Every R2 test checks the run page in a browser, and none uses a fixed sleep.
- [ ] `GX_E2E=1 pnpm e2e -- -g "B1"` runs only B1.

**Real tier**
- [ ] `GX_E2E=1 pnpm e2e:real` without `GX_E2E_REAL` skips everything.
- [ ] With `GX_E2E_REAL=1` and a variable missing, it fails at once, naming that variable.
- [ ] `src/real/happy.e2e.ts` covers A1–A4 as in R3, including cleanup of the PRs and branches it opens, and typechecks. Agents don't run it against real services: the owner checks it by hand.

**Lock**
- [ ] `.claude/settings.json` holds the deny rules from R7, and keeps the existing `skills/` folder working.
- [ ] A Claude Code session in the repo is refused `pnpm e2e` and refused an edit to `apps/e2e/README.md`.
- [ ] AGENTS.md has the new section from R7, and the old "Don't write end-to-end tests" section is gone.
- [ ] `apps/e2e/README.md` exists with the 10 sections from R8.
