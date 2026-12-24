# Design brief: graph-execution Cloud dashboard

Paste this into Claude Design. It describes the product, the people who use it, and every screen with realistic content. The full product spec is `docs/prd/cloud-product.md`.

---

## 1. What the product is

graph-execution Cloud turns a product spec (a PRD) into pull requests. A developer sends the PRD from their coding agent (Claude Code or Codex) by connecting it to gx Cloud. We then do the rest:

1. prepare an isolated workspace with the developer's GitHub repos;
2. split the PRD into a graph of tasks;
3. run AI agents on those tasks in parallel;
4. open one pull request per repo.

When an agent finds that the plan is wrong, it stops and explains why. Only that part of the graph pauses. Our "arbiter" agent either decides on its own or asks the developer a short multiple-choice question. Then the run continues where it left off.

**The dashboard is where developers:**
- set up their account;
- watch runs live;
- answer questions;
- get their PRs.

Most of the time they're *not* on it. They start runs from their editor, and they come back when an email or notification says "input needed" or "PR ready".

## 2. Who uses it

- Individual developers who use AI coding agents every day and are comfortable with GitHub, terminals and PRs.
- They want to trust what the agents did: what ran, what was decided, and why.
- They often answer questions **on their phone**, from an email link, while away from their desk.

## 3. Tone and look

- **A calm, precise developer tool.** It should feel trustworthy, not playful. The audience is used to GitHub, Linear and Vercel. It should *not* look like a marketing site.
- **Information-dense but readable.** Status at a glance, details on demand.
- **Monospace for code-like things:** branch names, file paths, commands, task ids, repo names.
- **Light and dark themes,** both first-class.
- **Desktop first, except** the question form, the run page's summary and the notifications, which must work well at phone width (about 390 px).
- **Brand restriction:** no Anthropic or Claude logos, names or colors as part of our identity. "Claude" may appear only as a plain-text provider name, for example "Sign in with your Claude subscription".
- The product name is **graph-execution Cloud**. It's fine to shorten it to "gx Cloud" in tight spaces.

## 4. Vocabulary (use these words in the UI)

| Word | Meaning |
| --- | --- |
| Run | One PRD being built across 1–7 repos |
| Task | One unit of work in the run's graph |
| Question | Something the user must answer. Comes from setup, planning ("clarify") or an escalation. |
| Escalation | An agent stopped because the plan or code didn't fit |
| Decision | How an escalation was resolved, and who decided it ("Arbiter" or "You") |
| Arbiter | Our deciding agent |
| Compute | Time the run spends working. Waiting for the user doesn't count. Free plan: 2 hours per run. |

### Run states and their labels

These need a consistent **status pill** with a semantic color:

| Label | When | Tone |
| --- | --- | --- |
| Starting | The run was just started | neutral |
| Waiting for sign-in | A subscription run waits for the user to sign in | needs the user |
| Setting up | The repos are being prepared | in progress |
| Planning | The PRD is being split into tasks | in progress |
| Waiting for approval | The user asked to approve the tasks first | needs the user |
| Running | Agents are working on tasks | in progress |
| Needs your input | A question is open; overrides the other labels | needs the user |
| Paused, waiting for you | Nothing can continue without the user; shown alongside the label | needs the user |
| Recovering | The run is recovering after a failure on our side | warning |
| Opening pull requests | The work is finished and the PRs are being opened | in progress |
| Done | All tasks are done and the PRs are ready | success |
| Partly done | Some tasks weren't done; a draft PR exists | warning |
| Cancelled | The user cancelled | neutral |
| Failed | The run failed; shows "Refunded" when it doesn't count | error |

### Task states

Each task is a node in the graph, and each state needs a visual treatment:

| Label | Meaning |
| --- | --- |
| Not started | |
| Running | An agent is working on it |
| Checking | Its checks (build, tests) are running |
| Done | Finished and included in the result |
| Needs decision | The agent stopped and explained why; must stand out the most |
| Waiting | Waits on a task that needs a decision |
| Dropped | A question expired, so it was dropped |
| Not done | Stopped at the compute limit |

## 5. Sample data (use this, not lorem ipsum)

