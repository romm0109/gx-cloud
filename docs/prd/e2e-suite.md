# E2E suite: real scenarios that agents never run

Source: the grilling in `docs/grill/e2e-tests.md`. It has 24 decisions, all confirmed by the user. This spec covers three things: the e2e suite itself, the behaviour changes some scenarios need, and the removal of E2B.

> **For the agents of this run only.** AGENTS.md says "Don't write end-to-end tests". This run is the one exception: you write the suite in `apps/e2e/`, and you may run it with `GX_E2E=1` to check your work. The last task adds the lock (section R7), and from then on no agent writes or runs these tests again. Every other rule in AGENTS.md still applies: no `--skip-nx-cache`, targeted specs while working, and `pnpm test` plus `pnpm typecheck` once at the end.
>
> **Never run the real tier** (`pnpm e2e:real`, `GX_E2E_REAL=1`, the `real` Playwright project): it needs the owner's GitHub app, test repos, Claude key and Docker, and it opens real PRs. Write it and typecheck it, and check only that it skips without `GX_E2E_REAL=1` and fails at once when a variable is missing (run with every real variable unset). The owner runs it by hand.

## Problem

- Nothing tests a whole run under real failure. Today's 9 server "e2e" specs (`apps/server/test/e2e/`) cover the start of a run and sign-in. None covers:
  - a sandbox dying;
  - the server restarting;
  - cancel or resume;
  - GitHub failing;
  - the hours limit;
  - several slices building.
- Those 9 specs also run inside `pnpm test`, so they slow down every agent's validation step and fail under load.
- The owner wants a suite of real scenarios that they run on their own, and that agents can neither run nor change.
- Some of the wanted behaviours don't exist yet:
  - **Deploys:** a deploy should be invisible to users. Today a deploy longer than 2 minutes replaces healthy sandboxes, and a pasted sign-in code is lost.
  - **AI provider limits:** rate limits and outages burn task attempts.
  - **Repo access:** a repo the user lost access to fails with no clear message.
  - **Resume:** resume skips the plan limits.
  - **Setup:** a repo that doesn't build is charged for its setup time.
- E2B is going away: sandboxes will be self-hosted (Docker now; AWS or OpenShift later).

## Goals

1. Create a new Nx project, `apps/e2e`, with two tiers:
   - **fake**: every scenario in this spec, with a fake AI and a fake GitHub;
   - **real**: 4 happy paths with real GitHub, real Claude and Docker sandboxes.

   Both tiers drive the web app in a real browser for every scenario.
2. Agents can't use the suite:
   - it is outside `pnpm test` and `nx test`;
   - every test skips unless `GX_E2E=1` is set;
   - `.claude/settings.json` deny rules block running it and editing it;
   - a note in AGENTS.md explains all this.
3. Add `apps/e2e/README.md`, telling the owner how to run each tier, one scenario, or one group, and what each needs.
4. Make the behaviour changes the scenarios need (R4).
5. Remove E2B from the code and the docs, and make Docker the sandbox provider everywhere (R5).
6. Delete the old server e2e specs, and move MCP OAuth to a normal integration spec (R6).

## Workflow

```mermaid
flowchart TD
    Owner["Owner runs<br/>GX_E2E=1 pnpm e2e"] --> Gate{"GX_E2E=1 set?"}
    Agent["Agent runs<br/>pnpm test / typecheck"] --> Normal["server, runner, client... specs"]
    Agent -. "pnpm e2e / edit apps/e2e" .-> Deny["Blocked by<br/>.claude/settings.json"]
    Gate -- no --> Skip["Every test skipped"]
    Gate -- yes --> Tier{"Tier"}
    Tier -- "pnpm e2e" --> Fake["Fake tier: all scenarios"]
    Tier -- "pnpm e2e:real<br/>+ GX_E2E_REAL=1" --> Real["Real tier: A1-A4"]
    Fake --> Stack["Per spec file: own Postgres DB,<br/>server child process, fake GitHub/AI,<br/>local runner processes, Vite client"]
    Real --> RealStack["Server + Docker sandboxes,<br/>real GitHub test repos, real Claude"]
    Stack --> Browser["Playwright drives the run page<br/>and checks API + DB"]
    RealStack --> Browser
    Stack --> Faults["Faults: gx-fake scenario, fake GitHub /_gx,<br/>kill sandbox, restart server, advance clock"]
```

## Decisions

