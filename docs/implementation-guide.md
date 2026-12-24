# graph-execution Cloud: implementation guide

| | |
| --- | --- |
| Status | Agreed for the first build |
| Date | 2026-11-19 |
| Reads with | [`prd/cloud-product.md`](prd/cloud-product.md), [`data_models.md`](data_models.md), [`erd.md`](erd.md), [`architecture.md`](architecture.md) |

This guide fixes the names, folders and interfaces every implementation task builds on, so that tasks written and run in parallel fit together. When a task and this guide disagree, the task wins for that task only.

---

## 1. Stack

| Area | Choice |
| --- | --- |
| Language | TypeScript everywhere, ESM (`"type": "module"`), Node 22 |
| Monorepo | Nx 24 + pnpm 11 workspaces (`apps/*`, `packages/*`) |
| Server | **Fastify 5** |
| Database | Postgres, **Drizzle ORM** and `drizzle-kit` for migrations |
| Job queue | **Graphile Worker** (in the same Postgres) |
| Validation and shared shapes | **zod** schemas in `packages/contracts` |
| Coding agent integration | MCP with `@modelcontextprotocol/sdk`, Streamable HTTP, stateless |
| Live updates | Server-sent events (SSE), fed by Postgres `LISTEN/NOTIFY` |
| Dashboard data | **TanStack Query** (`@tanstack/react-query` v5) |
| Email | **Resend** in production, a console outbox in dev and tests |
| Web push | `web-push` |
| Password hashing | `@node-rs/argon2` (argon2id) |
| JWT | `jose` (HS256) |
| UUIDs | `uuidv7` |
| Tests | Vitest 5, `embedded-postgres` for a real Postgres without Docker, `@testing-library/react` + `jsdom` for the dashboard |

Add a dependency with `pnpm --filter <package> add <name>` and commit the lockfile. Use the latest stable version unless a task says otherwise.

---

## 2. Repository layout

```
apps/
  client/            React dashboard (exists). Talks only to the API.
  server/            The monolith: roles api, worker, egress, all
  runner/            The program that runs inside a sandbox
packages/
  db/                Drizzle schema, migrations, db helpers
  contracts/         zod schemas shared by client, server and runner
  shared/            Pure helpers: API ids, time, redaction
  testing/           Test helpers: embedded Postgres, fake GitHub, fake Anthropic
docs/
TESTING.md           How to run the app and the tests locally
```

### Inside `apps/server/src`

```
main.ts              Reads ROLE and starts the roles
config.ts            Parses environment variables with zod
deps.ts              The Deps object (section 5.2)
app.ts               buildApp(deps): the Fastify instance for role api
lib/                 errors.ts, crypto.ts, auth.ts, sse.ts, tx.ts, clock.ts
modules/<area>/      One folder per area:
  routes.ts            Fastify plugin registering the area's HTTP routes
  service.ts           The area's logic, called by routes, jobs and tools
  jobs.ts              The area's Graphile Worker task handlers
  *.spec.ts            Tests next to the code
mcp/                 server.ts and tools/<tool>.ts
runner-api/          The endpoints the runner calls
worker/              start.ts, task-list.ts, crontab.ts
egress/              start.ts, llm.ts, git.ts, proxy.ts
providers/           Interfaces and implementations for outside services (section 9)
dev.ts               pnpm dev entry (embedded Postgres + role all)
```

Areas: `auth`, `account`, `api-keys`, `credentials`, `settings`, `github`, `repos`, `runs`, `sandboxes`, `questions`, `decisions`, `events`, `notifications`, `usage`, `prs`, `maintenance`.

---

## 3. Packages

A new package mirrors `packages/shared`:

- `package.json` with `"type": "module"`, an `exports` map whose `"."` entry has `"@graph-execution-cloud/source": "./src/index.ts"` first, and `"nx": { "name": "<short-name>" }`.
- `tsconfig.json` (references `tsconfig.lib.json` and `tsconfig.spec.json`), `tsconfig.lib.json`, `tsconfig.spec.json` and `vitest.config.mts`, copied from `packages/shared` with the names changed.
- A reference added to the root `tsconfig.json` `references` array.

Imports between packages use the package name, for example `import { users } from '@graph-execution-cloud/db'`. Relative imports inside a package end in `.js` (`import { x } from './x.js'`), because of `moduleResolution: nodenext`.

Apps (`apps/server`, `apps/runner`) are packages too, with a `tsconfig.app.json` instead of `tsconfig.lib.json`, built with `tsc` to `dist/`, and run in dev with `tsx`.

---

## 4. Commands

| Command | Does |
| --- | --- |
| `pnpm install` | Installs everything |
| `pnpm typecheck` | `nx run-many -t typecheck` |
| `pnpm test` | `nx run-many -t test`: every project once, with `vitest run` (no watch mode) |
| `pnpm nx test server` | One project's tests (`server`, `runner`, `db`, `contracts`, `shared`, `testing`, `client`) |
| `pnpm nx test server -- src/modules/runs` | Tests under one path |
| `pnpm dev` | Embedded Postgres on port 5433, the server with role `all` on port 3000, the egress ports 8080 and 8081, and the dashboard on port 4200 |
| `pnpm --filter @graph-execution-cloud/db db:generate` | Generates a migration from the schema |

Every task's validation commands are `pnpm typecheck` and the tests of the projects it touches. While working, an agent runs only the targeted specs (`pnpm nx test <project> -- <path>`) and `pnpm nx typecheck <project>`; it runs `pnpm test` and `pnpm typecheck` once, at the end (`AGENTS.md`).

---

## 5. Server

### 5.1 Roles

`ROLE` is one of `api`, `worker`, `egress` or `all` (default `all`). `main.ts` builds the `Deps` once and starts:

- `api`: `buildApp(deps).listen({ port: PORT })`;
- `worker`: `startWorker(deps)` from `worker/start.ts`;
- `egress`: `startEgress(deps)` from `egress/start.ts`;
- `all`: all three in one process.

On `SIGTERM` (or `SIGINT`) the server shuts down fast, well within ECS's 60 s `stopTimeout`: it first ends every open SSE stream (`lib/sse.ts`) and runner long poll, so `app.close()` doesn't wait on them, then stops the roles in reverse order and logs each one, then closes the database. Clients reconnect to the next process: the dashboard reopens its stream, the runner retries its poll.

### 5.2 Deps

Everything a module needs is passed in, never imported as a global, so tests can swap in fakes.

```ts
export interface Deps {
  config: Config;
  db: Db;                    // from @graph-execution-cloud/db
  clock: Clock;              // { now(): Date }
  jobs: Jobs;                // section 8
  email: EmailSender;
  github: GitHubClient;
  sandboxes: SandboxProvider;
  store: ObjectStore;
  anthropic: AnthropicClient; // only checks keys; agents call Claude through the gateway
  push: PushSender;
  slack: SlackSender;
  logger: FastifyBaseLogger;
}
```

`createDeps(config)` in `deps.ts` picks the implementation from the config (for example `GITHUB_MODE=fake`). Tests build `Deps` with `createTestDeps()` from `apps/server/test/helpers.ts` (section 12).

### 5.3 Configuration

`config.ts` parses `process.env` with zod and fails at start with a clear message.

| Variable | Default (dev) | Used for |
| --- | --- | --- |
| `ROLE` | `all` | Which roles start |
| `PORT` | `3000` | API port |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5433/gx` | Postgres |
| `APP_URL` | `http://localhost:4200` | Links in emails, PRs and notifications |
| `PUBLIC_API_URL` | `http://localhost:3000` | The URL runners and coding agents call |
| `JWT_SECRET` | random in dev | Session JWTs and signed email links |
| `MASTER_KEYS` | one dev key | JSON object `{ "<version>": "<base64 32 bytes>" }` |
| `MASTER_KEY_VERSION` | `1` | The version used to encrypt new values |
| `EMAIL_MODE` | `console` | `console` or `resend` |
| `ALLOW_CONSOLE_EMAIL` | `false` | Production starts with `EMAIL_MODE=console`, with a warning; for a private self-hosted server |
| `EMAIL_OUTBOX_FILE` | `.data/outbox.jsonl` | Console mode writes each email here as one JSON line |
| `RESEND_API_KEY`, `EMAIL_FROM` | | Resend mode |
| `GITHUB_MODE` | `fake` | `fake` or `real` |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | | The OAuth App |
| `GITHUB_API_URL` | `https://api.github.com` | REST API (the fake overrides it) |
| `GITHUB_WEB_URL` | `https://github.com` | OAuth pages and git over HTTPS (the fake overrides it) |
| `ANTHROPIC_API_URL` | `https://api.anthropic.com` | Key checks and the gateway's upstream |
| `SANDBOX_PROVIDER` | `local` | `local`, `docker` or `ecs` (section 9.2) |
| `SANDBOX_CPU`, `SANDBOX_MEMORY_MB`, `SANDBOX_DISK_GB` | `2048`, `4096`, `20` | Main and demo sandboxes' fixed size, and every sandbox's disk (`SandboxSpec.resources`) |
| `SLICE_SANDBOX_CPU`, `SLICE_SANDBOX_MEMORY_MB` | `4096`, `16384` | Slice sandboxes' CPU and memory |
| `ALLOW_UNSAFE_SANDBOXES` | `false` | Production starts with a provider that lacks a required capability, with a warning (section 9.2) |
| `LOCAL_SANDBOX_PAUSE` | `freeze` | `none` makes the local provider unable to pause, as Fargate (dev and tests only; refused in production) |
| `MAX_SANDBOXES` | `20` (`0` under `pnpm dev`) | The global sandbox cap; `0` is no cap (section 8.1) |
| `SANDBOX_NEW_RUN_HEADROOM` | `2` | A new run is admitted only while more slots than this are free |
| `SANDBOX_ROOT` | `.data/sandboxes` | Local provider's working folders |
| `DOCKER_IMAGE` | `gx-runner:dev` | Docker provider's runner image, built with `pnpm sandbox:image` |
| `DOCKER_HOST_ALIAS` | `host.docker.internal` | How a docker sandbox reaches the host; `localhost` URLs in its env are rewritten to it |
| `DOCKER_HOST` | | A remote Docker daemon (the legacy Fly setup); required with `NODE_ENV=production` and `SANDBOX_PROVIDER=docker` |
| `ECS_CLUSTER`, `ECS_SANDBOX_TASK_DEFINITION`, `ECS_SANDBOX_SUBNETS`, `ECS_SANDBOX_SECURITY_GROUPS`, `AWS_REGION` | | The `ecs` provider: cluster, sandbox task definition family, private subnets and security groups (comma-separated), region. All required with `SANDBOX_PROVIDER=ecs`; set by Terraform |
| `TRUST_PROXY` | unset | Where the client address for rate limits comes from: unset (the TCP peer), `aws-alb` (the right-most `X-Forwarded-For` entry) or `fly` (`Fly-Client-IP`, legacy) |
| `OBJECT_STORE` | `fs` | `fs` or `s3` |
| `STORAGE_DIR` | `.data/storage` | `fs` store |
| `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | `S3_REGION` `auto` | `s3` store. On AWS only `S3_BUCKET` and `S3_REGION`: the regional endpoint and the task role's credentials. With Cloudflare R2 (legacy): the endpoint, `auto` and an R2 token's keys |
| `EGRESS_PUBLIC_URL` | `http://localhost:8080` | Base URL of the gateway's HTTP side, as sandboxes reach it (on AWS `http://gateway.<env>.gx.internal:8080`) |
| `EGRESS_PROXY_PUBLIC_URL` | `http://localhost:8081` | The `CONNECT` proxy as sandboxes reach it (on AWS `http://gateway.<env>.gx.internal:8081`) |
| `EGRESS_PORT` | `8080` | Gateway HTTP: `/anthropic/*` and `/git/*` |
| `EGRESS_PROXY_PORT` | `8081` | Gateway HTTPS `CONNECT` proxy |
| `EGRESS_ALLOW_PRIVATE` | `false` | Lets the gateway's `CONNECT` proxy reach private addresses (tests only) |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | | Web push |
| `ENGINE` | `fake` | Passed to sandboxes: `fake` or `real` |
| `SLACK_ENABLED` | `false` | Slack routes (404 `slack_disabled` when off) and Slack delivery |
| `FEATURE_CODEX` | `false` | Codex as a run provider (`features.codex` in the settings) |
| `OPENAI_API_URL` | `https://api.openai.com/v1` | The gateway's upstream for Codex runs |

