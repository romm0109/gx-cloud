# gx Cloud e2e suite

The owner's guide to the end-to-end suite: real scenarios, driven in a browser, that the owner
runs by hand.

## 1. What this is

Two tiers, two Playwright projects (`playwright.config.ts`):

- **Fake tier** (`src/fake/`): every scenario, with fake GitHub, fake Anthropic and fake OpenAI,
  the fake engine and local runner processes. Nothing outside this machine is called.
- **Real tier** (`src/real/happy.e2e.ts`): A1–A4 against real GitHub, real Claude and Docker
  sandboxes. It opens real pull requests and spends real money.

The suite isn't part of `pnpm test` (the project has no `test` target), and every test skips
unless `GX_E2E=1` is set.

Agents don't run or edit this suite. These tests are slow and fail under load, and that blocked
runs' validation. So `.claude/settings.json` denies the e2e commands and edits to `apps/e2e/`, and
AGENTS.md says so. Only the owner runs and changes it (see "Changing the suite").

## 2. One-time setup

For both tiers:

```bash
pnpm install
pnpm --filter @graph-execution-cloud/e2e exec playwright install chromium
```

For the real tier, also:

- **Docker Desktop**, running.
- **The runner image**: `pnpm sandbox:image` (builds `gx-runner:dev`). Build it again when the
  runner, the engine or the Claude Code version changes.
- **A GitHub OAuth app** (GitHub → Settings → Developer settings → OAuth Apps → New OAuth App)
  with the callback URL `http://127.0.0.1:4300/api/v1/github/callback`. The real tier's server
  listens on port 4300. `GX_E2E_REAL_PORT` changes the port, and the callback URL changes with it.
  The app's client ID and a client secret go in `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`.
- **Two test repos**, each a small Node project on `main`. The owner's GitHub account must be able
  to push to both. They go in `GX_E2E_REPO` and `GX_E2E_REPO_2` as `owner/name`.
- **An Anthropic API key**, in `ANTHROPIC_API_KEY`. A4 also needs a Claude subscription to sign
  in with.

## 3. Run the fake tier

```bash
GX_E2E=1 pnpm e2e                     # every scenario
GX_E2E=1 pnpm e2e -- -g "A1 "         # one scenario (all of its tests)
GX_E2E=1 pnpm e2e -- b-sandbox        # one group (its file in src/fake/)
```

Each Playwright worker starts its own stack (`src/stack.ts`): a database copied from a migrated
template, the fakes, the server as a child process (`apps/server/src/dev-e2e.ts`) and Vite for the
dashboard. The global setup (`src/global-setup.ts`) starts one embedded Postgres with the template
database first. Nothing else needs to run.

Runs start the way users start them, from a coding agent: `NewRunPage` calls MCP `start_run`
with the API key the test created in the dashboard. Everything else (sign-up, GitHub, AI keys,
the run page) goes through the browser.

A full run with the default 2 workers takes about 25 minutes on an 8-core machine (61 tests).
Each fake test has a 5-minute timeout and no retries.

## 4. Run the real tier

```bash
GX_E2E=1 GX_E2E_REAL=1 \
  GX_E2E_REPO=you/test-repo GX_E2E_REPO_2=you/test-repo-2 \
  GITHUB_CLIENT_ID=… GITHUB_CLIENT_SECRET=… ANTHROPIC_API_KEY=… \
  pnpm e2e:real
```

- Without `GX_E2E_REAL=1` every real test is skipped.
- It fails at once with `Missing <NAME>` when one of the variables is unset, before any server or
  browser starts.
- The browser is headed: you watch it, and twice you may have to act in it.
- **First run, GitHub:** the test stops on github.com for you to sign in and approve the OAuth app.
  It waits up to 10 minutes. The GitHub session is then saved in `apps/e2e/.auth/github.json`
  (git-ignored) and reused by later runs. Delete that file to sign in again.
