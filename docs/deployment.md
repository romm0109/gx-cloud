# Deployment

How gx Cloud is hosted (architecture §8) and how to set it up from nothing. Production runs on
AWS, built by the Terraform in `deploy/aws` (its README has every command). The dashboard stays on
Cloudflare Workers and email on Resend. The old Fly.io setup is in the appendix,
[Fly.io (legacy)](#appendix-flyio-legacy).

| Part | Where | Files |
| --- | --- | --- |
| Server (the monolith, `ROLE=all`: API, worker and gateway) | ECS Fargate service, one task (1 vCPU, 2 GB), in the public subnets | `apps/server/Dockerfile`, `deploy/aws/modules/ecs` |
| Sandboxes | one Fargate task each (`SANDBOX_PROVIDER=ecs`), the runner image, in private subnets with no internet route | `apps/runner/docker/`, `deploy/aws/modules/ecs/sandbox.tf` |
| Database | RDS Postgres `db.t4g.micro`, single-AZ, **direct** connection | `deploy/aws/modules/data`, `DATABASE_URL` |
| Object storage (checkpoints, bundles, transcripts) | S3, `OBJECT_STORE=s3`, the server's task role (no access keys) | `apps/server/src/providers/store/s3.ts`, `deploy/aws/modules/data` |
| Secrets | Secrets Manager, `gx/<env>/<NAME>`, read when the server task starts | `deploy/aws/modules/data` |
| Logs | CloudWatch: server `/gx/<env>/server` (14 days), sandboxes `/gx/<env>/sandbox` (30 days) | `deploy/aws/modules/ecs/main.tf` |
| Load balancer | ALB with an ACM certificate for `api.<domain>`; HTTP redirects to HTTPS | `deploy/aws/modules/edge` |
| Dashboard (static single-page app) | Cloudflare Workers static assets (unchanged) | `apps/client/wrangler.jsonc` |
| Email | Resend | `RESEND_API_KEY` |

Names used below: `<domain>` is your domain (`app.<domain>` is the dashboard, `api.<domain>` the
API; `app_host` in tfvars moves the dashboard, e.g. to `<domain>` itself), `<env>` the environment (`production`; every AWS name carries it, `gx-production-...`).

```mermaid
flowchart LR
  U[Browser / coding agent] -- "HTTPS api.domain" --> ALB
  U -- "HTTPS app.domain" --> CF[Cloudflare Worker: dashboard]
  subgraph VPC
    subgraph Public subnets
      ALB[ALB :443] -- ":3000" --> SRV[Server task, ROLE=all]
    end
    subgraph "Private sandbox subnets (no internet route)"
      SB[Sandbox tasks, one per sandbox]
    end
    subgraph "Private db subnets"
      RDS[(RDS Postgres)]
    end
    EP[VPC endpoints: ECR, Logs, S3 gateway]
  end
  SB -- "gateway.env.gx.internal :8080 / :8081" --> SRV
  SB -- "presigned URLs" --> S3[(S3 bucket)]
  SB -. "image pull, logs" .-> EP
  SRV -- ":5432" --> RDS
  SRV --> S3
  SRV --> SM[Secrets Manager]
  SRV -- "RunTask / StopTask" --> ECS[ECS API]
  SRV --> EXT[GitHub, Anthropic, OpenAI, Resend]
```

The server listens on three ports:

| Port | What | Reached by | Sandbox env |
| --- | --- | --- | --- |
| 3000 (`PORT`) | API, `/mcp`, `/runner/v1` | the ALB (`https://api.<domain>`), and sandboxes inside the VPC | `GX_API_URL` = `SANDBOX_API_URL` = `http://gateway.<env>.gx.internal:3000` (sandboxes have no route to the public URL) |
| 8080 (`EGRESS_PORT`) | gateway: `/anthropic/*`, `/openai/*`, `/git/*`, the login relay | sandboxes only, inside the VPC | `EGRESS_PUBLIC_URL=http://gateway.<env>.gx.internal:8080` |
| 8081 (`EGRESS_PROXY_PORT`) | gateway `CONNECT` proxy | sandboxes only, inside the VPC | `HTTPS_PROXY=http://gx:<agent token>@gateway.<env>.gx.internal:8081`, from `EGRESS_PROXY_PUBLIC_URL` |

`gateway.<env>.gx.internal` is the server task's name in Cloud Map private DNS. The gateway is plain
HTTP inside the VPC, so the sandbox gets `NO_PROXY` for that host. The security groups do the
rest: the ALB reaches the server on 3000; sandboxes reach the server on 3000, 8080 and 8081, the VPC
endpoints on 443 and S3 on 443, and nothing else; RDS accepts 5432 from the server only.

## 1. Configuration

**Kind:**

- **secret**: a Secrets Manager entry `gx/<env>/<NAME>`, injected by the task definition. Terraform
  creates the entry, never its value (step 2.3). Never in tfvars, the state or git.
- **terraform**: set in the server task definition (`server_environment` in
  `deploy/aws/modules/ecs/server.tf`), some from `envs/<env>.tfvars`.
- **default**: leave unset; the default is right everywhere.

Dev values are what `pnpm dev` uses with no `.env` (the defaults in `apps/server/src/config.ts`).

### Server

| Variable | Dev | Production (AWS) | Kind |
| --- | --- | --- | --- |
| `NODE_ENV` | `development` | `production` | terraform (also set in the image) |
| `LOG_LEVEL` | `info` | `info` | default |
| `LOG_DIR` | `.data/logs` | empty (stdout only, to CloudWatch) | terraform |
| `LOG_KEEP_DAYS` | `14` | unused (`LOG_DIR` is empty) | default |
| `ROLE` | `all` | `all` | terraform |
| `PORT` | `3000` | `3000` | terraform |
| `DATABASE_URL` | `postgres://postgres:postgres@localhost:5433/gx` | RDS, direct connection, `?sslmode=verify-full` | **secret** |
| `MIGRATE_ON_START` | `true` | `false` (the deploy runs the migrations as a one-off task) | terraform |
| `APP_URL` | `http://localhost:4200` | `https://<app_host>`: `app_host` in tfvars, default `app.<domain>` (for example `app.example.com`) | terraform |
| `PUBLIC_API_URL` | `http://localhost:3000` | `https://api.<domain>` | terraform |
| `CORS_ORIGINS` | empty | empty | default |
| `TRUST_PROXY` | unset (no proxy: rate limits key on the socket address) | `aws-alb` | terraform |
| `RATE_LIMITS` | `true` (the e2e suite's server sets `false`: every test signs up from 127.0.0.1) | `true` (`false` is ignored in production) | default |
| `JWT_SECRET` | random per start (warning) | `openssl rand -base64 48` | **secret** |
| `MASTER_KEYS` | random per start (warning) | `{"1":"<base64 32 bytes>"}` | **secret** |
| `OIDC_JWKS` | generated per start (warning) | private JWKS, see 2.8 | **secret** |
| `MASTER_KEY_VERSION` | `1` | `master_key_version` in tfvars (raise when rotating) | terraform |
| `EMAIL_MODE` | `console` | `resend` | terraform |
| `ALLOW_CONSOLE_EMAIL` | `false` (only read in production) | unset | default |
| `EMAIL_OUTBOX_FILE` | `.data/outbox.jsonl` | unused | default |
| `RESEND_API_KEY` | unset | Resend key | **secret** |
| `EMAIL_FROM` | `gx Cloud <noreply@gx.localhost>` | `email_from` in tfvars, `gx Cloud <noreply@<domain>>` | terraform |
| `SIGNUP_APPROVAL_EMAIL` | unset: anyone can sign up | `signup_approval_email` in tfvars. Set: every new account waits until this address approves it (it gets one email per verified sign-up). `""`: sign-up is open again, and accounts still waiting are let in | terraform |
| `SIGNUP_ALLOWLIST` | empty | `signup_allowlist` in tfvars: comma-separated emails or `*@domain` entries let in without approval | terraform |
| `GITHUB_MODE` | `fake` | `real` | terraform |
| `GITHUB_CLIENT_ID` | `gx-dev-client-id` | `github_client_id` in tfvars | terraform |
| `GITHUB_CLIENT_SECRET` | `gx-dev-client-secret` | the OAuth App's secret | **secret** |
| `GOOGLE_MODE` | `fake` | `off`, or `real` to turn on Google sign-in (see "Google sign-in") | terraform: `real` when `google_client_id` is set, else `off`; `fake` is refused in production |
| `GOOGLE_CLIENT_ID` | `gx-dev-google-client-id` | the Google OAuth client's id (required with `GOOGLE_MODE=real`) | `google_client_id` in tfvars | terraform |
| `GOOGLE_CLIENT_SECRET` | `gx-dev-google-client-secret` | the Google OAuth client's secret (required with `GOOGLE_MODE=real`) | **secret** |
| `GITHUB_API_URL` | `https://api.github.com` (dev points it at the fake) | `https://api.github.com` | default |
| `GITHUB_WEB_URL` | `https://github.com` (dev points it at the fake) | `https://github.com` | default |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset. Local dev only: a long-lived token from `claude setup-token`; subscription runs on a Claude provider use it instead of asking for a sign-in (see TESTING.md) | unset (refused in production) | **secret** |
| `ANTHROPIC_API_URL` | `https://api.anthropic.com` (dev points it at the fake) | `https://api.anthropic.com` | default |
| `OPENAI_API_URL` | `https://api.openai.com/v1` | `https://api.openai.com/v1` | default |
| `SANDBOX_PROVIDER` | `local` (`docker` for real runs, see TESTING.md) | `ecs` | terraform |
| `SANDBOX_CPU` | `2048` (2 vCPU, in 1/1024 vCPU units) | `2048` | default |
| `SANDBOX_MEMORY_MB` | `4096` | `4096` | default |
| `SLICE_SANDBOX_CPU` | `4096` (4 vCPU) | `4096` | default |
| `SLICE_SANDBOX_MEMORY_MB` | `16384` | `16384` | default |
| `SANDBOX_DISK_GB` | `20` (20–200) | `20` | default |
| `ALLOW_UNSAFE_SANDBOXES` | `false` (only read in production) | unset (`ecs` passes the check) | default |
| `DOCKER_IMAGE` | `gx-runner:dev` (with `SANDBOX_PROVIDER=docker`) | unused | default |
| `DOCKER_HOST` | unset (the local Docker daemon) | unused | default |
| `DOCKER_HOST_ALIAS` | `host.docker.internal` (with `SANDBOX_PROVIDER=docker`) | unused | default |
| `ECS_CLUSTER` | unset (with `SANDBOX_PROVIDER=ecs`: the cluster that runs sandboxes) | from Terraform (`gx-<env>`) | terraform |
| `ECS_SANDBOX_TASK_DEFINITION` | unset (with `SANDBOX_PROVIDER=ecs`: the sandbox task definition; its container is `runner`) | from Terraform (the sandbox family; its newest revision) | terraform |
| `ECS_SANDBOX_SUBNETS` | unset (with `SANDBOX_PROVIDER=ecs`: private subnet ids, comma-separated) | from Terraform (the sandbox subnets) | terraform |
| `ECS_SANDBOX_SECURITY_GROUPS` | unset (with `SANDBOX_PROVIDER=ecs`: security group ids, comma-separated) | from Terraform (the sandbox group) | terraform |
| `AWS_REGION` | unset (with `SANDBOX_PROVIDER=ecs`: the cluster's region) | the region, e.g. `us-east-1` | terraform |
| `SANDBOX_ROOT` | `.data/sandboxes` | unused | default |
| `LOCAL_SANDBOX_PAUSE` | `freeze` (`none`: the local provider can't pause, as Fargate; dev and tests only) | unset (`none` is refused in production) | default |
| `DEAD_SANDBOX_AFTER_SECONDS` | `120` | `120` | default |
| `SANDBOX_BOOT_TIMEOUT_SECONDS` | `300` | `300` | default |
| `BOOT_GRACE_SECONDS` | `180` | `180` | default |
| `MAX_RECOVERIES` | `2` | `2` | default |
| `MAX_SANDBOXES` | `0` with `pnpm dev` (no cap; `MAX_SANDBOXES=1 pnpm dev` sets one), else `20` | `20` (`max_sandboxes` in tfvars) | terraform |
| `TRIAL_HOURS` | `10` | `10` | default |
| `SLICE_SANDBOXES_PER_RUN` | `3` (`0`: no cap) | `3` | default |
| `SANDBOX_HOUR_USD` | `0.0987` | `0.0987` | default |
| `SANDBOX_NEW_RUN_HEADROOM` | `2` | `2` (`sandbox_new_run_headroom` in tfvars) | terraform |
| `SLICE_NO_WORKER_GRACE_SECONDS` | `120` | `120` | default |
| `TASK_WARN_AFTER_MINUTES` | `120` | `120` | default |
| `OBJECT_STORE` | `fs` | `s3` | terraform |
| `STORAGE_DIR` | `.data/storage` | unused | default |
| `S3_ENDPOINT` | unset | unset (S3's regional endpoint) | default |
| `S3_REGION` | `auto` | the region, e.g. `us-east-1` | terraform |
| `S3_BUCKET` | unset | from Terraform (the environment's bucket) | terraform |
| `S3_ACCESS_KEY_ID` | unset | unset (the task role's credentials; R2 only) | **secret** |
| `S3_SECRET_ACCESS_KEY` | unset | unset (the task role's credentials; R2 only) | **secret** |
| `EGRESS_PUBLIC_URL` | `http://localhost:8080` | `http://gateway.production.gx.internal:8080` | terraform |
| `EGRESS_PORT` | `8080` | `8080` | terraform |
| `EGRESS_PROXY_PORT` | `8081` | `8081` | terraform |
| `EGRESS_PROXY_PUBLIC_URL` | unset (`http://localhost:8081`) | `http://gateway.production.gx.internal:8081` | terraform |
| `EGRESS_ALLOW_PRIVATE` | `false` (`true` only in tests) | `false` | default |
| `VAPID_PUBLIC_KEY` | generated per start | `vapid_public_key` in tfvars | terraform |
| `VAPID_PRIVATE_KEY` | generated per start | its private half | **secret** |
| `VAPID_SUBJECT` | `mailto:support@gx.localhost` | `vapid_subject` in tfvars, `mailto:support@<domain>` | terraform |
| `ENGINE` | `fake` | `real` | terraform |
| `FAKE_SIGN_IN_DIR` | `.data/fake-sign-in` (set by `pnpm dev`; see TESTING.md) | unused | default |
| `SLACK_ENABLED` | `false` | `false` | default |
| `FEATURE_CODEX` | `false` | `false` | default |

The server refuses to start (`ConfigError`) in production without `JWT_SECRET`, `MASTER_KEYS` and
`OIDC_JWKS`, with `LOCAL_SANDBOX_PAUSE=none`, with `SANDBOX_PROVIDER=docker` and no `DOCKER_HOST`,
and with an unsafe sandbox provider (below). In any environment it refuses `EMAIL_MODE=resend` with
no `RESEND_API_KEY`, `SANDBOX_PROVIDER=ecs` with any of `ECS_CLUSTER`,
`ECS_SANDBOX_TASK_DEFINITION`, `ECS_SANDBOX_SUBNETS`, `ECS_SANDBOX_SECURITY_GROUPS`, `AWS_REGION`
missing, and `OBJECT_STORE=s3` with no `S3_BUCKET`, only one of `S3_ACCESS_KEY_ID` and
`S3_SECRET_ACCESS_KEY`, or no `S3_ENDPOINT` with `S3_REGION=auto`. On AWS, `S3_ENDPOINT` and both
keys stay unset: the server uses S3's regional endpoint in `S3_REGION` and the task role's
credentials (the default AWS credential chain).

Production also refuses `EMAIL_MODE=console`, which sends no email. `ALLOW_CONSOLE_EMAIL=true`
overrides that for a private self-hosted server whose operator reads the links from
`EMAIL_OUTBOX_FILE`: the server starts and logs a warning at every start. AWS leaves it unset.

The migration task loads the same config, so a missing secret fails the deploy before the service
is touched.

#### Sandbox capabilities and `ALLOW_UNSAFE_SANDBOXES`

Every sandbox provider declares what it enforces itself: its `capabilities`
(`SandboxCapabilities` and `SANDBOX_CAPABILITIES` in `apps/server/src/providers/sandbox/types.ts`).
This is the provider contract.

| Field | Meaning | `local` | `docker` | `ecs` |
| --- | --- | --- | --- | --- |
| `isolation` | `vm` (own micro-VM), `container` (shares the host kernel) or `none` (a local process) | `none` | `container` | `vm` (one Fargate task) |
| `enforcesEgress` | the platform blocks traffic to anything but the sandbox's allowed hosts, not only the runner's proxy settings | `false` | `false` | `true` (private subnets, security groups) |
| `enforcesLifetime` | the sandbox ends by itself after its maximum lifetime, even if the server never destroys it | `false` | `true` (the runner runs under `timeout`) | `true` (the runner runs under `timeout`) |
| `pause` | `freeze` keeps memory and processes; `none` can't pause | `freeze` (`none` with `LOCAL_SANDBOX_PAUSE=none`) | `freeze` | `none` |

With `NODE_ENV=production` the server refuses to start (`ConfigError`) unless the provider has
`isolation` `vm`, `enforcesEgress` and `enforcesLifetime` (`missingProductionCapabilities`); the
message names each missing field. So production starts with `ecs` only. `ALLOW_UNSAFE_SANDBOXES=true`
overrides the check: the server starts and logs a warning about unsafe sandboxes, naming the missing
capabilities, at every start. AWS leaves it unset. The legacy Fly setup sets it, because it runs
`docker`.

#### Waiting without pause (cold pause)

Fargate can't pause a task (`pause` `none`). On such a provider the server never calls `pause` or
`resume` (`apps/server/src/modules/sandboxes/pause-jobs.ts`):

- The **main sandbox of every run** (Claude subscription or API key) keeps running while the run
  waits on the user: not paused, not destroyed. Compute doesn't count while the run waits, and the
  answer reaches that same sandbox (a subscription run's login lives there, too). It still holds
  its slot of `MAX_SANDBOXES` and stays within its 48 h lifetime.
- Only **slice and demo sandboxes** are **cold-paused**, while their run's login relay is down: a
  slice sandbox saves a pause checkpoint first, then its row is marked `destroyed`
  (`destroy_reason` `cold_pause`) and the sandbox is destroyed at the provider (outside any
  database lock; if that call fails, the hourly orphan sweep destroys it). Its slot is free
  meanwhile.

Once the relay is back, the next generation of the same slice starts through the queue and restores
that checkpoint (a demo starts over). It doesn't count as a recovery (`MAX_RECOVERIES` and task
attempts are untouched).
`LOCAL_SANDBOX_PAUSE=none` (dev and tests only; refused in production) makes the `local` provider
behave this way, to try the flow without Fargate.

A sandbox that is stopped from outside (lifetime `timeout`, ECS StopTask, `docker stop`) gets
SIGTERM: the runner tries to save a checkpoint before it exits. When the server stopped it (a cold
pause, a replacement, the end of the run) its row is already `lost` or `destroyed`, or its run
ended, so the upload is refused (`410`) and the runner exits at once.

#### Sandbox size and lifetime

Main and demo sandboxes get `SANDBOX_CPU`, `SANDBOX_MEMORY_MB` and `SANDBOX_DISK_GB` (2 vCPU,
4 GB, 20 GB). Slice sandboxes get `SLICE_SANDBOX_CPU` and `SLICE_SANDBOX_MEMORY_MB` (4 vCPU, 16 GB)
and the same disk: a slice runs several agents at once, and at 4 GB three of them kept memory at
85–96% for over an hour and slowed every task (run `run_01a2603c…`, 2026-12-10). On ECS the server sets them as RunTask overrides (disk only above Fargate's
free 20 GiB).

A sandbox lives at most 48 hours, held by two locks:

1. The watchdog's `lifetime` part, every minute: a sandbox of an active run created more than 48 h
   ago is destroyed (`destroy_reason` `lifetime`), through the usual recovery, with one `ops_alert`
   (`lifetime`). The next generation restores the latest checkpoint.
2. Inside the sandbox, the runner runs under `timeout` (`lifetimeCommand` in
   `apps/server/src/providers/sandbox/runner-env.ts`): after the lifetime it gets SIGTERM (it saves
   a checkpoint and exits), and SIGKILL 60 s later. This ends the task even if the server is down.

#### The sandbox cap and the queue

At most `MAX_SANDBOXES` sandboxes (20; rows in `creating`, `running` or `paused`, across all runs)
exist at once. Every sandbox is asked for through the queue (`sandbox_requests`), granted in
priority order, oldest first within a priority:

| Priority | Kind | Examples |
| --- | --- | --- |
| 0 | recovery | a lost or expired sandbox's replacement |
| 1 | started run | slices, demos, relay restarts, resumes, cold-pause restarts |
| 2 | new run | a new run's first main sandbox |

A new run is admitted only while more than `SANDBOX_NEW_RUN_HEADROOM` (2) slots are free, so runs
that already started don't wait behind new ones. A new run that doesn't fit is `queued` ("Waiting
for a free sandbox: N ahead of you"). Time in the queue isn't counted or charged: no step clock runs
and no compute counts. A request waiting more than 15 minutes writes one `sandbox_queue_long`
`ops_alert` per hour; look at the cap, the Fargate quota (2.4) and stuck sandboxes.

#### Server logs

The server logs JSON lines to stdout. On AWS stdout goes to CloudWatch Logs, group
`/gx/<env>/server` (kept 14 days); `LOG_DIR` is empty, so no file is written. Each sandbox's runner
log is in `/gx/<env>/sandbox` (kept 30 days), stream `sandbox/runner/<task id>`, also stored in
`sandboxes.log_ref`. Locally, unless `LOG_DIR` is empty, the server also writes one file a day in
`LOG_DIR` (`server.<yyyy-MM-dd>.<n>.log`), and deletes files older than `LOG_KEEP_DAYS` (14). Tests
(`NODE_ENV=test`) write no file.

Every line about a run carries `runId`, the database uuid (the API id `run_<32 hex>` is the same
uuid without its dashes), and when they apply `sliceSeq`, `taskId`, `sandboxId`, `generation` and
`job`. Each run event is logged too (`run event`, with `eventType` and `data`), and each destroyed
sandbox says why (`sandbox destroyed`, `reason`; also kept in `sandboxes.destroy_reason`). Each
sandbox's hello logs its `runnerVersion`. To read one run's story, search the server log group for
the run uuid (CloudWatch Logs Insights):

```
fields @timestamp, msg, sandboxId, generation
| filter runId = "<run uuid>"
| sort @timestamp asc
```

or `aws logs filter-log-events --log-group-name /gx/production/server --filter-pattern '"<run uuid>"'`.
Locally: `grep <run uuid> "$LOG_DIR"/server.*.log`.

No line holds a secret, a sign-in code, an email or a token (`LOG_REDACT_PATHS` in
`apps/server/src/lib/logger.ts`).

Warnings worth a look: `ops_alert` lines (`sandbox_queue_long`, `lifetime`, `slice_no_worker`, ...),
`task_long_running` (a task in progress for more than `TASK_WARN_AFTER_MINUTES`; nothing is
stopped), `slice lost its sandbox` (the slice is started again from its checkpoint), and
`clean_orphan_sandboxes: destroyed a live sandbox of a live run` (should never happen).

#### Client addresses and rate limits

Signup, login, password reset, OAuth client registration (`/oidc/reg`) and the OAuth token
endpoint (`/oidc/token`) are limited per client address (`apps/server/src/lib/client-ip.ts`).
`TRUST_PROXY` says where that address comes from:

- **`aws-alb`** (production on AWS): the right-most `X-Forwarded-For` entry, the one the load
  balancer appends. The entries left of it are the client's own and are ignored. A request without
  the header falls back to the TCP peer.
- **Unset** (dev and tests): the TCP peer. `X-Forwarded-For` and `Fly-Client-IP` are ignored.
- **`fly`** (legacy Fly apps): the `Fly-Client-IP` header, which Fly's proxy sets on every request
  and which replaces any value the client sent.

Otherwise `X-Forwarded-For` is never used for the address. Clients write its left-most entries, so
trusting them would let a script send a fresh value with every request and never be limited.
Fastify runs with `trustProxy: false`. No route reads `req.protocol` or `req.hostname`: the session
cookie's `Secure` flag comes from `APP_URL`. The `/oidc` mount overwrites `X-Forwarded-Proto`/`-Host`
with `PUBLIC_API_URL`'s scheme and host and `X-Forwarded-For` with the client address before
`oidc-provider` (`proxy = true`) reads them. So its absolute URLs and secure cookies stay correct
behind the ALB's TLS, and nothing a client sends in those headers reaches it.

Set `TRUST_PROXY=aws-alb` only where the server's security group accepts port 3000 from the load
balancer alone (as `deploy/aws` does); a client that reached it directly could pick its own
right-most entry. Likewise `fly` only where every request comes through Fly's proxy.

`RATE_LIMITS=false` turns the per-IP limits off. Only the e2e suite's server sets it; in production
the limits always apply.

With `OBJECT_STORE=s3` the `/storage/*` route doesn't exist (it answers `404`): presigned URLs point
at the bucket directly.

### Dashboard (build time)

Read by `vite build`, baked into the bundle. Not secret.

| Variable | Dev | Production |
| --- | --- | --- |
| `VITE_API_URL` | empty (the Vite dev proxy serves `/api` on `localhost:4200`) | `https://api.<domain>` (the GitHub variable `VITE_API_URL`) |
| `VITE_MCP_URL` | empty (`<origin>/mcp`) | empty (`VITE_API_URL` + `/mcp`) |
| `VITE_SUPPORT_EMAIL` | any address, e.g. `support@example.com` | `support@<domain>` (the Usage page's "Contact us to upgrade" mails it; unset, the link is hidden) |

The session cookie is host-only on `api.<domain>` and `SameSite=Lax`. That works because
`app.<domain>` and `api.<domain>` are the **same site**: keep both under one registrable domain.
The server allows `APP_URL` (and `CORS_ORIGINS`) on `/api/*` with credentials.

## 2. One-time setup, in order

You need Terraform (>= 1.11, or OpenTofu >= 1.11), the `aws` CLI, Docker, `jq`, `wrangler` (in the
client's dev dependencies), and accounts at AWS, Cloudflare, Resend and GitHub. The commands are in
[`deploy/aws/README.md`](../deploy/aws/README.md); this section says what each step is for.

### 2.1 Bootstrap (once per AWS account)

`deploy/aws/bootstrap` creates the Terraform state bucket, GitHub's OIDC provider, and the deploy
and plan roles the workflows assume. It keeps its own state locally: keep that file somewhere safe.
Copy its outputs into the GitHub repository's variables (README, "GitHub setup").

### 2.2 Terraform apply

Fill the placeholders in `deploy/aws/envs/production.tfvars` (`domain`, `email_from`,
`github_client_id`, `vapid_public_key`, `vapid_subject`, and `google_client_id` for Google sign-in; see 2.7 and 2.8 for the GitHub and VAPID
values), init with the state key `gx/production/terraform.tfstate`, then apply. The HTTPS listener
needs an issued certificate, so the first apply goes in two steps: the ACM certificate first
(`-target=module.edge.aws_acm_certificate.api`), its DNS validation (2.5), then the full apply.
The server service starts with `:latest` images that don't exist yet; that is fine until the first
deploy (2.6).

### 2.3 Fill the secrets

Terraform creates eight entries `gx/<env>/<NAME>`: `DATABASE_URL`, `JWT_SECRET`, `MASTER_KEYS`,
`OIDC_JWKS`, `RESEND_API_KEY`, `GITHUB_CLIENT_SECRET`, `GOOGLE_CLIENT_SECRET`, `VAPID_PRIVATE_KEY`.
It writes `DATABASE_URL` itself; put each of the others once with `aws secretsmanager put-secret-value`
(`GOOGLE_CLIENT_SECRET` only to turn Google sign-in on, see "Google sign-in").

- `DATABASE_URL`: Terraform sets a generated RDS master password and writes the URL with it and
  `sslmode=verify-full` (the server image ships the RDS CA). Both are write-only, never in the
  state. No rotation: bump `db_password_version` for a new password, then redeploy the server.
  It is a direct connection: `LISTEN/NOTIFY` and Graphile Worker need long-lived sessions
  (architecture 4.5), so never put a transaction-mode pooler in front.
- The keys and the Resend and GitHub secrets: 2.7 to 2.9.

The server reads its secrets when its task starts: after changing one, deploy the server again
(or force a new deployment of the service).

### 2.4 Fargate vCPU quota

New accounts have a low Fargate limit. In Service Quotas, ask for at least
`MAX_SANDBOXES x 2 + 4` "Fargate On-Demand vCPU resource count" (each sandbox is 2 vCPU, plus the
server and a migration task): 44 for `MAX_SANDBOXES=20`. Without it RunTask fails and sandboxes
can't start.

### 2.5 DNS (Cloudflare)

DNS stays at Cloudflare and isn't managed by Terraform.

1. `terraform output acm_validation_records`: add each as a CNAME, **DNS only** (grey cloud).
2. CNAME `api.<domain>` -> `alb_dns_name`, **DNS only** (grey cloud): TLS ends at the ALB, and
   Cloudflare's proxy would cut long SSE streams.
3. `app.<domain>` -> the Cloudflare Worker: after the first dashboard deploy, Workers & Pages ->
   `gx-cloud-dashboard` -> Settings -> Domains & Routes -> **Add custom domain** `app.<domain>`.

### 2.6 First deploys

1. Runner image: `pnpm deploy:runner production`.
2. Server: `pnpm deploy:server production` (migrations first, then the service). The service is
   healthy when `curl https://api.<domain>/health` answers.
3. Dashboard: `pnpm deploy:dashboard production`, then the custom domain (2.5).

Section 3 says what each does. The same three are GitHub workflows.

### 2.7 GitHub OAuth App

GitHub -> Settings -> Developer settings -> **OAuth Apps** -> New OAuth App:

- Homepage URL: `https://app.<domain>`
- Authorization callback URL: `https://api.<domain>/api/v1/github/callback`
  (`${PUBLIC_API_URL}/api/v1/github/callback`: the `/github/callback` route of
  `apps/server/src/modules/github/routes.ts`, registered under `/api/v1`).
- The server asks for the scopes `repo` and `read:org`.

Put the client id in tfvars (`github_client_id`) and the secret in Secrets Manager:

```bash
aws secretsmanager put-secret-value --secret-id gx/production/GITHUB_CLIENT_SECRET --secret-string '<client secret>'
```

### Google sign-in

Optional. In the Google Cloud console, create an OAuth client of type **Web application**:

- Authorized redirect URI: `<API base>/api/v1/auth/google/callback`
  (`${PUBLIC_API_URL}/api/v1/auth/google/callback`).
- Configure the consent screen with the scopes `openid`, `email` and `profile`.

Put the secret in Secrets Manager first, then the client id in tfvars (`google_client_id`) and
apply: Terraform then sets `GOOGLE_MODE=real` and `GOOGLE_CLIENT_ID` and injects the secret. While
`google_client_id` is `""` it sets `GOOGLE_MODE=off` and leaves the (empty) secret out of the task.

```bash
aws secretsmanager put-secret-value --secret-id gx/production/GOOGLE_CLIENT_SECRET --secret-string '<client secret>'
```

Elsewhere, set `GOOGLE_MODE=real`, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`. The server refuses to
start in `real` mode while either is empty or still the dev default. `GOOGLE_MODE=fake` (the
default) signs in a fixed dev user without calling Google; `off` turns the feature off.

### 2.8 Keys: JWT, master key, OAuth signing key, VAPID

```bash
aws secretsmanager put-secret-value --secret-id gx/production/JWT_SECRET \
  --secret-string "$(openssl rand -base64 48)"
aws secretsmanager put-secret-value --secret-id gx/production/MASTER_KEYS \
  --secret-string "{\"1\":\"$(openssl rand -base64 32)\"}"     # version 1 = master_key_version

# The OAuth server's signing key (MCP connectors such as claude.ai), run from a built checkout:
aws secretsmanager put-secret-value --secret-id gx/production/OIDC_JWKS \
  --secret-string "$(node -e "import('./apps/server/dist/config.js').then(m=>console.log(m.generateOidcJwksJson()))")"

npx web-push generate-vapid-keys      # prints a public and a private key
aws secretsmanager put-secret-value --secret-id gx/production/VAPID_PRIVATE_KEY --secret-string '<private key>'
# and the public key in tfvars: vapid_public_key = "<public key>"
```

Keep a copy of `MASTER_KEYS` in your password manager: without it, stored Anthropic keys, GitHub
tokens and secrets can't be decrypted. Changing the VAPID keys breaks existing push subscriptions.

### 2.9 Resend

Resend -> Domains -> add `<domain>` and add the DNS records it shows (SPF, DKIM). When it's
verified, put the key in `gx/production/RESEND_API_KEY` and set `email_from` in tfvars
(`gx Cloud <noreply@<domain>>`).

## 3. Deploys

Nothing deploys on push. Each deploy is a GitHub workflow started by hand (**Run workflow**) on
`main`, in the `production` environment (a required reviewer approves it), reaching AWS through
OIDC with the bootstrap's roles, never an access key. Each runs the matching `pnpm deploy:*`
command, which you can also run locally (`aws`, `docker`, `jq` and an initialized `deploy/aws`).

| Workflow | Command | Does |
| --- | --- | --- |
| `.github/workflows/deploy-infra.yml` | `terraform plan` / `apply` | Pull requests touching `deploy/aws/**` get a plan as a PR comment (read-only plan role). A manual run plans `main`, shows the plan in the job summary, and after approval applies exactly that saved plan. |
| `.github/workflows/deploy-server.yml` | `pnpm deploy:server production` | Builds the server image tagged with the commit, registers a task definition revision, runs `node dist/migrate.js` as a one-off task with it, and only when the migrations succeed updates the service. Then `:latest` moves to the image. |
| `.github/workflows/deploy-runner.yml` | `pnpm deploy:runner production` | Builds the runner image, registers a sandbox task definition revision, moves `:latest`. Nothing restarts: new sandboxes use the new revision. |
| `.github/workflows/deploy-dashboard.yml` | `pnpm deploy:dashboard production` | Builds the client with `VITE_API_URL` and runs `wrangler deploy` to Cloudflare (no AWS). |

Running sandboxes keep their runner image until they end (up to 48 h after a runner deploy). So a
new server must work with the previous runner: runner<->server protocol changes are additive (a
new field is optional, an old one isn't removed while a runner may still send it). The runner sends
its `runnerVersion` in `hello` (its `package.json` version, which the image build stamps with the
commit: `0.0.1+<sha>`); the server logs it and stores it in `sandboxes.runner_version`, so you can
see which sandboxes still run an old image.

Terraform ignores the service's `task_definition`, so an `apply` doesn't roll the server back. Its
own revisions use `:latest`, the last deployed image.

**CI** (`.github/workflows/ci.yml`, every pull request and push to `main`): `pnpm typecheck`, lint,
`pnpm test`, and `pnpm infra:check` (`deploy/scripts/check-infra.sh`): `terraform fmt -check`, then
`validate` for `deploy/aws` and `deploy/aws/bootstrap`, on Terraform 1.11.4, the oldest supported
version (no AWS access). A second job, `layout`, runs the dashboard's layout specs
(`apps/client/e2e`) in Chromium against the Vite dev server. Run `pnpm infra:check` locally before you push a change to `deploy/aws`; it
needs `terraform` or `tofu` on the PATH and the Terraform registry to download the AWS provider.

## 4. Server restarts

The server is one task. A deploy is stop-first (`minimumHealthyPercent=0`, `maximumPercent=100`):
the old task stops before the new one starts, so the API is down for a minute or two. Two tasks
can't run side by side because the login relay's tunnels live in one process: a slice sandbox's
call must reach the process that holds its main sandbox's tunnel.

On `SIGTERM` the server ends its open SSE streams and runner long polls, then stops its roles one by
one and logs each. ECS waits up to 60 s (`stopTimeout`) before it kills the task.

- **Runs survive.** Their state is in Postgres. Runners retry their hello, events and uploads until
  the server is back, and the watchdog's boot grace (`BOOT_GRACE_SECONDS`, 3 min) doesn't replace a
  sandbox that was quiet only because the server was down.
- **Tunnels reconnect.** The main sandbox reopens its login relay tunnel with backoff.
- **A sign-in code pasted during the outage must be pasted again.** Codes are never stored, so one
  that reached the old process is lost.
- **No one is signed out.** Sessions are JWTs, checked with `JWT_SECRET` from Secrets Manager.

## 5. Adding a staging environment later

Everything is named per environment, so staging is one more copy:

1. `deploy/aws/envs/staging.tfvars`: a copy of `production.tfvars` with `environment = "staging"`
   and its own domain and settings.
2. Its own state key: init with `key=gx/staging/terraform.tfstate` (`-reconfigure`), apply with
   `-var-file=envs/staging.tfvars`.
3. Its own secrets (`gx/staging/<NAME>`), GitHub OAuth App (its callback is on the staging API),
   Resend sender and keys. Nothing is shared with production.
4. A GitHub `staging` environment, allowed in the bootstrap's trust policy, and workflows that
   pass `staging` to the `pnpm deploy:*` commands.
5. Its own Worker name for the dashboard, e.g. `wrangler deploy --name gx-cloud-dashboard-staging`,
   built with the staging `VITE_API_URL`.

## 6. Rotating a master key

1. Add a new version to `MASTER_KEYS`, keeping the old ones:
   `{"1":"<old>","2":"<new base64 32 bytes>"}`.
2. Set `master_key_version = 2` in tfvars and apply (it becomes `MASTER_KEY_VERSION`).
3. Deploy the server, so the new task reads both.

```bash
aws secretsmanager put-secret-value --secret-id gx/production/MASTER_KEYS \
  --secret-string '{"1":"<old>","2":"<new>"}'
```

Put the secret first: a task with `MASTER_KEY_VERSION=2` and no key 2 refuses to start. New values
are encrypted with version 2. Old values name their version and still decrypt with version 1, so
never remove a version that stored values may still use.

## Appendix: Fly.io (legacy)

Before AWS the server ran on Fly.io. Its files (`deploy/fly/fly.toml`, the Fly parts of this page)
stay until the AWS cutover is verified; then they go.

- One Fly app (`gx-cloud`, staging `gx-cloud-staging`), one process group, `ROLE=all`. Deploy with
  `fly deploy -c deploy/fly/fly.toml`; the release command `node dist/migrate.js` migrates first,
  and `kill_timeout` gives the server 30 s to stop.
- Three ports: `https://api.<domain>` (443 -> 3000, the API), `https://<app>.fly.dev:8443`
  (-> 8080, the gateway, `EGRESS_PUBLIC_URL`) and `https://<app>.fly.dev:8444` (TLS -> 8081, the
  `CONNECT` proxy, `EGRESS_PROXY_PUBLIC_URL`).
- `TRUST_PROXY=fly` (in `[env]` of `fly.toml`): the client address comes from `Fly-Client-IP`.
- Secrets and per-app values with `fly secrets set NAME=value -a <app>`.
- Object storage on Cloudflare R2: `S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com`,
  `S3_REGION=auto`, and an R2 token's `S3_ACCESS_KEY_ID` and `S3_SECRET_ACCESS_KEY`.
- Postgres on Neon (scale-to-zero off) or Fly Managed Postgres, direct connection.
- Sandboxes on `docker` through `DOCKER_HOST`, which lacks `isolation` `vm` and `enforcesEgress`,
  so `fly.toml` sets `ALLOW_UNSAFE_SANDBOXES=true` and every start warns. Sandboxes there have no
  outbound-network restriction.
- `LOG_DIR` must point into a mounted volume: Docker deletes a container's stdout logs when a
  deploy recreates it.
- `fly.toml` ends with a commented example of split roles (`[processes]` `api`, `worker`, `egress`).
