# graph-execution Cloud: data model

| | |
| --- | --- |
| Status | Implemented (`packages/db`). Where this page and the schema differ, the schema is right. |
| Date | 2026-11-19 |
| Product spec | [`docs/prd/cloud-product.md`](prd/cloud-product.md) |

This document records the database design and the decisions behind it. The PRD says *what* the product does. This says how its data is stored.

---

## 1. Choices that apply everywhere

| Topic | Decision |
| --- | --- |
| Database | **Postgres**. RDS Postgres on AWS in production (architecture §8); nothing here depends on the host. |
| Schema and migrations | **Drizzle**, in a shared `packages/db` package used by the API and the workers. |
| Primary keys | `uuid`, generated as **UUIDv7** (sorts by creation time). Prefixes such as `run_`, `q_` and `usr_` are added only in the API and URLs, never stored. |
| Fixed lists of values (statuses, kinds) | `text` with a `CHECK` constraint, not Postgres enums, so adding a value is a one-line migration. |
| Times | Always `timestamptz`. |
| Deleting | Real deletes, cascading to everything the row owns. There is no soft delete. |
| Encrypted values | API keys, the GitHub token, test secrets and the Slack webhook are encrypted with AES-256-GCM. The master key lives outside the database (an environment secret at first, KMS later), and each row stores `encryption_key_version` so master keys can be rotated. Only the service that needs a value decrypts it. |
| Large data | Transcripts and the engine's progress snapshots go in **object storage**. Postgres keeps only a reference to them. |
| Derived states | A state that can be computed from other rows is **not stored**, so it can't drift. See section 7. |
| Limits | Plan limits live in code, looked up by `users.plan`. Each run stores a copy of the limits it started with. |

### Not stored in the database at all

- **Login sessions.** A JWT is used instead (section 2).
- **Email verification and password reset tokens.** These are signed tokens (section 2).
- **Short-lived GitHub tokens and subscription sign-ins.** They are never stored (PRD §8.3). A pasted sign-in code is kept encrypted only until the runner acknowledges it (`sign_in_codes`, section 5).
- **Rate limiting** lives in memory or Redis.

---

## 2. Authentication (no tables)

### Dashboard login: JWT in a cookie

- The token is an `httpOnly`, `Secure`, `SameSite=Lax` cookie containing a JWT with `sub` (the user ID) and `iat` (when it was issued).
- It's signed with HS256 using a server secret and lasts 30 days, re-issued while the user is active.
- On each request: verify the signature, load the user, and reject the request if:
  - `iat < users.sessions_valid_after`;
  - the user is suspended;
  - the user no longer exists.
- **Logout** clears the cookie.
- **A password reset, a password change, or "log out everywhere"** sets `sessions_valid_after = now()`, which invalidates every existing token at once.
- Trade-off we accepted: you can't log out one device and stay logged in on the others.

### Email links: signed tokens, nothing stored

| Link | Contents | Rules |
| --- | --- | --- |
| Verify email | `{ sub, purpose: "verify", email, exp: 24h }` | Using it twice is harmless. It stops working if the email changes. |
| Reset password | `{ sub, purpose: "reset", exp: 1h }`, signed with the server secret plus a fingerprint of the current `password_hash` | Single-use without being stored: once the password changes, the link dies. A reset also sets `sessions_valid_after`. |

How often these emails can be sent (for example, 3 per user per hour) is handled by the rate limiter.

---

## 3. Accounts

### `users`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `email` | `citext`, unique | Case-insensitive |
| `password_hash` | `text`, nullable | argon2id. Null for an account that signed up with Google and hasn't set a password; password log-in and "change password" refuse it, and "Set a password" goes through the reset link |
| `email_verified_at` | `timestamptz`, nullable | Empty means unverified; runs are refused (PRD 6.2) |
| `sessions_valid_after` | `timestamptz` | Tokens issued before this time are rejected |
| `default_provider` | `text`: `claude` / `codex`, default `'claude'` | The provider new runs use unless the coding agent asks for another one |
| `claude_strong_model` | `text`, default `'claude-opus-5-5'` | Claude runs' model for our agents: setup, planner, arbiter, demo, joint tester (PRD 7.8) |
| `claude_light_model` | `text`, default `'claude-sonnet-5-5'` | Claude runs' model for the engine's task agents |
| `codex_strong_model` | `text`, default `'gpt-6.2-sol'` | As `claude_strong_model`, for Codex runs |
| `codex_light_model` | `text`, default `'gpt-6-luna'` | As `claude_light_model`, for Codex runs |
| `default_autonomy` | `text`: `ask` / `decide`, default `'ask'` | "Ask me" or "Decide for me" in Settings › Runs. Used when the coding agent doesn't pass one (PRD 7.8) |
| `default_task_approval` | `boolean`, default `false` | Used when the coding agent doesn't pass one |
| `slice_prs` | `boolean`, not null, default `true` | "Split features into stacked PRs" in Settings › Runs. Used when the coding agent doesn't pass `slicePrs` |
| `pr_size` | `text`: `bigger` / `smaller`, not null, default `'bigger'` | "PR size", shown only while `slice_prs` is on. Used when the coding agent doesn't pass `prSize` |
| `plan` | `text`, default `'free'` | Limits are looked up in code |
| `timezone` | `text`, nullable | IANA name taken from the browser, used in emails (for example "resets at 02:00") |
| `balance_since` | `timestamptz`, nullable | When the hour balance started counting (the first grant); null until then. Only hours used from then on count (section 8). |
| `suspended_at` | `timestamptz`, nullable | Abuse controls (PRD §8.8) |
| `created_at`, `updated_at` | `timestamptz` | |

Deleting the account deletes the row, and everything below cascades. Our GitHub grant is revoked first (PRD 7.1).

### `user_identities`

Sign-in identities at outside providers (Google). Found by `(provider, subject)`, **never by email**.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | Primary key |
| `user_id` | `uuid` → `users`, cascade | |
| `provider` | `text`: `google`, check `user_identities_provider_check` | |
| `subject` | `text` | The provider's stable user id (`sub`) |
| `email` | `text` | The provider's email, for display only. Never used to find an account |
| `created_at`, `updated_at` | `timestamptz` | |

Unique `(provider, subject)`: one gx account per Google account. Unique `(user_id, provider)`: one identity per provider per user.

### `api_keys`

These are the keys the coding agent uses.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `name` | `text` | The user's label, e.g. "MacBook – Claude Code" |
| `prefix` | `text` | e.g. `gx_7Kp2`, shown in the list |
| `key_hash` | `bytea`, unique | SHA-256 of the full key. A slow hash isn't needed because the key is long and random. |
| `expires_at` | `timestamptz`, nullable | Empty means it never expires. The user picks Never, 30 days, 90 days or a date. |
| `last_used_at` | `timestamptz`, nullable | Updated at most once a minute |
| `created_at` | `timestamptz` | |

- The key format is `gx_` followed by 32 random bytes in base62. The recognizable prefix lets GitHub's secret scanning detect leaked keys.
- The full key is shown once (PRD 6.1).
- Revoking deletes the row.
- An expired key stays in the list as **Expired** until the user deletes it. Using it returns "This API key expired on …, create a new one in Settings".
- Keys have no scopes: every key can do everything in PRD 7.4.
- At most 10 keys per user, checked in application code.

### `oidc_payloads`