- **A4, Claude sign-in:** the terminal prints "Paste the Claude sign-in code in the browser". Open
  the sign-in link on the run page, sign in to Claude, and paste the code on the run page. The test
  waits up to 10 minutes.
- After each test, the PRs it opened are closed and their `gx/*` branches deleted, also when the
  test failed.
- Each test has 60 minutes and no retries.

It opens real PRs in the two test repos and spends real money: tiny runs on your Anthropic API
key (A1–A3) and one run on your Claude subscription (A4). As a rough figure, expect a few dollars
of API usage per full run, plus a little of the subscription's usage.

## 5. Run one scenario or one group

```bash
GX_E2E=1 pnpm e2e -- -g "B1 "                      # one scenario
GX_E2E=1 pnpm e2e -- src/fake/b-sandbox.e2e.ts     # one file
GX_E2E=1 pnpm e2e -- -g "B1 " --headed             # watch the browser
GX_E2E=1 pnpm e2e -- -g "B1 " --debug              # step through with the Playwright inspector
GX_E2E=1 GX_E2E_TRACE=1 pnpm e2e -- -g "B1 "       # keep a trace if it fails
```

`-g` matches anywhere in the full title (project, file and test name), so `^` doesn't anchor it.
End the ID with a space: `-g "D2"` also selects the `D2b` tests, `-g "D2 "` only D2.

Traces are written to `apps/e2e/test-results/`. Open one with
`npx playwright show-trace <trace.zip>`.

## 6. Variables

| Variable | Default | Effect |
| --- | --- | --- |
| `GX_E2E=1` | unset | Runs the suite; without it every test is skipped and nothing starts. |
| `GX_E2E_WORKERS` | 2 | Parallel workers, each with its own stack. |
| `GX_E2E_TRACE=1` | unset | Keeps a Playwright trace of failed tests (`test-results/`). |
| `GX_E2E_KEEP=1` | unset | Leaves the server, Vite, Postgres and the stack's folder after the tests and prints where they are (stop them yourself). The fakes run inside Playwright and stop with it. |
| `GX_E2E_REAL=1` | unset | Real tier: runs it; without it every real test is skipped. |
| `GITHUB_CLIENT_ID` | none, required | Real tier: the GitHub OAuth app's client ID. |
| `GITHUB_CLIENT_SECRET` | none, required | Real tier: the GitHub OAuth app's client secret. |
| `GX_E2E_REPO` | none, required | Real tier: the first test repo, `owner/name`. |
| `GX_E2E_REPO_2` | none, required | Real tier: the second test repo (A3), `owner/name`. |
| `ANTHROPIC_API_KEY` | none, required | Real tier: the API key A1–A3 run on. |
| `GX_E2E_REAL_PORT` | 4300 | Real tier: the server's port. The OAuth app's callback URL must use the same port. |
| `DOCKER_IMAGE` | `gx-runner:dev` | Real tier: the sandbox image (`pnpm sandbox:image` builds the default). |

## 7. The scenario list

Every test is named `<ID> <title>`; scenarios with several cases have one test per case.

