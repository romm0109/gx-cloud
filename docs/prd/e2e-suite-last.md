# E2E suite, the last slice: the real tier, the README and the lock

This finishes the run "E2E suite, the rest" (`run_01a23895f1577e51ae3d9392e3a0e8fb`, spec `docs/prd/e2e-suite-rest.md`). That run ended `partial` when the owner's Claude subscription ran out of usage again (the wait-for-the-AI fix it built isn't deployed yet). Its slices 1–3 passed (PRs #78, #79, #80): agents wait for the AI provider, lost repo access, resume limits, setup refunds, the `apps/e2e` project and every fake-tier scenario. Its slice 4 did nothing: tasks "Write the real tier", "Write apps/e2e/README.md" and "Add the lock" weren't done.

**This run starts from that work. Everything in `apps/e2e/` already exists and passes; don't rebuild or rewrite it.** This run only does the three pieces below.

> **For the agents of this run only.** AGENTS.md says "Don't write end-to-end tests". This run is the one exception: you may edit `apps/e2e/` and run the fake tier with `GX_E2E=1` to check your work. The lock (R7) is added by the last task, and from then on no agent writes or runs these tests again. Every other rule in AGENTS.md still applies: no `--skip-nx-cache`, targeted specs while working, and `pnpm test` plus `pnpm typecheck` once at the end.
>
> **Never run the real tier against real services** (`pnpm e2e:real` with `GX_E2E_REAL=1` and real variables): it needs the owner's GitHub app, test repos, Claude key and Docker, and it opens real PRs. Write it and typecheck it, and check only that it skips without `GX_E2E_REAL=1` and fails at once when a variable is missing (run with every real variable unset).

## Problem

- `apps/e2e/src/real/happy.e2e.ts` is a placeholder: one test that always skips with "The real tier is written in slice 4".
- `apps/e2e/README.md` covers the fake tier only (sections "Fake tier", "Where a test differs from its spec row", and a short "Real tier"). The owner's guide needs all 10 sections of R8.
- Nothing stops an agent from running or editing the suite: there is no `.claude/settings.json`, and AGENTS.md still has the old section "Don't write end-to-end tests".

## Goals

1. The real tier: A1–A4 against real GitHub, real Claude and Docker sandboxes, in `src/real/happy.e2e.ts` (R3).
2. `apps/e2e/README.md` with the 10 sections of R8, keeping what it already says that is still true.
3. The lock: `.claude/settings.json` deny rules and the new AGENTS.md section (R7), as the last task.

## Workflow

```mermaid
flowchart TD
    Owner["Owner: GX_E2E=1 GX_E2E_REAL=1<br/>pnpm e2e:real"] --> Vars{"Every R3 variable set?"}
    Vars -- "no" --> Fail["Fails at once,<br/>names the missing variable"]
    Vars -- "yes" --> Server["Server: SANDBOX_PROVIDER=docker<br/>ENGINE=real GITHUB_MODE=real"]
    Server --> Headed["Headed browser:<br/>GitHub sign-in once, saved in .auth/"]
    Headed --> Tests["A1 API key, A2 sliced,<br/>A3 two repos, A4 subscription"]
    Tests --> Cleanup["Close the PRs,<br/>delete the gx/* branches"]
    Agent["Agent: pnpm e2e / edit apps/e2e"] -.-> Deny["Blocked by .claude/settings.json"]
```

## Decisions

| Decision | Why |
| --- | --- |
| The real tier reuses what the fake tier built: the page objects in `src/pages/`, the `test` fixture and `gate()` in `src/gate.ts`, and the helpers in `src/fake/*-helpers.ts` where they don't depend on the fakes. It gets its own stack starter, `startRealStack()` in `src/real/stack.ts`, instead of changing `startStack()`. | The fake stack starts fakes and the fake engine; the real one doesn't. A separate function keeps the fake tier unchanged. |
| The real tier checks its variables before starting anything, in one place (`src/real/env.ts`), and throws `Missing GX_E2E_REPO (see apps/e2e/README.md)` for the first one missing. | "Fails at once, naming the missing variable" (R3). |
| Cleanup runs in an `afterEach` that never throws: it closes every PR the test's run opened and deletes their `gx/*` branches through the GitHub REST API with the signed-in user's token, logging failures. | Cleanup must happen even when the test failed, and a cleanup error mustn't hide the real failure. |
| The README keeps its current content where it's still true (commands, variables, "Where a test differs from its spec row") and reorganises it into the 10 sections. | That content was checked against the code by the previous run. |
| The lock is the last task and depends on the other two. | Agents must be able to edit and run the suite until it's done. |

## Non-goals

- **No change to the fake tier** (`src/fake/`, `src/stack.ts`, `src/faults.ts`), unless the real tier needs a small, backwards-compatible export from it.
- **No CI job**, and agents never run the real tier against real services.
- **No changes outside `apps/e2e/`, `.claude/settings.json` and `AGENTS.md`**, apart from what R3 needs in `.gitignore` (already has `apps/e2e/.auth/`).

## User stories

- As the owner, I run the real tier before a release with my own GitHub test repos and Claude key, sign in to GitHub once, paste the Claude code for A4 when asked, and afterwards find no PRs or `gx/*` branches left behind.
- As the owner, I open `apps/e2e/README.md` and find how to set up, run each tier, run one scenario, read the logs, and change the suite.
- As an agent, I can't run `pnpm e2e` or edit `apps/e2e/`, and AGENTS.md tells me why.

## Requirements

### R3. The real tier (`apps/e2e/src/real/`)

- **Runs:** A1, A2, A3 and A4 from the scenario table, against real services, in one file: `src/real/happy.e2e.ts`. It replaces the placeholder test. The tests are named `A1 …`, `A2 …`, `A3 …`, `A4 …` with ` (real)` at the end, as the placeholder is.
  - A1: one-slice run with an API key → plans, builds, 1 PR opens, `done`; the page shows the PR link.
  - A2: sliced run with 2 parallel root slices and a child → stacked PRs, `done`.
  - A3: a run on `GX_E2E_REPO` and `GX_E2E_REPO_2` → one PR per repo per slice, `done`.
  - A4: Claude subscription run → the page shows the sign-in link, the owner signs in and pastes the code, the run reaches `running` and ends `done`.
  - Keep each run's PRD tiny (a one-line change to a README or a small function) so the run is cheap.
- **Needs:**
  - Docker running locally, and the runner image built with `pnpm sandbox:image`;
  - the server started with `SANDBOX_PROVIDER=docker ENGINE=real GITHUB_MODE=real` (by `startRealStack()`, as a child process like the fake stack's server, with its own database from the migrated template).
- **Variables.** It fails at once, naming the missing variable, without any of these:
  - `GX_E2E=1` and `GX_E2E_REAL=1` (without these, every test skips, as today);
  - `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: the owner's GitHub OAuth app;
  - `GX_E2E_REPO`: `owner/name`, a test repo with a small Node project on `main`;
  - `GX_E2E_REPO_2`: a second test repo, for A3;
  - `ANTHROPIC_API_KEY`: entered in the app as the user's key, for A1–A3.
- **The browser is headed** (the `real` project already sets `headless: false`):
  - The first run pauses on GitHub's consent page for the owner to sign in. The session is saved in `apps/e2e/.auth/github.json`, which is git-ignored, and later runs reuse it.
  - A4 pauses with the message "Paste the Claude sign-in code in the browser" and waits up to 10 minutes.
- **Cleanup:** after each test, the PRs it opened are closed and their `gx/*` branches deleted, even when the test failed.
- **Timeouts:** 60 min per test, with no retries (already set in `playwright.config.ts`).
- **Checks an agent can run:** `pnpm nx typecheck e2e`; `GX_E2E=1 pnpm e2e:real` with `GX_E2E_REAL` unset reports every test skipped and exits 0; `GX_E2E=1 GX_E2E_REAL=1 pnpm e2e:real` with the other variables unset fails at once with `Missing GITHUB_CLIENT_ID`.

### R8. `apps/e2e/README.md`

It has these sections, written for the owner, in this order:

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
   - `GX_E2E=1 pnpm e2e -- -g "B1 "` (keep the existing note that `-g` matches anywhere and that an ID should end with a space);
   - `GX_E2E=1 pnpm e2e -- src/fake/b-sandbox.e2e.ts`;
   - `--headed`, `--debug`, and `GX_E2E_TRACE=1` with `npx playwright show-trace`.
6. **Variables.** A table of every variable of both tiers, with its default (the existing table plus the real-tier ones).
7. **The scenario list.** Every scenario ID (A1–A6, B1–B6, B9, C1–C3, C5–C8, D1, D2, D2b, D4, D5, D7–D9, E1–E3, F1–F6, G1, G2, G4, G5, H3, H4) with its title, its file in `src/fake/`, and a "real tier" column (yes for A1–A4). Keep the existing "Where a test differs from its spec row" subsection under it.
8. **When a test fails:**
   - where the logs are: server log, `runner.log` per sandbox, Playwright report and trace;
   - how to keep the stack running after a failure (`GX_E2E_KEEP=1`).
9. **Changing the suite.** Agents are blocked, so the owner edits `apps/e2e/` by hand. To let Claude Code help in a session, add an `allow` override for that session in `.claude/settings.local.json` and remove it afterwards.
10. **Known gaps.** The scenarios dropped in the grilling (the "Dropped" list in `docs/grill/e2e-tests.md`), and that sandboxes have no egress allowlist until self-hosting (as `docs/deployment.md` says).

### R7. The lock (last task of the run)

- **`.claude/settings.json`.** Create it next to the existing `.claude/skills/` folder, which stays as it is:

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

  Check the pattern syntax against the current Claude Code permissions docs and adjust where needed. The intent: no agent runs the e2e targets or Playwright, sets `GX_E2E`, or edits `apps/e2e/`. Don't deny the client's own layout specs in `apps/client/e2e/` more than these rules already do; mention in the AGENTS.md text that `apps/client/e2e/` is unchanged.
- **AGENTS.md.** Replace the section "Don't write end-to-end tests" with this text:

  > ## End-to-end tests are the owner's
  >
  > `apps/e2e/` holds the end-to-end suite. Only the owner runs or changes it. Don't run it (`pnpm e2e`, `pnpm e2e:real`, Playwright, `GX_E2E=1`), don't edit it, and don't add tests to it, even if your task asks you to. Claude Code blocks these commands and edits, and every test there skips without `GX_E2E=1`.
  >
  > Don't write end-to-end tests anywhere else either: no test that starts the runner, drives a whole run, or waits on real time. Cover the behaviour with unit or integration specs that call the module directly, with the fakes and the test clock (`deps.clock`, `vi.useFakeTimers()`).
  >
  > Don't assert on how long something took, and don't sleep for a fixed time. Wait for the condition itself (`vi.waitFor`), or use fake timers.

## Test plan

**End-to-end**
- No new end-to-end scenarios. The fake-tier scenarios already in `apps/e2e/src/fake/` stay as they are and keep passing with `GX_E2E=1 pnpm e2e`.
- The real tier (A1–A4) is written but not run against real services by agents. The owner runs it by hand.

**Checks an agent runs**

| Change | Check |
| --- | --- |
| R3 | `pnpm nx typecheck e2e` passes. `GX_E2E=1 pnpm e2e:real` with `GX_E2E_REAL` unset: every test skipped, exit 0. `GX_E2E=1 GX_E2E_REAL=1 pnpm e2e:real` with every real-tier variable unset: fails at once with `Missing GITHUB_CLIENT_ID`; with only `GX_E2E_REPO` unset (the others set to dummy values): fails at once with `Missing GX_E2E_REPO`, before any server or browser starts. `pnpm e2e` without `GX_E2E`: every test skipped, exit 0. |
| R8 | `apps/e2e/README.md` has the 10 headings of R8 in order, and every scenario ID appears in its scenario list. |
| R7 | `.claude/settings.json` is valid JSON with the R7 deny rules; AGENTS.md has "End-to-end tests are the owner's" and not "Don't write end-to-end tests". |
| All | `pnpm test` and `pnpm typecheck` pass, run once at the end. |

## Acceptance criteria

**Real tier**
- [ ] `src/real/happy.e2e.ts` has the tests A1–A4 as in R3, with cleanup of the PRs and branches they open, and no placeholder test.
- [ ] `pnpm nx typecheck e2e` and `pnpm typecheck` pass.
- [ ] `GX_E2E=1 pnpm e2e:real` without `GX_E2E_REAL` reports every test skipped and exits 0.
- [ ] `GX_E2E=1 GX_E2E_REAL=1 pnpm e2e:real` with a real-tier variable missing fails at once, naming that variable.
- [ ] `pnpm e2e` without `GX_E2E` still reports every test skipped and exits 0.

**README**
- [ ] `apps/e2e/README.md` has the 10 sections of R8, in order, and the scenario list names every ID.

**Lock**
- [ ] `.claude/settings.json` holds the deny rules from R7, and `.claude/skills/` is unchanged.
- [ ] A Claude Code session in the repo is refused `pnpm e2e` and refused an edit to `apps/e2e/README.md`.
- [ ] AGENTS.md has the section "End-to-end tests are the owner's", and the old "Don't write end-to-end tests" section is gone.

**Isolation**
- [ ] `pnpm test` runs no spec from `apps/e2e/`, and `pnpm test` and `pnpm typecheck` pass.