This is the state of the OAuth server that MCP clients such as claude.ai connect through ([`prd/done/mcp-oauth.md`](prd/done/mcp-oauth.md)). The [`oidc-provider`](https://github.com/panva/node-oidc-provider) library stores one key-value collection per model, and they all share this table (adapter: `apps/server/src/modules/oauth/adapter.ts`).

| Field | Type | Notes |
| --- | --- | --- |
| `model` | `text` | The library's model name: `Client`, `Grant`, `AccessToken`, `RefreshToken`, `AuthorizationCode`, `Interaction`, `Session`, … |
| `id` | `text` | The library's id. The primary key is (`model`, `id`). |
| `payload` | `jsonb` | The library's object, stored exactly as given |
| `grant_id` | `text`, nullable | From `payload.grantId`. Lets a grant's tokens be revoked together. |
| `uid` | `text`, nullable | From `payload.uid` (interactions, sessions) |
| `user_code` | `text`, nullable | From `payload.userCode` (unused: no device flow) |
| `user_id` | `uuid` → `users`, cascade, nullable | From `payload.accountId` when it's a user id. Deleting the user deletes their grants and tokens. |
| `expires_at` | `timestamptz`, nullable | Empty means it doesn't expire (registered clients) |
| `consumed_at` | `timestamptz`, nullable | Set when a code or rotated refresh token is used |
| `last_used_at` | `timestamptz`, nullable | `Grant` rows only |
| `created_at` | `timestamptz` | |

- Indexed on (`model`, `grant_id`), (`model`, `uid`), (`model`, `user_code`), (`model`, `user_id`) and `expires_at`.
- A row past `expires_at` counts as gone. The hourly `oidc_payloads_cleanup` job deletes those rows.
- Anyone can register a client (`POST /oidc/reg`), but registering grants nothing: each connection still needs the user to log in and approve it.

### `agent_credentials`

This holds the user's own provider API keys. It's ready for Codex. Subscription sign-ins are **never** stored here or anywhere else.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `provider` | `text`: `anthropic` / `openai` | Unique together with `user_id`. The company that bills the key, not the agent. |
| `kind` | `text`, default `'api_key'` | Leaves room for other credential types, such as AWS Bedrock or Google Vertex |
| `ciphertext` | `bytea` | Encrypts a JSON object such as `{ "api_key": "…" }`, so each kind can have its own shape |
| `encryption_key_version` | `int` | |
| `hint` | `text` | e.g. `sk-ant-…a9F2` |
| `status` | `text`: `valid` / `invalid` | Set to `invalid` when the provider rejects the key during a run |
| `created_at`, `updated_at` | `timestamptz` | |

- The key is checked with one cheap call to the provider when it's saved.
- Replacing the key overwrites the row; deleting it deletes the row. No history is kept.
- Never visible to agents or inside the workspace (PRD §8.2).
- **Default access mode** when the coding agent doesn't pass one: use the user's valid API key for the run's provider if there is one, otherwise sign in with the subscription.

---

## 4. GitHub and repos

### How we connect: a classic OAuth App

We chose a **classic GitHub OAuth App** over a GitHub App installation. The user signs in with GitHub; no app is installed on their account or org. These are the consequences we accepted:

- The `repo` scope gives access to every repo the user can see, and GitHub can't narrow it. Limiting us to the repos the user selected is enforced by our code (PRD 7.2 and §8.4 were updated to say so).
- Orgs that restrict third-party apps still need an owner to approve gx. The `read:org` scope lets the dashboard explain this instead of the org's repos just not appearing.
- There are no webhooks, so revoked access is detected by checking (see below).

### `github_connections`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, unique, cascade | One GitHub connection per gx account |
| `github_user_id` | `bigint`, unique | **One gx account per GitHub account**, which stops users getting around free-plan limits with several gx accounts |
| `github_login` | `text` | Refreshed on every GitHub call |
| `ciphertext` | `bytea` | The OAuth token, encrypted |
| `encryption_key_version` | `int` | |
| `scopes` | `text[]` | What GitHub granted: `{repo, read:org}` |
| `status` | `text`: `active` / `revoked` | |
| `last_checked_at` | `timestamptz` | |
| `created_at`, `updated_at` | `timestamptz` | |

- **The token never enters the workspace.** Our own service clones and pushes for the agents (PRD §8.4).
- Revocation is detected in three places:
  - when a run starts;
  - by a daily check against GitHub's endpoint for checking tokens;
  - by any GitHub call that fails with 401.

  Any of these sets `revoked`, cancels the active run, and notifies the user (PRD 7.2).
- Disconnecting, or deleting the account, calls GitHub to revoke the grant, then deletes the row.

### `repos`

These are the repos the user selected. Each row is one user plus one GitHub repo. Settings are **per user**: two users working on the same repo never share secrets, hosts or setup.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `github_repo_id` | `bigint` | Unique together with `user_id`. Survives renames and transfers. |
| `full_name` | `text` | e.g. `acme/api`, refreshed from GitHub |
| `is_private` | `boolean` | |
| `default_base_branch` | `text`, nullable | Empty means GitHub's default branch (PRD 7.5) |
| `allowed_hosts` | `text[]`, default `{}` | At most 10, enforced by a `CHECK` constraint (PRD 7.5) |
| `status` | `text`: `active` / `no_access` / `not_found` | For display. Updated at run start and by the daily check. |
| `last_checked_at` | `timestamptz` | |
| `created_at`, `updated_at` | `timestamptz` | |

- **Unselecting a repo deletes the row**, together with its secrets and saved setup. The dashboard warns before doing it.
- There's no limit on how many repos a user can select. The limit is **7 repos per run**.
- We don't store a copy of the user's GitHub repo list. The repo picker fetches it live.
- **Write access is checked live at every run start**, using `permissions.push` from GitHub. Without write access the run is refused, because our token must never push something the user couldn't push themselves.
- **`allowed_hosts` rules:**
  - exact lowercase host names only, with an optional `:port` (443 when there's no port);
  - no wildcards, schemes, paths or duplicates;
  - always refused: `localhost`, IP addresses, `*.internal`, `*.local`, cloud metadata addresses and our own domains. The network layer also checks what a name resolves to when the run connects.
  - Editable only in the dashboard, never from a file in the repo.

### `repo_secrets`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `repo_id` | `uuid` → `repos`, cascade | |
| `name` | `text` | Unique together with `repo_id`. Must match `^[A-Z_][A-Z0-9_]*$`. |
| `ciphertext` | `bytea` | |
| `encryption_key_version` | `int` | |
| `created_at`, `updated_at` | `timestamptz` | |

- **Unlike the other credentials, these do enter the workspace**, as environment variables for the tests. So two safeguards apply:
  - Every secret value is hidden as `••••` in transcripts and logs before anything is stored.
  - Before every push, the run's changes are checked for secret values. Any found are removed, and the PR says so (added to PRD 7.10).
- Refused names: `PATH`, `HOME`, `ANTHROPIC_API_KEY`, `GITHUB_TOKEN`, `GH_TOKEN`, and anything starting with `GX_`.
- Values are limited to 64 KB.
- Values are never shown again, not even the last 4 characters. Editing a secret means entering a new value.

### `repo_reviewers`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `repo_id` | `uuid` → `repos`, cascade | |
| `reviewer_id` | `text` | Unique together with `repo_id`. `code`, `tester` or a slug of the name. |
| `name` | `text` | |
| `instructions` | `text` | |
| `enabled` | `boolean`, default true | |
| `block` | `text`: `advice` / `block`, default `advice` | |
| `files` | `text[]`, default `{}` | Globs (`*`, `**`, `?`, `!` prefix) the reviewer looks at |
| `repo_file` | `text` | The repo file whose content adds to the instructions (`REVIEW.md`, `TESTING.md`, `<ID>_REVIEW.md`) |
| `created_at`, `updated_at` | `timestamptz` | |

- No row for a built-in reviewer means its default settings. A repo with no rows at all runs the defaults.

### `repo_setups`

This is the setup the setup agent worked out for a repo. A setup file committed in the repo is never stored here; it's read fresh on every run.

| Field | Type | Notes |
| --- | --- | --- |
| `repo_id` | `uuid` → `repos`, primary key, cascade | One saved setup per repo |
| `spec` | `jsonb` | See below |
| `spec_version` | `int` | The version of the spec's format |
| `created_by_run_id` | `uuid` → `runs`, nullable, set null on delete | |
| `last_succeeded_at` | `timestamptz` | |
| `created_at`, `updated_at` | `timestamptz` | |

```json
{
  "runtime": { "node": "22", "pnpm": "11" },
  "install": ["pnpm install --frozen-lockfile"],
  "build": ["pnpm build"],
  "lint": ["pnpm lint"],
  "test": ["pnpm test"],
  "env": { "CI": "true" },
  "secrets": ["STRIPE_TEST_KEY"]
}
```

- **It uses the same format as the committed setup file, `.gx/setup.json`,** that the PR adds (PRD 7.6). Commands always run install, build, lint, test.
- `secrets` holds names only. The spec is checked for secret values before it's saved.
- When a saved setup stops working, the setup agent runs again and **replaces** the row.
- "Clear" in repo settings deletes the row.
- Why the table exists: without it, every run would repeat the setup agent's work, losing several minutes and part of its compute limit, and possibly getting a slightly different setup each time.

---

## 5. Runs

### `runs`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | `run_…` in the API |
| `user_id` | `uuid` → `users`, cascade | |
| `title` | `text` | Taken from the PRD's first heading |
| `prd_text` | `text` | At most 200 KB. Cleared by the purge. |
| `planned_test_cases` | `jsonb`, nullable | The planner's test cases (`tasks_planned.testCases`). A slice sandbox gets its own and its ancestors' in its config. |
| `prd_path` | `text`, nullable | e.g. `docs/prd/export.md` |
| `provider` | `text`: `claude` / `codex`, default `'claude'` | What the coding agent passed, otherwise `users.default_provider` (Claude while Codex is off) |
| `access_mode` | `text`: `api_key` / `subscription` | |
| `autonomy` | `text`: `ask` / `decide` | What the coding agent passed, otherwise `users.default_autonomy` |
| `task_approval` | `boolean` | What the coding agent passed, otherwise `users.default_task_approval` |
| `slice_prs` | `boolean`, not null, default `true` | The value the run started with: what the coding agent passed, otherwise `users.slice_prs`. Recovery and resume read it. Rows from before the column existed were planned sliced with the earlier rules. |
| `pr_size` | `text`: `bigger` / `smaller`, not null, default `'smaller'` | The value the run started with: what the coding agent passed, otherwise `users.pr_size`. Rows from before the column existed were planned with the earlier (`smaller`) rules. |
| `strong_model` | `text` | The user's strong model for the run's provider when the run was created |
| `light_model` | `text` | The user's light model for the run's provider when the run was created |
| `limits` | `jsonb` | Copied from the plan at the start: compute, tasks, agents at once, answer window |
| `status` | `text` | `queued`, `starting`, `signing_in`, `setting_up`, `planning`, `waiting_for_you`, `running`, `recovering`, `opening_prs`, `waiting_for_github`, `done`, `partial`, `cancelled`, `failed` (the 14 of `RUN_STATUSES`; written only by `moveRun`, moves in `RUN_TRANSITIONS`) |
| `end_reason` | `text`, nullable | `compute_limit`, `user_cancelled`, `sign_in_timeout`, `approval_expired`, `github_revoked`, `setup_failed`, `internal_error`, `account_deleted`, `ai_unavailable`, `repo_access_lost` (`END_REASONS`) |
| `end_detail` | `text`, nullable | The human explanation (PRD §9, Clarity) |
| `end_kind` | `text`, nullable: `ours` / `user` / `work` / `none` (`END_KINDS`) | Who owned the failure that ended the run; `ours` is always refunded. Null while the run is active. |
| `end_cause` | `text`, nullable | Plain-text cause of the end, secrets redacted |
| `cancel_requested_at` | `timestamptz`, nullable | Set when the user cancels; cleared by a resume. A fact, never searched in `run_events` |
| `resume_status` | `text`, nullable | The status a recovery (or a resume) goes on in, or the one a run left for `waiting_for_you` (`planning` or `running`): the answer takes it back there |
| `step_started_at` | `timestamptz`, nullable | When the run's current step started (set by `moveRun`): the clock of the step deadlines |
| `compute_used_ms` | `bigint`, default 0 | Compute already counted |
| `compute_counting_since` | `timestamptz`, nullable | Set while compute counts; empty while paused. Current usage is `used + (now − since)`. |
| `hours_refunded_at` | `timestamptz`, nullable | Set once when the run's working hours were refunded (`usage_days`); makes the refund happen at most once |
| `sign_in_url` | `text`, nullable | The sign-in link the runner reported, returned by the status call. Not a secret. Cleared once sign-in is done. |
| `sign_in_user_code` | `text`, nullable | The device code shown with a Codex sign-in link. Cleared with `sign_in_url`. |
| `sign_in_expires_at` | `timestamptz`, nullable | The 30-minute sign-in deadline. Null on `hello`; set by the first accepted sign-in link. |
| `sign_in_link_due_at` | `timestamptz`, nullable | While `signing_in` without a link (`hello` + 10 min): the sandbox is replaced, then the run ends `failed` / `internal_error`, refunded. Cleared once signed in. |
| `recovery_count` | `int`, default 0 | How many times the main sandbox was recovered (a resume counts as one) |
| `relay_failures` | `smallint`, default 0 | Failed login relay probes in a row (Claude subscription runs). An answer resets it; 2 replace the main sandbox (`relay_down`). |
| `checkpoint_ref` | `text`, nullable | The main sandbox's latest checkpoint in object storage (git bundles plus `state.json`), used to replace a lost sandbox and to resume. Deleted when the run ends, except a cancelled run's (kept 7 days). |
| `checkpoint_merged_task_ids` | `jsonb`, nullable | The engine task ids merged in that checkpoint. After a recovery, a task merged in `tasks` but not in here lost its work and runs again. |
| `checkpoint_phase` | `text`, nullable | The phase the checkpoint at `checkpoint_ref` was saved in |
| `idempotency_key` | `text`, nullable | Unique together with `user_id`. A retried start returns the same run. |
| `test_plan` | `jsonb`, nullable | The live tester's final verdicts on the test plan (`TestPlanResult`), null without one |
| `github_blocked_at` | `timestamptz`, nullable | Set when publishing got a GitHub 401, cleared when publishing starts again (`resumePublishingForRun`). The GitHub reminders count from it. |
| `github_hold_until` | `timestamptz`, nullable | While `waiting_for_github`: when the hold ends (+7 days, `GITHUB_HOLD_MS`). Past it the run ends `partial` / `github_revoked`, refunded. |
| `github_hold_reason` | `text`, nullable, `github_revoked` \| `repo_access_lost` | Why publishing is held: a GitHub 401 (`github_revoked`) or the loss of one repo's access (`repo_access_lost`). |
| `github_hold_repo` | `text`, nullable | With `repo_access_lost`: the repo's full name (`owner/name`). Shown in the hold and in the end detail. |
| `waiting_for_ai_since` | `timestamptz`, nullable | Since when the run waits for the AI provider: the earliest `sandboxes.waiting_for_ai_since` of its live sandboxes. Null when none waits. |
| `ai_resets_at` | `timestamptz`, nullable | When the AI provider said its usage limit resets: read from the reset header (`anthropic-ratelimit-unified-reset`, `retry-after`, `x-ratelimit-reset-requests`) of a 429, 529 or 503 seen by the gateway (API key mode) or the login relay (`ai_limit` event). Never earlier than when it was stored; the latest value wins. Null when none was seen. |
| `created_at`, `updated_at`, `ended_at` | `timestamptz` | |
| `purged_at` | `timestamptz`, nullable | |

- **Active runs per user** are limited by the plan (`activeRuns`), checked in code with the user row locked (`checkStartInTx` in `apps/server/src/modules/runs/service.ts`) when a run starts. There is no unique index for it.
- **`waiting_for_github`** is neither active nor ended (`HOLDING_RUN_STATUSES`): the work is over, the PRs wait for GitHub, and the run has no sandbox, no run slot and no compute counting.
- **A resume** (`resume.ts`) reuses the row: `cancelled → starting`, and `cancel_requested_at`, `ended_at` and the `end_*` columns are cleared. Allowed for 7 days after a user cancel or an `ai_unavailable` stop (`RESUME_WINDOW_MS`), 30 days after an `out_of_hours` stop.
- "Paused", "Needs your input" and "Refunded" aren't stored here. See section 7, and `usage_days` and `runs.hours_refunded_at` for refunds.
- **The 30-day purge** (PRD 7.17) runs as a daily job. It:
  - clears `prd_text` and `checkpoint_ref`;
  - deletes the run's tasks, questions, escalations, decisions, events and transcripts;
  - sets `purged_at`.

  What remains is the status, the dates and the PR links. There's no archive table.
- **Deleting a run** deletes the row and everything that belongs to it. Its `usage_days` rows, and any old `usage_ledger` rows, are kept with `run_id` null, so deleting a run doesn't give back the working hours it used (a refunded run's rows stay refunded).

### `sandboxes`

One row per sandbox a run has had. Each has one job: the run's `main` sandbox, one per slice (`slice`), one per passed slice's demo (`demo`). The first of a job is generation 1, and each replacement adds the next.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `generation` | `smallint` | Unique together with `run_id`, `job` and `slice_id` (nulls not distinct). A demo sandbox's generation is its attempt (1 or 2). |
| `job` | `text`: `main` / `slice` / `demo`, default `'main'` (`SANDBOX_JOBS`) | What the sandbox does |
| `slice_id` | `uuid` → `slices`, nullable, cascade | The slice a `slice` or `demo` sandbox works on; null for `main` |
| `step_deadline_at` | `timestamptz`, nullable | When the sandbox's current step must be over (a demo sandbox: created + 40 min). The watchdog trips it after. |
| `restarts` | `smallint`, default 0 | How many times this job's sandbox was replaced. After `MAX_RECOVERIES` (2) the job fails as ours. |
| `provider` | `text`, default `'docker'` | `local`, `docker` or `ecs` |
| `provider_sandbox_id` | `text`, nullable, unique | The provider's ID (the container's ID for `docker`, the task ARN for `ecs`), saved right after creating it. Empty while creating. |
| `log_ref` | `text`, nullable | Where the sandbox's runner log is kept: a file path (`docker`) or the CloudWatch stream `sandbox/runner/<task id>` (`ecs`) |
| `runner_version` | `text`, nullable | The runner's version from its `hello`. Null when the runner didn't send one. |
| `run_token_hash` | `bytea`, unique | SHA-256 of the runner's run token (`gxr_…`): the runner API, the gateway's git route and the login relay's tunnel |
| `agent_token_hash` | `bytea`, nullable, unique | SHA-256 of the agents' token (`gxa_…`): only the gateway's model routes and `CONNECT` proxy take it. Null for sandboxes created before migration `0047`. |
| `status` | `text`: `creating` / `running` / `paused` / `lost` / `destroyed` | |
| `last_seen_at` | `timestamptz`, nullable | The runner's latest report. The watchdog's silence check uses it. |
| `waiting_for_ai_since` | `timestamptz`, nullable | Since when this sandbox waits for the AI provider (5xx, 429, network), from `ai_waiting`; cleared by `ai_resumed`. |
| `last_event_seq` | `bigint`, default 0 | The runner numbers its event batches. A batch at or below this number was already applied. |
| `created_at`, `updated_at` | `timestamptz` | |
| `destroyed_at` | `timestamptz`, nullable | |
| `destroy_reason` | `text`, nullable (`DESTROY_REASONS`) | Why it was destroyed: `run_ended`, `slice_finished`, `job_finished`, `demo_over`, `replaced`, `relay_restart`, `orphan_sweep`, `run_deleted`, `account_deleted`, `lifetime` (past its 48 h lifetime), `cold_pause` (destroyed after its pause checkpoint on a provider that can't pause; the next generation restores it) |

- **Only the newest generation of a job may work.** The API refuses reports, polls and gateway calls whose run token belongs to an older generation.
- A sandbox's run token and agent token stop working when the sandbox is `lost` or `destroyed`, or when the run ends.
- Creating a sandbox is safe to retry: the worker inserts the row first, then looks the sandbox up on the provider by its labels before creating one.
- A Codex subscription run has only `main` sandboxes.
- Purged after 30 days with the rest of the run.

### `sandbox_requests`

The global sandbox cap's queue (`MAX_SANDBOXES`): every sandbox is asked for here first. Pending requests are granted by `priority`, then `requested_at`. How it works: [`runs.md`](runs.md), "Deadlines and the watchdog".

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `job` | `text`: `main` / `slice` / `demo`, default `'main'` | |
| `slice_id` | `uuid` → `slices`, nullable, cascade | |
| `generation` | `smallint` | The generation the sandbox will have |
| `priority` | `smallint`: 0, 1 or 2 | 0 recovery, 1 started run, 2 new run |
| `payload` | `jsonb` | The `create_sandbox` payload, replayed on grant |
| `job_key` | `text` | The `create_sandbox` job key |
| `requested_at` | `timestamptz` | |
| `granted_at` | `timestamptz`, nullable | Set when the sandbox row is inserted |
| `cancelled_at` | `timestamptz`, nullable | Set when the run ended (or a cancel) before the grant |
| `alerted_at` | `timestamptz`, nullable | When this request's wait wrote the `sandbox_queue_long` alert |

- Index on `(priority, requested_at)` where `granted_at` and `cancelled_at` are null, and on `run_id`.

### `runner_commands`

Commands from the server to a runner. The runner long-polls for the ones it hasn't acknowledged.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | Indexed on `(run_id) where acked_at is null` |
| `type` | `text` | `answers`, `approval`, `hard_stop`, `cancel`, `prepare_pause`, `shutdown`, `build_slice`, `record_demo` (`RUNNER_COMMAND_TYPES`). `build_slice { sliceSeq }` and `record_demo { sliceSeq }` go only to a Codex subscription run's main sandbox. |
| `sandbox_id` | `uuid` → `sandboxes`, nullable, cascade | The one sandbox the command is for (a `shutdown`, a `prepare_pause`, a `cancel` to a slice sandbox); null: any sandbox of the run. A resume, or GitHub coming back after a hold, acknowledges the null ones still open: they were for the old sandboxes. |
| `payload` | `jsonb` | |
| `created_at` | `timestamptz` | |
| `acked_at` | `timestamptz`, nullable | Set when the runner confirms it applied the command. Applying a command twice has no extra effect. |
| `finished_at` | `timestamptz`, nullable | For `build_slice` / `record_demo`: when its `slice_finished` / `demo_finished` came. Only one such step is in progress at a time. |

- **The sign-in code is never a command row.** It is stored in `sign_in_codes` and reaches the runner's waiting poll through `NOTIFY`.
- Purged after 30 days with the rest of the run.

### `sign_in_codes`

A sign-in code the user pasted, encrypted, until the run's runner acknowledges it or 10 minutes pass; then the row is deleted. It survives a server restart.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | The code's delivery id, set by the writer (no default) |
| `run_id` | `uuid` → `runs`, cascade | Indexed. The runner's long poll reads the run's pending rows. |
| `ciphertext` | `bytea` | The code, AES-256-GCM like `agent_credentials`. Never logged. |
| `key_version` | `int` | The master key version that encrypted it |
| `created_at` | `timestamptz` | |
| `expires_at` | `timestamptz` | `created_at` + 10 min, set by the writer. Indexed: a cron job deletes expired rows. |

### `worker_instances`

One row per Graphile worker process: its worker id and a heartbeat every 30 s. When the heartbeat is more than 2 min old, the jobs that worker locked are freed with `forceUnlockWorkers` and its row is deleted.

| Field | Type | Notes |
| --- | --- | --- |
| `worker_id` | `text` | Primary key: the Graphile worker id |
| `started_at` | `timestamptz` | |
| `heartbeat_at` | `timestamptz` | Indexed, for finding stale workers |

### `run_repos`

Each repo in a run (1 to 7). On a one-slice run it also mirrors the slice's PR.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `repo_id` | `uuid` → `repos`, nullable, set null on delete | |
| `github_repo_id` | `bigint` | Unique together with `run_id`. A copy, so history survives the repo being unselected. |
| `full_name` | `text` | A copy |
| `position` | `smallint` | The order the repos were given in, also used for the PR links |
| `base_branch` | `text` | |
| `base_sha` | `text` | The base commit the run started from (required). PRs are built on it; a newer base is never merged. |
| `head_branch` | `text` | `gx/<run-id>` |
| `final_base_sha` | `text`, nullable | The base the work was built on |
| `setup_source` | `text`, nullable: `repo_file` / `saved` / `agent` | |
| `setup_problem` | `text`, nullable | Why the setup couldn't run every test (the runner's `setup_result.problem`) |
| `baseline_failures` | `jsonb`, default `[]` | The tests that already failed on the untouched repo (`BaselineFailure[]`). Only new failures count; the PR lists these. `get_run_status` returns them as `baselineFailures`. |
| `removed_files` | `jsonb`, default `[]` | `[{ path, reason }]` (PRD 7.10) |
| `pr_number` | `int`, nullable | |
| `pr_url` | `text`, nullable | |
| `pr_state` | `text`, nullable: `draft` / `ready` | How we opened or last updated the PR. We don't track merges. |
| `pushed_sha` | `text`, nullable | The commit gx last pushed to `head_branch` |
| `engine_graph` | `jsonb`, nullable | The latest graph of the repo's engine run (`GraphData`: `{ nodes, edges }`), replaced on each `engine_graph` runner event; null before the first one. No history. Returned as `repos[].engineGraph` in the run detail. |
| `reviewers` | `jsonb`, nullable | The reviewers (engine reviewers file `{ reviewers: [...] }`) snapshotted at run creation; null when the repo has no `repo_reviewers` rows. |
| `review_results` | `jsonb`, nullable | `ReviewerResult[]` from the last `review_results` runner event of the repo's engine run |
| `not_done_reason` | `text`, nullable | Why the repo's result isn't done although its tasks are (a failing `must` test case) |