| Decision | Why |
| --- | --- |
| The suite is its own Nx project, `apps/e2e`, run by Playwright. Its targets are `e2e` and `e2e-real`, and there is no `test` target. | `pnpm test` (`nx run-many -t test`) never picks it up. Playwright drives both the browser and the HTTP checks. |
| Every test skips unless `GX_E2E=1` is set. The real tier also needs `GX_E2E_REAL=1`. The root scripts don't set these variables. | An agent that finds the target still runs nothing, unless it sets the variable on purpose. |
| Deny rules in `.claude/settings.json` block running the suite and editing `apps/e2e/**`. | This is a hard block for Claude agents. The gate covers Codex agents, which don't read this file. |
| The lock is added by the last task of this run. | Agents have to run their tests to check them, so the lock can only go on once the suite works. |
| Two tiers. The fake tier holds every scenario; the real tier holds the 4 happy paths A1–A4. | Fakes are free and repeatable and can force any failure. The real tier proves that the real services work together. |
| Every scenario also checks the run page in the browser. | Owner's decision. It is slower and flakier than API-only checks, which is acceptable because only the owner runs the suite. |
| In the fake tier, each spec file starts its own stack (a database, a server child process, fakes and Vite), and the tests in a file run one after another. | Restarts and clock moves in one file can't affect another file. |
| A server restart in a test kills the server child process and starts it again on the same database. Runner processes keep running. | That is a real deploy: only the web API and the worker redeploy, and sandboxes stay up (decision 22). |
| Time passes through `POST /_gx/clock/advance`. A restart passes the clock on with `GX_CLOCK_START`. | Scenarios that cover hours or days run in seconds, and the clock survives the restart. |
| No test for behaviour that is broken today, unless this spec fixes it. | Decision 2: "start fresh". |
| E2B is deleted from the code and the docs. `docker` is the sandbox provider for production. | Owner's decision: sandboxes will be self-hosted. |
| A pasted sign-in code is stored encrypted in the DB and deleted as soon as the runner takes it. If nobody takes it, it is deleted after 10 minutes. | Decision 5: a code survives a deploy, and no code stays stored for long. |
| When the AI can't be reached, a task attempt is not spent. Agents wait, for up to 1 hour. | Decisions 6, 15 and 16. |
| When the run gives up waiting for the AI, it ends like a user cancel (`cancelled` / `ai_unavailable`): merged work is published and the run can be resumed for 7 days. | Decision 15 ("resumable"). This reuses one existing path instead of adding a new state. |
| A deleted repo, or lost push access, holds the run exactly like revoked GitHub access, under the hold reason `repo_access_lost`. | Decision 14: one behaviour for every "we can't reach your repo" case. |
| After the server boots, there is a grace period with no sandbox trips. Old worker locks are freed on boot. | Decisions 4 and 9: long deploys are invisible. |

## Non-goals

- **No CI job.** The owner runs the suite by hand. A CI job comes later.
- **No tests for scenarios that were dropped** in the grilling. The list is under "Dropped" in `docs/grill/e2e-tests.md`. Examples: a paused sandbox that can't resume, and a sandbox dying during a cancel.
- **No self-hosted sandbox host.** This spec doesn't set up AWS or OpenShift, and doesn't add an egress allowlist or a 48 h lifetime to the Docker provider.

  **Until the self-hosted host exists, production has no outbound-network restriction on sandboxes.** The README and `docs/deployment.md` must say so.
- **Client layout tests stay as they are.** The Playwright layout specs in `apps/client/e2e/` are unchanged.
- **No change to recovery counts, retry counts or plan limits,** apart from the comment in R4.6.

## User stories

- As the owner, I run `GX_E2E=1 pnpm e2e` and see every scenario pass, with the browser checking what a user would see.
- As the owner, I run a single scenario, for example `GX_E2E=1 pnpm e2e -- -g "B1"`, while I'm debugging.
- As the owner, I run the real tier before a release with my own GitHub test repos and Claude key. I paste the sign-in code when the test asks.
- As an agent, I never run or edit the e2e suite. `pnpm test` and `pnpm typecheck` stay as fast as before.
- As a user with an active run, I notice nothing when gx Cloud deploys, even if the server is down for 5 minutes.
- As a user, when the AI provider is overloaded, my run shows "Waiting for the AI provider" and continues afterwards, without losing work.
- As a user who deleted or renamed a repo mid-run, I see which repo was lost, and I have 7 days to fix it.
- As a user whose repo doesn't build, I see the failing command and its output, and I'm not charged.

## Requirements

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
- fake Anthropic and fake OpenAI `/_gx/fail {status: 429|529|503, untilMs}`.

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
| H3 | The AI returns 429/529 for 10 min, and in a second test for over 1 h | 10 min: "Waiting for the AI provider", then `done` with no attempt used. Over 1 h: `cancelled` / `ai_unavailable`, merged work published, Resume offered |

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

### R4. Behaviour changes

The rest of the codebase gets these with unit or integration specs, as normal; the AGENTS.md rules apply. Each one also lists the e2e scenario that checks it.

