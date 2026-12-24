> Superseded by `docs/prd/run-redesign.md`. (§7.3, the AI PRD check)
# PRD: Plans, the PRD gate, `/gx-prd` and dashboard polish

Status: draft · 2026-11-21

## 1. Executive Summary

gx Cloud turns a PRD into pull requests: a coding agent calls `start_run` over MCP, a sandbox clones the repos, plans tasks and runs graph-execution, then opens one PR per repo. Today every user is on one hard-coded Free plan (2 runs/day, 2 h each, a 20-task cap), and nothing stops a thin PRD from burning a sandbox: the planner guesses, the tester has no plan to check, and the user pays a run for a weak result.

This mission adds three paid-ready plans (Free, Pro, Max) with real limits, a `/gx-prd` skill that writes PRDs in the shape our runs need, and a **PRD gate**: the first step after sign-in checks the PRD and, if it lacks what a run needs, ends the run as `rejected`, refunds it, and tells the starting agent exactly what to fix. The PRD's end-to-end test plan is carried into graph-execution's `test-plan.json`, so the live tester checks real scenarios. Alongside, a batch of dashboard fixes: dark-mode button contrast, the copy-snippet key, the favicon, Slack as "coming soon", a paginated ledger and an optional agent step in onboarding.

**MVP goal:** a user on any plan gets limits that match that plan, can install `/gx-prd` from the dashboard, and never loses a run to an incomplete PRD; a complete PRD's test plan is run by the tester. No payment processing yet: plans are set by hand.

## 2. Mission

Make every run count: a run starts only from a PRD that agents can build and test unattended, and the user always knows what their plan allows.

Core principles:
1. **Fail before spending.** Catch a bad PRD before the clone, and refund it.
2. **Tell the agent, not just the human.** A rejection is machine-readable so the coding agent can fix the PRD and start again.
3. **One source of truth.** The server serves the skill and runs the gate, so they never disagree.
4. **Real tests, not unit tests.** A PRD's test plan describes what a person would do against the running app.
5. **Optional means optional.** Onboarding never blocks on a step the product doesn't need.

## 3. Target Users

- **Solo developer / indie builder (primary).** Uses Claude Code or Codex daily, comfortable with CLI and GitHub. Wants to hand a feature off and get a PR back. Pain: runs wasted on vague PRDs; unclear limits.
- **Small-team lead (Pro/Max).** Runs several features in parallel across repos. Pain: one active run and 2-hour caps are too small; questions expire overnight (3 h window).
- **The coding agent itself (technical user).** Calls the MCP tools. Needs structured, actionable errors it can act on without a human.

## 4. MVP Scope

### Core Functionality
- ✅ Plans `free`, `pro`, `max` (plus existing `internal`) with the limits in §7.1
- ✅ Remove the per-run task limit (`tasksPerRun`) everywhere
- ✅ Plan comparison card on the Usage page, with "Contact us to upgrade" for Pro/Max
- ✅ `/gx-prd` skill served by the server, installable from "Connect your agent" and onboarding
- ✅ PRD gate: heading precheck in `start_run` + rubric check phase after sign-in; on by default, can be turned off in Settings behind a caution
- ✅ New run status `rejected`, refund reason `prd_incomplete`, notification kind `prd_rejected`
- ✅ PRD test plan → graph-execution `test-plan.json` (single- and multi-repo); results shown on the run page and in the PR
- ✅ Onboarding: only GitHub and API key are required; agent step (MCP + skill) optional

### Dashboard polish
- ✅ Fix `.btn-err-solid` (and audit other solid buttons) in dark mode
- ✅ "Connect your agent" in Settings: "Create key & fill in"; Copy disabled until a real key is in the snippet; restyle the Copy button
- ✅ Favicon (`apps/client/public/favicon.svg`) in `index.html`, the manifest and the top-left brand
- ✅ Slack disabled behind `SLACK_ENABLED`, shown as "Coming soon" in an Integrations card
- ✅ Charges & refunds: latest 5 by default, "Show more" → infinite scroll, 20 per page, cursor-paginated