- We don't check PRs after opening them. Classic OAuth Apps get no PR webhooks, and the "merged within 7 days" metric is left out of the first release.

### `slices`

Every run has at least one slice: a small piece of the feature, with its own PR in every repo it touches, stacked on its parent slice's PR. A one-slice run publishes as a plain run (`gx/<run-id>`, no slice wording).

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `seq` | `smallint` | Unique together with `run_id`, from 1 |
| `title` | `text` | |
| `summary` | `text` | One paragraph: what a reviewer sees working |
| `parent_slice_id` | `uuid` → `slices`, nullable, cascade | The slice this one builds on, in the same run. Null for a root slice, so the slices form a forest. |
| `state` | `text`, default `'pending'` | `pending`, `running`, `testing`, `recovering`, `passed`, `failed`, `skipped` (`SLICE_STATES`). `recovering`: its sandbox is being replaced. |
| `prd_excerpt` | `text`, nullable | The part of the PRD that belongs to this slice, sent to its sandbox |
| `demo` | `jsonb`, nullable | The slice's published demo (contracts `DemoView`), or its "No demo" reason. A passed slice's PRs open only once it is set. |
| `demo_gif_token` | `text`, nullable, unique | The random token of the slice demo GIF's public URL, `/media/demo/<token>.gif` |
| `failure_reason` | `text`, nullable | Why the slice failed or was skipped; cleared when a resume sets it back to `pending` |
| `checkpoint_ref` | `text`, nullable | The slice sandbox's latest checkpoint in storage. A replacement or a resume restores it. Kept 7 days after a cancel, like `runs.checkpoint_ref`. |
| `checkpoint_merged_task_ids` | `jsonb`, nullable | The engine task ids merged in that checkpoint |
| `created_at`, `updated_at` | `timestamptz` | |