- **Run title:** "Add CSV export to reports"
- **Repos:** `acme/api` (base `main`) and `acme/web` (base `main`)
- **Branch:** `gx/7f3c2a91`
- **Autonomy:** Balanced
- **Compute:** 1 h 12 min of 2 h used
- **Tasks:**

  | Id | Title | Depends on | State |
  | --- | --- | --- | --- |
  | 1 | Export service skeleton | none | Done |
  | 2 | CSV serializer with column mapping | 1 | Done |
  | 3 | `GET /reports/:id/export` endpoint | 2 | Running |
  | 4 | Store export history in `payments` table | 1 | Needs decision |
  | 5 | Export history API | 4 | Waiting |
  | 6 | Export button on the report page | 3 | Not started |
  | 7 | Export history list in settings | 5 | Waiting |

- **Activity line on task 3:** "running `pnpm test --filter api`"
- **Diff on task 3:** "+184 −12 in 6 files"
- **Escalation on task 4:**
  - **Reason:** "The spec says to store export history in the `payments` table, but `payments` holds billing records and has a NOT NULL `amount_cents` column. Writing exports there would break billing reports."
  - **Evidence:** `apps/api/src/db/schema/payments.ts`, lines 12–31, a snippet showing `amountCents: integer("amount_cents").notNull()`
  - **Question:** "Where should export history be stored?"
  - **Options:**
    1. "Create a new `report_exports` table" (**recommended**: keeps billing data untouched and needs one migration)
    2. "Reuse `payments` with a nullable `amount_cents`" (changes billing schema; risky)
    3. "Don't store history; drop tasks 5 and 7" (smaller scope)
    4. Free text: "Something else…"
  - **Expires in:** 2 h 41 min. **Blocks:** tasks 4, 5 and 7.
- **A decision already made:** "Task 2 asked whether to quote every CSV field. The arbiter decided: quote only fields that contain commas, quotes or newlines (RFC 4180). The spec doesn't require more."

## 6. Screens

### 6.1 Sign up, log in, verify email, password reset
- Simple forms: email and password, with clear errors ("That email is already registered. Log in instead?").
- After sign-up: a "Check your email" screen with resend.
- Reset password: request, then set a new password.

### 6.2 Onboarding (first login)
A checklist of 4 steps, each marked done once it's complete:
1. **Connect GitHub:** install our GitHub App on the repos you choose.
2. **Create an API key:** the key is shown once, with a copy button and a warning.
3. **Connect your agent:** a ready-made setup snippet to copy, with tabs for **Claude Code** and **Codex**. Show it as a monospace block with a copy button.
4. **Choose how runs use Claude** (optional): add an Anthropic API key, *or* use your Claude subscription. With a subscription, you sign in once at the start of each run.

The end state shows how to start the first run: *"In Claude Code, say: Build docs/prd/export.md in acme/api and acme/web with gx Cloud."*

### 6.3 Runs list
- Rows show:
  - the title;
  - a status pill;
  - repos (monospace);
  - progress ("4 / 7 tasks");
  - started time;
  - PR links when they exist;
  - a prominent **"Needs your input"** marker when a question is open.
- Filters: All, Active, Needs input, Finished.
- **Empty state:** explains that runs are started from your coding agent, and links to "Connect your agent".

### 6.4 Run page (the core screen)
**Header:**
- the title and the status pill;
- repos and base branches;
- autonomy level;
- a **compute meter** (1 h 12 of 2 h; a warning tint after 80%);
- **Cancel** while active, **Continue** when partly done, cancelled or failed.

**Phase strip:** Starting → Sign-in (only with a subscription) → Setting up → Planning → Running → Opening PRs → Done, with the current phase highlighted.

**Questions banner** (when any are open): "1 question needs your answer · expires in 2 h 41 min · Answer". Above everything else.

**Main area: the live task graph.**
- Nodes in the task states from section 4, with edges for dependencies.
- The escalated node draws the eye. The nodes waiting on it are visibly linked to it.
- Clicking a node opens a **task panel:**
  - title, state and dependencies;
  - the live activity line and diff stats;
  - tabs: **Summary**, **Transcript** (read-only agent log: messages, tool calls, commands, with secrets shown as `••••`) and **Diff stats**.
- Updates arrive live. Show changes subtly, without flashing.

**Side or bottom sections:**
- **Decisions:** each escalation with its decision, who decided (Arbiter or You) and a one-line reason.
- **Pull requests:** one per repo, marked "Ready for review" or "Draft".

