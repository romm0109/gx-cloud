# graph-execution Cloud: architecture

| | |
| --- | --- |
| Status | Draft for discussion |
| Date | 2026-11-19 |
| Product spec | [`docs/prd/cloud-product.md`](prd/cloud-product.md) |
| Data model | [`docs/data_models.md`](data_models.md), [`docs/erd.md`](erd.md) |

This document describes how the system is built: its parts, how a run moves through them, and how work is scheduled. The PRD says *what* the product does, and the data model says how its data is stored.

---

## 1. Requirements

These are what the architecture must support. They come from the PRD.

### Runs

- Run many runs in parallel, each in its own isolated managed sandboxes (one per job: main, slice, demo). A run lasts from minutes to many hours, and most of that time can be spent waiting for the user.
- A run survives any of our own components crashing or restarting, and recovers from its latest progress without redoing finished work.
- A paused run costs almost nothing, and its compute isn't counted.
- Time-based rules fire reliably: the 30-minute sign-in deadline, reminders, question expiry, the 80% warning, the compute limit and the step deadlines.
- Every step is safe to repeat. A retried start, a duplicate event or a late deadline never starts a second run, charges twice or runs a step twice.

### Credentials and security

- The user's API key and GitHub token never enter the sandbox, and agents still use Claude and GitHub.
- The sandbox reaches only allowed hosts. The user's test secrets enter it, but never leave it in logs, transcripts or PRs.
- We touch only the repos the user selected, and write only to the run's own branch.

### Responsiveness

- Starting a run answers within 2 seconds, and a sign-in link is ready within 60 seconds.
- Task changes reach the dashboard and the coding agent within 3 seconds.
- An answer from the web or the coding agent reaches the waiting run quickly.

### Data

- All run state is durable and can be queried for the dashboard and the coding agent.
- Large data, such as transcripts and checkpoints, can be stored and purged after 30 days.
- A run or an account can be fully deleted.

### Operations

- Everything is cloud native: containers that keep no state themselves and scale out, with infrastructure defined as code and separate staging and production.
- We can switch sandbox platforms without rewriting the rest.
- Everything can be traced by run, and support can see why any run ended the way it did.

---

## 2. Overview

```mermaid
flowchart LR
  subgraph USER["User"]
    CA["Coding agent<br/>Claude Code · Codex"]
    BR["Browser"]
  end
  subgraph CLOUD["Our cloud"]
    CDN["Dashboard<br/>static files on a CDN"]
    subgraph SRV["Server: one image, three roles"]
      API["api"]
      WK["worker"]
      EG["egress"]
    end
    PG[("Postgres")]
    OS[("Object storage")]
    KMS["Secrets / KMS"]
  end
  subgraph SBX["Managed sandbox platform"]
    PAPI["Platform API"]
    subgraph RUN["Sandboxes of a run: main · slice · demo"]
      RN["Runner"]
      EN["Engine"]
      AG["Agents"]
      AR["Arbiter · setup agent"]
    end
  end
  subgraph EXT["Outside services"]
    GH["GitHub"]
    AN["Anthropic API"]
    NT["Email · Push · Slack"]
  end
  BR --> CDN
  BR -- "REST + live updates" --> API
  CA -- "MCP" --> API
  API <--> PG
  WK <--> PG
  WK -- "create · pause · resume · destroy" --> PAPI
  PAPI -.-> RUN
  RN -- "events, commands<br/>outbound only" --> API
  RN --> EN --> AG
  RN --> AR
  AG -- "all traffic" --> EG
  AR --> EG
  RN -. "login relay tunnel<br/>(Claude subscription)" .-> EG
  RN -- "checkpoints, bundles" --> OS
  EG -- "+ API key" --> AN
  EG -- "clone" --> GH
  WK -- "push, PRs" --> GH
  WK --> OS
  WK --> NT
  SRV -.-> KMS
```

There are three things to deploy:

1. **The dashboard:** static files on Cloudflare's CDN.
2. **The server:** our monolith, one container image (section 3), one ECS Fargate task on AWS behind a load balancer (section 8, [`deployment.md`](deployment.md)).
3. **The runner image:** the Docker image each sandbox starts from (`apps/runner/docker/runner.Dockerfile`, built with `pnpm sandbox:image`). It's separate because it runs inside the sandbox, not in our server. In production each sandbox is its own Fargate task.

---

## 3. A monolith first, split later

The server starts as a **modular monolith**: one codebase and one container image, with separate modules inside. The same image starts in one of several roles:

| Role | What it runs |
| --- | --- |
| `api` | HTTP: the dashboard's REST endpoints, MCP for the coding agent, live updates, and the runner's endpoints |
| `worker` | Background loops: the job queue, the deadline poller and the recurring jobs (section 6) |
| `egress` | The egress gateway (section 4.4) |
| `all` | Every role in one process. Used for local development, and in production at the start. |

Rules that keep the split cheap:

- Modules talk to each other through interfaces and the Postgres job queue, never by reaching into each other's tables or internals.
- No module keeps state in memory that another instance would need. Anything that must survive goes in Postgres or object storage.
- Each role can be deployed on its own with the same image. Splitting a service out means a new deployment with a different role, not a rewrite.

Likely order of splitting, when there's a reason to:

1. `worker`, so that a deploy of the API never interrupts a push or a sandbox step, and so workers can scale with the number of runs.
2. `egress`, because it carries all of the sandboxes' traffic and holds decrypted API keys while it forwards calls.

---

## 4. Components

### 4.1 Dashboard

- The web UI (`apps/client`). Static files (HTML, JS, CSS) served from a CDN.
- In the browser, it calls the API for everything: login, runs, live updates, answers, settings. The CDN never sees user data.
- It holds no secrets.

### 4.2 API (role `api`)