### 5.4 HTTP routes

| Prefix | Who calls | Auth |
| --- | --- | --- |
| `/api/v1/...` | The dashboard | Session cookie `gx_session` |
| `/api/v1/auth/...` | The dashboard, before login | None (rate-limited) |
| `/mcp` | The coding agent | `Authorization: Bearer gx_…` (API key) |
| `/runner/v1/...` | The runner | `Authorization: Bearer <run token>` |
| `/storage/...` | The runner, through presigned URLs | HMAC signature in the query string (`fs` store only) |
| `/health` | The platform | None |
| `/media/demo/<token>.gif` | Anyone with the link (the PR description's inline GIF, GitHub's image proxy) | None: the random `runs.demo_gif_token` (128 bits) is the credential |

The dashboard's dev server proxies `/api`, `/mcp` and `/storage` to `http://localhost:3000`.

Demo media (run demo PRD, "Server"):

- `GET /api/v1/runs/:runId/demo/videos/:n` (session, run owner only): `302` to a signed object-store URL of `demo.videos[n].videoKey` that works for 5 minutes (`DEMO_VIDEO_URL_TTL_SECONDS`). `404 run_not_found` for another user's run, an unknown run, a run without a demo and an index out of range.
- `GET /media/demo/<token>.gif` (no login, module `modules/media/`): streams `demo.gifKey` with `content-type: image/gif` and `cache-control: public, max-age=3600`. An unknown token, a run without a GIF and a purged or deleted run all get the same `404 not_found`, so the answer never tells whether a token existed. `demoGifUrl(config, token)` (`modules/media/url.ts`) builds `<PUBLIC_API_URL>/media/demo/<token>.gif` for the PR description.
- `purge_old_data` sets `runs.demo` and `runs.demo_gif_token` to null and deletes `runs/<runId>/` (the demo objects are under `runs/<runId>/demo/`); run and account deletion delete the row and the same prefix.

### 5.5 Errors

```ts
// apps/server/src/lib/errors.ts
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,         // snake_case, stable, e.g. 'no_hours'
    message: string,             // says what went wrong and how to fix it (PRD §9, Clarity)
    public details?: Record<string, unknown>,
  ) { super(message); }
}
```

The error handler answers `{ "error": { "code", "message", "details"? } }` with `status`. Validation failures are `400 invalid_request` with the zod issues in `details`. Unknown errors are `500 internal_error` and are logged; their message is never sent.

### 5.6 Validation

Request bodies and query strings are parsed with zod schemas from `@graph-execution-cloud/contracts`, using `parse(schema, value)` from `lib/validate.ts`, which throws the `400` above. Responses use the same schemas' types.

### 5.7 Authentication helpers (`lib/auth.ts`)

- `requireUser(req)`: verifies the `gx_session` JWT (data model §2), loads the user, rejects if `iat < sessions_valid_after`, suspended or gone. Returns the user row. `401 not_logged_in`.
- `requireApiKey(req)`: hashes the bearer key with SHA-256, looks up `api_keys`, rejects expired keys with `401 api_key_expired` ("This API key expired on …, create a new one in Settings"), updates `last_used_at` at most once a minute. Returns `{ user, apiKey }`.
- `requireRunToken(req)`: hashes the bearer token, finds the `sandboxes` row, rejects unless it's the newest generation of an active run and not `lost` or `destroyed` (`410 stale_sandbox`). Returns `{ run, sandbox }`.

### 5.8 API ids

`packages/shared/src/ids.ts`:

```ts
export type IdKind = 'usr' | 'key' | 'run' | 'q' | 'repo' | 'ntf' | 'esc' | 'dec' | 'task' | 'psub';
export function toApiId(kind: IdKind, uuid: string): string;   // 'run_' + uuid without dashes
export function fromApiId(kind: IdKind, id: string): string;   // back to the uuid; throws on a bad prefix or format
```

The API, MCP tools and URLs always use API ids. The database stores plain UUIDs.

### 5.9 Encryption (`lib/crypto.ts`)

```ts
export function encrypt(plaintext: string): { ciphertext: Buffer; keyVersion: number };
export function decrypt(ciphertext: Buffer, keyVersion: number): string;
```

AES-256-GCM. `ciphertext` is `iv (12 bytes) | auth tag (16 bytes) | encrypted bytes`. Keys come from `MASTER_KEYS`, new values use `MASTER_KEY_VERSION`.

### 5.10 Secrets never leak

- `packages/shared/src/redact.ts` exports `redact(text: string, secrets: string[]): string`, which replaces every occurrence of each secret value (at least 4 characters) with `••••`. Used on transcripts, evidence, activity lines and logs.
- The Fastify logger redacts `authorization`, `cookie` and `x-api-key` headers.
- Never log a decrypted value, a run token, an API key, a sign-in code or a request body that might hold one.

---

## 6. Database (`packages/db`)

### 6.1 Schema