### `slice_repos`

One row per slice per repo it touches: the slice's branch, its code bundle and its PR in that repo. This is the only publishing state.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `slice_id` | `uuid` → `slices`, cascade | Unique together with `run_repo_id` |
| `run_repo_id` | `uuid` → `run_repos`, cascade | |
| `head_branch` | `text` | The slice's branch: `gx/<run-id>` on a one-slice run, `gx/<run-id>-s<seq>` on a sliced one, or the next free `<branch>-<n>` after someone else pushed to it or its PR was merged or closed |
| `base_ref` | `text` | The parent slice's branch in this repo, or the run repo's base branch for a root slice |
| `pr_number` | `int`, nullable | |
| `pr_url` | `text`, nullable | |
| `pr_state` | `text`, nullable: `draft` / `ready` | |
| `pushed_sha` | `text`, nullable | The commit gx last pushed to `head_branch` |
| `engine_graph` | `jsonb`, nullable | The latest graph of the slice's engine run in this repo |
| `not_done_reason` | `text`, nullable | Why the slice's result in this repo isn't done although its tasks are |
| `bundle_key` | `text`, nullable | The slice's code bundle in this repo (upload kind `slice_bundle`), from `slice_ready`. `publish_slice` reads it; no sandbox is needed to publish. |
| `final_base_sha` | `text`, nullable | The base the slice was built on (a root slice) |
| `setup_file_added` | `boolean`, default false | The runner committed `.gx/setup.json` on the slice branch |
| `test_cases` | `jsonb`, nullable | The verdicts of the slice's own engine run in this repo, for the run's test plan |
| `publish_state` | `text`, nullable: `pending` / `published` / `retrying` / `waiting_for_github` / `failed` (`PUBLISH_STATES`) | Where publishing stands. Null before `slice_ready`, or when the slice changed nothing in this repo. `retrying`: GitHub answered 5xx, 429 or a network error. `waiting_for_github`: a GitHub 401. |
| `publish_error` | `text`, nullable | The last publishing error (redacted) |
| `publish_failing_since` | `timestamptz`, nullable | The first GitHub failure of the current publish; 6 h after it, the publish gives up (`failed`). Cleared when published. |
| `publish_retries` | `smallint`, default 0 | How many transient GitHub failures the current publish had (its waits: 1, 2, 4 … 30 min). Cleared when published. |
| `replaced_branch` | `text`, nullable | The branch `head_branch` replaced because someone else pushed to it (never force-pushed) or its PR was merged or closed |
| `removed_files` | `jsonb`, default `[]` | The files `publish_slice` left out of the slice's commit in this repo (`[{ path, reason }]`) |
| `review_results` | `jsonb`, nullable | `ReviewerResult[]` from the last `review_results` event of the slice's engine run in this repo |
| `published_at` | `timestamptz`, nullable | When `publish_slice` last published the slice in this repo: the run's last PR is the latest one |
| `diff_files` | `jsonb`, nullable | `[{ path, added, deleted }]`: what the slice's branch changed against its stack base in this repo (`FinishedSliceRepo.files`), for the run metrics. Null when the runner didn't send it. |