### Out of Scope
- ❌ Payment processing (Paddle checkout, webhooks, customer portal, invoices) — next mission
- ❌ Automatic downgrades / grace periods (designed in §13, not built)
- ❌ Multiple demos per run (one demo already holds several videos)
- ❌ Slack delivery (code stays, switched off)
- ❌ Changing how graph-execution scores test cases (it already does)

## 5. User Stories

1. **As a Pro user, I want 8-hour runs and 2 active runs, so that I can build two larger features at once.**
   Example: `whoami` / Usage shows "Pro · 8 runs/day · 2 active · 8 h per run"; a second `start_run` while one is running succeeds.
2. **As a developer, I want to install `/gx-prd` with one command, so that my agent writes PRDs gx Cloud accepts.**
   Example: Settings → Connect your agent → "Install the PRD skill" → copy `mkdir -p ~/.claude/skills/gx-prd && curl -fsSL https://api.gx.cloud/skills/gx-prd/SKILL.md -o ~/.claude/skills/gx-prd/SKILL.md`.
3. **As a developer using `/gx-prd`, I want it to ask me what's missing, so that I don't have to remember every section.**
   Example: no test scenario discussed → the skill asks via AskUserQuestion "How should a tester check the export works?" with 2–3 proposed scenarios.
4. **As a coding agent, I want a rejected run to tell me exactly what is missing, so that I can fix the PRD and restart without asking the human.**
   Example: `get_run_status` → `status: "rejected"`, `rejection.missing: [{ section: "Test plan", problem: "Only unit tests are listed", fix: "Add an end-to-end scenario: start the app, steps, expected result" }]`.
5. **As a user, I want a rejected run refunded, so that a bad PRD doesn't eat my daily runs.**
   Example: Usage ledger shows "Refund · PRD incomplete" and runs-left goes back up.
6. **As a user, I want the tester to check my PRD's scenarios, so that a PR means the feature actually works.**
   Example: run page shows "Test plan: 5/6 passed (1 blocked)" with the per-case list; the PR description has the same table.
7. **As a new user, I want to finish onboarding after GitHub and an API key, so that I'm not blocked on an optional agent check.**
8. **As a user in dark mode, I want readable buttons and a working Copy, so that I can trust what I paste.**

Technical stories:
- **As the operator, I want to set a user's plan with one SQL update**, so that I can sell Pro/Max by hand before checkout exists.
- **As the operator, I want Slack switched off by a flag**, so that no half-supported channel sends messages.

## 6. Core Architecture & Patterns

```mermaid
sequenceDiagram
  participant A as Coding agent
  participant S as Server (MCP)
  participant R as Runner (sandbox)
  participant E as graph-execution
  A->>S: start_run(prd)
  S->>S: heading precheck
  alt headings missing
    S-->>A: error prd_incomplete (no charge)
  else ok
    S->>S: charge 1 run, status starting
    S->>R: create sandbox
    R->>S: hello / sign-in (subscription mode)
    R->>R: prd-check phase (rubric, LLM)
    alt blockers
      R->>S: prd_rejected {missing[]}
      S->>S: status rejected, refund prd_incomplete, notify
      A->>S: get_run_status → rejection.missing[]
    else pass (warnings allowed)
      R->>R: clone → setup → plan (tasks + test cases)
      R->>E: tasks/*.json + test-plan.json
      E-->>R: tester verdicts per case
      R->>S: finished (+ testPlan results)
    end
  end
```

Runner phase order becomes:
`signIn → prdCheck → clone → setup → plan → run → wrapUp` (`apps/runner/src/phases/index.ts`).

Patterns kept from the codebase:
- **Limits are snapshotted per run** (`runs.limits`), so a plan change never affects a running run.
- **Ledger refunds** carry the charge's day (`usage_ledger`, amount −1).
- **Contracts in `packages/contracts`** (zod) shared by server, runner and client; enums in `packages/db/src/schema/enums.ts` with `CHECK` constraints and a migration.
- **Fake + real agents** (`apps/runner/src/agents/fake-*.ts` / `real-*.ts`) — the PRD checker gets both, with scenario hooks for tests.