**Special states of the same page:**
- **Waiting for sign-in:** a card that says "Sign in to your Claude subscription to start this run". It has the sign-in link, a note that the code goes back through your coding agent, and a 30-minute countdown.
- **Waiting for approval:** the task list with **Approve** and **Send feedback**.
- **Paused:** "Everything left is waiting for your answer. Compute isn't counting while you decide."
- **Partly done:**
  - what's done, what's missing and why ("2 tasks dropped because a question expired"; "compute limit reached");
  - the draft PR links;
  - **Continue run** ("Costs 1 run · asks the expired question again first").
- **Failed:** the reason in plain words and "Refunded: this run doesn't count toward today's limit".

### 6.5 Question form (mobile-first, deep-linked from emails)
- Run title, the asking task, and "Blocks tasks 4, 5, 7".
- **Context:** the reason, plus an evidence block with the file path and a code snippet.
- **Options as large tappable cards:** 2–4 of them, one marked **Recommended** with its reason, plus "Something else…" for free text.
- The expiry countdown and what happens on expiry: "If you don't answer, tasks 4, 5 and 7 are dropped and the rest continues."
- **Submit.** After submitting: "Answer sent. The run continues." Another state handles follow-up questions ("We need one more detail").
- Several open questions show one after another, with progress ("Question 1 of 2").
- **Answered or expired** states show read-only.

### 6.6 Notifications
- A bell with an unread count in the header, a dropdown and a full page.
- Kinds:
  - input needed;
  - reminder;
  - question expired;
  - sign-in needed;
  - 80% compute used;
  - PR ready;
  - run partly done;
  - run failed;
  - daily limit reached.
- Each opens the relevant run or question.

### 6.7 Usage
- **Runs left today:** "1 of 2 · resets at 02:00 your time".
- The active run, if any ("1 active run at a time on Free").
- **Plan limits:**
  - 2 runs/day;
  - 1 active run;
  - 2 h compute per run;
  - 7 repos per run;
  - 3 agents at once;
  - 3 h to answer a question.
- **Recent charges and refunds:** "Refunded: sign-in timed out".

### 6.8 Settings
- **API keys:** a list with name, prefix (`gxc_live_ab12…`), created and last used, and Revoke. "Create key" opens a modal that shows the key once.
- **Connect your agent:** the same snippets as onboarding.
- **GitHub:**
  - **Connected repos:** a list with a "Manage on GitHub" link.
  - **Repo detail:**
    - **Environment variables:** names only; values are write-only ("Set · hidden").
    - **Extra allowed hosts:** exact hostnames like `npm.acme.internal`, at most 10.
    - **Default base branch.**
    - **Setup recipe:** read-only commands, with "Clear".
- **Claude access:** add, replace or delete an Anthropic API key (shows only the last 4 characters). Explains subscription mode.
- **Models:** arbiter model select (default "Opus 5.5") with a one-line explanation of what the arbiter does.
- **Run defaults:** default autonomy (Ask / Balanced / Full, default Balanced) with a line on what each allows, and a "Approve tasks before work starts" toggle (default off). A note says the coding agent can override both for a single run.
- **Notifications:**
  - a grid of events (rows) × channels (columns: Email, In-app, Web push, Slack);
  - a "Connect Slack" field;
  - "Enable web push" for this browser.
- **Account:** email, password change, delete account (with a confirmation step on the page that lists what is deleted).

### 6.9 Emails (2 templates)
- **Input needed:** the run title, the question in one sentence, the recommended option, the expiry time and a big **Answer** button.
- **PR ready:** the run title, PR links per repo and a summary line ("7 tasks · 1 decision by you · 2 by the arbiter").

## 7. Components to design once and reuse
- Status pill (run states and task states)
- Compute meter
- Phase strip
- Task graph node, edge and the selected state
- Question option card (default, recommended, selected)
- Evidence or code block with a file path header
- Decision row (who decided, the reason)
- Countdown ("expires in 2 h 41 min")
- Copy-to-clipboard field (API key, config snippet)
- Empty states, loading skeletons, inline errors ("GitHub is disconnected for `acme/web`. Reconnect")

## 8. Accessibility
- Every state uses color **and** a label or icon; never color alone.
- Keyboard navigation through the graph (arrow keys between nodes, Enter opens the panel).
- Countdowns and live updates use polite live regions.
- Touch targets of 44 px or more on the question form.