**R4.1 A sign-in code survives a deploy** (C5)
- New table `sign_in_codes`:

  | Column | Type |
  | --- | --- |
  | `id` | uuid |
  | `run_id` | |
  | `ciphertext` | bytea |
  | `key_version` | int |
  | `created_at` | |
  | `expires_at` | `created_at` + 10 min |

  The code is encrypted with `lib/crypto.ts`, the same as stored keys.
- `submit_sign_in_code` inserts a row, then NOTIFYs as today.
- The runner's long poll reads pending rows for its run, so a restart loses nothing.
- The row is deleted when the runner acknowledges the code, whether it was accepted or rejected.
- A cron job deletes expired rows.
- Codes are never logged.
- Update the comment in `modules/sign-in/relay.ts`, which says codes are never stored.

**R4.2 Grace period after boot** (C1, C2, C3)
- New config `BOOT_GRACE_SECONDS`, default 180.
- For that long after the worker starts, the watchdog doesn't trip `silent`, `exited`, `hello_timeout`, `relay_down`, `no_worker` or `slice_no_worker`.
- After the grace period, `silent` counts quiet time only from the moment the server booted. A sandbox that was quiet only because the server was down isn't replaced.
- The runner retries hello for up to 30 min instead of about 2 min.

**R4.3 Free locks left by a killed worker** (C3)
- Each worker process records its Graphile worker id and a heartbeat every 30 s, in a new table `worker_instances`.
- On boot, and from the watchdog, jobs locked by a worker id whose heartbeat is more than 2 min old are freed with Graphile's `forceUnlockWorkers`.
- `checkNoWorker` stops counting jobs that are permanently failed or locked by a dead worker.

**R4.4 Agents wait when the AI can't be reached** (C6, H3)
- In the runner, an agent CLI failure caused by an unreachable AI doesn't count as a task attempt and doesn't raise an `OursError`. That covers:
  - connection refused or reset;
  - 502 or 503 from our gateway or relay;
  - 429 or 529 from the provider.
- The runner waits with backoff, starting at 5 s and doubling up to 5 min, then continues the same task.
- The runner sends `ai_waiting` when the wait starts and `ai_resumed` when it ends.
  - The run gets `waiting_for_ai_since`, a nullable timestamp, and compute stops counting while it is set.
  - The run page shows **Waiting for the AI provider** while it is set.
- After 1 hour of waiting in total, the runner reports `ai_unavailable`. The server then ends the run through the user-cancel path with end reason `ai_unavailable`: merged work is published and the checkpoints are kept.
- `resumable.ts` treats `ai_unavailable` like `user_cancelled`.

**R4.5 Lost repo access holds the run like revoked GitHub** (F6)
- When publishing or cloning gets a 404 for the repo, or a 403 for missing push access, the repo is held like a revoked connection, with hold reason `repo_access_lost` and the repo's full name.
- The page shows: **We lost access to `<owner/repo>`. Restore access within 7 days to get your PRs.**, with a **Try again** button.
- **Try again** (`POST /api/runs/:id/retry-github`) and an hourly check both run `resume_publishing` once access works again.
- The 7-day end, the reminders and the refund are the same as for `github_revoked`. The end reason is `repo_access_lost`.

**R4.6 Resume checks the start limits** (D2b)
- `resume.ts` calls the same in-transaction checks as start: `active_run_limit`, `no_hours`, and `low_hours` with `acceptLowHours`.
- It returns the same status codes and messages as start.
- Add the comment `// Pro and Max are disabled for now.` next to those plans in `modules/usage/limits.ts`. Their values don't change.

**R4.7 Setup failure is refunded** (G2)
- Change `endKindFor` so that `setup_failed` is refunded.
- The message still says the repo is the user's to fix, and still shows the failing command and its output.
- Change the end message from charged to "You weren't charged."

### R5. Remove E2B

- **Delete:**
  - `apps/server/src/providers/sandbox/e2b.ts`, `e2b-client.ts` and their specs;
  - the `e2b` dependency;
  - `apps/runner/e2b/build-template.md` and `e2b.Dockerfile.spec.ts`.
- **Move** `apps/runner/e2b/e2b.Dockerfile` to `apps/runner/docker/runner.Dockerfile`, and update `build-image.sh` and the runner's vitest config.
- **Move** the constants `docker.ts` imports from `e2b.ts` (`RUNNER_COMMAND`, `RUNNER_USER`, `SANDBOX_WORKDIR`) into `providers/sandbox/runner-env.ts`.
- **Config:**
  - `SANDBOX_PROVIDER` becomes `local | docker`;
  - remove `E2B_API_KEY`, `E2B_TEMPLATE` and their checks;
  - with `NODE_ENV=production`, `SANDBOX_PROVIDER=docker` requires `DOCKER_HOST`, pointing at the self-hosted Docker host, and the server refuses to start without it.