- Tables are in `packages/db/src/schema/<area>.ts` (`accounts.ts`, `github.ts`, `runs.ts`, `questions.ts`, `usage.ts`, `notifications.ts`) and re-exported from `src/schema/index.ts`.
- TypeScript names are camelCase and database names snake_case: `userId: uuid('user_id')`.
- Primary keys: `id: uuid('id').primaryKey().$defaultFn(() => uuidv7())`.
- Fixed lists are `text` with a `CHECK` constraint, never `pgEnum`. Each list is also exported as a `const` array, for example `export const RUN_STATUSES = ['starting', …] as const`.
- Times are `timestamp('…', { withTimezone: true })`.
- Every table, field, index and constraint follows `docs/data_models.md` and `docs/erd.md` (24 tables).

### 6.2 Recent additions to the data model

All are in `docs/data_models.md`:


| Addition | Why |
| --- | --- |
| `sandboxes.last_event_seq` (`bigint`, default 0) | The runner numbers its event batches per generation. A batch with `seq <= last_event_seq` was already applied and is acknowledged without being applied again. |
| Table `runner_commands`: `id uuid`, `run_id → runs cascade`, `type text`, `payload jsonb`, `created_at`, `acked_at nullable`. Index on `(run_id) where acked_at is null`. | Commands from the server to the runner: answers, approval results, stop, cancel, prepare to pause. The runner long-polls the unacknowledged ones. The sign-in code is the one command that is never stored (section 10). |
| `sandboxes.log_ref` (`text`, nullable) | Where the sandbox's runner log is kept: a file path (`docker`) or a CloudWatch stream `sandbox/runner/<task id>` (`ecs`). From the provider's `create`. |
| `sandboxes.runner_version` (`text`, nullable) | The runner's version from its `hello`. Running sandboxes keep their image after a runner deploy, so this shows which ones still run an old runner. Null for a runner that doesn't send it. |
| Table `sandbox_requests`: `id`, `run_id → runs cascade`, `job`, `slice_id → slices cascade`, `generation`, `priority` (0, 1, 2), `payload jsonb`, `job_key`, `requested_at`, `granted_at`, `cancelled_at`, `alerted_at`. Index on `(priority, requested_at)` where pending. | The global sandbox cap's queue (section 8.1). |

### 6.3 Helpers (`packages/db/src/index.ts`)

```ts
export function createDb(url: string): { db: Db; pool: pg.Pool };
export type Tx = /* Drizzle transaction type */;
export async function withTx<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T>;
export async function migrate(url: string): Promise<void>; // Drizzle migrations + graphile-worker's schema
export * from './schema/index.js';
```

The driver is `pg` (node-postgres) with `drizzle-orm/node-postgres`.

### 6.4 Migrations

- Generated with `drizzle-kit generate` into `packages/db/migrations/` and committed.
- The first task creates the whole schema in one migration. Later tasks add a migration only when they change the schema, and say so.
- `migrate()` runs at server start and in tests.

---

## 7. State changes

- A state change and the jobs it starts are written in **one transaction**: `withTx(db, async (tx) => { …; await deps.jobs.add(tx, 'create_sandbox', { runId }, { jobKey: `create_sandbox:${runId}` }); })`.
- A function that changes a run's `status` locks the row first (`select … for update`) and checks that the change is allowed from the current status. An event that isn't allowed is ignored and logged, never thrown at the caller. That is how late or duplicate events become harmless.
- Run status changes go through `transitionRun(tx, runId, to, patch?)` in `modules/runs/service.ts`. It also appends a `run_events` row of type `run.status`.
- Ending a run (`done`, `partial`, `cancelled`, `failed`) goes through `endRun(tx, runId, { status, endReason, endDetail })`, which sets `ended_at`, stops compute counting, adds the refund when the reason qualifies (data model §8), marks open questions `withdrawn`, and queues `destroy_sandbox`.

---

## 8. Jobs (Graphile Worker)

```ts
// apps/server/src/worker/jobs.ts
export interface Jobs {
  add(tx: Tx | Db, name: JobName, payload: object, opts?: { jobKey?: string; runAt?: Date; maxAttempts?: number }): Promise<void>;
}
```

- `add` runs `select graphile_worker.add_job($name, $payload::json, run_at => $runAt, job_key => $jobKey, max_attempts => $max)` on the given transaction, so the job exists only if the transaction commits.
- Handlers live in `modules/<area>/jobs.ts` and are registered in `worker/task-list.ts`. Each handler receives `(payload, deps)`, is safe to run twice, and checks the current state before acting.
- Default `maxAttempts` is 10 with Graphile Worker's exponential backoff. A job that fails for good logs an error with the run id.
- Recurring jobs are listed in `worker/crontab.ts` using Graphile Worker's crontab, which runs each once per interval across instances.

| Job | Payload | Queued by |
| --- | --- | --- |
| `send_email` | `{ to, template, data }` | Auth emails |
| `deliver_notification` | `{ deliveryId }` | `notify()` |
| `create_sandbox` | `{ runId, generation }` | A granted sandbox request (section 8.1) |
| `grant_sandboxes` | `{}` (one job key) | A sandbox destroyed or lost, a run ended; the watchdog every round |
| `pause_sandbox` / `resume_sandbox` | `{ runId, sandboxId?, checkpointSaved? }` | The runner reports idle / an answer arrives; a slice's relay goes down / comes back |
| `destroy_sandbox` | `{ runId, generation }` | `endRun`, recovery |
| `publish_prs` | `{ runId }` | The runner reports it's finished |
| `revoke_github` | `{ userId, tokenCiphertext, keyVersion }` | Disconnect, account deletion |
| `check_deadlines` | `{}` | Crontab, every minute, plus a 15-second loop in the worker |
| `watchdog` | `{}` | Crontab, every minute |
| `clean_orphan_sandboxes` | `{}` | Crontab, hourly |
| `check_github_access` | `{}` | Crontab, daily |
| `purge_old_data` | `{}` | Crontab, daily |