| ID | Title | File | Real tier |
| --- | --- | --- | --- |
| A1 | One-slice run with an API key | `src/fake/a-happy.e2e.ts` | yes |
| A2 | Sliced run: 2 parallel root slices and a child | `src/fake/a-happy.e2e.ts` | yes |
| A3 | Multi-repo run (2 repos) | `src/fake/a-happy.e2e.ts` | yes |
| A4 | Claude subscription run | `src/fake/a-happy.e2e.ts` | yes |
| A5 | Codex subscription run | `src/fake/a-happy.e2e.ts` | |
| A6 | Task approval | `src/fake/a-happy.e2e.ts` | |
| B1 | Slice 1 passed, the slice 2 sandbox is killed mid-build | `src/fake/b-sandbox.e2e.ts` | |
| B2 | The slice 2 sandbox dies 3 times | `src/fake/b-sandbox.e2e.ts` | |
| B3 | The main sandbox dies during setup, planning and building | `src/fake/b-sandbox.e2e.ts` | |
| B4 | The main sandbox dies on a Claude subscription run | `src/fake/b-sandbox.e2e.ts` | |
| B5 | The demo sandbox dies twice | `src/fake/b-sandbox.e2e.ts` | |
| B6 | A slice sandbox dies after its bundles were saved | `src/fake/b-sandbox.e2e.ts` | |
| B9 | A sandbox hangs (SIGSTOP) | `src/fake/b-sandbox.e2e.ts` | |
| C1 | Short deploy (SIGTERM, down 30 s) while building | `src/fake/c-deploy.e2e.ts` | |
| C2 | Long deploy (down 5 min) while building, and the same while waiting for an answer | `src/fake/c-deploy.e2e.ts` | |
| C3 | Hard kill (SIGKILL) while a PR is publishing | `src/fake/c-deploy.e2e.ts` | |
| C5 | Deploy right after the user pastes the sign-in code | `src/fake/c-deploy.e2e.ts` | |
| C6 | Deploy while API-key agents are calling the AI | `src/fake/c-deploy.e2e.ts` | |
| C7 | Deploy while the run waits for an answer; the answer is given after the restart | `src/fake/c-deploy.e2e.ts` | |
| C8 | A migration applied by the restart while runs are active | `src/fake/c-deploy.e2e.ts` | |
| D1 | Cancel in each phase: signing in, setup, planning, waiting, building, opening PRs | `src/fake/d-user.e2e.ts` | |
| D2 | Resume a cancelled run | `src/fake/d-user.e2e.ts` | |
| D2b | Resume at the active-run limit, with no hours left, or with 2 h or less left | `src/fake/d-user.e2e.ts` | |
| D4 | A question is never answered | `src/fake/d-user.e2e.ts` | |
| D5 | An approval is never answered | `src/fake/d-user.e2e.ts` | |
| D7 | Start at the active-run limit (Free: 3), with no hours, or with 2 h or less left | `src/fake/d-user.e2e.ts` | |
| D8 | Two runs on the same repo at once, by one user and by two users | `src/fake/d-user.e2e.ts` | |
| D9 | Close the page mid-run, then open it again later | `src/fake/d-user.e2e.ts` | |
| E1 | Hours run out while building | `src/fake/e-hours.e2e.ts` | |
| E2 | Hours run out while the run is waiting or planning | `src/fake/e-hours.e2e.ts` | |
| E3 | 80% of the hours used | `src/fake/e-hours.e2e.ts` | |
| F1 | GitHub access revoked mid-run, then reconnected | `src/fake/f-github.e2e.ts` | |
| F2 | Access revoked and never reconnected | `src/fake/f-github.e2e.ts` | |
| F3 | GitHub returns 5xx while opening PRs (1 h, then until gx gives up) | `src/fake/f-github.e2e.ts` | |
| F4 | Someone pushes to the gx branch | `src/fake/f-github.e2e.ts` | |
| F5 | A parent slice's commit was deleted | `src/fake/f-github.e2e.ts` | |
| F6 | The repo is deleted, or push access removed, mid-run | `src/fake/f-github.e2e.ts` | |
| G1 | A task fails all 3 attempts | `src/fake/g-work.e2e.ts` | |
| G2 | The repo doesn't install | `src/fake/g-work.e2e.ts` | |
| G4 | A parent slice changed after its child started | `src/fake/g-work.e2e.ts` | |
| G5 | Tests already fail before the run starts | `src/fake/g-work.e2e.ts` | |
| H3 | The AI returns 429/529 with no reset time for 10 min, and in a second test for over 1 h | `src/fake/h-ai.e2e.ts` | |
| H4 | A Claude subscription run whose usage runs out (reset 2 h ahead, and in a second test 3 days ahead) | `src/fake/h-ai.e2e.ts` | |