Files touched (main ones):
```
packages/db/src/schema/enums.ts          RUN_STATUSES += rejected; REFUND_REASONS += prd_incomplete; NOTIFICATION_KINDS += prd_rejected
packages/db/drizzle/…                    migration for the CHECK constraints
packages/contracts/src/{usage,runs,runner,mcp}.ts
apps/server/src/modules/usage/limits.ts  plans + limits, no tasksPerRun
apps/server/src/modules/usage/routes.ts  latest 5 + /usage/entries
apps/server/src/modules/runs/{service,tasks}.ts
apps/server/src/modules/prd/             new: headings precheck, rubric, skill file
apps/server/src/runner-api/handlers/prd-rejected.ts
apps/server/src/mcp/tools/{start-run,get-run-status}.ts
apps/runner/src/phases/prd-check.ts      new
apps/runner/src/agents/{real,fake}-prd-checker.ts   new
apps/runner/src/agents/real-planner.ts   + testCases, − maxTasks
apps/runner/src/engine/real-engine.ts    write test-plan.json
apps/client/src/pages/{Usage,Onboarding}.tsx, settings/Sections.tsx, settings/Settings.css
apps/client/src/components/{ui.tsx,AppShell.tsx}, index.html, public/manifest.webmanifest
```

## 7. Features

### 7.1 Plans

| Limit | Free | Pro ($29/mo) | Max ($79/mo) | internal |
|---|---|---|---|---|
| `computeMs` (run length) | 3 h | 8 h | 12 h | 12 h |
| `runsPerDay` | 2 | 8 | 15 | 1000 |
| `activeRuns` | 1 | 2 | 5 | 5 |
| `agentsAtOnce` | 3 | 5 | 5 | 5 |
| `answerWindowMs` | 3 h | 24 h | 24 h | 24 h |
| `reposPerRun` | 7 | 7 | 7 | 7 |
| `historyDays` | 30 | 30 | 30 | 30 |

- `PLANS = ['free', 'pro', 'max', 'internal']`; `UsageView.plan` enum widened.
- `tasksPerRun` is removed from `PlanLimits`, `UsageView.limits`, `planProblem`, the planner prompt/check (`real-planner.ts`), the fake planner's `tooManyTasks` scenario and the Usage page. Old runs' stored `limits.tasksPerRun` is ignored.
- Error/notification copy names the plan: "You've started 2 runs today, the Free plan's limit…" → uses the user's plan label.
- Usage page: a "Plans" card with three columns; the current plan has a "Current plan" pill; Pro/Max show "Contact us to upgrade" → `mailto:${VITE_SUPPORT_EMAIL}?subject=Upgrade to Pro`.

### 7.2 `/gx-prd` skill

Served at `GET /skills/gx-prd/SKILL.md` (public, `text/markdown`, cached 5 min). Claude Code and Codex both install this same file as a skill. Source lives in `apps/server/src/modules/prd/skill/SKILL.md`.

Behaviour the skill describes:
1. **Gather:** read the conversation, any linked issue, and explore the repo (CLAUDE.md/AGENTS.md, how the app starts, existing tests).
2. **Ask:** for every required section it can't fill confidently, ask with the **AskUserQuestion** tool, offering 2–4 concrete options with a recommendation. Always ask about the test plan if no end-to-end scenario was discussed.
3. **Write** `docs/prd/<kebab-name>.md` with exactly these headings (the gate matches them):
   - `## Problem`
   - `## Goals` (numbered)
   - `## Non-goals`
   - `## User stories` ("As a …, I want …, so that …")
   - `## Requirements` (files, commands, API shapes, messages; grouped by area)
   - `## Success criteria` (observable checkboxes)
   - `## Test plan` — end-to-end scenarios only: each with **ID**, **title**, **priority** (`must`/`should`), **steps** (start the app as TESTING.md describes, then user/API actions) and **expected** result. Unit tests are not scenarios.
   - Optional: `## Decisions` (table), `## Diagram` (Mermaid)
4. **Self-check** against the gate rubric (§7.3) and fix before finishing.
5. **Review:** show the path, ask the user to approve; on approval offer to start the run with `start_run`.