### 8.1 The sandbox queue

`modules/sandboxes/admission.ts`. At most `MAX_SANDBOXES` sandboxes (rows in `creating`, `running` or `paused`, across all runs) exist at once; `0` means no cap.

- Nothing calls `create_sandbox` directly. Every sandbox is asked for with `requestSandbox(tx, deps, kind, payload, { jobKey })`, inside the caller's transaction. It records a `sandbox_requests` row (once per sandbox: a second request raises the priority of the waiting one) and runs the admission.
- The admission runs under `pg_advisory_xact_lock(ADMISSION_LOCK_KEY)`, so two transactions never grant the same slot. It takes pending requests by `priority` (0 `recovery`, 1 `started`, 2 `new_run`), then `requested_at`. A request is granted while a slot is free; a new run only while more than `SANDBOX_NEW_RUN_HEADROOM` slots are. Within a priority the order is strict: once one waits, the later ones wait too.
- Granting inserts the sandbox row (`creating`, so the next count sees it) and queues `create_sandbox` with the stored payload and job key. A queued run moves `queued → starting` with it.
- A request of an ended run, or a slice or demo request of a cancelled run, is cancelled instead.
- `grant_sandboxes` runs the admission again whenever a slot may have come free.
- Waiting isn't counted: a new run waits as `queued` with no step clock, and a started run's step clock skips the wait. A run or slice with a pending request isn't `no_worker`. The watchdog's `sandbox_queue` part writes one `sandbox_queue_long` alert per hour while a request has waited more than 15 minutes.

### 8.2 Cold pause

`modules/sandboxes/pause-jobs.ts`. On a provider with `capabilities.pause === 'none'` (Fargate), `pause_sandbox` and `resume_sandbox` never call `pause` or `resume`:

- The main sandbox of every run (subscription or API key) stays running while the run waits on the user: `pause_sandbox` only logs it. Compute stopped with the wait all the same, and `resume_sandbox` only starts counting again once the answer is in; the answer reaches the same sandbox.
- Slice and demo sandboxes paused while the login relay is down (a slice after its pause checkpoint) are cold-paused: under the run's locks the row is marked `destroyed` / `cold_pause`, then the sandbox is destroyed at the provider outside them.
- When the relay is back, the next generation of the same job and slice is requested through the queue (priority `started`, `keepRestarts`) and restores the slice's checkpoint (a demo starts over). It isn't a recovery: `restarts`, `MAX_RECOVERIES` and task attempts are untouched.
- A main sandbox cold-paused by an older server (before this rule) is still started again from the run's checkpoint once its answer is in; its runner asks its open questions again with the same ids and gets their answers at once.

---

## 9. Outside services

Each sits behind an interface in `apps/server/src/providers/<name>/`, with a `types.ts`, a real implementation and a fake or local one. Modules use only the interface.

### 9.1 `GitHubClient` (`providers/github`)

```ts
export interface GitHubClient {
  authorizeUrl(state: string): string;
  exchangeCode(code: string): Promise<{ token: string; scopes: string[] }>;
  getUser(token: string): Promise<{ id: number; login: string }>;
  listRepos(token: string): Promise<GitHubRepo[]>; // includes permissions.push and the owner's org
  getRepo(token: string, fullName: string): Promise<GitHubRepo | null>;
  getBranchSha(token: string, fullName: string, branch: string): Promise<string | null>;
  createPullRequest(token: string, input: { fullName: string; head: string; base: string; title: string; body: string; draft: boolean }): Promise<{ number: number; url: string }>;
  updatePullRequest(token: string, input: { fullName: string; number: number; title?: string; body?: string; draft?: boolean }): Promise<void>;
  checkToken(token: string): Promise<'valid' | 'revoked'>;
  revokeGrant(token: string): Promise<void>;
  gitUrl(fullName: string): string; // `${GITHUB_WEB_URL}/${fullName}.git`
}
```

The fake (`packages/testing/src/fake-github`) is a real HTTP server with the same REST routes the real client calls, an OAuth authorize page that redirects back at once, and git over HTTPS served by `git http-backend` from bare repos in a temp folder. Tests seed it with users, repos and branches.

### 9.2 `SandboxProvider` (`providers/sandbox`)

```ts
export interface SandboxSpec {
  runId: string; generation: number;
  job?: 'main' | 'slice' | 'demo'; slot?: string;     // slot: the slice's id, part of names and tags
  env: Record<string, string>;
  allowOut: string[];            // hosts the sandbox may reach: our API and the gateway
  maxLifetimeSeconds: number;    // 48 h
  resources: { cpu: number; memoryMb: number; diskGb: number }; // SANDBOX_CPU, _MEMORY_MB, _DISK_GB
}
export interface SandboxCapabilities {
  isolation: 'vm' | 'container' | 'none';
  enforcesEgress: boolean;
  enforcesLifetime: boolean;
  pause: 'freeze' | 'none';
}
export type SandboxState = 'running' | 'paused' | 'stopped' | 'missing';
export interface SandboxProvider {
  readonly capabilities: SandboxCapabilities;
  create(spec: SandboxSpec): Promise<{ providerId: string; logRef?: string }>;
  findByTags(runId: string, generation: number, job?, slot?): Promise<{ providerId: string; state: SandboxState } | null>;
  state(providerId: string): Promise<SandboxState>;
  pause(providerId: string): Promise<void>;   // throws PauseNotSupported when capabilities.pause is 'none'
  resume(providerId: string): Promise<void>;
  destroy(providerId: string): Promise<void>;
  list(): Promise<ListedSandbox[]>;
}
```