- `slice_ready` fills the bundle columns and sets `publish_state = 'pending'`. A passed slice's `publish_slice` runs once its demo is in; a failed or unfinished slice with merged tasks gets a draft PR; a skipped slice gets none.

### `tasks`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `seq` | `smallint` | Unique together with `run_id`. The **#3** shown in the UI. |
| `engine_task_id` | `text` | Unique together with `run_id`. Maps engine events to rows. |
| `run_repo_id` | `uuid` → `run_repos`, **required** | Every task works in exactly one repo. Cross-repo work is split into several tasks. |
| `slice_id` | `uuid` → `slices`, nullable, cascade | The slice the task belongs to |
| `title` | `text` | |
| `spec` | `text` | What the task must do |
| `state` | `text` | `not_started`, `running`, `validating`, `merging`, `merged`, `escalated`, `dropped`, `not_done` |
| `provider` | `text` | |
| `attempt` | `smallint`, default 1 | Goes up when the task restarts from scratch inside the run (up to 3, `MAX_TASK_ATTEMPTS`) |
| `activity` | `text`, nullable | The current activity line only |
| `summary` | `text`, nullable | |
| `lines_added`, `lines_deleted` | `int`, default 0 | |
| `diff_files` | `jsonb`, default `[]` | `[{ path, added, deleted }]` |
| `transcript_ref` | `text`, nullable | Object storage |
| `failure_cause` | `text`, nullable | Why the task failed: the engine's `task <id> failed: <cause> (retry: <verdict>)` line, redacted, at most 500 characters (`task_failure`). The latest one counts; a restart gets the earlier reasons. |
| `retry_verdict` | `text`, nullable: `likely_to_work` / `unlikely_to_help` / `unclear` | The engine's own verdict from that line (`RETRY_VERDICTS`). Recorded only: nothing offers the user a retry. |
| `started_at`, `finished_at` | `timestamptz`, nullable | |
| `created_at`, `updated_at` | `timestamptz` | |