Install commands (added to `agentSnippets.ts` as a second snippet per agent):
- Claude Code: `mkdir -p ~/.claude/skills/gx-prd && curl -fsSL ${API_URL}/skills/gx-prd/SKILL.md -o ~/.claude/skills/gx-prd/SKILL.md`
- Codex: `mkdir -p ~/.codex/skills/gx-prd && curl -fsSL ${API_URL}/skills/gx-prd/SKILL.md -o ~/.codex/skills/gx-prd/SKILL.md`

### 7.3 The PRD gate

**Stage 1 — precheck (server, in `startRunForAgent`, before the charge).** Case-insensitive match of the 7 required `##` headings (aliases: "Acceptance criteria" → Success criteria, "Test scenarios"/"E2E tests" → Test plan, "Out of scope" → Non-goals). Any missing or empty (no non-whitespace content before the next heading) → `AppError('prd_incomplete', …)` with `details.missing[]`. No run is created, nothing is charged.

**Stage 2 — rubric check (runner phase `prdCheck`, after sign-in, before clone).** Status `checking_prd` ("Checking the PRD", tone `prog`). The PRD checker agent (Claude, with the user's credentials) returns:
```json
{ "verdict": "pass" | "reject",
  "blockers": [{ "section": "Test plan", "problem": "…", "fix": "…" }],
  "warnings": [{ "section": "Goals", "problem": "…", "fix": "…" }] }
```
Blockers (reject):
- a required section missing or empty
- success criteria none of which are observable (no status, UI text, output, file)
- test plan with no end-to-end scenario, or scenarios with no steps or no expected result, or only unit/integration test descriptions
- user stories with no actor or no goal
- requirements that contradict each other or the goals

Everything else is a warning: shown on the run page ("PRD notes"), passed to the planner, run continues. The checker runs at most 2 minutes; on timeout or malformed output (after 2 retries) the gate **passes with a warning** — we never reject on our own failure.

On reject the runner sends `prd_rejected { blockers, warnings }`; the server:
- sets `status = 'rejected'` (ended; frees the active slot), `endedAt`, stores `runs.rejection`
- writes a refund `prd_incomplete`
- notifies kind `prd_rejected` (dashboard + email default on): "“<title>” didn't start: the PRD is missing N things. Fix it with /gx-prd and start again."
- stops the sandbox

**Turning the gate off.** The gate is **on by default** for every account. Settings → Runs gets a toggle "Check PRDs before a run" (`settings.prdCheck: boolean`, default `true`, stored on the user's settings row; new column with default `true`).
- Turning it off opens a confirm dialog with the caution: *"Without the check, a run starts from any PRD. A PRD with no success criteria or test plan can use a full run and still give a weak result, and that run is not refunded. Turn off the check?"* Buttons: **Turn off check** (danger style) / **Keep it on**. Turning it back on needs no confirm.
- While off, the toggle row shows a warning line: "PRD check is off. Runs start from any PRD."
- Off skips **both** stages: no heading precheck in `start_run`, no `prdCheck` phase (the runner config gets `prdCheck: false`). The value is snapshotted on the run at start, like `limits`, so toggling mid-run changes nothing.
- When off, the test plan is still extracted if the PRD has one; with none, the engine runs without `test-plan.json` as today.
- `whoami` / `start_run` responses include `prdCheck` so the agent knows whether it will be checked.

### 7.4 Test plan → graph-execution

- The planner reply gains `testCases: [{ id, title, steps[], expected, priority, repo | "joint" }]`, derived from the PRD's Test plan (one case per scenario; it may split a scenario per repo). Validated with the same rules as `validate-tasks.ts` `planProblems`.
- `real-engine.ts`:
  - one repo → `<repo>/.agents/tasks/test-plan.json`
  - several repos → `project/tasks/<name>/test-plan.json` per repo with its cases, and `project/test-plan.json` with the `joint` cases (steps reach repos via `repos/<name>`)
  - no file when there are no cases for that folder
- graph-execution already scores it: `must` fail = blocker, `should` fail/blocked = major, fixer gets up to 3 passes; an open `must` failure means the result isn't applied. The runner reads the engine's final test-plan verdicts and sends them in `finished` as `testPlan: { passed, failed, blocked, cases[] }`; the run page shows a checklist and the PR description gets a "Test plan" table. A repo whose result wasn't applied because of an open `must` failure ends `not_done` with the failing case named (verify current wrap-up behaviour first; see §14).

### 7.5 Onboarding

- `done = githubConnected && repoCount > 0 && (keyCount > 0 || agentConnected)` (`apps/server/src/modules/account/onboarding.ts`). An agent that connected by signing in (OAuth) needs no key.
- Steps: 1 GitHub (required), 2 API key (required), 3 Connect your agent (optional: "Add the MCP server" + "Install /gx-prd"; connection check stays as a nice-to-have, never blocks), 4 Claude access (optional).
- Header reads "2 required steps" and the progress bar shows required steps; optional ones show "· Optional".

### 7.6 Dashboard polish

- **Dark mode:** `.btn-err-solid` keeps `background: var(--err)` in dark mode (fix specificity against `.btn` dark rules) with dark text `#1a0505`; audit `btn-primary`, `btn-need`, `btn-err-off`, `btn-danger` in both themes.
- **Copy field:** single-line snippets use a flex row (code grows, button `btn-sm`, vertically centred) instead of the absolutely-positioned tall button; multiline keeps the top-right button but as `btn-sm`.
- **Settings → Connect your agent:** "Create key & fill in" button creates key `Agent setup` (never expires), shows "Shown once" warning, fills both snippets. Until then the snippets show `gx_…`, Copy is disabled with hint "Create a key to fill in the command". Leaving the page clears the key from memory.
- **Favicon:** create `apps/client/public/favicon.svg` with exactly this content (it is not in the repo yet):

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" fill="none">
  <style>
    .bg { fill: #16171a; }
    .dot { fill: #ffffff; }
    .edge { stroke: #ffffff; }
    @media (prefers-color-scheme: dark) {
      .bg { fill: #ecedef; }
      .dot { fill: #16181b; }
      .edge { stroke: #16181b; }
    }
  </style>
  <rect class="bg" x="1" y="1" width="20" height="20" rx="5" />
  <circle class="dot" cx="7" cy="7.5" r="2" />
  <circle class="dot" cx="15" cy="7.5" r="2" />
  <circle class="dot" cx="11" cy="15" r="2" />
  <path class="edge" d="M7 9.5 10 13.3M15 9.5 12 13.3" stroke-width="1.4" />
</svg>
```

  Then add `<link rel="icon" type="image/svg+xml" href="/favicon.svg">` in `index.html`; manifest `icons` entry; `Logo` in `AppShell.tsx` renders the same SVG (inline, so it follows the theme toggle, not only `prefers-color-scheme`).
- **Slack:** `SLACK_ENABLED` (server, default `false`) gates the Slack routes (404 `slack_disabled`) and the Slack delivery channel; `GET /api/v1/settings` exposes `features.slack`. The client replaces the Slack section with an "Integrations" card: Slack row greyed, "Coming soon" pill; the Slack column is hidden in notification preferences.
- **Ledger:** see §10.

## 8. Technology Stack

Unchanged; no new dependencies.
- Server: Node 24, Fastify, Drizzle (Postgres), graphile-worker, zod, MCP over HTTP
- Runner: Node in a self-hosted sandbox, Claude Code CLI for agents, `graph-execution` 2.0.7 (bundled tgz)
- Client: React 19, React Router, TanStack Query, Vite 8, plain CSS with theme tokens
- Monorepo: pnpm 11, Nx 24, Vitest 5, TypeScript 6
- Infinite scroll: `useInfiniteQuery` + `IntersectionObserver` (no library)

## 9. Security & Configuration

- `GET /skills/*` is public and static: no user data, no key. The install command never embeds the API key.
- "Create key & fill in" uses the existing authenticated `POST /api/v1/api-keys`; the plaintext key lives only in React state.
- The PRD checker runs inside the sandbox with the user's Claude access; the PRD text and rejection reasons are scrubbed with `redact()` before they're stored or sent.
- `users.plan` is changed only by the operator (SQL) in this mission; the API never accepts a plan from the client.
- New env: `SLACK_ENABLED` (server, default `false`), `VITE_SUPPORT_EMAIL` (client).
- Migration adds the new enum values to the `CHECK` constraints; it is additive and safe to deploy before the code.

## 10. API Specification

**`POST /mcp` · `start_run`** — on precheck failure:
```json
{ "error": { "code": "prd_incomplete",
  "message": "The PRD is missing required sections: Test plan, Non-goals. Write it with /gx-prd and start again.",
  "details": { "missing": [{ "section": "Test plan", "problem": "missing", "fix": "Add a ## Test plan with end-to-end scenarios" }] } } }
```

**`get_run_status`** — `RunStatusForAgent` gains:
```json
{ "status": "rejected",
  "rejection": { "blockers": [{ "section": "Success criteria", "problem": "None can be observed", "fix": "List checks like 'GET /export returns 200 and a CSV'" }],
                 "warnings": [], "nextStep": "Fix the PRD with /gx-prd, then call start_run again." } }
```

**Runner → server event** `prd_rejected`: `{ blockers: Issue[], warnings: Issue[] }`; `prd_checked` (pass): `{ warnings: Issue[] }`. `finished` gains optional `testPlan`.

**`GET /api/v1/usage`** — `entries` is now the latest 5; adds `hasMoreEntries: boolean`; `limits` drops `tasksPerRun`; `plan` ∈ `free|pro|max|internal`; adds `plans: PlanCard[]` (name, priceUsd, limits) for the comparison card.

**`GET /api/v1/usage/entries?cursor=<opaque>&limit=20`** (new, `limit` 1–50, default 20):
```json
{ "entries": [ { "at": "…", "runId": "run_…", "runTitle": "…", "entry": "refund", "reason": "prd_incomplete" } ],
  "nextCodex": "eyJhdCI6…" | null }
```
Ordered by `created_at desc, id desc`, last 30 days; the cursor encodes `(created_at, id)`.

**`GET /skills/gx-prd/SKILL.md`** — `200 text/markdown`.

## 11. Success Criteria

Functional:
- ✅ A user with `plan = 'pro'` can have 2 active runs; a 3rd `start_run` fails with `active_run_limit`; a run's compute cap is 8 h.
- ✅ A Free user's 3rd run of the day fails with `daily_limit_reached` mentioning "Free plan".
- ✅ With "Check PRDs before a run" turned off (after confirming the caution), a PRD with no `## Test plan` starts and runs without a `checking_prd` step; turned back on, it's rejected again. New accounts have it on.
- ✅ No code path or UI mentions a task limit; a 30-task plan is accepted.
- ✅ `start_run` with a PRD lacking `## Test plan` returns `prd_incomplete`, creates no run, writes no ledger row.
- ✅ A PRD whose test plan lists only unit tests ends `rejected`, the ledger shows a `prd_incomplete` refund, runs-left is unchanged, and `get_run_status` lists the blocker with a fix.
- ✅ A PRD-checker crash or timeout never rejects a run.
- ✅ A complete PRD's scenarios appear in `test-plan.json` for each repo (and the joint one for multi-repo), and the run page shows per-case results.
- ✅ The curl install command downloads a SKILL.md with the 7 required headings and an AskUserQuestion instruction.
- ✅ Onboarding redirects to `/runs` after GitHub + API key, with no agent connected.
- ✅ Settings Copy never copies `gx_…`; after "Create key & fill in" it copies a working command.
- ✅ The Revoke-key confirm button has ≥ 4.5:1 contrast in dark and light.
- ✅ The browser tab and top-left logo show the gx favicon.
- ✅ No Slack UI is interactive; Slack routes return 404 when `SLACK_ENABLED=false`.
- ✅ Usage loads 5 ledger entries; "Show more" loads pages of 20 on scroll until the 30-day history ends.

Quality:
- ✅ `pnpm typecheck` and `pnpm test` pass; new code has unit/integration tests (server routes via `app.inject`, runner phases with fake agents, client with Testing Library).
- ✅ Manual check of every changed screen in light and dark mode.

## 12. Implementation Phases

**Phase 1 — Polish (≈1 day).** Goal: quick visible wins.
- ✅ Dark-mode buttons, Copy field layout, Settings "Create key & fill in"
- ✅ Favicon + logo
- ✅ Slack flag + Integrations card
- ✅ Ledger pagination + infinite scroll
- Validation: client tests, `/usage/entries` route tests, visual check both themes.

**Phase 2 — Plans (≈1 day).** Goal: limits per plan, no task cap.
- ✅ `limits.ts`, contracts, migration-free (plan is text)
- ✅ Remove `tasksPerRun` (server, runner planner, fake planner, client)
- ✅ Plan copy in errors/notifications; Usage plan card
- Validation: run-start tests per plan (active, daily, compute), planner tests without a cap.

**Phase 3 — `/gx-prd` + onboarding (≈1 day).** Goal: users can install the skill.
- ✅ SKILL.md, `/skills/*` routes
- ✅ Install snippets in Settings and onboarding; onboarding `done` rule
- Validation: route test, onboarding spec (done without agent), manual install in Claude Code.

**Phase 4 — PRD gate + test plan (≈3 days).** Goal: no wasted runs, real tests.
- ✅ Enums + migration (`rejected`, `checking_prd`, `prd_incomplete`, `prd_rejected`)
- ✅ Precheck in `startRunForAgent`
- ✅ `settings.prdCheck` (column, contract, Settings toggle + caution dialog, snapshot on the run, runner config flag)
- ✅ `prdCheck` phase, real + fake checker, `prd_rejected` / `prd_checked` handlers, refund, notification
- ✅ `get_run_status` rejection, run page rejection + warnings card, status labels
- ✅ Planner `testCases`, `test-plan.json` writing, results in `finished`, run page + PR table
- Validation: runner phase specs (pass / reject / checker failure), server handler specs, an end-to-end fake run that rejects and one that passes with a test plan.

## 13. Future Considerations

- **Paddle checkout** (merchant of record): pricing page → checkout → webhook sets `users.plan`; downgrade at period end, 7-day grace on failed payment, runs keep their snapshotted limits.
- Annual billing (2 months free).
- Slack integration back on; GitHub Checks / Linear as further integrations.
- A "fix my PRD" MCP tool that returns the rubric so agents can self-check before `start_run`.
- Per-plan repos-per-run or agents-at-once increases for Max if usage shows demand.

## 14. Risks & Mitigations

1. **The LLM gate rejects good PRDs.** → Reject only on listed blockers; everything else is a warning; checker failures pass; log every verdict for tuning; the precheck aliases common heading names.
2. **Test plans make runs slower or fail more.** → graph-execution already caps fix passes at 3; `should` cases never block; the compute cap still applies.
3. **Wrap-up doesn't yet understand "result not applied because of a `must` failure".** → First task in Phase 4: confirm what `real-engine.ts`/`wrap-up.ts` do with an unapplied result and map it to `not_done` with the case named.
4. **Skill and gate drift apart.** → Both live in `apps/server/src/modules/prd/`; a test asserts that every required heading in the gate appears in SKILL.md.
5. **Adding enum values breaks old clients/contracts.** → Additive migration first; contracts `passthrough` where the client reads status; client falls back to a neutral label for unknown statuses.

## 15. Appendix

- Related PRDs: `docs/prd/cloud-product.md` (§7.14 Usage, §7.16 limits), `docs/prd/run-demo.md`, `docs/prd/pr-before-demo.md`, `docs/prd/engine-graph.md`
- graph-execution test plans: `apps/runner/node_modules/graph-execution/README.md` ("Test plans (optional)", "Multi-repo suites")
- Existing validator for `test-plan.json`: `apps/runner/src/engine/validate-tasks.ts`
- Source templates for the skill: `~/.claude/commands/create-prd.md`, `~/.claude/skills/to-spec/SKILL.md`
- Set a plan by hand: `update users set plan = 'pro' where email = '…';`