- `capabilities` is the provider contract. `SANDBOX_CAPABILITIES` holds each provider's values by name, so `loadConfig` can check them before building a provider: with `NODE_ENV=production`, `missingProductionCapabilities` must be empty (`isolation` `vm`, `enforcesEgress`, `enforcesLifetime`) unless `ALLOW_UNSAFE_SANDBOXES=true`, which starts with a warning. The values per provider are in `docs/deployment.md`.
- `pause` and `resume` throw `PauseNotSupported` on a provider whose `pause` is `none`. The jobs check `capabilities.pause` first and cold-pause instead (section 8.2).
- `logRef` is where the runner's log is kept; it is stored in `sandboxes.log_ref`.
- `lifetimeCommand(spec)` (`runner-env.ts`) wraps the runner in `timeout --signal=TERM --kill-after=60 <maxLifetimeSeconds>`: the second lock of the 48 h lifetime, next to the watchdog's `lifetime` part. `docker` and `ecs` use it.

Providers:

- `LocalSandboxProvider` (`local`): creates `SANDBOX_ROOT/<runId>-g<generation>/` with `meta.json`, and spawns `node --import tsx apps/runner/src/main.ts` with the spec's env plus `GX_WORKDIR`. Pause and resume are `SIGSTOP` and `SIGCONT`. `LOCAL_SANDBOX_PAUSE=none` makes it unable to pause, as Fargate, to try cold pause locally. It enforces neither `allowOut` nor the lifetime; the runner still gets `HTTPS_PROXY`.
- `DockerSandboxProvider` (`docker`): each sandbox is a container from `DOCKER_IMAGE` (built from `apps/runner/docker/runner.Dockerfile`), on the local daemon or `DOCKER_HOST`. Pause and resume are `docker pause` and `docker unpause`. The runner runs under `lifetimeCommand`, so it enforces the lifetime, but not `allowOut`. Used in development for real runs and by the e2e suite. Its `logRef` is the file its log is kept in after destroy.
- `EcsSandboxProvider` (`ecs`, `ecs.ts`): production. `create` calls RunTask on `ECS_CLUSTER` with the `ECS_SANDBOX_TASK_DEFINITION` family (its newest revision), launch type Fargate, the private `ECS_SANDBOX_SUBNETS` and `ECS_SANDBOX_SECURITY_GROUPS`, no public IP. It overrides the task's CPU, memory, ephemeral storage (only above 20 GiB), and the `runner` container's environment and command (`sh -c "exec <lifetimeCommand>"`). ECS caps the overrides at 8 KiB of JSON (`OVERRIDES_MAX_BYTES`); a larger spec fails before the call. The task is tagged `gx_run_id`, `gx_generation`, `gx_job` and `gx_slice`, and `startedBy` is `gx-<runId>[-<job>-<slot>]-g<gen>` (cut and hashed past 128 characters), which `findByTags` lists by. States: `PROVISIONING`, `PENDING`, `ACTIVATING` and `RUNNING` are `running`, any other is `stopped`, an unknown or foreign ARN is `missing`. `destroy` is StopTask. `providerId` is the task ARN; `logRef` the CloudWatch stream `sandbox/runner/<task id>`. Fargate can't pause: `pause` is `none`.
- `MemorySandboxProvider` (tests).

### 9.3 `ObjectStore` (`providers/store`)

```ts
export interface ObjectStore {
  put(key: string, body: Buffer | Readable): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
  presignPut(key: string, ttlSeconds: number): Promise<string>;
  presignGet(key: string, ttlSeconds: number): Promise<string>;
}
```

Keys: `runs/<runId>/checkpoint.tar.gz`, `runs/<runId>/bundles/<runRepoId>.bundle`, `runs/<runId>/transcripts/<taskId>.jsonl`, and the demo's `runs/<runId>/demo/video-<index>.mp4`, `runs/<runId>/demo/demo.gif` and `runs/<runId>/demo/manifest.json`. `FsObjectStore` signs URLs with HMAC (using `JWT_SECRET`) and serves them at `/storage/<key>?exp=…&sig=…`. `S3ObjectStore` works with S3 (on AWS: the regional endpoint and the default credential chain, i.e. the task role) and with R2 (endpoint and keys).

### 9.4 Others

| Interface | Methods | Implementations |
| --- | --- | --- |
| `EmailSender` (`providers/email`) | `send({ to, subject, html, text })` | `ConsoleEmailSender` (appends to `EMAIL_OUTBOX_FILE`), `ResendEmailSender`, `MemoryEmailSender` (tests) |
| `AnthropicClient` (`providers/anthropic`) | `checkKey(apiKey): Promise<'valid' \| 'invalid'>` | Real (one cheap call to `ANTHROPIC_API_URL`), fake |
| `PushSender` (`providers/push`) | `send(subscription, payload): Promise<'sent' \| 'gone'>` | `web-push`, memory |
| `SlackSender` (`providers/slack`) | `send(webhookUrl, text): Promise<void>` | `fetch`, memory |

The fake Anthropic API (`packages/testing/src/fake-anthropic`) is an HTTP server that accepts `POST /v1/messages` only with `x-api-key: sk-ant-valid…`, and streams a short SSE reply.

---

## 10. Runner protocol

All shapes are zod schemas in `packages/contracts/src/runner.ts`. The runner always calls the server; the server never calls the runner.

Changes to this protocol are additive. A running sandbox keeps its runner image for up to 48 h after a runner deploy, so a new server must still work with the previous runner: add optional fields, never remove or rename one an old runner sends or reads.

