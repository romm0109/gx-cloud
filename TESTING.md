# Running gx Cloud locally

## Start everything

```bash
pnpm install
pnpm dev
```

`pnpm dev` runs the server (`apps/server`, `src/dev.ts`) and the dashboard (`apps/client`, Vite) side by side. Nothing else is needed: no Docker, no real GitHub, no Anthropic account.

| What | Where |
| --- | --- |
| Dashboard | http://localhost:4200 (proxies `/api`, `/mcp` and `/storage` to the API) |
| API, role `all` (API + worker + gateway) | http://localhost:3000 (`curl localhost:3000/health`) |
| Egress gateway, HTTP side | http://localhost:8080 (`/anthropic/*`, `/openai/*`, git clones, the login relay `/relay/v1/tunnel`, `/health`) |
| Egress gateway, HTTPS proxy | port 8081 |
| Postgres (embedded) | `postgres://postgres:postgres@localhost:5433/gx` |
| Fake GitHub (OAuth, REST under `/api`, git over HTTP) | http://127.0.0.1:4100 |
| Fake Anthropic API | http://127.0.0.1:4101 |
| Fake OpenAI API | http://127.0.0.1:4102 (`OPENAI_API_URL=http://127.0.0.1:4102/v1`) |

The server runs the database migrations at every start. `pnpm dev` always runs in development mode, even if your shell exports `NODE_ENV=production`.

### Sandbox providers

`SANDBOX_PROVIDER` picks where sandboxes run:

- `local` (the default): the runner as a plain process on your machine. Enough for the fake engine.
- `docker`: a container per sandbox from the runner image, for real runs (below). The e2e suite uses it too.
- `openshift`: one pod per sandbox. Only inside an OpenShift cluster ([`deploy/openshift/README.md`](deploy/openshift/README.md)).

### The sandbox cap and the queue

`pnpm dev` runs with `MAX_SANDBOXES=0`: no cap, every run starts at once. To try the queue, allow one sandbox and no headroom:

```bash
MAX_SANDBOXES=1 SANDBOX_NEW_RUN_HEADROOM=0 pnpm dev
```

Start a run, then a second one while the first still has its sandbox. The second shows **Queued**, "Waiting for a free sandbox: 0 ahead of you"; no step clock runs and nothing is counted. It moves to Starting once the first run has ended: the first run's own slice and demo sandboxes go before it, since started runs come first. Cancelling a queued run ends it Cancelled at once.

### Emails

In dev, emails aren't sent. Each one is appended as one JSON line to `.data/outbox.jsonl` (`{ to, subject, text, html, sentAt }`). To follow a verification or password reset link, open the last line:

```bash
tail -n 1 .data/outbox.jsonl
```

### Sign up

1. Open http://localhost:4200/signup, enter an email and a password of at least 12 characters, and select **Create account**. The dashboard moves to **Check your email**.
2. Take the verification link from the `text` field of the last line of `.data/outbox.jsonl`:

   ```bash
   tail -n 1 .data/outbox.jsonl | node -e 'process.stdin.on("data", d => console.log(JSON.parse(d).text.match(/http\S+?(?=\.?\s|\.?$)/)[0]))'
   ```

   The text puts a full stop right after the link; it isn't part of the link (the `/verify` page ignores it anyway).
3. Open the link. The dashboard shows **Email verified**, with a button to Log in.

The link works for 24 hours, and using it twice is harmless. **Resend email** on the Check your email screen sends a fresh link (at most 3 times an hour per address).

Password reset links also appear in `.data/outbox.jsonl`. On the Log in screen, select **Forgot password?**, enter the email and select **Send reset link**, then take the `/reset/new?token=…` link from the last line with the same command as above. The link works once and expires in 1 hour; saving the new password signs out every device.

### GitHub

Unless `GITHUB_MODE=real`, the server talks to the fake GitHub on port 4100. It's seeded with:

- user **`octo-dev`** (id 1001, token `gho_dev_token`);
- org `acme`, with repos **`acme/api`** and **`acme/web`**, both with push access for `octo-dev`. Each is a small Node project whose `build`, `lint` and `test` scripts just `echo ok`.

