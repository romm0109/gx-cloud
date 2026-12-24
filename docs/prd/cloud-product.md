> Superseded by `docs/prd/run-redesign.md`. (the Continue sections)
# graph-execution Cloud: product PRD

| | |
| --- | --- |
| Status | Draft for review |
| Date | 2026-11-18 |
| Epic | KAN-105 |
| Scope | What the product does and the rules it follows. No technical design. The architecture is decided separately. |

---

## 1. Summary

graph-execution Cloud turns a product spec into pull requests without the developer running anything themselves.

The developer sends a PRD from their own coding agent (Claude Code or Codex). We clone their repos into an isolated workspace, break the PRD into a graph of tasks, run AI agents on the tasks in parallel, and open one ready-for-review pull request per repo.

When an agent finds that the plan doesn't fit the code, or a decision is missing, it stops and explains why. Only that part of the work waits. An arbiter agent decides what it is allowed to decide, and asks the developer the rest as a short multiple-choice question. Then the run continues without redoing finished work.

## 2. The problem

- The open-source graph-execution engine is powerful, but it needs the developer's own machine, a local clone, task files and a terminal session that stays open for hours.
- Long runs fail in two ways today:
  - an agent that hits a wrong assumption pushes through and produces the wrong thing;
  - or it fails, and the developer has to restart.
- Developers want to hand off a spec and come back to a PR. They want to step in only when a real decision is needed, wherever they are, including from their phone.

## 3. Goals and non-goals

### Goals

1. **PRD to PR without setup.** No local clone, terminal or task files.
2. **Work from the coding agent.** Users start, follow and answer runs from Claude Code or Codex. The web dashboard is the full view.
3. **Pause, decide, continue.** When the plan is wrong, only the affected work waits. Decisions come from the arbiter or the user, and finished work is never redone.
4. **Interruptions only when needed.** The user chooses how much the arbiter may decide alone.
5. **No lost work.** Every run that did something leaves a PR, a draft PR if it didn't finish. Stopped runs can be continued.
6. **Safe for users' code and accounts.** Each run is isolated, and the user's credentials are never exposed to the agents.
7. **A useful free plan** with clear limits.

### Non-goals (first release)

- Teams, shared accounts or shared quotas.
- Providers other than Claude (Codex comes later).
- Acting on PR review comments (follow-up runs on a PR).
- Projects that need Docker or hosted services (databases, Redis) to run their tests.
- Paid plans and payment. The limits are designed so paid plans can be added later.
- Editing tasks, retrying tasks or opening a terminal from the dashboard.
- Answering questions from Slack or by replying to an email.
- Remembering a Claude subscription sign-in between runs.

## 4. Users

**Primary user:** an individual developer who uses an AI coding agent every day and has repos on GitHub. They are comfortable with PRs and code review. They want to understand and trust what the agents did.

**What they need:**

- Starting a run is one sentence to their agent.
- They aren't interrupted unless a real decision is needed, and when they are, they can answer in under a minute from their phone.
- Every decision is explained in the PR.
- Nothing finished is lost, and nothing unexpected is charged.

## 5. Key concepts

| Concept | Meaning for the user |
| --- | --- |
| **Run** | One PRD being built across 1 to 7 repos. It ends with one PR per repo. |
| **Task** | One unit of work in the run. Tasks depend on each other and form a graph. |
| **Workspace** | The isolated environment a run executes in. One per run, never shared. |
| **Question** | Something the user must answer. Questions come from setup, from planning ("clarify") or from an escalation. |
| **Escalation** | An agent stopped because the plan, the spec or the code didn't fit, and explained why with evidence. |
| **Arbiter** | Our deciding agent. It reviews each escalation and either decides or asks the user. |
| **Decision** | How an escalation was resolved and who decided (the arbiter or the user). Every decision appears in the PR. |
| **Autonomy** | How much the arbiter may decide alone: Ask, Balanced (default) or Full. |
| **Compute** | Time the run spends working. Time spent waiting for the user doesn't count. |
| **Continue** | Start a new run that picks up an unfinished run where it stopped. |
| **Retry** | Run the failed work of a run again in the same run (its failed slices, or its failed tasks), while it builds or after it ended, with an optional note for the agents. No new run and no new charge; the first retry adds 1.5 h of compute. See [`run-retry.md`](run-retry.md). |

## 6. User journeys

### 6.1 Getting started