The expected result of each scenario is in the scenario table of `docs/prd/e2e-suite-rest.md`.
The real tier's A1–A4 are in `src/real/happy.e2e.ts`, named `<ID> <title> (real)`.

### Where a test differs from its spec row

- **E2** (hours run out while waiting or planning): the spec row says "the same end as E1"
  (`partial` / `compute_limit`, charged). The tests check `partial` / `compute_limit`, but
  **refunded**: nothing was merged before the hours ran out, and a `partial` run with no merged
  task is refunded (`docs/runs.md`, "Refunded"). E1 merges a task first, so
  it is charged.
- **D7** (start refused at a limit): runs start from a coding agent, so the refusal's message is
  the MCP `start_run` error; the dashboard has no start form to show it on. The browser checks the
  held run's page, and in the hours cases its hours meter.
- **G4** (a parent slice changed after its child started): the fake engine adds the parent's new
  commit inside the child's sandbox only. The test covers the child's merge with the conflict
  resolver, not how a parent's change reaches the child's sandbox.

## 8. When a test fails

A failed test prints where its logs are (`logHints()` of the stack):

- the server log, `server.log` in the stack's temp folder;
- each sandbox's `runner.log`, one per sandbox folder of the stack;
- in the real tier, the real stack's own list: its server log, and the Docker sandboxes' logs if
  it names them. Otherwise read a sandbox with `docker ps -a` and `docker logs <container>`.

The Playwright report prints to the terminal (`reporter: 'list'`): the failing step, the expected
and received values, and the test's console output. With `GX_E2E_TRACE=1`, the trace of each
failed test is kept in `apps/e2e/test-results/`; open it with `npx playwright show-trace <trace.zip>`
to see every page, network call and step.

To look at the stack after the tests, set `GX_E2E_KEEP=1`. The server, Vite, Postgres and the
stack's folder stay up, and the suite prints where they are (dashboard, API, folder, Postgres URL).
Stop them yourself by their PIDs when you are done. The fakes run inside Playwright and stop with
it, so a kept stack can't call GitHub or the AI any more.

## 9. Changing the suite

Agents are blocked from `apps/e2e/` by `.claude/settings.json`, so the owner edits the suite by
hand.

To let Claude Code help for one session, add an `allow` override for that session in
`.claude/settings.local.json` (git-ignored), and remove it afterwards:

```json
{
  "permissions": {
    "allow": [
      "Edit(apps/e2e/**)",
      "Write(apps/e2e/**)",
      "Bash(GX_E2E=1:*)"
    ]
  }
}
```

A `deny` rule in `.claude/settings.json` wins over an `allow` rule anywhere. If the override alone
doesn't work, lift the matching deny rules in `.claude/settings.json` for that session too (don't
commit that change), and put them back afterwards.

## 10. Known gaps

Scenarios dropped in the grilling (`docs/grill/e2e-tests.md`, "Dropped"), not in the suite:

- **B7**: a paused sandbox that can't resume.
- **B8**: a sandbox dying during cancel.
- **C4**: hello giving up after 2 min.
- **D3**: resume skipping the start checks.
- **D6**: a late answer counted against the step limit.
- **G3**: the planner asking more than 3 rounds.
- **H1**, **H2**: a revoked API key or expired login shown as our fault.

The same list also dropped **C2** (a long deploy replacing healthy sandboxes) and **C3** (a deploy
mid-publish locking the run) as broken at the time. Both were fixed since and are in the suite now.

**E2B** is not in the real tier: E2B was removed, and sandboxes run on Docker.

Sandboxes have no egress allowlist yet. As `docs/deployment.md` says, the self-hosted Docker host
doesn't exist yet; until it does, the egress allowlist and the 48 h sandbox lifetime are not
enforced, here or in production.