- `blocked` is derived, not stored (section 7).
- Feedback on the task list (before any work) **replaces** the list. Changes the arbiter makes mid-run edit or add rows, and each change is recorded in `decisions`.

### `task_deps`

| Field | Type | Notes |
| --- | --- | --- |
| `task_id` | `uuid` → `tasks`, cascade | The task that depends on another |
| `depends_on_id` | `uuid` → `tasks`, cascade | |
| | primary key `(task_id, depends_on_id)` | With a `CHECK` that the two differ |

A table rather than an array, so every edge has a foreign key. Preventing cycles is the engine's job.

---

## 6. Escalations, questions and decisions

### `escalations`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `task_id` | `uuid` → `tasks`, cascade | A task can escalate more than once |
| `category` | `text`: `plan` / `spec` / `code` | What didn't fit |
| `reason` | `text` | The agent's explanation |
| `evidence` | `jsonb` | See below |
| `status` | `text`: `reviewing` / `asked_user` / `resolved` / `dropped` | |
| `created_at`, `resolved_at` | `timestamptz` | |

```json
[
  { "type": "code", "path": "src/export/csv.ts", "lines": "12–31",
    "snippet": [{ "n": 12, "code": "…", "hl": true }] },
  { "type": "spec", "quote": "Exports must include archived projects." }
]
```

- Evidence counts as the user's code: secret values are hidden in it, and it's purged after 30 days.
- How an escalation was resolved is stored in `decisions`.
- The task goes to `escalated` while its escalation is open, and then back to `running`, or to `dropped`.

### `questions`

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | `q_…` in URLs |
| `run_id` | `uuid` → `runs`, cascade | |
| `kind` | `text`: `clarify` / `escalation` / `approval` / `follow_up` (`QUESTION_KINDS`) | |
| `sandbox_id` | `uuid` → `sandboxes`, nullable, set null on delete | The sandbox that asked: its answer goes back to that one (a run has several) |
| `escalation_id` | `uuid` → `escalations`, nullable | Required when `kind = 'escalation'` |
| `parent_question_id` | `uuid` → `questions`, nullable | For a `follow_up`. At most one per question. |
| `reasked_from_id` | `uuid` → `questions`, nullable, set null on delete | The question this one asks again. Nothing sets it any more; the column stays. |
| `prompt` | `text` | |
| `reason` | `text` | Why it's being asked |
| `evidence` | `jsonb`, nullable | Same format as escalations |
| `options` | `jsonb` | `[{ id, label, detail, recommended }]`, with 2 to 4 options and exactly one recommended |
| `recommendation_reason` | `text` | |
| `status` | `text`: `open` / `answered` / `expired` / `withdrawn` | `withdrawn` means the run was cancelled, or a re-plan made the question moot |
| `expires_at` | `timestamptz` | The question's creation time plus the run's answer window |
| `answer_option_id` | `text`, nullable | |
| `answer_text` | `text`, nullable | At least one of option or text is required |
| `answered_via` | `text`, nullable: `web` / `agent` | |
| `answered_at` | `timestamptz`, nullable | |
| `created_at` | `timestamptz` | |

- **Task approval is a question** of kind `approval`, with the options "Approve" and "Send feedback" (the feedback being the free text). It gets notifications, reminders, the answer window and answering from the coding agent. When it expires, the run ends `cancelled` / `approval_expired`, refunded.
- **Any other question that expires** gets its recommended option as the answer, recorded as an arbiter decision; the run goes on.
- Answering a question closes its `input_needed` and `reminder` notifications (Needs you).
- Every question allows a free-text answer, so there's no `allow_free_text` column.
- Only the user answers questions. When the arbiter decides, it creates a `decision` instead.
- Whether reminders were sent is tracked by `notifications` (see the uniqueness rule there).

### `question_blocks`