1. The user signs up with email and password and verifies their email. Or they choose **Continue with Google** or **Continue with GitHub**, on sign-up and on log-in alike.
   - Terms are accepted by continuing.
   - A Google or GitHub sign-up counts as a verified email, also for invite-only approval.
   - GitHub sign-up also connects GitHub and grants the trial, so step 2 is already done.
2. They sign in with GitHub and choose which of their repos gx may use.
3. They create an API key, shown once, with an optional expiry date.
4. They copy a ready-made snippet to connect their coding agent (Claude Code or Codex).
5. They choose how runs use Claude:
   - add their own Anthropic API key;
   - or use their Claude Pro or Max subscription and sign in at the start of each run.
6. The dashboard shows an example of how to start the first run.

### 6.2 Starting a run

1. The user tells their agent: *"Build `docs/prd/export.md` in `acme/api` and `acme/web` with gx Cloud."*
2. The agent starts the run. It can also pass:
   - the base branch per repo;
   - the autonomy level;
   - whether to approve the tasks before work starts.

   The autonomy level and task approval come from the user's settings (7.8). The agent passes them only to override the settings for this run.
3. The run is refused if any of these is true. Each error explains how to fix it:
   - the daily limit is reached (the error says when it resets);
   - another run is active;
   - a repo isn't connected (with a link to connect it);
   - the user doesn't have write access to a repo on GitHub;
   - GitHub access was revoked (with a link to reconnect);
   - there are more repos than allowed;
   - Claude access isn't set up;
   - the email isn't verified.
4. The agent receives a link to the run page.

### 6.3 Signing in (subscription users only)

1. The agent receives a sign-in link within about a minute of starting the run.
2. The user signs in on Anthropic's own site. In return they get a code, which they give to their agent, and the agent passes it to the run.
3. We never store the sign-in. It lasts for that run only and is gone when the run ends.
4. If the sign-in isn't finished within 30 minutes, the run ends and doesn't count toward the daily limit.

### 6.4 Setup and planning

1. We prepare each repo so the agents can build and test it.
   - If the repo describes its own setup (a committed setup file), we follow it.
   - Otherwise we remember what worked from an earlier run on that repo.
   - Otherwise a setup agent works it out.
   
   What the setup agent finds is saved for later runs and offered to the user as a setup file in the PR.
2. If tests can't run (for example, a required secret is missing), the user is asked whether to add the secret and retry, or to continue with lighter checks (build and lint only). The PR says which checks were used.
3. The PRD is broken into tasks.
   - If the PRD is too vague, the user gets questions first, for example how to narrow it.
4. If the user asked to approve the tasks, they see the task list and can approve it or send feedback. Feedback produces a new list.

### 6.5 Following a run

- The run page shows:
  - the live graph: the tasks, then the engine's validate, reviewer, fixer and apply steps, with each node's status;
  - what each agent is doing right now ("running `pnpm test`");
  - how much each task has changed;
  - compute used and left;
  - the decisions made so far.
- Each task has a read-only transcript of what its agent did. Secrets are hidden.
- The user's agent can ask for the same status at any time.

### 6.6 Escalations and questions

1. An agent stops on a task and explains why, with evidence (files, lines, quotes from the spec).
2. Only that task and the tasks that depend on it wait. The rest keeps going.
3. The arbiter reviews it:
   - If the run's autonomy allows it, the arbiter decides: it either explains why the agent should continue as planned, or it adjusts the plan. The run continues, and the decision is recorded.
   - Otherwise it asks the user: each question has 2 to 4 options with one marked **recommended** (and why), plus a free-text answer.
4. The user is notified by email, in the dashboard, by web push or by Slack, whichever they chose. Every notification links to the question.
5. The user answers on the web (phone-friendly) or from their coding agent.
6. If an answer is unclear, the user may get one follow-up question. Then the work continues from where it stopped.
7. While nothing can continue without the user, the run pauses, and compute stops counting.

### 6.7 Getting the result