The one public entry point. Three kinds of clients talk to it:

| Client | How it authenticates | What it does |
| --- | --- | --- |
| Dashboard | JWT cookie (data model §2) | Everything in PRD 7.14 |
| Coding agent | API key (`gx_…`) over MCP | Everything in PRD 7.4 |
| Runner | A run token (`gxr_…`), valid only for that sandbox and only while it's active. Its agents get a separate agent token (`gxa_…`), which the runner API refuses (section 4.4). | Reports events, polls for commands, asks for upload URLs |

- It checks repo access and the PRD before it starts a run (`checkStart`), then enforces the limits in the same transaction that creates the run, under a lock on the user row (`checkStartInTx`, `apps/server/src/modules/runs/service.ts`): the hour balance (`no_hours` with none left, `low_hours` under 1 hour unless the agent passes `acceptLowHours`; skipped on the `internal` plan) and the plan's active runs.
- It writes state and queues the follow-up work in one transaction. It **never calls a sandbox or the sandbox platform**. It records what should happen, and a worker does it.
- **Live updates** use server-sent events (SSE). Run events are saved, then announced with Postgres `NOTIFY`. Every API instance listens and pushes the update to the run pages it has open. On connect, a page gets the current state and then the updates.
- **Commands to the runner:** an answer, a cancel or a stop is saved as a command row. The runner long-polls for commands (about 30 seconds), so a command reaches it almost immediately.

### 4.3 Workers (role `worker`)

Workers do the work that isn't a reply to a request:

- **Nobody is waiting for it:** "the slice passed, record its demo", "the question expired, apply its recommended option".
- **It's too slow for a request:** creating a sandbox can take up to 60 seconds, and starting a run must answer in 2.
- **It must survive a crash:** if a worker dies halfway through opening a PR, another one picks it up and retries.
- **It's recurring:** the watchdog, the deadline checkers, the daily purge.

What they do:

- Create, pause, resume and destroy sandboxes through the platform API: the run's main sandbox, one per slice, one per demo (section 4.9).
- Push each slice's branch and open or update its PR, from the slice's stored code bundle (section 5.7). There is one publish job, `publish_slice`, and `resume_publishing` when the user reconnects GitHub.
- Send notifications, once per channel, with retries.
- Fire deadlines and run the recurring jobs, among them the `watchdog` (section 6).

**No worker owns a run.** A run is rows in Postgres, and any worker can take its next step.

### 4.4 Egress gateway (role `egress`)

The sandbox's only way out. The sandbox platform is set up so a sandbox can reach only our API and this gateway. It has four jobs:

1. **LLM calls (API key mode).** Agents send their LLM requests to the gateway with the sandbox's agent token, on the route of the run's provider:
   - `/anthropic/<path>` → `ANTHROPIC_API_URL<path>` (`ANTHROPIC_BASE_URL`), for Claude runs only. The gateway adds the user's Anthropic key as `x-api-key`.
   - `/openai/<path>` → `OPENAI_API_URL<path>` (`OPENAI_BASE_URL`, e.g. `/openai/models` → `https://api.openai.com/v1/models`), for Codex runs only. The gateway drops the incoming `authorization` and `x-api-key` headers and sends `Authorization: Bearer <user's OpenAI key>`.

   The gateway checks the token, and a run of the other provider or in subscription mode gets `403 wrong_access_mode`. No valid key gives `403 claude_access_missing` or `403 codex_access_missing`. A `401` from upstream marks that key `invalid`. Requests and responses stream straight through without buffering, and the gateway logs only the run id, sandbox id, method, path and status. The key never enters the sandbox (PRD §8.2): the sandbox's env holds only its two tokens.
2. **The login relay (Claude subscription).** The main sandbox of a Claude subscription run holds the run's one Claude login. After sign-in its runner opens a WebSocket tunnel to the gateway, `GET /relay/v1/tunnel`, handled on the gateway's HTTP server's `upgrade` event (`apps/server/src/egress/start.ts`, `RelayHub` in `egress/relay.ts`). Only that sandbox may open it (`403 relay_not_allowed` otherwise); one tunnel per run, and a new one replaces the old.
   - Slice and demo sandboxes of that run call `/anthropic/<path>` with their agent token as a placeholder (`ANTHROPIC_AUTH_TOKEN`). The gateway sends each call down the run's tunnel as one framed request, without `authorization`, `x-api-key`, cookies or hop-by-hop headers, and streams the answer back as it arrives.
   - The runner's tunnel client (`apps/runner/src/relay/tunnel.ts`) reads the login from Claude Code's credentials file, adds it, calls Anthropic and streams the answer back. It reconnects with backoff (1, 2, 4 … 30 s).
   - No tunnel open: `503 relay_unavailable`. The agents treat it as an `ours` error and retry.
   - The gateway never sees the login and logs only the run id, sandbox id, method, path and status of a relayed call. The watchdog probes each tunnel every minute (section 6.3).
3. **Git clones.** The sandbox fetches the run's repos from the gateway. The gateway fetches them from GitHub with the user's token, read-only, and only for the run's own repos. The token never enters the sandbox (PRD §8.4).
4. **Allowlist.** All other traffic goes through it as an HTTPS proxy, and only to allowed hosts:
   - package registries;
   - in subscription mode, the API and sign-in hosts of the run's own provider, and only those (`SUBSCRIPTION_HOSTS` in `egress/allowlist.ts`):
     - Claude: `api.anthropic.com`, `claude.ai`, `claude.com`, `platform.claude.com`, `console.anthropic.com`;
     - Codex: `auth.openai.com`, `chatgpt.com`, `api.openai.com`;
   - the repo's extra allowed hosts (PRD 7.5).

   It reads the host name only and doesn't look inside the encrypted traffic.