- **DB:** `sandboxes.provider` gets the default `'docker'`, through a new migration. Existing rows keep their values.
- **`deploy/fly/fly.toml`:**
  - `SANDBOX_PROVIDER = "docker"`;
  - remove the "close to E2B" comment;
  - the server image installs the Docker CLI;
  - update `test/deploy-config.spec.ts`.
- **Docs:** remove or rewrite every E2B mention in `README.md`, `TESTING.md`, `docs/architecture.md`, `docs/deployment.md`, `docs/erd.md`, `docs/data_models.md` and `docs/implementation-guide.md`. Leave the specs in `docs/prd/` alone: they are history.
  - The docs say that sandboxes run on Docker, locally or on a self-hosted host (AWS or OpenShift later).
  - They say that the egress allowlist and the 48 h lifetime are not enforced until then.

### R6. Old specs

- Delete `apps/server/test/e2e/*.spec.ts` (boot, setup, planning, slices-planning, approval, question, subscription, codex-subscription), plus any helpers that only those specs used.
- Move `mcp-oauth.e2e.spec.ts` to `apps/server/src/modules/mcp/oauth.spec.ts`, or next to the OAuth code. It only uses `app.inject`, so it stays in `pnpm test`.
- Leave `apps/client/e2e/` alone.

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
| R4.1 | A code is stored encrypted; the long poll reads it after a simulated restart; the row is deleted on acknowledgement and after expiry. |
| R4.2 | With the test clock, the watchdog doesn't trip during `BOOT_GRACE_SECONDS`, and quiet time is counted from boot. The runner retries hello for up to 30 min (fake timers). |
| R4.3 | Jobs locked by a stale worker id are freed; `checkNoWorker` ignores permanently failed jobs and dead locks. |
| R4.4 | The runner retries 429, 529, 502 and 503 and connection errors without spending an attempt; `ai_waiting` and `ai_resumed` set and clear `waiting_for_ai_since` and pause compute; after 1 h the run ends `cancelled` / `ai_unavailable` and is resumable. |
| R4.5 | A 404 or 403 on publish or clone holds the run as `repo_access_lost`; **Try again** and the hourly check resume publishing; the 7-day end is refunded. |
| R4.6 | Resume returns `active_run_limit`, `no_hours` and `low_hours` like start. |
| R4.7 | `setup_failed` is refunded, and the end message says "You weren't charged." |
| R5 | Config rejects `e2b` and requires `DOCKER_HOST` in production; `deploy-config.spec.ts` is updated. |
| R6 | The MCP OAuth spec passes from its new location. |

## Acceptance criteria

**Isolation**
- [ ] `pnpm test` runs no spec from `apps/e2e/` and none from `apps/server/test/e2e/`, which no longer exists.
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
- [ ] `.claude/settings.json` holds the deny rules from R7.
- [ ] A Claude Code session in the repo is refused `pnpm e2e` and refused an edit to `apps/e2e/README.md`.
- [ ] AGENTS.md has the new section from R7, and the old "Don't write end-to-end tests" section is gone.
- [ ] `apps/e2e/README.md` exists with the 10 sections from R8.

**Behaviour changes**
- [ ] A sign-in code submitted while the server is down for a restart is used after the restart.
- [ ] No row is left in `sign_in_codes` once the code is used, or once 10 minutes have passed.
- [ ] After a 5-minute server restart, no sandbox is replaced, and no `silent`, `hello_timeout` or `no_worker` ops alert is written.
- [ ] After a SIGKILL during `publish_slice`, the job runs again within 2 minutes of test-clock time.
- [ ] While the AI returns 429, the run shows "Waiting for the AI provider", compute doesn't count, and the task's attempt count doesn't change.
- [ ] After 1 h of waiting for the AI, the run ends `cancelled` / `ai_unavailable` and can be resumed.
- [ ] A deleted repo mid-run holds the run as `repo_access_lost`, and the run page shows the repo name and **Try again**.
- [ ] Resuming at the active-run limit returns `409 active_run_limit`. Resuming with no hours left returns `429 no_hours`.
- [ ] A `setup_failed` run is refunded, and its page says "You weren't charged."
- [ ] `modules/usage/limits.ts` has the comment `// Pro and Max are disabled for now.`

**E2B removal**
- [ ] `grep -rni e2b apps packages deploy README.md TESTING.md docs --exclude-dir=prd --exclude-dir=grill` finds nothing, outside old migration files and snapshots.
- [ ] `SANDBOX_PROVIDER=e2b` is rejected by config validation.
- [ ] `pnpm sandbox:image` builds from `apps/runner/docker/runner.Dockerfile`.

**Old specs**
- [ ] The MCP OAuth spec runs in `pnpm test` from its new location and passes.