| Endpoint | Request | Response |
| --- | --- | --- |
| `POST /runner/v1/hello` | `{ generation, runnerVersion? }` (`runnerVersion`: the runner's `package.json` version, stamped `<version>+<commit>` by `build-image.sh` in the image; the server logs it and stores it in `sandboxes.runner_version`) | `RunnerConfig`: run id, PRD, repos (full name, base branch, base sha, head branch, saved setup), autonomy, task approval, access mode, limits, arbiter model, test secrets per repo, checkpoint URL when restoring, gateway URLs |
| `GET /runner/v1/config` | | The same `RunnerConfig` as `hello`, changing nothing (used to pick up a test secret added during setup). Never logged. |
| `POST /runner/v1/events` | `{ seq, events: RunnerEvent[] }` | `{ ok: true }`. Every call also counts as a report (`sandboxes.last_seen_at`). |
| `GET /runner/v1/commands?wait=30` | | `{ commands: RunnerCommand[] }`, held open up to `wait` seconds until one arrives |
| `POST /runner/v1/commands/:id/ack` | For `signin:<deliveryId>` (a `sign_in_code`): `{ ok, message? }`, whether Claude accepted the code. It goes back to the waiting `submit_sign_in_code` and never touches `runner_commands`. | `{ ok: true }` |
| `POST /runner/v1/uploads` | `{ kind: 'checkpoint' \| 'bundle' \| 'transcript' \| 'demo_video' \| 'demo_gif' \| 'demo_manifest', runRepoId?, taskId?, index? }` (`index` for `demo_video`) | `{ url }`, a presigned PUT |

`RunnerEvent` (discriminated on `type`, `packages/contracts/src/runner.ts`): `phase`, `sign_in_url`, `signed_in`, `progress`, `clone_done`, `setup_result`, `question_opened`, `decision_made`, `tasks_planned`, `slice_state`, `task_state`, `engine_graph`, `review_results`, `task_activity`, `task_diff`, `task_transcript`, `escalation_opened`, `escalation_resolved`, `idle`, `checkpoint_saved`, `finished`, `demo_finished`, `task_failure`, `slice_ready`, `slice_finished`, `job_finished`, `ai_waiting`, `ai_resumed`, `ai_limit`, `ai_unavailable`, `error`.

`RunnerCommand` (discriminated on `type`): `answers`, `approval`, `hard_stop`, `cancel`, `prepare_pause`, `shutdown`, `build_slice` and `record_demo` (a Codex subscription run's main sandbox builds each slice and records its demo itself), plus `sign_in_code`, which is delivered from memory and never stored.

`NOTIFY` channels:

| Channel | Payload | Used for |
| --- | --- | --- |
| `run_events` | `{ runId, eventId }` | SSE to run pages |
| `runner_commands` | `{ runId }` | Wakes the runner's long poll |
| `sign_in_codes` | `{ runId, code, deliveryId }` | Passes a sign-in code to the API instance holding the runner's poll |
| `sign_in_code_acks` | `{ runId, deliveryId, ok, message? }` | Passes the runner's answer back to the API instance waiting in `submit_sign_in_code` |

The sign-in code is never stored or logged (PRD §8.3). `modules/sign-in/relay.ts` (`deps.signInRelay`) hands it to the instance's waiting long poll as `{ id: 'signin:<deliveryId>', type: 'sign_in_code', payload: { code } }`, or keeps it in memory for up to 10 seconds when the runner is between two polls.

---

## 11. Runner (`apps/runner`)

```
src/
  main.ts            Reads env, says hello, runs the phases
  api.ts             Calls the runner endpoints, batches events with seq numbers
  git.ts             git(args, { cwd, network }): network calls carry the run token for the gateway
  repos.ts           repoDir(ctx, fullName) = <workdir>/repos/<owner>/<repo>
  errors.ts          ReportedError: a failure whose `error` event is already sent
  phases/            sign-in.ts, clone.ts, setup.ts, plan.ts, run.ts, wrap-up.ts
  engine/
    types.ts         EngineAdapter and its events
    fake-engine.ts   Deterministic engine for tests and dev (ENGINE=fake)
    real-engine.ts   ENGINE=real: writes the task folders, drives graph-execution, maps its events
    graph-execution-api.ts  The only file that imports graph-execution (drives its CLI and run folder)
    validate-tasks.ts       The to-tasks validator's checks
  agents/
    types.ts         SetupAgent, Planner, Arbiter
    fake-*.ts        Deterministic versions
    real-*.ts        ENGINE=real: on the run's provider's CLI (Claude Code or Codex), headless; the arbiter enforces PRD 7.8 in code
    agent-cli.ts     runAgent() / runAgentJson(): pick claude-cli.ts or codex-cli.ts by provider; runAgentJson() validates and retries once
    claude-cli.ts    runClaude(): the only place that spawns `claude`
    codex-cli.ts     runCodex(): the only place that spawns `codex exec`; codexApiKeyLogin()
    cli-process.ts   AgentCliError, the env allowlists, one CLI process with timeout, abort and group kill
    prompts/*.md     The agents' prompts, copied into dist by the build
docker/              The sandbox image (runner.Dockerfile) and build-image.sh (`pnpm sandbox:image`)
  checkpoint.ts      Saves and restores the work folder
  test/              Test helpers (bare repos, a git HTTP server, a recording RunnerApi, fake-claude, fake-codex); not built
```

Environment it gets: `GX_RUN_ID`, `GX_GENERATION`, `GX_RUN_TOKEN`, `GX_API_URL`, `GX_WORKDIR`, `ANTHROPIC_BASE_URL` (the gateway, API key mode), `HTTPS_PROXY` (the gateway's proxy), `GX_GIT_URL` (the gateway's git base), `ENGINE`, and optionally `GX_AGENT_USER` / `GX_AGENT_HOME` (the unprivileged user Claude Code's sign-in runs as). A Codex run in API key mode gets `OPENAI_BASE_URL` / `OPENAI_API_KEY` instead of the Anthropic pair, and the runner runs `codex login --with-api-key` once before the first agent. The models come from the run's config: our agents (setup, planner, arbiter, demo, joint tester) run on `strongModel`, the engine's task agents on `lightModel`.

**Sign-in (subscription mode).** `phases/sign-in.ts` runs right after hello. With `ENGINE=fake` the link is `https://claude.ai/oauth/authorize?fake=1&run=<runId>` and only the code `valid-code` is accepted. Otherwise it runs `claude auth login --claudeai` (`CLAUDE_SIGN_IN_COMMAND`) in a pseudo-terminal (`node-pty`), reports the link it prints, writes the code to it, and starts again with a new link when the code is rejected. On a Codex run (`phases/sign-in/codex.ts`) it runs `codex login --device-auth` in a pty with `BROWSER=none`, reports `sign_in_url { url, userCode }` (the `https://auth.openai.com/…` link and the `XXXX-XXXX` code), emits `signed_in` when the CLI exits 0, and starts again with a new link and code on any other exit or once the code expired (15 minutes), with no cap: the server's 30-minute deadline ends the run. A Codex run takes no code: a `sign_in_code` command is acked `{ ok: false }` and `submit_sign_in_code` answers `400 no_code_needed`. With `ENGINE=fake` a Codex run shows `https://auth.openai.com/codex/device?fake=1&run=<runId>` and `ABCD-1234`, and signs in once `<FAKE_SIGN_IN_DIR>/<runId>.done` exists.

**Fake scenarios.** The fake planner, setup agent, engine and arbiter read an optional HTML comment in the PRD to script a run, for example:

```html
<!-- gx-fake: {"tasks": 3, "escalate": {"task": 2, "category": "spec"}, "taskSeconds": 1} -->
```

Without it, the fake planner makes one task per `##` heading, each task finishes after one second, and nothing escalates.

There is no PRD checker agent any more, and no `prdCheck` scenario. The server checks the PRD's required `##` sections before a run exists (`apps/server/src/modules/prd/headings.ts`; a missing one is `422 prd_incomplete`), so a fake PRD needs those sections too.

Pre-run questions: `"setup": {"missingSecret": "STRIPE_TEST_KEY"}` makes the setup name that test secret, so the tests can't run unless the repo has it: they are skipped without a question and listed as baseline failures with the secret named. `"baselineFailingTests": ["auth.spec"]` makes the fake setup report those tests as already failing; the fake engine's checks fail on them without failing tasks. `"clarify": [{"prompt": "…", "options": ["…", "…"]}]` makes the planner ask those questions (options `a`–`d`, the first recommended) before planning. Feedback on a task approval adds one task titled after the feedback.

At the end, `"baseConflict": "unresolvable"` makes the fake conflict resolver fail, so the PR opens against the older base, and `"addFiles": {"node_modules/x/index.js": "…", ".env": "…"}` makes task 1 also commit those files, which `publish_prs` must keep out of the PR.

Slices (a run with `slicePrs` on): `"slices": [{"seq": 1, "tasks": 2}, {"seq": 2, "parent": 1, "tasks": 1, "repos": ["acme/web"], "testCases": 1}]` makes the fake planner plan that forest (each slice's tasks go to its `repos` in turn, by full name, short name or index, all repos by default; one `must` test case per task unless `testCases` says otherwise). Without it a sliced run gets one slice holding every task. `"invalidSlicesFirst": "missing" | "unknownParent" | "cycle" | "emptySlice" | "siblingDependency"` breaks that rule in the planner's first reply, which the real slice rules (`sliceProblems`) send back once, as the real planner's retry does; the problem is logged (`agent: "planner"`, `attempt: 1`).

With `"chain": true` each planned task depends on the one before (instead of all on task 1). An escalation's `"arbiter": "ask" | "decide"` forces the fake arbiter to ask the user or decide alone for that task; without it the fake arbiter follows the autonomy table (PRD 7.8): `ask` always asks, `balanced` decides `code` escalations and asks otherwise, `full` always decides.

---

## 12. Testing

- **Server tests** use a real Postgres: `apps/server/test/global-setup.ts` starts one `embedded-postgres` per test run and creates a template database with migrations; `createTestDb()` makes a fresh database from the template for each test file.
- `createTestDeps(overrides?)` in `apps/server/test/helpers.ts` returns `Deps` with the test database, a fixed clock (`deps.clock.set(date)`), memory email, push and Slack senders, the fake GitHub, the fake Anthropic API, the local sandbox provider and an `FsObjectStore` in a temp folder.
- HTTP tests call `buildApp(deps).inject(...)`. Helpers: `signUpAndLogIn(app)` returns a cookie, `createApiKey(app, cookie)` returns a key, `mcpCall(app, key, tool, args)` calls an MCP tool.
- Job tests run handlers directly, or call `runJobsUntilIdle(deps)` to process every queued job.
- **Runner tests** run phases against a fake server built with Fastify in the test.
- **End-to-end tests** are in `apps/e2e/` (Playwright). Only the owner runs or changes them ([`AGENTS.md`](../AGENTS.md)).
- **Dashboard tests** use Vitest with `jsdom` and Testing Library, with `fetch` mocked per test.

---

## 13. Dashboard (`apps/client`)

- `src/api/client.ts` exports `apiFetch<T>(path, init?)`. It sends cookies (`credentials: 'include'`), sends and parses JSON, and throws `ApiError { status, code, message, details }` built from the server's error body.
- One file per area in `src/api/` (`auth.ts`, `runs.ts`, …) exports TanStack Query hooks, for example `useRuns(filter)` and `useStartSomething()`. Query keys are arrays starting with the area: `['runs', filter]`.
- `src/main.tsx` wraps the router in `QueryClientProvider`.
- Every screen reads the API. `src/data/mock.ts` is still imported in two places: the question page (`pages/question/QuestionPage.tsx`) and the Settings sections (`pages/settings/Sections.tsx`, the delete-account dialog's run count).
- Response types come from `@graph-execution-cloud/contracts`. `src/data/types.ts` shrinks as screens move to contract types.
- Errors are shown with their `message`, which already says how to fix the problem.
- The run page's old `?preview=` states and its sample run are gone: an unknown run id shows "Page not found".