| Field | Type | Notes |
| --- | --- | --- |
| `question_id` | `uuid` → `questions`, cascade | |
| `task_id` | `uuid` → `tasks`, cascade | |
| | primary key `(question_id, task_id)` | |

These are the tasks a question blocks: for an escalation, the escalated task and the tasks that depend on it (PRD 6.6). When an escalation question expires, these tasks are set to `dropped` (PRD 7.9). Setup and planning questions block no tasks, because none have started.

### `decisions`

These record how each escalation was resolved, and every assumption the arbiter made. The run page and the PR description list them (PRD 6.7, 7.8).

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `run_id` | `uuid` → `runs`, cascade | |
| `escalation_id` | `uuid` → `escalations`, nullable, cascade | Set when the decision resolves an escalation |
| `question_id` | `uuid` → `questions`, nullable, cascade | Set when the decision came from the user's answer, or when the arbiter answered a planning or setup question under autonomy "Decide for me" |
| `decided_by` | `text`: `arbiter` / `user` | |
| `action` | `text` | `continue_as_planned`, `adjust_plan`, `drop_tasks`, `waive_cases`, `assumption`, `other` |
| `summary` | `text` | The outcome as shown on the run page and in the PR |
| `reasoning` | `text` | Why it was decided this way |
| `guidance` | `text`, nullable | What the agent was told when continuing as planned |
| `plan_changes` | `jsonb`, default `[]` | `[{ op: "add"|"edit"|"remove", task_seq, … }]` |
| `created_at` | `timestamptz` | |

- "Assumptions the arbiter made" in the PR are the rows with `action = 'assumption'`.
- An expired question (3 h) applies its recommended option and is recorded as a decision by the arbiter ("No answer in 3 hours."), so the PR's Decisions lists it. Nothing is dropped by it.

### `run_events`

The run's append-only activity log. It drives the live view (task changes visible within 3 seconds, PRD §9) and the run's history.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `bigint`, generated identity | Ordered. The live view asks for "events after ID N". |
| `run_id` | `uuid` → `runs`, cascade | |
| `task_id` | `uuid` → `tasks`, nullable, cascade | |
| `type` | `text` | e.g. `run.status`, `task.state`, `question.opened`, `question.answered`, `decision.made`, `compute.paused`, `compute.resumed`, `compute.warning`, `pr.opened` |
| `data` | `jsonb` | |
| `created_at` | `timestamptz` | |

- State changes only. Each agent's step-by-step output goes to its transcript, and the latest activity line to `tasks.activity`.
- After inserting events, we send a Postgres `NOTIFY` so the API can push them to open run pages.
- Recovery doesn't replay these events. It uses the engine's snapshot (`runs.checkpoint_ref`).
- Purged after 30 days with the rest of the run.

---

### Run metrics: `agent_calls`, `run_merges`, `task_attempts`

For the evaluation harness (spec [`prd/eval-metrics.md`](prd/eval-metrics.md) §3). Each cascades with its run and is deleted by the 30-day purge.

- **`agent_calls`**: one row per agent CLI call (ours or the engine's), unique on `(run_id, call_key)`: `role` (`AGENT_ROLES`), `source` (`runner` / `engine`), `provider`, `model`, `input_tokens` (uncached), `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `cost_usd` (Claude's estimate, null for Codex), `duration_ms`, `turns`, `ok`, links to the task, slice, repo and sandbox (null when unknown).
- **`run_merges`**: one row per merge, unique on `(run_id, merge_key)` (the same key again replaces it): `kind` (`task_into_integration`, `parent_into_slice`), `conflicted`, `conflicted_files`, `outcome` (`clean`, `resolved`, `unresolved`, `failed`), `resolver_attempts`, `detail` (redacted), `started_at`, `finished_at`.
- **`task_attempts`**: one row per task attempt, unique on `(task_id, attempt)`: `started_at`, `finished_at`, `outcome`, and that attempt's `failure_cause` and `retry_verdict` (`tasks` keeps only the latest).

---

## 7. Derived states (computed, not stored)

| Shown as | Computed from |
| --- | --- |
| **Needs your input** (run) | The run is active and has a question with `status = 'open'` |
| **Paused, waiting for you** (run) | The run is active and `compute_counting_since` is empty, because nothing can continue without the user |
| **Blocked** (task) | Listed in `question_blocks` for an open question, or one of its dependencies is `escalated` |
| **Refunded** (run) | `runs.hours_refunded_at` is set |
| **Hours left** | The sum of the user's `hour_grants.ms` minus their non-refunded `usage_days.ms` since `users.balance_since`, plus the live stretch of each counting run (`balanceOf`, `apps/server/src/modules/usage/balance.ts`) |

---

## 8. Usage and notifications

### `usage_days`

How long each run worked on each UTC day: the hours a run uses from its user's balance (PRD 7.16). A run counts only while it is `running` and a slice builds (`runs.compute_counting_since`); every closed stretch is added here (`recordStretch`, `apps/server/src/modules/usage/hours.ts`).

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `run_id` | `uuid` → `runs`, nullable, set null | Unique together with `day`. Null once the run is deleted; the row still counts against the balance |
| `day` | `date` | The UTC day |
| `ms` | `integer`, default 0, `>= 0` | Working time that day |
| `refund_reason` | `text`, nullable | The run's end reason or `ours` when its hours were given back |
| `refunded_at` | `timestamptz`, nullable | Set when refunded; a refunded row doesn't count against the balance |
| `created_at`, `updated_at` | `timestamptz` | |

- Refunds follow one rule, `isRefunded` in `modules/usage/service.ts`: end kind `ours`, `failed`, `cancelled` or `partial` with no merged task, `sign_in_timeout`, `approval_expired`, `github_revoked`, `repo_access_lost`, or a cancel while `waiting_for_github`. A run that ran out of hours (`out_of_hours`) is never refunded. `refundHours` marks every row of the run and sets `runs.hours_refunded_at`, so stretches recorded later are refunded too.
- A recovery and a resume add no charge of their own.

### `hour_grants`

Working hours given to a user. The balance is their sum minus the hours used (section 7).

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `kind` | `text`: `trial` / `admin` | `trial`: the free trial (`TRIAL_HOURS`, 10), granted once per GitHub account. `admin`: added (or, negative, taken back) by an operator with `apps/server/scripts/grant-hours.ts` |
| `ms` | `bigint` | Negative to take hours back |
| `reason` | `text`, nullable | |
| `created_at` | `timestamptz` | |

### `trial_claims`

One free trial per GitHub account, kept after the claiming user is deleted.

| Field | Type | Notes |
| --- | --- | --- |
| `github_user_id` | `bigint`, primary key | |
| `user_id` | `uuid` → `users`, nullable, set null on delete | |
| `claimed_at` | `timestamptz` | |

### `usage_ledger` (no longer written)

The old daily run limit: one `charge` (`+1`) and at most one `refund` (`-1`) per run, by UTC day. Migration `0034_hours_cutover.sql` moved to working hours and copied its refunds to `runs.hours_refunded_at`. The table is still in the schema, but nothing writes or reads it.

### `notifications`