Connecting GitHub in the dashboard signs in as `octo-dev` at once (the fake's authorize page redirects straight back). You can clone the fake repos yourself:

```bash
git clone http://x-access-token:gho_dev_token@127.0.0.1:4100/acme/api.git
```

The fake's data lives in memory and is re-seeded at every start.

The fake has three dev-only routes that cause GitHub trouble: `/_gx/revoke-tokens`, `/_gx/fail-pushes` and `/_gx/push-commit`. How to use them, and what you should see, is in [Trying how runs behave](#trying-how-runs-behave-fake-engine) below. What gx does about each is in [`docs/runs.md`](docs/runs.md) › Publishing.

The OAuth App's callback URL is `${PUBLIC_API_URL}/api/v1/github/callback`. In dev that's the dashboard's `/api`, which Vite proxies to the server. With `GITHUB_MODE=real`, register exactly that URL as the OAuth App's **Authorization callback URL** on GitHub. You must be logged in to gx Cloud when GitHub redirects back; a failed connection comes back as `?github_error=denied|already_linked|expired|github_unavailable` on Settings › GitHub.

### The free trial and working hours

Every account starts with no hours. Connecting GitHub grants a one-time trial of `TRIAL_HOURS` (default 10), once per GitHub account id.

1. Sign up. With `SIGNUP_APPROVAL_EMAIL` set, the account waits for approval first (the approval link is in `.data/outbox.jsonl`); without it, go straight to the next step.
2. Connect GitHub (fake, signs in as `octo-dev`). The dashboard comes back with `?github_trial=granted` and shows "You have 10 free working hours." once; the URL is cleaned.
3. Disconnect GitHub in Settings, sign up a second account and connect GitHub again. It is the same GitHub id (1001), so the trial is not granted again: you see "This GitHub account already used its free trial. Need more hours? Email graphexecution@gmail.com." (`?github_trial=already_claimed`). Another gx account can't hold the same GitHub connection at once, so disconnect it on the first account before step 3, or the connection fails with `already_linked`.

The balance is in `GET /api/v1/usage/balance` (`grantedMs`, `usedMs`, `leftMs`), which the Usage page and `whoami` show. To add or remove hours by hand: `pnpm --filter @graph-execution-cloud/server grant-hours -- --email <email> --hours 5 --reason "..."` (a negative number removes hours).

**Out of hours.** Start the server with a small trial, for example `TRIAL_HOURS=0.01 pnpm dev` (36 seconds), and start a run that takes longer (`<!-- gx-fake: {"tasks": 3, "slowTask": {"seq": 2, "ms": 300000}} -->`; move the clock with `/_gx/clock/advance`, see [The clock](#the-clock)).

- You should see: the run ends Cancelled with "You ran out of working hours, so the run saved its work and stopped…", a `no_balance` notification, and a `low_balance` one before it. Its work is kept.
- It can't be resumed while the balance is 0 (**Resume run** answers that you are out of hours). Once the account has hours again, **Resume run** works for 30 days after the stop. Move the clock 30 days and 1 minute and the run is no longer resumable.

### Anthropic keys

The fake Anthropic API accepts any key that starts with **`sk-ant-valid`**, for example `sk-ant-valid-dev-0000000000000000` (Settings checks the format first: `sk-ant-` and at least 16 more characters, so `sk-ant-valid-dev` alone is refused). Every other key is rejected as invalid.

### OpenAI keys

`pnpm dev` starts a fake OpenAI API on http://127.0.0.1:4102 and sets `OPENAI_API_URL=http://127.0.0.1:4102/v1` and `FEATURE_CODEX=true`, unless you already set them. `GET /v1/models` answers 200 for any `Bearer` key that starts with **`sk-valid`**, for example `sk-valid-dev-0000000000000000`, and 401 for every other key. Save that key in Settings › AI access › Codex.

```bash
curl -H 'Authorization: Bearer sk-valid-dev-0000000000000000' http://127.0.0.1:4102/v1/models   # 200
curl -H 'Authorization: Bearer sk-proj-other' http://127.0.0.1:4102/v1/models                  # 401
```

### Codex sign-in (fake)

A Codex run without an OpenAI key uses a ChatGPT subscription and signs in with Codex's device code. With `ENGINE=fake` the runner doesn't run the Codex CLI: the run page and `get_run_status` show the link `https://auth.openai.com/codex/device?fake=1&run=<runId>` and the code **`ABCD-1234`**, and there's nothing to send back (`submit_sign_in_code` answers `400 no_code_needed`). The fake sign-in finishes once a file for the run exists in `FAKE_SIGN_IN_DIR`, which `pnpm dev` sets to `<repo>/.data/fake-sign-in` (and creates). From the repository root:

```bash
mkdir -p .data/fake-sign-in && touch .data/fake-sign-in/<runId>.done
```

`<runId>` is the run's id, `run_…`, from `start_run`'s answer or the end of the run's `runUrl`. The runner checks about every 500 ms; the run then shows **Signed in to Codex** in its Activity and goes on. Like any sign-in, it must be done within 30 minutes or the run is cancelled and refunded.

### Trying a task restart (fake engine)

The fake engine reads a scenario from an HTML comment in the PRD (`<!-- gx-fake: {…} -->`, fields in `apps/runner/src/agents/scenario.ts`). `failTask` fails a task by its number; **`failTaskAttempts`**: with `failTask`, only the first N attempts fail, so a restart inside the run passes. The fake engine counts the failed attempts in its own state (`.gx-fake-engine/state.json` in the work folder), which the checkpoint carries, so the count also holds across a resume. **`fixRound`**: every task's first check fails and goes through one fix round, so its transcript shows the sources `Coder`, `Checks round 1`, `Fix round 1`, `Checks round 2` (use it for the labeled-transcript test, P2).

A normal run whose task 2 fails once:

```html
<!-- gx-fake: {"tasks": 3, "failTask": 2, "failTaskAttempts": 1} -->
```

A run with two slices whose slice 2 fails once:

```html
<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1}], "failTask": 2, "failTaskAttempts": 1} -->
```

The task restarts from scratch inside the run and passes; the run ends Done.

Without `failTaskAttempts`, every attempt fails (3 at most, `MAX_TASK_ATTEMPTS`). The task shows *"Fake failure"*, its slice fails, and the run ends Partly done with the finished slices published. There is no Retry.

### Real runs in Docker

The default local sandbox runs the runner as a plain process on your machine, which is enough for the fake engine (`ENGINE=fake`). For real runs (`ENGINE=real`: the real `graph-execution` engine and Claude Code), use `SANDBOX_PROVIDER=docker`. Each sandbox is then a Linux container built from the runner image (`apps/runner/docker/runner.Dockerfile`), the same one production uses, so it behaves like production. For example, Claude Code keeps its sign-in in a file, where on macOS it would look for a Keychain the sandbox doesn't have.

You need Docker running (Docker Desktop on macOS). Build the image once, and again whenever the runner changes:

```bash
pnpm sandbox:image             # builds gx-runner:dev (the server's DOCKER_IMAGE default)
```

Then start the server with it, here with real GitHub and Anthropic:

```bash
SANDBOX_PROVIDER=docker ENGINE=real GITHUB_MODE=real GITHUB_CLIENT_ID=… GITHUB_CLIENT_SECRET=… \
PUBLIC_API_URL=http://localhost:4200 pnpm dev
```

- Containers are named `gx-<run uuid>-g<generation>`; follow one with `docker logs -f <name>`. When a sandbox is destroyed, its log is kept as `.data/sandboxes/<name>.log`.
- `localhost` URLs in the sandbox's environment are rewritten to `host.docker.internal` (`DOCKER_HOST_ALIAS`), which Docker Desktop forwards to the host's `127.0.0.1`. That's why Vite listens on `127.0.0.1` and allows that host name.
- The runner runs under `timeout`, so a docker sandbox ends by itself after the 48-hour lifetime. Like the local sandbox, it doesn't enforce the egress allowlist: only `openshift` does (network policies).
- With the Claude subscription, open the sign-in link on the run page, then paste the code Claude shows into the **Sign-in code** box under it. With a Codex (ChatGPT) subscription, open the link, sign in and enter the code the run page shows there: the run continues by itself.

**Sign in once (local development).** Instead of signing in for every run, run `claude setup-token` once on your machine and put the token in `<repo>/.env` as `CLAUDE_CODE_OAUTH_TOKEN=…`. Every Claude subscription run then skips the sign-in: the server gives the token to the run's main sandbox (`GX_CLAUDE_OAUTH_TOKEN`), which writes it where Claude Code keeps its login, and the slice and demo sandboxes reach Claude through the login relay as usual. The server refuses to start in production with it set.

**Any repo, no selecting (local development).** With `NODE_ENV=development` (the default for `pnpm dev`), `start_run` takes any repo your GitHub account can push to: a repo you haven't selected in the settings is selected for you when the run starts. Production and tests still answer `repo_not_connected`.

**Models per run.** `start_run` takes an optional `models: { strong?, light? }` (model ids from the provider's list in Settings); left out, the user's settings apply. gx-evals uses it to compare models.

To keep these settings, put them in `<repo>/.env` (git-ignored, `KEY=value` lines). `pnpm dev` reads it at start; a variable set in your shell wins over the file.

### Secrets

On first start, `pnpm dev` generates `JWT_SECRET`, `MASTER_KEYS` and VAPID keys into `.data/dev-secrets.json`, so sessions and encrypted values survive restarts. Variables set in your environment take precedence.

### Fast shutdown

Open a run page (it holds an SSE stream open), then send `SIGTERM` to the server process (the one listening on port 3000):

```bash
kill -TERM "$(lsof -ti tcp:3000 -sTCP:LISTEN)"
```

- You should see: the process exits within a few seconds, not after a timeout, and the log shows the roles stopping one by one. `pnpm dev` runs the server under `tsx watch`, which doesn't restart it on its own: save a server file or restart `pnpm dev` to bring it back, and the run page then reconnects.

### Resetting dev data

Stop `pnpm dev`, then delete `.data/`:

```bash
rm -rf .data
```

## Operator tools

Two scripts for the owner, no admin UI. Both read the same config as the server (`DATABASE_URL`, `SANDBOX_HOUR_USD`).

**grant-hours.** `pnpm --filter @graph-execution-cloud/server grant-hours -- --email a@b.c --hours 5 --reason "asked by email"`.

- Add: prints `Added 5 h to a@b.c. Balance: 5 h left.`, then one line per `out_of_hours` run that can still be resumed (`run_… {title} · resumable until {ISO}`). If the balance is above 0 and there is such a run, the user gets an `hours_added` notification for the newest one, linking to it.
- Remove: a negative number (`--hours -2`) prints `Removed 2 h from a@b.c. …` and sends nothing.
- Unknown email: prints `No user with the email x@y.z.` and exits with code 1.

**cost-report.** `pnpm --filter @graph-execution-cloud/server cost-report -- --days 7` prints one row per UTC day (runs, counted hours, sandbox hours, ratio, cost at `SANDBOX_HOUR_USD`) and a `total` row. `-- --run run_…` lists that run's sandboxes (job, slice, created, destroyed or `live`, hours) with its counted and sandbox totals.

## Running the tests

```bash
pnpm test                                    # every project, once (vitest run; takes 10+ minutes)
pnpm nx test server                          # one project: server, runner, client, db, contracts, shared, testing
pnpm nx test server -- src/app.spec.ts       # one file or folder
pnpm nx test server -- src/app.spec.ts --watch   # watch mode, for one file while you work
pnpm typecheck                               # every project
pnpm lint                                    # ESLint over the whole workspace (eslint.config.mjs)
```

`pnpm test` never watches: it runs once and exits. While you work, run the specs of the code you changed; run the full suite once at the end (see `AGENTS.md`).

- **Server tests** use a real Postgres: `apps/server/test/global-setup.ts` starts one embedded Postgres per test run, on a free port, and migrates a template database. Each test file gets its own database from that template.
- In a server test, `createTestDeps()` (`apps/server/test/helpers.ts`) gives you `Deps` with that database, a fake GitHub and a fake Anthropic API on free ports, a `TestClock` starting at `2026-11-19T12:00:00Z`, memory email, push and Slack senders, a memory sandbox provider, and an object store in a temp folder. Call `deps.close()` in `afterAll`.
- HTTP tests use `buildApp(deps)` and `app.inject(...)`.
- `runJobsUntilIdle(deps)` runs every queued job that's due. Jobs scheduled in the future aren't run.
- `test/runs.ts` seeds a run straight into the database (`seedRun`, `seedSandbox` with a known run token) for runner-API and sandbox tests.
- **Runner tests** (`apps/runner`) start a small Fastify app in the test that imitates `/runner/v1/*`.
- **Layout specs** (the dashboard at phone, folding-phone and desktop sizes, `apps/client/e2e`): `pnpm -C apps/client test:e2e`. They use Playwright with a stub API (`apps/client/e2e/fixtures/`) and start the Vite dev server themselves. They aren't part of `pnpm test`; install the browser once with `pnpm -C apps/client exec playwright install chromium`. CI runs these layout specs on every pull request, in the `layout` job of `.github/workflows/ci.yml`.
- **Dashboard tests** use Vitest with `jsdom` and Testing Library. `renderWithProviders` and `mockFetch` are in `apps/client/src/test/render.tsx`.

CI runs `pnpm typecheck`, `pnpm lint` and `pnpm test` on every pull request. `pnpm lint` fails on errors only; its warnings are rules that today's code still breaks in a few places (see `eslint.config.mjs`).

The first test run downloads nothing: the Postgres binaries come with the `embedded-postgres` package. `git` must be on your `PATH` for the fake GitHub.

## Schema changes

Edit `packages/db/src/schema/*.ts`, then generate a migration and commit it:

```bash
pnpm --filter @graph-execution-cloud/db db:generate
```

## Trying how runs behave (fake engine)

Each step below uses `pnpm dev` with the fake engine (the default), signed up and with GitHub connected as `octo-dev`, on `acme/api`, with `sk-ant-valid-dev-0000000000000000` saved in Settings › AI access. The PRDs have the required headings plus the `<!-- gx-fake: … -->` scenario shown (fields in `apps/runner/src/agents/scenario.ts`). What each behaviour means is in [`docs/runs.md`](docs/runs.md).

The `/_gx/*` routes exist only in development: the server's on port 3000 (`apps/server/src/dev-routes.ts`) and the fake GitHub's on port 4100 (`packages/testing/src/fake-github/index.ts`). For the dashboard's own API with `curl`, copy the `gx_session` cookie from the browser.

### The clock

```bash
curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 3600000}'
```

It answers `200 {"now": "<the server's new time>"}`. Every deadline, expiry, reminder and the 7-day resume window reads this clock (`deps.clock`), so an hour passes at once. The watchdog and the deadline checkers still run on real time (every minute and every 15 s), so allow up to a minute for an effect. An advance can't be undone until `pnpm dev` restarts.

To run the watchdog at once instead of waiting for its minute:

```bash
curl -X POST localhost:3000/_gx/watchdog
```

It answers `200 {"ok":true}`. A killed sandbox is found once it has been quiet for a minute on this clock (and the server booted more than 3 minutes ago, `BOOT_GRACE_SECONDS`), so move the clock a minute first.

Delayed jobs, like a GitHub retry, wait in real time, and the watchdog also runs every retry whose wait has passed on this clock. So an advance brings a waiting retry forward: it runs within a minute.

### Resume

1. Start a run with `<!-- gx-fake: {"tasks": 3, "slowTask": {"seq": 3, "ms": 300000}} -->`.
2. After task 1 is merged, press **Cancel run** and confirm.
   - You should see: the run is Cancelled with a draft PR, no notification, and **Resume run** ("Pick up where it stopped. Free.") with "Available until <date 7 days later>".
3. Press **Resume run** (or call MCP `resume_run` with the run id).
   - You should see: the same run id goes Starting → … → Done, the same PR becomes Ready, and the Usage page shows one entry for the run.

The closed window: cancel another run as in step 2, then move the clock 7 days and 1 minute and try to resume it:

```bash
curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 604860000}'
curl -X POST localhost:4200/api/v1/runs/<run id>/resume -b 'gx_session=<cookie>'
```

- You should see: `409 {"error":{"code":"not_resumable","message":"This run was cancelled more than 7 days ago."}}` (MCP `resume_run` answers the same), and the run page no longer shows **Resume run**.

### A step that takes a while

`slowPhase` holds a step for `ms` of wall time in every generation, so a sandbox can be killed in it (`/_gx/kill-sandbox`): `{"slowPhase": {"phase": "setup", "ms": 60000}}` (the main sandbox's setup), `"planning"`, or `"slice_finish"` (a slice sandbox after its bundles were saved, before it reports `slice_finished`).

### A slice sandbox crash

Start a run with:

```html
<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 2}, {"seq": 2, "tasks": 1}], "crashSandbox": {"job": "slice", "sliceSeq": 1, "times": 1}} -->
```

Slice 1's sandbox exits after its first merged task, once the checkpoint holding it is saved.

- You should see: within about 2 minutes the server log has one `ops_alert` line with `"check":"exited"` (or `"silent"`) and `"job":"slice"`. Slice 1 shows Recovering while the run stays Running; its new sandbox (generation 2) restores the checkpoint, doesn't redo task 1, and the run ends Done.
- With `"times": 3` the slice is replaced twice (`MAX_RECOVERIES`) and then fails on our side: slice 2 still finishes, the run ends Partly done and is refunded.
- `"job": "main"` crashes the main sandbox instead. It matters in a Claude subscription run, where the main sandbox is the login relay (Docker, see Real runs in Docker): the run shows Recovering, then Signing in with "Sign in again to continue your run".

### A run nobody works on

Start a run with `<!-- gx-fake: {"tasks": 2, "slowTask": {"seq": 2, "ms": 300000}} -->`. While it runs:

```bash
curl -X POST localhost:3000/_gx/kill-run -H 'content-type: application/json' -d '{"runId": "<run id>"}'
```

It answers `200 {"ok":true}` (`404` for an unknown run). It destroys every sandbox of the run and deletes its pending jobs.

- You should see: within a minute the server log has one `ops_alert` with `"check":"no_worker"`, a new sandbox restores the latest checkpoint, task 1 stays merged and the run ends Done.

### A sandbox past its 48 h lifetime

A clock moved by two days counts as two days of work for a run that is working: a run on a small hour balance can run out of hours in the same round and stop (Cancelled, "Out of working hours"). Put the account on the `internal` plan first:

```bash
curl -X POST localhost:3000/_gx/plan -H 'content-type: application/json' -d '{"email": "<your email>", "plan": "internal"}'
```

Then start an API-key run with `<!-- gx-fake: {"tasks": 2, "slowTask": {"seq": 2, "ms": 300000}} -->`, and after task 1 is merged move the clock 48 h and 1 minute and run the watchdog:

```bash
curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 172860000}'
curl -X POST localhost:3000/_gx/watchdog
```

- You should see: the live sandbox's row (the slice's: an API-key run's main sandbox ended after planning) is `destroyed` with `destroy_reason = 'lifetime'`, the server log has one `sandbox destroyed` line with `"reason":"lifetime"` and one `ops_alert` with `"check":"lifetime"`, the next generation restores the checkpoint (task 1 stays merged) and the run ends Done.
- A run waiting on the user doesn't count hours, so it needs no plan change: with `{"clarify": true, "tasks": 1}`, wait for the question, move the clock and run the watchdog, then answer. The main sandbox is replaced the same way (`recovery_count` 1) and the run ends Done.

### Waiting without pause (OpenShift)

OpenShift can't pause a sandbox. `LOCAL_SANDBOX_PAUSE=none` makes the local provider behave the same way. Start `pnpm dev` with it, then an API-key run with `<!-- gx-fake: {"clarify": true, "tasks": 1} -->`.

- You should see: once the question is open, the main sandbox keeps running: its row stays `running` (not `paused`, not `destroyed`), the log has `main sandbox kept running while the run waits`, with no Recovering, no `ops_alert` and no recovery counted. After the answer the same sandbox goes on (no second generation) and the run ends Done.
- A Claude subscription run behaves the same way. Only slice and demo sandboxes are cold-paused (`destroy_reason = 'cold_pause'`), and only while a subscription run's login relay is down.

### GitHub errors

```bash
curl -X POST localhost:4100/_gx/fail-pushes -H 'content-type: application/json' -d '{"count": 3, "status": 502}'
```

It answers `204`: the next 3 pushes answer 502 (any 429 or 500–599 works). Then start a run with `<!-- gx-fake: {"tasks": 1} -->`.

- You should see: the slice, and the run once it is Opening PRs, show "GitHub is having trouble, retrying". The retries come after 1, 2 and 4 minutes, of real time or of the clock (advance it 1 minute at a time and allow up to a minute for each retry), then the PR opens and the run ends Done.

Giving up: send `{"count": 1000, "status": 502}` instead, start the same run, and when it shows Opening PRs, move the clock 6 hours:

```bash
curl -X POST localhost:3000/_gx/clock/advance -H 'content-type: application/json' -d '{"ms": 21600000}'
```

- You should see: within 2 minutes (the watchdog runs the waiting retry, which gives up) the run ends Failed with "Failed: this was our fault. You weren't charged.", `get_run_status` has `refunded: true`, and the server log has one `ops_alert` with `"check":"opening_prs_deadline"`.

### A foreign commit

1. Start and cancel a run as in Resume (steps 1 and 2), so a draft PR exists on `gx/<run id>`.
2. Push a commit to its branch as someone else:

   ```bash
   curl -X POST localhost:4100/_gx/push-commit -H 'content-type: application/json' -d '{"repo": "acme/api", "branch": "gx/<run id>", "message": "manual edit"}'
   ```

   It answers `201 {"sha": "…"}` (`404` for an unknown repo or branch).
3. Press **Resume run**.

- You should see: gx doesn't force-push. It opens a new PR on `gx/<run id>-2` whose body starts with "The branch `gx/<run id>` was changed by someone else, so this is a separate pull request." The old branch keeps the commit:

  ```bash
  git ls-remote http://x-access-token:gho_dev_token@127.0.0.1:4100/acme/api.git 'gx/*'
  ```

### A revoked token

Start a run with `<!-- gx-fake: {"tasks": 1, "slowTask": {"seq": 1, "ms": 60000}} -->`. While it runs:

```bash
curl -X POST localhost:4100/_gx/revoke-tokens
```

It answers `204`: every token the fake issued so far answers 401 from now on.

- You should see: the run stays Running until the task is merged, then shows Opening PRs, then Waiting for GitHub with **Reconnect GitHub** (no Retry publishing) and a `github_needed` notification in Needs you.
- Reconnect GitHub in Settings › GitHub. The PR opens, the run ends Done, and the `github_needed` item leaves Needs you.

### A deleted repo

Start a run with two slices, the second after the first:

```
<!-- gx-fake: {"slices": [{"seq": 1, "tasks": 1}, {"seq": 2, "tasks": 1, "parent": 1}], "slowTask": {"seq": 1, "ms": 30000}} -->
```

While it runs, delete the repo (git and the API answer 404 until it's restored):

```bash
curl -X POST localhost:4100/_gx/delete-repo -H 'content-type: application/json' -d '{"fullName": "acme/api"}'
```

It answers `204`. `/_gx/remove-push-access` with the same body takes the push access away instead (a 403); add `"restore": true` to give it back.

- You should see: the run shows "We lost access to acme/api. Restore access within 7 days to get your PRs." with **Try again**, and ends up Waiting for GitHub. No slice fails "because of a problem on our side", and the server log has no `ops_alert` for the clone. **Try again** answers "We lost access to acme/api…" while it's still deleted.
- Restore it and press **Try again** (or wait for the hourly `check_repo_access`):

  ```bash
  curl -X POST localhost:4100/_gx/restore-repo -H 'content-type: application/json' -d '{"fullName": "acme/api"}'
  ```

  The waiting slice builds again from its checkpoint, the PRs open and the run ends Done.
- Not restored: move the clock 7 days (`{"ms": 604920000}`). The run ends Partly done with "Access to acme/api wasn't restored within 7 days.", refunded, and the banner no longer promises 7 days.

### The demo failing

Start a run with `<!-- gx-fake: {"tasks": 1, "demoFails": 2} -->`. The first 2 demo sandboxes of the run fail with "fake demo failure".

- You should see: the PR opens with "No demo: fake demo failure." in its body, one `demo_skipped` notification arrives, and the run ends Done.
- With `"demoFails": 1` the second demo sandbox records the demo, and the PR opens with it.