**Two tokens per sandbox** (`createSandbox` in `modules/sandboxes/jobs.ts`; only their hashes are stored):

- The **run token** (`GX_RUN_TOKEN`, `gxr_…`) is the runner's own. It is the only token the runner API (`/runner/v1/*`), the gateway's git route and the login relay's tunnel take. The runner removes it from its own environment once it has read it (`keepRunTokenFromChildren`, `apps/runner/src/env.ts`), so the engine, the agents, the validation gate, the repos' commands and the demo never inherit it.
- The **agent token** (`GX_AGENT_TOKEN`, `gxa_…`) is what the agents and the repos' commands get: in `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `OPENAI_API_KEY`, and as the password in `HTTPS_PROXY`. Only the gateway's model routes (`/anthropic/*`, `/openai/*`) and its `CONNECT` proxy take it. The runner API answers it `401 invalid_run_token`; the git route and the relay tunnel answer `403 run_token_required` (`requireRun` in `egress/auth.ts`).

Sandboxes created before the agent token existed have none (`agent_token_hash` null), and their agents keep using the run token until the sandbox ends. When the run ends, or a sandbox is marked `lost` or `destroyed`, both of its tokens stop working at the gateway.

### 4.5 Postgres

- All state: the tables in the data model.
- **The job queue**, in the same database, using **Graphile Worker**. Adding a job is one SQL call (`graphile_worker.add_job`) inside our own Drizzle transaction. A state change and the work it starts are saved in one transaction, so neither can happen without the other. No Kafka, RabbitMQ or Redis: the volume is a few events per second, and a separate broker would need an outbox to give the same guarantee.
- `LISTEN/NOTIFY` for live updates, to wake the runner's long poll, and to start jobs within milliseconds.
- **The server needs direct, long-lived connections** for `LISTEN`. A connection pooler in transaction mode can be used for ordinary queries, but not for these connections.

### 4.6 Object storage (S3)