One row per thing we notified the user about. This is also what the Notifications page and the bell show.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `run_id` | `uuid` → `runs`, nullable, cascade | |
| `question_id` | `uuid` → `questions`, nullable, cascade | |
| `kind` | `text` | `input_needed`, `reminder`, `sign_in_needed`, `compute_80`, `pr_ready`, `demo_skipped`, `run_partial`, `run_failed`, `github_needed`, `daily_limit`, `low_balance`, `no_balance`, `hours_added` (the 13 of `NOTIFICATION_KINDS`). `compute_80` and `daily_limit` belong to the old daily limit and are no longer sent |
| `dedupe_key` | `text` | Unique together with `user_id`, e.g. `reminder:<question_id>:1` or `low_balance:<user_id>:<grant_id>`. Makes sending the same event twice impossible. |
| `text` | `text` | |
| `href` | `text` | The link: every notification links somewhere (PRD 6.6) |
| `in_dashboard` | `boolean` | Whether the dashboard channel was on for this event. When off, the notification still appears on the Notifications page but doesn't light up the bell. |
| `read_at` | `timestamptz`, nullable | Set when read, or when the item's action is done (answered, signed in, GitHub reconnected) |
| `created_at` | `timestamptz` | |

- **Needs you** and the bell's badge show only open items: unread rows of the needs-you kinds `input_needed`, `reminder`, `github_needed` and `sign_in_needed` (`NEEDS_YOU_KINDS`).

Notifications that belong to a run are deleted with it, and all notifications are deleted after 30 days.

### `notification_deliveries`

One row per notification per outside channel. The dashboard isn't a delivery.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `notification_id` | `uuid` → `notifications`, cascade | |
| `channel` | `text`: `email` / `push` / `slack` | Unique together with `notification_id`, so each notification is sent once per channel (PRD 7.15) |
| `status` | `text`: `pending` / `sent` / `failed` | |
| `attempts` | `smallint`, default 0 | |
| `last_error` | `text`, nullable | |
| `sent_at` | `timestamptz`, nullable | |

### `notification_prefs`

Only the user's **changes from the defaults** are stored. The defaults live in code (`DEFAULT_CHANNELS`): email and dashboard for everything, and push for `input_needed`, `reminder`, `pr_ready` and `github_needed`. Slack is off until it's set up.

| Field | Type | Notes |
| --- | --- | --- |
| `user_id` | `uuid` → `users`, cascade | |
| `kind` | `text` | The event |
| `channel` | `text`: `email` / `dashboard` / `push` / `slack` | |
| `enabled` | `boolean` | |
| | primary key `(user_id, kind, channel)` | |

### `push_subscriptions`

Browser and phone push. A user can have several devices.

| Field | Type | Notes |
| --- | --- | --- |
| `id` | `uuid` | |
| `user_id` | `uuid` → `users`, cascade | |
| `endpoint` | `text`, unique | |
| `p256dh`, `auth` | `text` | The Web Push keys |
| `label` | `text`, nullable | e.g. "iPhone Safari" |
| `created_at`, `last_used_at` | `timestamptz` | |

The row is deleted when the push service reports that the subscription is gone (HTTP 404 or 410).

### `slack_connections`

| Field | Type | Notes |
| --- | --- | --- |
| `user_id` | `uuid` → `users`, primary key, cascade | One Slack destination per user |
| `ciphertext` | `bytea` | The incoming webhook URL, which is a secret |
| `encryption_key_version` | `int` | |
| `channel_name` | `text`, nullable | For display |
| `created_at`, `updated_at` | `timestamptz` | |

Slack messages contain a link only, no buttons (PRD 7.15).

---

## 9. Relationships

The full ERD, with every field, is in [`erd.md`](erd.md). There are 28 tables in total.

---

## 10. Follow-ups

### Changes needed in the client (`apps/client/src/data/types.ts`)

- The autonomy levels are **`ask` / `decide`** ("Ask me" / "Decide for me").
- Remove `paused` from `RunStatus` and `blocked` from `TaskState`. Compute them instead (section 7).
- Rename `queued` / `provisioning` to a single `starting` status. (`queued` came back later, for runs waiting for a free sandbox.)
- Remove `Question.allowFreeText`, since every question has free text.
- Add `approval` to the question kinds.

### PRD changes already made because of these decisions

- **6.1:** sign in with GitHub and pick repos; API keys get an optional expiry.
- **6.2:** a run is refused when the user doesn't have write access or GitHub access was revoked.
- **7.1:** deleting the account revokes our GitHub access.
- **7.2:** rewritten for OAuth: one GitHub account per gx account, the selected repos, the write-access check, orgs that restrict third-party apps, and revocation.
- **7.7 and 7.9:** task approval follows the planning question rules, including expiry.
- **7.10:** test secret values never reach a PR.
- **§8.4:** we use only the selected repos, and the GitHub token is never visible to agents.
- **Repos per run raised from 3 to 7** (PRD, design brief, Usage page).
- **6.2, 7.4, 7.8 and 7.14:** autonomy and task approval are user settings, and the coding agent can override them per run.

### Still open

- Nothing. The Postgres host is decided: RDS on AWS (see [`architecture.md`](architecture.md), section 8).

### Run redesign additions

Migrations `0019_run_redesign.sql` to `0028_*.sql` (`packages/db/migrations/`). How runs use these columns is in [`runs.md`](runs.md).

- **Added:**
  - `runs`: `end_kind`, `end_cause`, `cancel_requested_at`, `resume_status`, `step_started_at`, `checkpoint_phase` (0019), `planned_test_cases` (0022), `relay_failures` (0026).
  - `sandboxes`: `job` (`main` / `slice` / `demo`), `slice_id` (nullable → `slices`), `step_deadline_at`, `restarts` (0019). `generation` is unique per (run, job, slice).
  - `runner_commands`: `sandbox_id` (0022), `finished_at` (0028); types `build_slice` and `record_demo { sliceSeq }` (0028).
  - `run_repos`: `setup_problem` (0020), `baseline_failures` (0021).
  - `slices`: `prd_excerpt` (0019), `checkpoint_ref`, `checkpoint_merged_task_ids`, state `recovering` (0023).
  - `slice_repos`: `test_cases` (0022), `removed_files`, `published_at` (0025), `publish_failing_since`, `publish_retries`, `replaced_branch` (0027).
  - `questions`: `sandbox_id` (0022).
- **Enums:** run statuses are the 14 of `RUN_STATUSES` (`queued` was added with the sandbox cap) (`packages/contracts/src/runs.ts`); `PUBLISH_STATES` `pending`, `published`, `retrying`, `waiting_for_github`, `failed`; `SANDBOX_JOBS` `main`, `slice`, `demo`; `END_KINDS` `ours`, `user`, `work`, `none`; `NOTIFICATION_KINDS` the 10 of that time (section 8 has today's); `QUESTION_KINDS` `clarify`, `escalation`, `approval`, `follow_up` (no `setup`, no `retry`); autonomy `ask`, `decide`.
- **Removed:**
  - the table `run_attempts`;
  - from `runs`: `attempt`, the compute bonus of a retry, the link to a continued run, `rejection`, `prd_warnings` and `prd_check` (0019); the stacked-PRs switch and the stored `finished` payload (0024); the run-level demo, its GIF token, its deadline and the old publish payload (0025). Demos now live on `slices`, publishing state on `slice_repos`;
  - from `users`: `prd_check`, `tour_seen_at` (0019) and the stacked-PRs switch (0024);
  - `slices.attempts` (0019);
  - `run_repos.checks` (0021), `run_repos.demo_file_changed`, `run_repos.demo_file_key` (0025);
  - `slice_repos.base_conflict_unresolved`, `slice_repos.restacked_onto`, `slice_repos.merge_order_conflicts` (0021);
  - the `usage_ledger.reason` check (0021).
