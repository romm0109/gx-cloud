---
name: gx-prd
description: Write a PRD for a gx Cloud run in docs/prd/<name>.md with the exact sections the gx Cloud PRD check needs (Problem, Goals, Non-goals, User stories, Requirements, Success criteria, Test plan with end-to-end scenarios), asking the user about anything that is unclear, then offer to start the run. Use when the user wants a PRD or spec for gx Cloud, or before calling start_run without a PRD.
---

# gx PRD

Write a PRD that a gx Cloud run can build from. The run works unattended: agents plan, build, review and test from this file alone. Every decision a human would otherwise make has to be in the PRD. gx Cloud checks the PRD before the run starts and rejects it if a required section is missing, empty or too weak, so follow the shape below exactly.

## 1. Gather

Before you ask or write anything, collect what you can find yourself:

- **The conversation:** what the user asked for, the constraints they named, the decisions they already made.
- **Any linked issue:** if the user gives an issue number, URL or path, fetch it with its comments.
- **The repo:**
  - `CLAUDE.md`, `AGENTS.md` and any ADRs (`docs/adr/`).
  - How the app starts: `TESTING.md`, `README.md`, the `dev`/`start` scripts in `package.json`, `Makefile`, `docker-compose.yml`. The test plan's steps start the app this way.
  - Existing tests: where they live, which runner they use, and whether there are end-to-end tests (Playwright, Cypress, API tests against a running server).
  - The files and modules the change touches, and the patterns they follow.

## 2. Ask

For every required section you can't fill confidently from what you gathered, ask the user with the **AskUserQuestion** tool. Don't guess and don't leave a placeholder.

- Offer 2–4 concrete options per question, and mark the one you recommend with a short reason, e.g. "Return 409 with `already_exists` (recommended: matches the other create endpoints)".
- Group related questions in one AskUserQuestion call instead of asking one at a time.
- **Always ask about the test plan when no end-to-end scenario was discussed.** Propose scenarios based on what you learned (the main user flow, the main error case, one edge case) and let the user pick, change or add to them.
- Also ask about scope (what is out of scope), edge-case behaviour, names, messages and anything else that is expensive to change later.

If the AskUserQuestion tool isn't available, ask the same questions in plain text with numbered options and wait for the answer.

## 3. Write `docs/prd/<kebab-name>.md`

Use a short kebab-case name (`export-csv`, `login-rate-limit`). Create `docs/prd/` if it doesn't exist.

The PRD has **exactly these seven `##` headings**, spelled like this. gx Cloud matches them, so don't rename, number or merge them. Optionally add `## Decisions` and `## Diagram`. Use `###` and lower for anything inside a section.

```markdown
# <Title>

## Problem

What is wrong or missing today, who it affects, and why it matters now.

## Goals

1. A numbered list of outcomes this change delivers.

## Non-goals

- What this change deliberately does not do (out of scope).

## User stories

- As a <actor>, I want <goal>, so that <benefit>.

## Requirements

Grouped by area (### Server, ### Client, ### CLI …): the files to change, commands, API shapes
(method, path, request and response bodies, status codes), error codes and the exact user-facing
messages. Requirements must not contradict each other or the goals.

## Success criteria

- [ ] Observable checks only: a status code, UI text, command output, a file that exists.
      ("`GET /export` returns 200 and a CSV with a header row", not "export works well".)

## Test plan

### T1 — <title>
- **Steps:**
  1. Start the app as TESTING.md describes (e.g. `pnpm dev`).
  2. <user or API action>
  3. <user or API action>
- **Expected:** <what the user sees or the API returns>

### T2 — <title>
- **Steps:**
  1. …
- **Expected:** …

## Decisions

| Decision | Choice | Why |
| --- | --- | --- |

## Diagram

(a Mermaid diagram of the flow)
```

Test plan rules:

- Scenarios are **end-to-end only**: each one starts the app the way TESTING.md (or the README) describes, then drives it through the UI, the API or the CLI the way a user would.
- Every scenario has an **ID** (`T1`, `T2` …), a **title**, **steps** and an **expected** result.
- Every scenario must pass: a failing scenario blocks the result. Cover the main flow and anything that must not break.
- Unit tests and integration tests are **not** scenarios. Mention them under Requirements if they matter.

## 4. Self-check

Before you show the PRD, check it against the gx Cloud PRD check. Any of these blockers makes the run be rejected, so fix them first:

- A required section is missing or empty.
- None of the success criteria is observable (no status, UI text, output or file).
- The test plan has no end-to-end scenario, a scenario has no steps or no expected result, or the test plan only describes unit or integration tests.
- A user story has no actor or no goal.
- Requirements contradict each other or the goals.

Also look for warnings worth fixing: vague goals, requirements without exact messages or shapes, open questions left in the text.

## 5. Review

Show the user the path of the PRD (`docs/prd/<kebab-name>.md`) and a short summary of each section, and ask them to read it and approve it or ask for changes. Apply any changes and ask again.

When the user approves, offer to start the run with the gx Cloud `start_run` tool, passing the PRD text as `prd`, its path as `prdPath`, and the repos to change. If the gx Cloud MCP server isn't connected, tell the user how to start the run from the dashboard instead.