- **Checkpoints** (section 5.8): one `git bundle` per repo plus the runner's `state.json`, as one `tar.gz`. The main sandbox's is `runs.checkpoint_ref`; each slice sandbox's own is `slices.checkpoint_ref`. Used to replace a lost sandbox and to resume a cancelled run.
- **Slice code bundles** (`slice_repos.bundle_key`, upload kind `slice_bundle`): one per slice and repo, which `publish_slice` pushes (section 5.7).
- **Demo media**: videos, GIFs and the demo manifest.
- **Transcripts** (`tasks.transcript_ref`), with secrets already hidden. The runner stores the raw lines unchanged. The transcript parser lives in `packages/shared`, and the server parses at read time, with a small in-memory cache (50 entries) keyed by the stored object and its size.
- The runner reads and writes through short-lived presigned URLs for a single path. Checkpoints are deleted when the run ends (a cancelled run's after 7 days); everything else is purged after 30 days.

### 4.7 Secrets and KMS

- Holds the master key that encrypts the values in Postgres: API keys, the GitHub token, test secrets, the Slack webhook (data model §1).
- A database leak alone reveals no secret.
- Only the module that needs a value decrypts it: the gateway for Anthropic and OpenAI keys and clones, workers for pushes and notifications, and the run's start for test secrets.

### 4.8 Sandbox platform

All of it sits behind one `SandboxProvider` interface (`apps/server/src/providers/sandbox`), so the platform can be replaced. `SANDBOX_PROVIDER` picks one:

- **`local`**: the runner as a plain process on your machine. Development and most tests.
- **`docker`**: one container per sandbox from the runner image, through the Docker CLI. Development (real runs) and the e2e suite.
- **`ecs`**: production. One ECS task on Fargate per sandbox, started with RunTask. Each task is its own micro-VM, in a private subnet with no internet route: its security group lets it reach only the server's gateway (`gateway.<env>.gx.internal`, ports 8080 and 8081), the VPC endpoints that pull its image and ship its logs, and the S3 bucket. It has no task role, so code in a sandbox has no AWS credentials.

**The provider contract.** Each provider declares its `capabilities`: `isolation` (`vm`, `container` or `none`), `enforcesEgress` (the platform blocks other traffic, not only the runner's proxy settings), `enforcesLifetime` (the sandbox ends by itself after its lifetime) and `pause` (`freeze` or `none`). With `NODE_ENV=production` the server refuses to start unless the provider has `isolation` `vm`, `enforcesEgress` and `enforcesLifetime`; `ALLOW_UNSAFE_SANDBOXES=true` overrides that, with a warning at every start. Only `ecs` passes. The table per provider is in [`deployment.md`](deployment.md).

**No pause on Fargate.** `ecs` has `pause` `none`. The main sandbox of every run that waits on the user, Claude subscription or API key, keeps running: the answer reaches that same sandbox (and a subscription run's login lives there). Compute doesn't count while it waits. Only slice and demo sandboxes, while the login relay is down, are *cold-paused*: a slice saves a checkpoint, is destroyed (`destroy_reason` `cold_pause`), and its next generation restores the checkpoint when the relay is back. A cold pause isn't a recovery.

**The 48 h lifetime has two locks.** The watchdog's `lifetime` part destroys any sandbox older than 48 h (`destroy_reason` `lifetime`) and recovers its job from the latest checkpoint. Inside the sandbox the runner runs under `timeout`, so the sandbox ends by itself even if the server is down (`docker` and `ecs`).

**The sandbox cap.** At most `MAX_SANDBOXES` sandboxes exist at once. Every sandbox is asked for through a queue (`sandbox_requests`): recoveries first, then started runs, then new runs, which wait as `queued` ([`implementation-guide.md`](implementation-guide.md) section 8.1, [`runs.md`](runs.md)).

### 4.9 Inside the sandbox

A run has several sandboxes, one per job (`sandboxes.job`), never shared with another run and all destroyed when the run ends:

| Job | Does | Lives until |
| --- | --- | --- |
| `main` | Sign-in, setup, planning. | API key: the end of planning. Claude subscription: the run's end, as the login relay. Codex subscription: the run's end, building every slice and demo itself (below). |
| `slice` | One per slice (`slice_id`): builds it on its base (the run's base SHA, or the parent slice's code bundle) with the saved setup commands and its part of the PRD, uploads one code bundle per repo, reports `slice_ready` and `slice_finished`. | Its slice's end. |
| `demo` | One per passed slice: installs from the slice's bundle, records the demo, checks the media for secrets, uploads it, reports `demo_finished`. | Its demo's end, or 40 minutes. |

A replacement gets the next `generation` for its (run, job, slice), and `sandboxes.restarts` counts them. Only the newest generation's run token works.

**Codex subscription runs** can't relay the ChatGPT login, so their main sandbox does everything, one step at a time, as the server sends it `build_slice { sliceSeq }` and `record_demo { sliceSeq }` commands (`modules/sandboxes/main-slices.ts`). A step is in progress until its `runner_commands.finished_at` is set. The tester and demo agents share that sandbox, so they start and stop the app only through `gx-app.mjs start -- <command>` / `stop` (`apps/runner/src/agents/demo-kit/gx-app.mjs`), which hold the app lock `/tmp/gx-app.lock` (an `O_EXCL` file with the holder's PID, taken over when that PID is dead) and kill only the process group they started (`apps/runner/src/app-lock.ts` is the runner's side).

| Part | What it does |
| --- | --- |
| **Runner** | Our program, started by the image. It says hello to the API, gets the configuration of its job, clones the repos, runs its job's phases, forwards events, picks up commands, saves checkpoints and uploads bundles and media. It never pushes or opens PRs. |
| **Engine** | The open-source `graph-execution` library, pinned to an exact version in the image. It schedules the slice's tasks, runs at most the plan's number of agents at once, and pauses only the blocked part of the graph. We use it as is. |
| **Agents** | Claude Code or Codex processes working on the tasks. They run as a user without admin rights. |
| **Arbiter, planner, setup, tester and demo agents** | Our own agents. They run here because they need to read the code, and their time counts as compute (section 8). |

A sandbox has no inbound ports: the relay tunnel is dialled out. It holds only:

- its run token;
- the repo's test secrets;
- in subscription mode, the main sandbox only: the user's sign-in, for that run only.

---

## 5. How a run moves through the system

The plain-language version, with every status, deadline and rule, is [`runs.md`](runs.md). Every status change goes through `moveRun` and the `RUN_TRANSITIONS` table (`apps/server/src/modules/runs/state.ts`).

### 5.1 Start

1. The coding agent calls the MCP tool `start_run`. The dashboard has no way to start a run.
2. The PRD's required headings are checked first: a missing one is `422 prd_incomplete`, with no run and no charge.
3. In one transaction, the API:
   - checks the limits (section 4.2);
   - creates the run (`starting`, or `queued` when the sandbox cap is full);
   - asks for the main sandbox (`sandbox_requests`), which queues `create_sandbox` once granted.

   Nothing is charged at the start: the run uses working hours from the user's balance only while a slice builds (`usage_days`, [`runs.md`](runs.md)).
4. It answers within 2 seconds with the run link. A retry with the same idempotency key returns the same run.

### 5.2 Boot

1. A worker creates the sandbox through the platform API, tagged with the run ID. A retried job looks the sandbox up by tag before creating one, so a job never gets two.
2. The runner says hello to the API and gets its configuration.
3. In subscription mode, the main sandbox's runner starts the provider's sign-in and reports the link. A Claude sign-in code comes back from the coding agent or the dashboard, through the API, straight to the runner. It's never stored.
   - On `hello` the API sets `runs.sign_in_link_due_at` to now + 10 min (`SIGN_IN_LINK_DUE_MS`) and leaves `sign_in_expires_at` empty. The **first accepted link** starts the 30-minute sign-in window (`SIGN_IN_WINDOW_MS`); later links don't move it. A link refused by `isSignInUrl` shows a progress line (*"The sign-in link couldn't be shown…"*) instead of a silent wait.
   - **Sign-in comes before the restore.** With a checkpoint to restore (a replacement after a lost sandbox, or a resume), `runRunner` (`apps/runner/src/phases/index.ts`) starts the command loop, then runs the sign-in and the checkpoint download together. The download and the unpacking share a 20-minute limit (`CHECKPOINT_RESTORE_TIMEOUT_MS`, an `ours` error). The other phases start once both are done.

### 5.3 Setup and planning

1. The runner clones through the gateway.
2. It sets up each repo in this order: the repo's setup file, then the saved setup, then the setup agent. It runs install, build, lint and test, and records the tests that already fail as the baseline (`run_repos.baseline_failures`).
3. The planner breaks the PRD into tasks, test cases and slices. Every plan has at least one slice; the slices form a forest (each has at most one parent). A one-slice run is published as a plain run.
4. Questions and task approval go through the API like any other question (section 5.5).
5. The main sandbox reports `job_finished` for planning. The server then schedules the slices (section 5.4).

### 5.4 Running and the live view

1. The server schedules the slices (`scheduleSlices`, `modules/sandboxes/slice-jobs.ts`). A slice is **ready** when it has no parent, or its parent `passed`. Each ready slice gets its own slice sandbox (Codex subscription: a `build_slice` to the main sandbox, one at a time).
2. A slice sandbox runs one engine run per repo the slice touches, with the slice's own test cases plus its ancestors'. When every task merged and no `must` case failed, the slice has `passed`: it uploads its code bundle per repo and reports `slice_ready`, then `slice_finished`. Its demo sandbox and its children's sandboxes start.
3. Otherwise the slice `failed`, and every descendant is `skipped` (`Slice <n> didn't finish.`). Independent slices still finish.
4. A task that ends not done restarts from scratch with its earlier failure reasons, up to 3 attempts (`tasks.attempt`).
5. The runners send events in batches: task states, the activity line, change stats, slice states. The API saves them (`run_events`, `tasks`, `slices`) and sends `NOTIFY`. The open run pages and the coding agent's status calls see the change within 3 seconds.
6. When no slice is left to build, the run moves to `opening_prs`.

### 5.5 Escalations and questions

1. An agent escalates, and the engine pauses that branch only.
2. The arbiter decides (autonomy "Decide for me"), or opens a question (autonomy "Ask me"). The runner reports either one.
3. A worker sends the notifications (`input_needed`, then `reminder`s).
4. The user answers on the web or from the coding agent. The API saves the answer and a command for the sandbox that asked (`questions.sandbox_id`, `runner_commands.sandbox_id`). Answering closes the question's needs-you notifications.
5. The runner picks up the command on its long poll, and the engine continues the branch.
6. A question that isn't answered within the plan's answer window (3 h by default) gets its recommended option, recorded as an arbiter decision. An unanswered plan approval cancels the run (`approval_expired`), refunded.

### 5.6 Pause and resume of a sandbox

1. When only blocked work is left, the runner reports that it's idle and saves a checkpoint.
2. The run moves to `waiting_for_you`. A worker pauses the sandboxes, and compute stops counting (`compute_counting_since` is cleared).
3. An answer makes a worker resume them, and compute counts again.

On a provider that can't pause (Fargate) the main sandbox keeps running instead; compute still stops (section 4.8).

### 5.7 Publishing

One path for every run: the job `publish_slice { runId, sliceSeq }`, whose core is `publishSlice` (`apps/server/src/modules/prs/slice-publish.ts`). It needs no live sandbox, so publishing survives a lost sandbox and a GitHub outage holds no sandbox open.

1. **Bundle.** A passed slice's sandbox uploads one code bundle per repo it changed and sends `slice_ready`. The server (`runner-api/handlers/slice-ready.ts`) stores `bundle_key`, `final_base_sha` and `setup_file_added` on each `slice_repos` row and sets `publish_state = 'pending'`.
2. **Demo first.** The server creates the slice's demo sandbox (`modules/sandboxes/demo-jobs.ts`), with a 40-minute deadline. `demo_finished` with media queues `publish_slice`. A failure creates one more demo sandbox; a second failure queues `publish_slice` with "No demo: <reason>." in the body and sends one `demo_skipped`. The run stays `running` meanwhile.
3. **Push.** `publish_slice` clones the base through `prs/git.ts`, applies the bundle, filters what may never reach a PR (dependencies, build output, `.env*`, files over 5 MB, the repo's test secret values) and pushes one squashed commit:
   - a one-slice run: `gx/<run id>`, on the run's start base SHA;
   - a sliced run: `gx/<run id>-s<seq>`, on the parent slice's published commit, or the base for a root slice.
4. **PR.** A passed slice's PR opens **Ready** with the demo in its first body; a failed or unfinished slice with merged tasks gets one draft PR. Then the Stack section of every other published PR is written again, the slices waiting on this one are queued, and one `pr_ready` goes out per Ready PR. Skipped slices get no PR; the run's last PR lists them.
5. **End.** After each `publish_slice`, `settlePublishedRun` checks whether publishing is over: the run is `opening_prs`, no slice is left to build, no slice repo is `pending` or `retrying`, and no `publish_slice` waits. A last `publish_slice` writes every description again with the final data. Then the run ends `done` (every slice passed and published), `partial`, or `cancelled` after a cancel.

The run's publish jobs go in its own named queue `publish:<runId>` (section 6.2), so a child is never pushed before its parent.

**GitHub having trouble** (5xx, 429, network; `isGitHubTransient` in `prs/github-errors.ts`). The slice's repos go `retrying`, with the first failure in `publish_failing_since` and the count in `publish_retries`. The job queues itself again after 1, 2, 4, 8, 16, 30, 30 … minutes (`publishRetryWaitMs`). Once the next wait would pass 6 hours from the first failure (`PUBLISH_RETRY_MS`), the repos are `failed`, one `ops_alert` (`opening_prs_deadline`) is written, and the run ends `failed`, or `partial` when another PR was published (`endPublishGaveUp`), `ours` and refunded. Other errors are retried 5 times (`PUBLISH_SLICE_ATTEMPTS`), then the repo is `failed` with a redacted `publish_error`.

**The GitHub hold** (`modules/prs/github-hold.ts`). A GitHub 401 (or a git auth failure) while publishing sets the connection to `revoked` (`handleGitHubRevoked`) but **ends no run**:

- While slices still build, the slice's repos go `waiting_for_github` and `runs.github_blocked_at` is set. Building goes on: the sandboxes don't need the user's token.
- When nothing is left to build and every remaining publish waits, `holdRunForGitHub` moves the run `opening_prs → waiting_for_github` with `github_hold_until` = now + 7 days (`GITHUB_HOLD_MS`), sends one `github_needed` ("Reconnect GitHub to get your pull requests"), sends `shutdown` and destroys the sandboxes. `waiting_for_github` takes no run slot and counts no compute (`HOLDING_RUN_STATUSES`). Reminders come on days 1, 3 and 6 (`githubReminders`).
- Reconnecting GitHub queues `resume_publishing { userId }`. For each of the user's runs that waits on GitHub, `resumePublishingForRun` clears `github_blocked_at`, makes every waiting slice repo `pending` again, queues its `publish_slice`, and moves a waiting run back to `opening_prs`.
- A `waiting_for_github` run past `github_hold_until` ends `partial` / `github_revoked`, refunded (deadline `github_hold`). It can also be cancelled, refunded; PRs that are already open stay.

**A branch someone else changed.** Before pushing, `publishSlice` compares the remote branch's head with gx's own commits (`madeByGx`). A commit gx didn't make is never overwritten: the slice moves to the next free `<branch>-<n>` from 2 (`slice_repos.replaced_branch` keeps the old one), and its new PR's body starts with "The branch `<old branch>` was changed by someone else, so this is a separate pull request." The slice moves the same way when its PR was merged or closed and there is new work (`docs/runs.md`).

The GitHub write token is used only by workers. It never enters a sandbox.

### 5.8 Recovery and checkpoints

1. **Checkpoints.** Each main or slice sandbox saves a checkpoint after setup, after planning, after each merged task, every 5 minutes while tasks run, and before a pause (`apps/runner/src/checkpoint.ts`): one `git bundle` per repo (every branch the run made) plus the runner's `state.json` (phase, tasks and their states, test cases, slices and their branch heads), as one `tar.gz` streamed to storage, then reported with `checkpoint_saved`. The run's is `runs.checkpoint_ref` (with `checkpoint_phase` and `checkpoint_merged_task_ids`); a slice's is `slices.checkpoint_ref`.
2. **Finding a lost sandbox.** The runner reports at least every 10 seconds. The `watchdog` (section 6.3) trips a sandbox that never said hello (5 min), went silent (2 min), whose process exited, or that passed its step deadline. It writes one `ops_alert` and replaces it.
3. **Replacing it.** The sandbox is marked `lost` (its run token stops working) and its next generation restores the latest checkpoint: it clones, applies the bundles, reinstalls dependencies and goes on. Finished tasks are kept; tasks in progress restart. Recoveries aren't charged, and compute counts only up to the lost sandbox's last report.
   - A lost main sandbox moves the run to `recovering` (`recoverRun`, `modules/sandboxes/recovery.ts`). A subscription run then goes `recovering → signing_in` and asks for sign-in again ("Sign in again to continue your run"); a Claude subscription run's slice sandboxes are paused until the new relay tunnel is open.
   - A lost slice sandbox is replaced on its own (`replaceSandbox`, `modules/sandboxes/slice-recovery.ts`): the slice shows `recovering`, the run stays `running`.
   - A lost demo sandbox is a failed demo attempt (one more, then "No demo").
4. **Giving up.** After `MAX_RECOVERIES` (2) replacements of one job's sandbox, a main sandbox ends the run `failed`, and a slice fails as ours: its children are skipped, and the run ends `partial` (some slice passed) or `failed`. Both are refunded.
5. Checkpoints are deleted when the run ends (`delete_checkpoint`), except a cancelled run's, kept 7 days for resume (`modules/maintenance/checkpoints.ts`).

### 5.9 Cancel and resume; no retries

The system retries its own failures; a failed task restarts inside the run (up to 3 attempts). There is no Retry, no Continue and no Retry publishing for the user.

- **Cancel** (`cancelRun`, `apps/server/src/modules/runs/cancel.ts`, MCP `cancel_run`, `POST /api/v1/runs/:runId/cancel`) sets `runs.cancel_requested_at` and sends no notification. With no merged task, the run ends `cancelled` at once, refunded. With merged work, it moves to `opening_prs`, the building sandboxes get `cancel` and bundle their merged work, passed slices publish as usual and an unfinished slice's merged tasks become one draft PR; then `cancelled`, charged. From `waiting_for_github`: `cancelled`, refunded, nothing more published.
- **Resume** (`resumeRun`, `apps/server/src/modules/runs/resume.ts`, MCP `resume_run`, `POST /api/v1/runs/:runId/resume`) brings back a run the user cancelled less than 7 days ago that has saved work. Same run row: `cancelled → starting`, a new main sandbox that restores the checkpoint, and the stopped slices back to `pending` with their checkpoints. Published slices aren't rebuilt; a draft PR becomes Ready when its slice passes. Free. Otherwise `409 not_resumable` with "This run isn't cancelled.", "This run was cancelled more than 7 days ago." or "This run has no saved work to resume." (`modules/runs/resumable.ts`).

### 5.10 Sign-in with Google or GitHub

Sign up and log in also work with "Continue with Google" and "Continue with GitHub" (`modules/auth/providers.ts`). The browser starts at `GET /api/v1/auth/{provider}/start?intent=login|signup&next=<path>`. The server sets a short-lived signed `gx_oauth` cookie (state, nonce, PKCE verifier, intent, start page, `next`) and answers `302` to the provider. The callback checks the state against the cookie, exchanges the code, picks the account and issues the `gx_session` cookie. Any failure redirects to the start page with `?auth_error=<code>&provider=<provider>`; only the error code is logged. So do the start links themselves: too many starts answer `rate_limited`, and linking Google or connecting GitHub with an ended session goes to `/login` with `logged_out`.

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as API
    participant P as Provider (Google or GitHub)
    B->>A: GET /api/v1/auth/{provider}/start?intent&next
    A-->>B: Set-Cookie gx_oauth + 302 to the provider
    B->>P: Authorize and consent
    P-->>B: 302 to the callback with code and state
    B->>A: GET callback (gx_oauth cookie)
    A->>A: Check state against the cookie
    A->>P: Exchange the code
    P-->>A: Identity (ID, email, verified)
    A->>A: Account lookup (see below)
    alt Signed in
        A-->>B: Set-Cookie gx_session + 302 to next
    else Failed (expired, cancelled, provider_unavailable, suspended, ...)
        A-->>B: 302 to the start page with ?auth_error=code
    end
```

```mermaid
flowchart TD
    S[Identity from the provider] --> F{Provider ID known?<br/>user_identities or github_connections}
    F -- yes --> U{Suspended?}
    F -- no --> V{Verified email?}
    V -- no --> N{Google or GitHub?}
    N -- Google --> E1[auth_error provider_unavailable]
    N -- GitHub --> E2[/signup/email: ask for an email, send the verification link/]
    V -- yes --> M{Email matches a user?}
    M -- no --> C[Create a verified user and link the identity]
    M -- yes --> X{GitHub already connected<br/>to another account?}
    X -- yes --> E3[auth_error github_email_conflict]
    X -- no --> L[Link the identity to that user<br/>pre-hijack rule if the email was unverified]
    U -- yes --> E4[auth_error suspended]
    U -- no --> OK[Session]
    C --> OK
    L --> OK
```

- **GitHub reuses the existing callback.** GitHub sign-in uses the same OAuth App and `/api/v1/github/callback`. The `gx_oauth` cookie (with `provider: 'github'` and a matching `state`) tells sign-in from connect. Without it, the callback behaves as a plain connect.
- **Where identities live.** Google identities are rows in `user_identities` (`provider`, `subject`). GitHub's identity is the `github_connections` row, so GitHub sign-up also connects GitHub and starts the trial.
- **Accounts are found by provider ID**, never by email once the identity is linked. A verified provider email is used only for the first link, and `users.email` is not changed afterwards.
- **`GOOGLE_MODE`** is `off`, `fake` or `real`. `fake` accepts forged identities for development and tests and is refused in production; `real` needs the `GOOGLE_*` client settings.

## 6. Scheduling

There are four kinds of scheduled work. Kinds 1 to 3 run in workers, and kind 4 runs in the engine.

### 6.1 Deadlines: columns, not timers

There's no timers table. Every deadline can be worked out from columns that already exist. The checkers are in `modules/deadlines/checkers.ts`; the watchdog's are in section 6.3. All of them read `deps.clock`.

| Deadline | Comes from |
| --- | --- |
| Sign-in timeout (`sign_in`) | `runs.sign_in_expires_at`, set by the first accepted sign-in link (+30 min): ends the run `cancelled` / `sign_in_timeout`, refunded |
| Sign-in link missing (`sign_in_link`) | `runs.sign_in_link_due_at` (`hello` + 10 min) on a `signing_in` run with no link: the sandbox is replaced, then the run ends `failed` / `internal_error`, refunded |
| GitHub hold (`github_hold`) | `runs.github_hold_until` on a `waiting_for_github` run: ends it `partial` / `github_revoked`, refunded |
| GitHub reminders (`github_reminders`) | `runs.github_blocked_at`: a `reminder` on days 1, 3 and 6 |
| Question reminders (`reminders`) | `questions.created_at` and `expires_at`: a third of the window after creation, and 30 minutes before the end |
| Question expiry (`expiry`) | `questions.expires_at`: the recommended option is applied; an approval cancels the run (`approval_expired`) |
| 80% warning and compute limit (`compute`) | `compute_used_ms + (now − compute_counting_since)`, compared with `runs.limits.computeMs`: `compute_80` at 80%, `hard_stop` at the limit |
| Step deadlines | `runs.step_started_at` (set by `moveRun`) and `sandboxes.step_deadline_at`, checked by the watchdog |
| Publish retries | `slice_repos.publish_failing_since`: `publish_slice` gives up 6 h after it |

- The checkers run every 15 seconds (`startDeadlineLoop`) and as the watchdog's `deadlines` part every minute.
- **Nothing has to be cancelled.** When a question is answered or a run ends, its row no longer matches "due".
- While a run is paused, `compute_counting_since` is empty, so no compute deadline comes due.
- Sending the same reminder or warning twice is impossible, because `notifications.dedupe_key` is unique.

### 6.2 Run steps: the job queue

These are steps of a run that must happen outside a request, survive a crash and retry on failure:

- create, pause, resume and destroy a sandbox (`create_sandbox`, `pause_sandbox`, `resume_sandbox`, `destroy_sandbox`);
- delete a checkpoint (`delete_checkpoint`);
- push a slice's branch and open or update its PRs (`publish_slice`), and publish again after a GitHub reconnect (`resume_publishing`);
- send a notification on one channel (`deliver_notification`);
- revoke our GitHub access when an account is deleted (`revoke_github`).

Rules:

- A step is queued in the same transaction as the state change that causes it.
- Every step is safe to repeat. It checks the current state first, or writes with a unique key.
- Failures retry with backoff. A step that keeps failing is visible to us, and ends the run as failed when it can't recover.
- A run's `publish_slice` jobs go in its own named queue `publish:<runId>` (`JobOptions.queueName`, `publishQueue`). graphile-worker runs the jobs of a queue one at a time, in order, so two slices that pass at the same moment are published one after the other and a child's PR is never pushed before its parent's. A GitHub retry is the same job queued again, after its wait in the database's real time, with its due time on `deps.clock` in the payload (`dueAt`); the watchdog runs every retry whose `dueAt` has passed (`runDuePublishRetries`), so a moved dev clock brings retries forward. A demo that fails while GitHub access is revoked (it can't clone) waits for GitHub with the slice's publish instead of counting as a failed attempt; reconnecting starts it again.

### 6.3 Recurring jobs

Each runs once per interval, even with several worker instances (`apps/server/src/worker/crontab.ts`).

| Job | How often | Does |
| --- | --- | --- |
| `check_deadlines` | Every minute (and every 15 s in-process) | The deadline checkers of section 6.1 |
| `watchdog` | Every minute | Checks every non-ended run and sandbox (below) |
| `clean_orphan_sandboxes` | Every hour | Destroys sandboxes on the platform that no active run owns |
| `check_github_access` | Daily | Checks each GitHub token is still valid (data model §4) |
| `purge_old_data` | Daily | The 30-day purge of runs, transcripts and notifications (PRD 7.17), and the checkpoints of runs cancelled more than 7 days ago |
| `oidc_payloads_cleanup` | Every hour | Deletes expired OAuth payloads |

The `watchdog` (`modules/deadlines/watchdog.ts`) has six parts, each isolated so one failure doesn't skip the rest:

| Part | Checks |
| --- | --- |
| `deadlines` | The deadline checkers (section 6.1). |
| `ended_runs` | An ended run keeps no sandbox: any live one is destroyed. |
| `sandboxes` | Each run's newest live sandboxes: hello within 5 min, a report within 2 min (not while `waiting_for_you`), the process still running, the step deadline (a demo's 40 min). A trip replaces the sandbox. |
| `steps` | The run's step against `STEP_LIMITS_MS`: `setting_up` 60 min, `planning` 45 min, `running` with no progress 20 min, `recovering` 20 min, `opening_prs` 6 h, and the sign-in reminder at 15 min. |
| `no_worker` | An active run with no live sandbox and no pending job gets a replacement from its latest checkpoint. |
| `relay` | Each Claude subscription run with a live slice or demo sandbox: one test call through its tunnel (`probeRelay`). Two failures in a row (`runs.relay_failures`) replace the main sandbox (`relay_down`). |

Every trip writes exactly one `ops_alert` log line (`apps/server/src/lib/ops-alert.ts`).

### 6.4 Task scheduling inside a run

Which task starts next, how many agents run at once, and pausing only the blocked branch are the engine's job. We only tell it to stop everything (the compute limit's `hard_stop`, a cancel).

---

## 7. Rules the design depends on

1. **No process owns a run.** A run is rows in Postgres, and any worker can take its next step.
2. **A state change and the work it starts are saved together,** in one transaction.
3. **Every step is safe to repeat.**
4. **The sandbox only connects out,** to our API and the gateway, and the platform's network rules enforce that. On `ecs` these are the private subnet with no internet route and the security groups (section 4.8).
5. **The Anthropic key and the GitHub token are decrypted only outside the sandbox.**
6. **The sandbox platform sits behind one interface.**
7. **Modules talk through interfaces and the job queue,** so the monolith can be split.

---

## 8. Decided

Server, sandboxes, database and storage run on AWS, built by Terraform in `deploy/aws`. The dashboard stays on Cloudflare Workers, email on Resend. Rough fixed cost: the ALB, the server task, RDS and the VPC endpoints, roughly $90 a month (cost notes in `deploy/aws/README.md`); sandboxes cost about $0.10 an hour (main and demo, 2 vCPU / 4 GB) or $0.23 an hour (slice, 4 vCPU / 16 GB), only while they run.

```mermaid
flowchart LR
  U[Browser / coding agent] -- "HTTPS api.domain" --> ALB
  subgraph VPC
    ALB[ALB] -- ":3000" --> SRV[Server task, ROLE=all]
    SB["Sandbox tasks<br/>private subnets, no internet route"]
    RDS[(RDS Postgres)]
  end
  SB -- "gateway.env.gx.internal :8080 / :8081" --> SRV
  SB -- "presigned URLs" --> S3[(S3)]
  SRV --> RDS
  SRV --> S3
  SRV -- "RunTask / StopTask" --> ECS[ECS API]
```

| Decision | Why |
| --- | --- |
| **Sandboxes: one ECS Fargate task each** | Each sandbox is its own micro-VM, with no servers of ours to run. Private subnets with no internet route and security groups enforce the outbound rules (rule 7.4), and the runner's `timeout` plus the watchdog enforce the 48 h lifetime. Fargate can't pause, so a waiting run keeps its main sandbox running and only slice and demo sandboxes are cold-paused (section 4.8). |
| **The server on ECS Fargate, one task behind an ALB** | It keeps processes running (background loops, long-lived Postgres connections, SSE) and opens the gateway's raw TCP proxy port inside the VPC. One task, deployed stop-first, because the login relay's tunnels live in one process. |
| **Postgres: RDS `db.t4g.micro`, single-AZ, direct connection** | The smallest sensible Postgres, in the same VPC. `LISTEN/NOTIFY` and Graphile Worker need direct, long-lived connections (section 4.5). |
| **Object storage: S3** | In the same region; the server uses its task role, and sandboxes reach the bucket through a free gateway endpoint. |
| **Secrets in Secrets Manager, logs in CloudWatch** | No secret in Terraform state, git or GitHub. Server logs are kept 14 days, sandbox logs 30. |
| **A global sandbox cap with a queue** | `MAX_SANDBOXES` bounds the bill and the Fargate quota. A run that doesn't fit waits as `queued`, with no clock and no charge; recoveries and started runs go first (`sandbox_requests`). |
| **Dashboard on Cloudflare Workers** | Static files on its CDN. |
| **Deploys: GitHub Actions with OIDC** | CI on every pull request; four manual deploys (infra, server, runner, dashboard) from `main`, behind a reviewer. No AWS key in GitHub. |
| **Live updates: server-sent events (SSE)** | Updates flow one way, from the server to the page. Answers and actions are ordinary requests. |
| **The arbiter and the setup agent run inside the sandbox** | They need to read the code, and their time counts as compute (PRD 7.11). |
| **Job queue: Graphile Worker** | Adding a job is one SQL call inside our own transaction. Jobs start within milliseconds through `LISTEN/NOTIFY`. It has a `job_key` to stop duplicate jobs, retries with backoff, delayed jobs, and recurring jobs that run once across all instances. |
| **No PR state check** | The "PRs merged within 7 days" metric is left out of the first release. We store only whether we opened the PR as draft or ready. |

## 9. Still to decide

Nothing at the moment. The Postgres host (RDS) and the admission queue (the `queued` status and `sandbox_requests`) are decided in section 8.