1. Before opening PRs, the run brings in the latest changes from each base branch. If they conflict, an agent resolves the conflict and the checks run again.
2. On a fully done run, the PRs open first, with a Demo section that says the demo is being recorded, and the run shows as **Done · recording the demo**. Then a demo agent starts the app and records what was built: a video of the new UI flow, API request and response examples, and command output (see `docs/prd/run-demo.md` and `docs/prd/pr-before-demo.md`). It gets the run's remaining compute plus 15 minutes, at most 40 minutes. When it ends, every PR's Demo section is updated, and the run is done.
3. The user gets **one PR per repo, ready for review**, linked to each other. Each PR description contains:
   - a summary of the PRD;
   - the tasks and their status;
   - every escalation, with its decision and who decided;
   - any assumptions the arbiter made;
   - review and test notes;
   - a **Demo** section: a GIF of the new flow linked to the run page, the API and command examples, what was mocked and what didn't work, or why there's no demo. Every PR of the run shows the same demo; a partly done run has none;
   - which checks ran;
   - anything we removed from the changes (see 7.10);
   - a link to the run page.
4. The user is notified that the PR is ready, then again when the demo is ready (or why there's none).

### 6.8 When a run doesn't finish

- **Compute limit reached, a question expired, or the user cancelled after some work was done:** the run ends **partly done**. The user gets a **draft PR** with the finished work, and a clear list of what's missing and why.
- **Continue:** the user can continue a partly done, cancelled or failed run from the dashboard or their agent. The new run:
  - asks any unanswered questions again first;
  - then does only the missing work;
  - updates the same PRs.
  
  A continued run counts as one new run.
- **Retry:** a run with failed work can be retried in the same run (live, or after it ended) while it has compute; the first retry adds 1.5 h. See [`run-retry.md`](run-retry.md).

## 7. Requirements

### 7.1 Account

- Sign up with email and password, verify the email, reset the password, log in and log out. Sign up and log in also work with Google or GitHub (see 6.1).
- **Linking rule.** A verified email from Google or GitHub links to the account with the same email. If that account's email was never verified, the pre-hijack rule applies: its password is removed, its sessions are signed out and its connected apps are disconnected. After the first link, the account is found by the provider's ID, never by email.
- **Last-method rule.** A user can't unlink Google or disconnect GitHub when it is their only way in.
- Settings › Sign-in methods shows the methods and lets the user link, unlink, connect or disconnect them.
- A user without a password sets one through the password-reset email.
- The email must be verified before the first run.
- Deleting the account deletes all of the user's runs, settings and secrets. We also revoke our GitHub access.

### 7.2 Connecting GitHub

- The user signs in with GitHub (one GitHub account per gx account). GitHub grants access to the repos the user can reach.
- In the dashboard, the user chooses which of those repos gx may use, and can change that selection at any time. **We use only the selected repos.**
- A run needs the user's own write access to each of its repos, checked when the run starts.
- If an organization restricts third-party apps, the dashboard says so and explains that an organization owner must approve gx.
- The dashboard lists the connected repos.
- **We write to a repo only** to push the run's own branch (`gx/<run-id>`) and open or update its PR. We never push to other branches.
- If the user revokes our GitHub access during a run, the run is cancelled, the user is notified, and the connection shows as disconnected. If the user loses access to a repo, its runs are refused until access is restored.
- Disconnecting GitHub revokes our access on GitHub.

### 7.3 Claude and Codex access

- A run works with one provider: Claude (Claude Code) or Codex. The coding agent picks it with `start_run`'s `provider`; without one, the run uses the user's default provider. A continuation uses its source run's provider. Codex is available only while `FEATURE_CODEX` is on.
- **Own API key:** the user adds an API key of the provider's company: an Anthropic key for Claude, an OpenAI key for Codex. It is billed to them, never shown again, never visible to the agents, and can be replaced or deleted. A run uses the key when the user has a valid one for its provider, else the subscription.
- **Subscription:** the user signs in for each run (6.3). We never store the sign-in. A run that has to restart after a failure on our side (7.13) asks the user to sign in again.

### 7.4 Coding agent integration

The user's coding agent can:

| Capability | Behavior |
| --- | --- |
| Start a run | PRD, repos (1–7, with an optional base branch each), autonomy (Ask, Balanced or Full) and task approval (on or off), each overriding the user's setting for this run only, Claude access mode. Returns the run link, and the sign-in link for subscription runs. Retrying the same request doesn't start a second run. |
| Submit the sign-in code | Passes the code from Anthropic's sign-in to the run. |
| Get a run's status | Phase, tasks done and total, compute used and left, open questions with their options, the sign-in link while waiting, PR links, and why the run ended. |
| Answer questions | Answers one or more open questions by option or free text. |
| List runs | Recent runs with status and PR links. |
| Cancel a run | Stops it (see 7.12). |
| Continue a run | Starts a continuation of an unfinished run (6.8). |
| Retry a run | Retries the failed work of a run in the same run, optionally with a note (`retry_run`, 6.8, [`run-retry.md`](run-retry.md)). Retry publishing (`retry_publishing`) opens the PRs a run couldn't open while GitHub access was revoked. |

Every error says what went wrong and how to fix it.

### 7.5 Repo settings

For each connected repo, the user can set:

- **Secrets for tests:** name and value pairs. Values can't be seen again after saving. This is the only way to give tests secrets.
- **Extra allowed hosts:** exact host names (for example a private package registry) that the agents may reach for this repo, at most 10. They can be set only in the dashboard, never from a file in the repo.
- **Default base branch.**
- **Saved setup:** what worked last time, shown read-only, with a way to clear it.

### 7.6 Setup

- Setup runs once, before the first task.
- The order is: the repo's own setup file, then the saved setup, then the setup agent.
- If the saved setup stops working, the setup agent runs again.
- If the setup agent produced a setup and the repo has no setup file, the PR adds one so the user can keep it.
- If tests can't run, the user is asked (6.4). Under Full autonomy, the arbiter chooses lighter checks itself and says so in the PR.

### 7.7 Planning

- When the account setting is on, the planner splits the PRD into stacked slices, each with its own PR (see [`stacked-slices.md`](stacked-slices.md)).
- A PRD that's too vague leads to questions before any work starts.
- **Optional task approval:** approve, or send feedback and get a new list. Approval works like a planning question: the user is notified and reminded, can answer from their coding agent, and has the same answer window.

### 7.8 Autonomy and the arbiter

| Autonomy | The arbiter may decide alone | It asks the user |
| --- | --- | --- |
| **Ask** | Nothing. It only writes the questions and recommends an option. | Every escalation, every planning and setup question |
| **Balanced** (default) | Tell the agent to continue as planned, with guidance. Adjust tasks that haven't started, without changing what the PRD asks for. | Removing work, redoing finished work, changing scope, a redesign, anything against the PRD, and every planning and setup question |
| **Full** | Everything except abandoning the whole run. It answers planning questions with its best assumption, and every assumption is listed in the PR. | Only a missing test secret, and even then it may choose lighter checks instead |

- The user picks the arbiter's model in settings (default: Opus 5.5).
- The user sets their default autonomy (default: Balanced) and whether to approve tasks (default: off) in settings. A run uses these unless the coding agent overrides them when starting it (7.4).
- Every decision is recorded with its reasoning and shown on the run page and in the PR.

### 7.9 Questions

- Each question shows:
  - why it is asked;
  - the evidence;
  - which tasks it blocks;
  - 2 to 4 options, one of them recommended with its reason;
  - a free-text answer;
  - the time left to answer.
- Several questions can be open at once, and each is answered on its own.
- **Answer window** (Free: 3 hours). The user gets a reminder after a third of the window and again 30 minutes before it ends.
- **When an escalation question expires,** the tasks it blocks are **dropped**, the rest of the run continues, and the run ends partly done. The PR lists the dropped tasks and the unanswered question, and continuing the run asks it again.
- **When a setup or planning question, or a task approval, expires,** no work has been done yet, so the run ends cancelled and doesn't count toward the daily limit.

### 7.10 Results and pull requests

- One PR per repo, linked to each other, from the run's own branch.
  - **Ready for review** when everything is done, **draft** when it's partly done.
- A sliced run (7.7) opens one PR per slice per repo, stacked: a slice with a parent targets its parent's branch, so each PR shows only its own slice (see [`stacked-slices.md`](stacked-slices.md)).
- The PR is brought up to date with its base branch before it opens (6.7). If a conflict can't be resolved in time, the PR opens against the older base and says so.
- **PRs never contain:**
  - installed dependencies (for example `node_modules`);
  - build output;
  - environment files (`.env*`);
  - files over 5 MB;
  - the values of the repo's test secrets.
  
  If an agent added any of these, they're removed, and the PR description says what was removed.
- The PR description contents are listed in 6.7.

### 7.11 Compute limit

- Each run has a compute limit (Free: 2 hours). Time spent waiting for the user doesn't count. Time spent by the arbiter and the setup agent does.
- At 80% the user is warned.
- **15 minutes before the limit,** no new tasks start, and tasks already running may finish. The final review is skipped.
- **At the limit,** unfinished tasks stop. Their work isn't included, and they're listed as not done.
- Opening the PRs after the limit doesn't count toward it.
- A run that reaches its limit counts toward the daily limit.

### 7.12 Cancel

- **If at least one task is finished,** cancelling produces a draft PR with that work. The latest base isn't merged in, and there's no review.
- **If nothing is finished,** there's no PR.
- A run cancelled before any task started doesn't count toward the daily limit.

### 7.13 Reliability

- If a run's workspace fails because of us, the run **recovers automatically** from its latest progress.
  - Tasks that were in progress restart, and finished tasks are kept.
  - Recovery doesn't count as a new run.
  - Subscription runs ask the user to sign in again.
- After two failed recoveries the run ends as failed and doesn't count toward the daily limit.

### 7.14 Dashboard

| Page | What it shows |
| --- | --- |
| **Runs** | All runs: status, repos, progress, PR links, and a clear "needs your input" marker. Filters: active, needs input, finished. |
| **Run** | The live task graph, the current phase, compute used and left, open questions, decisions, a transcript and activity for each task, and PR links. Cancel while active, or while it waits for a retry or for GitHub. Retry for failed work (a failed slice, the failed tasks, or the run after it ended; after the end it replaces Continue while a retry is possible), Continue when stopped, the run's attempts, and a banner while GitHub access keeps its PRs from opening. Special views for waiting for sign-in, waiting for approval, paused, partly done and failed. |
| **Question** | A deep-linkable, phone-friendly form for one question or all of a run's open questions. |
| **Task approval** | The task list, with Approve and Send feedback. |
| **Notifications** | Everything we notified the user about, with links. |
| **Usage** | Runs left today and when they reset (in local time), the active run, plan limits, and recent charges and refunds. |
| **Settings** | API keys, connecting the coding agent, GitHub and repo settings, Claude access, model, default autonomy and task approval, notifications, account. |

The dashboard has light and dark themes. The question form, the run summary and notifications work well on a phone.

### 7.15 Notifications

- **Events:**
  - input needed;
  - reminder;
  - question expired;
  - sign-in needed;
  - 80% of compute used;
  - PR ready;
  - run partly done;
  - run failed;
  - daily limit reached.
- **Channels:**
  - email;
  - in the dashboard;
  - browser and phone push;
  - Slack (a message with a link, not buttons).
- The user chooses channels per event.
  - Defaults: email and dashboard for everything; push for input needed, reminders and PR ready.
  - Slack is off until set up.
- Each notification is sent once per channel.

### 7.16 Plans and limits

Every user starts on **Free**:

| Limit | Free |
| --- | --- |
| Runs started per day | 2 (resets at 00:00 UTC, shown in local time) |
| Active runs at once | 1 (including runs waiting for an answer) |
| Compute per run | 2 hours |
| Repos per run | 7 |
| Agents working at once | 3 |
| Time to answer a question | 3 hours |
| History kept | 30 days |

- Paid plans will raise these numbers. They will never include or resell Claude usage.

**A run doesn't count toward the daily limit when:**

- it failed because of us;
- the sign-in timed out;
- it was cancelled or a question expired before any task started.

These refunds are automatic and shown to the user. A recovery is free. A continuation counts as one run.

### 7.17 History, transcripts and deletion

- **Kept for 30 days after a run ends:**
  - the run's details;
  - its questions, answers and decisions;
  - the agents' transcripts;
  - what's needed to continue it.
- **After 30 days,** only a minimal record remains: status, dates and PR links.
- **We never keep a copy of the user's code** beyond what's needed to continue the run, which is the run's own changes and its progress.
- The user can delete a run at any time. PRs on GitHub are untouched.

## 8. Trust, safety and privacy

These are product promises, and each must hold whatever the implementation.

1. **Isolation.** Each run has its own workspace, never shared with another run or user, and destroyed when the run ends.
2. **Keys stay hidden.**
   - The user's Anthropic API key is never visible to the agents or inside the workspace.
   - We can't show it again after it's saved.
3. **No stored Claude sign-ins.** A subscription sign-in exists only for the run it was made for. The sign-in code is never stored or logged.
4. **Limited GitHub use.**
   - We use only the repos the user selected.
   - We write to them only to push the run's own branch and open or update its PR.
   - The user's GitHub access is never visible to the agents or inside the workspace.
5. **Controlled network.** Agents can reach only what the run needs, plus the extra hosts the user allowed for that repo.
6. **Secrets never appear** in logs, transcripts or PRs. Secrets the user added are hidden in transcripts.
7. **The user owns their data.** Transcripts are visible to the user, and runs and accounts can be deleted.
8. **Abuse controls:**
   - email verification;
   - per-account limits;
   - detection of misuse such as crypto mining or spam.
9. **Provider terms.**
   - We follow Anthropic's terms: users sign in to the unmodified Claude Code, we don't store their sign-in, and we don't resell their usage.
   - We don't use Anthropic or Claude names or logos in our branding.

## 9. Quality bar

| Area | Requirement |
| --- | --- |
| Starting | Starting a run answers within 2 seconds. A subscription sign-in link is ready within 60 seconds for 95% of runs. |
| Live view | Task changes appear on the run page within 3 seconds. |
| Reliability | No run is lost to a failure on our side (7.13). |
| Phone | The question form, run summary and notifications are fully usable at phone width. |
| Accessibility | Keyboard navigation and screen readers are supported. Status is never shown by color alone. |
| Clarity | Every error and end state says what happened and what the user can do next. |

## 10. Success metrics

| Metric | Why it matters |
| --- | --- |
| Sign-ups that start a first run within 24 hours | Setup is easy enough |
| Share of runs that end done (not partly done or failed) | The core promise works |
| Median time from start to PR | Speed |
| Share of PRs merged within 7 days (not measured in the first release) | The output is useful |
| Share of escalations the arbiter decides alone, by autonomy level | Fewer interruptions |
| Median time to answer a question, and the share that expire | Questions are clear and reach the user |
| Share of runs refunded | Our own reliability |
| Repeat usage: users with 3 or more runs in their first two weeks | Retention |

## 11. Acceptance scenarios

1. **First run:** a new user signs up, connects GitHub, creates a key, connects Claude Code, starts a run on one repo and gets a ready PR. The run counts once.
2. **Two repos:** a run across two repos opens two linked PRs.
3. **Subscription:** the sign-in link arrives within a minute and the run proceeds after sign-in. An unfinished sign-in ends the run after 30 minutes without counting.
4. **Setup learned:** a repo without a setup file gets a working setup and a setup file in its PR. The next run on it starts faster.
5. **Missing secret:** the user chooses lighter checks, and the PR says so.
6. **Vague PRD:** the user is asked to clarify before any work starts. The tasks reflect the answers.
7. **Arbiter decides** (Balanced): a weak concern is overruled with guidance. The user isn't asked, and the decision is in the PR.
8. **User decides:**
   - the user gets an email about an escalation;
   - they answer from their phone;
   - the blocked tasks continue, and finished tasks aren't redone.
9. **Pause:** while only the blocked work is left, compute stops counting, and it resumes after the answer.
10. **Expiry:** an unanswered question drops its tasks and the rest finishes. A draft PR lists what's missing, and continuing asks the question again, finishes the work and makes the PR ready.
11. **Compute limit:** the user is warned at 80%, nothing new starts 15 minutes before the limit, and a draft PR follows.
12. **Failure on our side:** the run recovers from its latest progress without counting again.
13. **Cancel:** after some work there's a draft PR. Before any task there's no PR, and the run doesn't count.
14. **Base moved:** a conflicting change on the base branch is resolved before the PR opens.
15. **Clean PRs:** dependencies, build output, env files and large files never reach a PR.
16. **Limits:** a third run in a day, or a second active run, is refused with a clear reason and the reset time.
17. **Access removed:** removing our GitHub access cancels the affected run.
18. **Deletion:** deleting a run removes its history. Deleting the account removes everything.

## 12. Dependencies

- **Open-source engine:** escalation and resolve (KAN-106, KAN-107): pausing part of the graph, resolving and continuing without rerunning finished work.
- **Provider terms (KAN-118):**
  - accept Anthropic's Commercial Terms;
  - ask Anthropic whether a sign-in may be kept between runs;
  - check OpenAI's terms before adding Codex.
- **Legal:** terms of service and a privacy policy, because we process users' code.

## 13. Open product questions

1. **Balanced autonomy:** where exactly is the line for "adjust tasks without changing what the PRD asks for"? Check against real escalations.
2. **Paid plans:** limits, price and payment, without reselling Claude usage.
3. **Remembering the subscription sign-in between runs,** if Anthropic allows it.
4. **When to add Codex.**
5. **Later:** teams, follow-up runs on PR review comments, and answering from Slack.
