# Codex provider

| | |
| --- | --- |
| Status | Approved |
| Date | 2026-11-22 |
| Product spec | [`cloud-product.md`](cloud-product.md) §7.3, §13.4 |

## Problem

gx Cloud runs every agent on Claude only. A user who pays for OpenAI (an API key or a ChatGPT plan) cannot use gx Cloud without also getting Claude access. The engine (`graph-execution`) already has a Codex provider (`--provider codex`), and the data model is partly ready (`agent_credentials.provider` allows `openai`, and `runs.provider` exists). But the cloud always passes `--provider claude`, our own agents always spawn `claude -p`, the sign-in and the gateway only know Anthropic, and Settings has no place to choose a provider.

## Goals

1. Run a whole run on Codex: the engine's task agents **and** our own agents (PRD checker, setup, planner, arbiter, demo, joint tester).
2. Give Codex the same two access modes as Claude: an **OpenAI API key** saved in Settings and swapped in by our gateway, or a **ChatGPT sign-in** for each run through Codex's own device login.
3. Let the user choose a **default provider** in Settings › Run defaults, and override it for one run with `start_run`'s optional `provider`.
4. Let the user pick **two models for each provider** in Settings › Models: a **strong** model for the arbiter, PRD checker, setup, planner, demo and joint tester, and a **light** model for the tasks (the engine's agents). This replaces the single arbiter model setting of today.
5. Show the run's provider wherever the run is shown: run page, runs list, `get_run_status`, the PR body.

## Flow

```mermaid
flowchart TD
  S["start_run (provider?)"] --> P{"provider"}
  P -->|"not given"| D["user's default provider"]
  P -->|"claude or codex"| M
  D --> M{"access mode"}
  M -->|"valid key for that provider"| K["api_key"]
  M -->|"no key, or subscription asked"| U["subscription"]
  K --> SB["sandbox starts"]
  U --> SB
  SB --> R{"runner: provider"}
  R -->|"claude"| CA["Claude Code<br/>ANTHROPIC_BASE_URL or claude sign-in"]
  R -->|"codex"| CO["Codex CLI<br/>OPENAI_BASE_URL or codex device sign-in"]
  CA --> E["engine --provider claude<br/>agents: claude -p"]
  CO --> F["engine --provider codex<br/>agents: codex exec"]
  E --> G["gateway /anthropic swaps in the Anthropic key"]
  F --> H["gateway /openai swaps in the OpenAI key"]
```

## Decisions

| Decision | Why |
| --- | --- |
| One provider per run, used by **every** agent in it. | A Codex user never needs Claude access, and each run needs one credential. |
| Provider values are `claude` and `codex` everywhere (API, DB, runner config). Credentials stay keyed by the company that bills them: `claude` → `anthropic`, `codex` → `openai`. | Users choose the agent. `agent_credentials.provider` already means "who bills the key" (data model §agent_credentials). |
| `runs.provider` is reused. Its values change from `anthropic` to `claude`/`codex`, and its default becomes `claude`. | The column already exists and nothing reads it yet. |
| The default provider is a user setting (`users.default_provider`, default `claude`). `start_run` takes an optional `provider` that overrides it for one run. | Most users always use one provider. A one-off run on the other one needs no trip to Settings. |
| `continue_run` always uses the source run's provider. It takes no `provider`. | The continuation resumes the source run's checkpoint and tasks. Switching agents halfway is a different run. |
| The default access mode is worked out **per provider**: `api_key` when the user has a valid key for that provider's company, else `subscription`. | This is the existing rule (data model §agent_credentials) applied to each provider. |
| An OpenAI API key goes through the egress gateway's new `/openai` route. The sandbox gets only the run token. | Architecture §1: the user's API key never enters the sandbox. |
| A Codex subscription run signs in with `codex login --device-auth`: the user opens the link and types the code that Codex shows. Nothing goes back to the runner. The run continues when the CLI exits 0. | This is Codex's own headless sign-in. Codex keeps the sign-in in the sandbox only (cloud-product §8.9 applies to OpenAI in the same way). |
| Each provider has two model settings, **strong** and **light**. The strong model runs every agent of ours (arbiter, PRD checker, setup, planner, demo, joint tester). The light model runs the tasks: it is the engine's `--model`. | The tasks are the bulk of the tokens, so they run on the lighter model. The decisions that shape the whole run (the PRD check, the plan, escalations, the joint test) run on the strong one. |
| Both pickers of a provider offer all of that provider's models. Claude: `claude-fable-5-2` "Fable 5.2", `claude-opus-5-5` "Opus 5.5", `claude-sonnet-5-5` "Sonnet 5.5", `claude-haiku-5-5` "Haiku 5.5". Codex: `gpt-6.2-astra` "GPT-6.2 Astra", `gpt-6.2-sol` "GPT-6.2 Sol", `gpt-6-luna` "GPT-6 Luna". Defaults: Claude strong Opus 5.5, light Sonnet 5.5. Codex strong GPT-6.2 Sol, light GPT-6 Luna. | The user decides the trade-off. The defaults keep today's arbiter model and give the tasks a lighter one. The OpenAI ids are from OpenAI's model docs. |
| The engine takes one `--model`, so everything inside the engine for a task (its coding agent, and its own review or advisor steps) uses the light model. | `graph-execution` 2.0.x has no model flag for each role. Changing the engine is out of scope. |
| A run snapshots both models when it is created (`runs.strong_model`, `runs.light_model`). A later change in Settings doesn't affect the runs that have started. A continuation takes the user's current models. | This is the same rule as `arbiter_model` today. |
| `GX_MODEL` is removed from the runner. Models come only from the run config. | Each run now has its own models, and a single model for the whole sandbox would override the user's choice. A Claude model id must never reach `codex`. |
| Our agents run `codex exec --json --dangerously-bypass-approvals-and-sandbox --output-last-message <file> -`, with the prompt on stdin. The final message file is the reply. | The same flags as the engine's Codex provider, so both behave the same. A file is more reliable than parsing JSONL for the final message. |
| The Codex CLI (`@openai/codex`) is installed in the E2B template at an exact pinned version, next to Claude Code. | Architecture §4.9: every agent CLI is pinned. |

## Non-goals

- Mixing providers in one run, or choosing a provider for each agent.
- Falling back to the other provider when one fails or runs out of quota.
- Providers other than Claude and Codex.
- Keeping the ChatGPT sign-in between runs (the same rule as Claude, cloud-product §13.3).
- A model for each agent, or more than two models for each provider.
- Different models for the engine's coding, review and advisor steps (the engine takes one `--model`).
- Changing the provider of a run that has started, or of a continuation.
- OpenAI's terms review (KAN-118). It is a release dependency, not part of this change. The feature ships behind `FEATURE_CODEX` (default off) until it is done.

## User stories

- As a user with an OpenAI API key, I save my key in Settings, make Codex my default provider, and my runs use Codex without any sign-in.
- As a ChatGPT subscriber, I start a run with `provider: "codex"`. My coding agent shows me a link and a code, I sign in to ChatGPT, and the run continues on its own.
- As a Claude user, I start one run on Codex with `start_run`'s `provider`, and my default stays Claude.
- As a user, I choose a strong model and a light model for Claude, and the same for Codex. My tasks run on the light one, and planning, checks and decisions run on the strong one.
- As a user, I see on the run page, in the runs list and in the PR which provider a run used.
- As a user without access to the chosen provider, I get a clear error that names the provider and what to add.

## Requirements

### Feature flag

- Server config `FEATURE_CODEX` (boolean, default `false`). `SettingsDto.features` gets `codex: boolean`.
- While it is off: `start_run` with `provider: "codex"` → `400 provider_unavailable` "Codex isn't available yet.", `PATCH /settings` with `defaultProvider: "codex"` → `400 provider_unavailable`, and the dashboard hides every Codex control below. A user whose saved `default_provider` is `codex` gets Claude runs while the flag is off (the saved value is kept). Claude behaves exactly as today.

### Contracts (`packages/contracts`)

- `credentials.ts` / a new `providers.ts`: `Provider = z.enum(['claude', 'codex'])`, and `PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex' }`.
- `settings.ts`:
  - `ARBITER_MODELS` is replaced by `PROVIDER_MODELS: Record<Provider, { id, label }[]>` (the lists in Decisions) and `DEFAULT_MODELS = { claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' }, codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' } }`.
  - `ModelPair = { strong: string, light: string }`.
  - `SettingsDto`: `arbiterModel` is replaced by `models: { claude: ModelPair, codex: ModelPair }`. Add `defaultProvider: Provider`.
  - `UpdateSettingsBody`: `arbiterModel` is replaced by `models?: { claude?: Partial<ModelPair>, codex?: Partial<ModelPair> }`. Add `defaultProvider?`.
  - Each id must be one of that provider's ids, else `400 invalid_model` "<id> isn't a <Claude|Codex> model.". A patch changes only the fields it sends.
- `credentials.ts`:
  - `OPENAI_KEY_RE = /^sk-[A-Za-z0-9_-]{20,}$/`, which accepts `sk-proj-…` and `sk-svcacct-…`, and rejects `sk-ant-…`. `openaiKeyHint(k)` returns `sk-…<last 4>`.
  - `SaveOpenAIKeyBody` is shaped like `SaveAnthropicKeyBody`. `OpenAICredentialDto` is the same shape as `AnthropicCredentialDto`.
  - `CredentialsResponse` becomes `{ anthropic, openai, defaultAccessMode: { claude: AccessMode, codex: AccessMode } }`.
- `runs.ts`: `StartRunInput.provider: Provider.optional()`. The run DTO and `RunSummary` add `provider: Provider`.
- `mcp.ts`: `WhoamiOutput` adds `defaultProvider` and `providers: { claude: { hasKey }, codex: { hasKey } }`. `ContinueRunInput` is unchanged.
- `runner.ts`:
  - `RunnerConfig` adds `provider: Provider`. `arbiterModel` is replaced by `strongModel: string` and `lightModel: string`.
  - `gateway` adds `openaiBaseUrl: string | null`. It is set only for `codex` + `api_key`. `anthropicBaseUrl` is set only for `claude` + `api_key`.
  - The `sign_in_url` event becomes `{ url, userCode?: string }`. `userCode` is the code that Codex shows (for example `ABCD-1234`). It is not a secret: the user types it on OpenAI's page.

### Database (`packages/db`, migration `0012_codex_provider.sql`)

- `PROVIDERS = ['claude', 'codex']` in `enums.ts`.
- `runs.provider`: `UPDATE runs SET provider = 'claude' WHERE provider = 'anthropic'`, set the default to `'claude'`, and add the check `runs_provider_check`.
- `runs.sign_in_user_code text` (nullable). It is cleared with `sign_in_url`.
- `users.default_provider text not null default 'claude'` with a check.
- `users`: rename `arbiter_model` to `claude_strong_model`, so a user's arbiter choice of today becomes their Claude strong model. Add `claude_light_model text not null default 'claude-sonnet-5-5'`, `codex_strong_model text not null default 'gpt-6.2-sol'` and `codex_light_model text not null default 'gpt-6-luna'`.
- `runs`: rename `arbiter_model` to `strong_model`. Add `light_model text`, and fill it for existing rows with `'claude-sonnet-5-5'`, then make it `not null`. Both columns hold the run provider's models.
- Update `docs/data_models.md` and `docs/erd.md` to match.

### Server (`apps/server`)

- **Run checks** (`modules/runs/checks.ts`): `provider = input.provider ?? user.defaultProvider`. Look up the credential for `anthropic` or `openai` to match. The missing-key error names the provider:
  - Claude (unchanged): `400 claude_access_missing` "Add your Anthropic API key at <app>/settings, or start the run with accessMode "subscription"."
  - Codex: `400 codex_access_missing` "Add your OpenAI API key at <app>/settings, or start the run with accessMode "subscription"."
- **Run creation** stores `provider`, plus `strong_model` and `light_model` from the user's pair for that provider. The settings service and routes (`modules/settings`) read and write the four model columns. **Continuation** copies `provider` from the source run, and works out the access mode for that provider.
- **Credentials** (`modules/credentials`): `PUT /api/v1/credentials/openai` and `DELETE /api/v1/credentials/openai`, which mirror the Anthropic routes: the key is encrypted, never returned, and checked when it is saved.
  - `providers/openai/` adds an `OpenAIClient.checkKey(apiKey)`: `GET ${OPENAI_API_URL}/models` with `Authorization: Bearer <key>`. A 200 answer → `valid`. A 401 answer → `400 invalid_key` "OpenAI didn't accept this key." Any other answer → `502 provider_unreachable`.
  - Add a fake client for tests, the same as the Anthropic one.
  - **Dev fake OpenAI API** (`src/dev.ts`): started by `pnpm dev` on `http://127.0.0.1:4102`, the same as the fake Anthropic API on 4101. `GET /v1/models` returns 200 for any `Bearer` key that starts with `sk-valid`, for example `sk-valid-dev-0000000000000000`, and returns 401 for every other key. `pnpm dev` sets `OPENAI_API_URL=http://127.0.0.1:4102/v1` and `FEATURE_CODEX=true`. Document it in `TESTING.md` under "OpenAI keys".
- **Config**: `OPENAI_API_URL` (default `https://api.openai.com/v1`) and `FEATURE_CODEX`.
- **Gateway** (`egress/llm.ts`): `/openai/<path>` → `${OPENAI_API_URL}<path>`.
  - It checks the run token, and requires `provider = 'codex'` and `access_mode = 'api_key'` (else `403 wrong_access_mode`).
  - It drops the `authorization` and `x-api-key` headers, sets `Authorization: Bearer <user's key>`, and streams the request and the answer through.
  - A 401 answer marks the OpenAI key `invalid`. A missing key → `403 codex_access_missing`.
  - It logs only the run id, method, path and status.
  - `/anthropic` also requires `provider = 'claude'`.
- **Allowlist** (`egress/allowlist.ts`): `SUBSCRIPTION_HOSTS` becomes a map for each provider. Codex: `auth.openai.com`, `chatgpt.com`, `api.openai.com`. Claude: the list of today. A run gets only its own provider's hosts, and only in subscription mode.
- **Runner config** (`runner-api/config.ts`): it sends `provider`, `openaiBaseUrl` and `anthropicBaseUrl` as above.
- **Sign-in** (`runner-api` `sign_in_url` handler): it stores `userCode` in `runs.sign_in_user_code`. `submit_sign_in_code` on a Codex run → `400 no_code_needed` "This run signs in to Codex in the browser: open the link and enter the code shown there. There is nothing to send back." The 30-minute deadline, the reminders and `signed_in` do not change.
- **Messages** that say "Claude" now use the run's provider label: the `get_run_status` sign-in text, `start_run`'s answer, the emails and notifications for a sign-in, and the sign-in errors. For Codex, `get_run_status` says: "Show the user this link and ask them to sign in with their ChatGPT account and enter the code <userCode>: <url>. The run continues by itself once they've signed in."
- **MCP tool descriptions** (`start_run`, `get_run_status`, `submit_sign_in_code`) mention `provider` and the Codex sign-in.
- **PR body**: add a line "Agent: Claude" or "Agent: Codex · GPT-6.2 Sol (planning and decisions) · GPT-6 Luna (tasks)" to the run summary section.

### Runner (`apps/runner`)

- **An agent CLI interface** (`agents/agent-cli.ts`): `runAgent(opts)`, `runAgentJson(schema, opts)`. These are the current `runClaude` and `runClaudeJson` with a `provider` option. `claude-cli.ts` keeps the Claude part.
- **`agents/codex-cli.ts`**: `runCodex(opts)` spawns `codex exec --json --dangerously-bypass-approvals-and-sandbox [--model m] --output-last-message <tmpfile> -`, writes the prompt to stdin, and resolves with the file's text.
  - A non-zero exit, a missing or empty file, a timeout or an abort rejects with `AgentCliError` (`ClaudeCliError` is renamed). The same redaction, process-group kill and `extraEnv` rules apply.
  - The inherited environment is `PATH HOME LANG TERM TMPDIR OPENAI_BASE_URL OPENAI_API_KEY HTTPS_PROXY https_proxy NO_PROXY no_proxy NODE_EXTRA_CA_CERTS`. On a Codex run, no `ANTHROPIC_*` variable is passed, and on a Claude run no `OPENAI_*` variable.
  - `allowTools: false` adds `--sandbox read-only` instead of the bypass flag.
- **Every real agent** (PRD checker, setup, planner, arbiter, demo, joint tester) calls `runAgentJson` with the run's provider. The prompts in `agents/prompts/*.md` must not name Claude. Change any wording that does to "you".
- **Models** (`agents/index.ts`): every agent of ours (PRD checker, setup, planner, arbiter, demo, joint tester) gets `--model <config.strongModel>`. Remove `GX_MODEL` from `env.ts`, `agents/index.ts`, `engine/index.ts` and the test helpers.
- **Engine** (`engine/graph-execution-api.ts`, `real-engine.ts`): pass `--provider <config.provider> --model <config.lightModel>` instead of the fixed `claude` and `GX_MODEL`.
- **API key mode, Codex**:
  - Before the first agent, the runner sets `OPENAI_BASE_URL=<openaiBaseUrl>` and `OPENAI_API_KEY=<run token>` for the agent processes.
  - If the pinned Codex CLI version reads an API key only from its own login, run `printenv OPENAI_API_KEY | codex login --with-api-key` as the agent user. Check this against `codex --help` for the pinned version, and test it in `real-agents.spec.ts` with the fake CLI.
- **Subscription sign-in, Codex** (`phases/sign-in/codex.ts`, `CodexSignIn implements SignInFlow`):
  - It runs `codex login --device-auth` as the agent user in a pty, with `BROWSER=none`.
  - It reads the link (`https://auth.openai.com/…`) and the user code (`[A-Z0-9]{4}-[A-Z0-9]{4,5}`) from the output, and emits `sign_in_url { url, userCode }`.
  - It waits until the CLI exits: exit 0 → `signed_in`. Any other exit, or an expired code → start again and emit a new `sign_in_url`.
  - It never takes a `sign_in_code` command. A code sent to a Codex run is acked `{ ok: false, message: "This run doesn't take a sign-in code." }`.
  - `progress` texts: "Waiting for you to sign in to Codex" and "Signed in to Codex".
- `phases/sign-in.ts` chooses `ClaudeCodeSignIn` or `CodexSignIn` by `config.provider`. `FakeSignIn` supports both (with `ENGINE=fake`).
- **Test doubles**: `test/fake-codex.ts`, the same as `fake-claude.ts`. It answers `codex exec` from a script and writes the `--output-last-message` file, and it acts as `codex login --device-auth`.

### Sandbox image (`apps/runner/e2b/e2b.Dockerfile`)

- `ARG CODEX_VERSION=<exact current release>` (`npm view @openai/codex version` when this is built), `npm install -g @openai/codex@${CODEX_VERSION}`, and `codex --version` in the check line.
- Update `e2b.Dockerfile.spec.ts` and `build-template.md`.

### Dashboard (`apps/client`)

- **Settings › Run defaults**: a "Provider" radio group "Claude" and "Codex", saved at once with `defaultProvider`. Hint: "New runs use this unless your coding agent asks for another one."
- **Settings › AI access** (the current Claude section, renamed): one card for each provider.
  - Claude: as today.
  - Codex: "OpenAI API key" with add, replace and delete, the same as the Anthropic key. The input accepts `sk-…`. Hint: "No key? Codex runs ask you to sign in with your ChatGPT account for each run."
  - Each card shows that provider's default access mode ("Uses your API key" / "Signs in for each run").
- **Settings › Models**: one group for each provider ("Claude", "Codex"), with two selects in each:
  - "Strong model". Hint: "Checks your PRD, plans the tasks, sets up the repo, decides escalations and runs the final tests."
  - "Light model". Hint: "Writes the code for each task."
  - Each select lists that provider's models, with the default marked "(default)". A change is saved at once, as today.
  - The group for the user's default provider is shown first. The Codex group is hidden while `features.codex` is false.
- **Run page**: the header shows a "Claude" or "Codex" chip.
  - `SignInCard` for Codex shows the link, the user code in a `CopyField`, and "Sign in with your ChatGPT account and enter this code. The run continues by itself." It shows no code input.
  - The text never says "Claude" on a Codex run.
- **Runs list**: a provider column or chip.
- **Onboarding / agent snippets**: mention that `start_run` takes `provider`.
- Codex controls are hidden while `features.codex` is false.

### Docs

- `docs/prd/cloud-product.md` §7.3: "Claude and Codex". `docs/architecture.md`: the gateway's `/openai` route and the hosts for each provider. `docs/data_models.md`: the columns above.

### Tests and commands

- Unit and e2e tests: `pnpm nx run-many -t test`. Type check: `pnpm nx run-many -t typecheck`. Lint: `pnpm nx run-many -t lint`.
- New e2e specs in `apps/server/test/e2e/`:
  - `codex-api-key.spec.ts`: a Codex run with an OpenAI key goes from start to a PR through `/openai`.
  - `codex-subscription.spec.ts`: device sign-in with a link and a code, `submit_sign_in_code` refused, the run continues after the fake CLI exits 0.

## Success criteria

- [ ] With `FEATURE_CODEX=false`, `start_run { provider: "codex" }` returns `400 provider_unavailable`, Settings shows no Codex control, and every existing test passes unchanged.
- [ ] `PATCH /api/v1/settings { defaultProvider: "codex" }` returns 200, and `GET /api/v1/settings` then shows `defaultProvider: "codex"`.
- [ ] `PATCH /api/v1/settings { models: { codex: { light: "claude-opus-5-5" } } }` returns `400 invalid_model`. `{ models: { codex: { light: "gpt-6.2-sol" } } }` returns 200 and leaves the other three models unchanged.
- [ ] After the migration, a user who had `arbiter_model = 'claude-sonnet-5-5'` has `models.claude.strong = "claude-sonnet-5-5"` and `models.claude.light = "claude-sonnet-5-5"`, and new users get the defaults.
- [ ] A run's config has the `strongModel` and `lightModel` of the user's pair for the run's provider at the time it was created. A later settings change doesn't change them.
- [ ] `PUT /api/v1/credentials/openai` with a key that the fake OpenAI client accepts returns 200 with `hint: "sk-…<last4>"` and `status: "valid"`. A rejected key returns `400 invalid_key`. `GET /credentials` never contains the key.
- [ ] `start_run` with no `provider` uses the user's default, and the new run's `provider` is that default.
- [ ] `start_run { provider: "codex" }` without an OpenAI key and with no `accessMode` creates a subscription run. With `accessMode: "api_key"` it returns `400 codex_access_missing`, and the message names the OpenAI key and `<app>/settings`.
- [ ] A Codex `api_key` run's runner config has `provider: "codex"`, `openaiBaseUrl` set and `anthropicBaseUrl: null`. The sandbox env contains the run token, not the user's key.
- [ ] `/openai/models` with a Codex `api_key` run's token reaches OpenAI with `Authorization: Bearer <user key>`. The same token on `/anthropic/…` returns `403 wrong_access_mode`. A Claude run's token on `/openai/…` returns `403 wrong_access_mode`.
- [ ] A 401 answer from OpenAI through the gateway marks the OpenAI key `invalid`.
- [ ] A Codex subscription run's allowlist contains `auth.openai.com`, `chatgpt.com` and `api.openai.com`, and no Anthropic host.
- [ ] A Codex subscription run emits `sign_in_url` with `userCode`. `get_run_status` shows the link and the code, and says that nothing needs to be sent back. `submit_sign_in_code` returns `400 no_code_needed`. When the fake `codex login` exits 0, the run reaches `signed_in` and continues.
- [ ] On a Codex run, the engine is started with `--provider codex`, and every agent of ours spawns `codex exec` (checked with `fake-codex`). No process spawns `claude`.
- [ ] On any run, every agent of ours is spawned with `--model <strongModel>`, and the engine with `--model <lightModel>` (checked with `fake-claude` and `fake-codex`).
- [ ] Settings › Models shows a strong and a light select for Claude, and for Codex when the flag is on.
- [ ] `continue_run` on a Codex run creates a Codex run.
- [ ] The run page shows a "Codex" chip. The Codex sign-in card shows the user code and no code input. No text on a Codex run's page says "Claude".
- [ ] The PR body of a Codex run contains "Agent: Codex".
- [ ] The E2B template installs `@openai/codex` at an exact version, and `codex --version` runs in the image's check step.
- [ ] Claude runs behave as before: all existing e2e specs pass.

## Test plan

Every scenario starts the app with `pnpm install && pnpm dev` as `TESTING.md` describes (dashboard at http://localhost:4200, API at http://localhost:3000, fake GitHub and fake LLM APIs, `ENGINE=fake`). Then it signs up and verifies an email through `.data/outbox.jsonl`, connects GitHub (the fake signs in as `octo-dev`), and creates a gx API key in Settings for the MCP calls at `http://localhost:3000/mcp`.

### T1 — Choose the default provider and models in Settings
- **Priority:** must
- **Steps:**
  1. Open http://localhost:4200/settings.
  2. In Run defaults, select the "Codex" radio under "Provider".
  3. In Models, set Codex "Strong model" to "GPT-6.2 Astra" and Codex "Light model" to "GPT-6 Luna". Set Claude "Strong model" to "Fable 5.2" and Claude "Light model" to "Haiku 5.5".
  4. Reload the page.
  5. Call `GET /api/v1/settings` with the session cookie.
- **Expected:** after the reload, "Codex" is still selected and the four selects show the chosen models. The Codex group is shown first. The API returns `defaultProvider: "codex"` and `models: { claude: { strong: "claude-fable-5-2", light: "claude-haiku-5-5" }, codex: { strong: "gpt-6.2-astra", light: "gpt-6-luna" } }`.

### T2 — Save, reject and delete an OpenAI API key
- **Priority:** must
- **Steps:**
  1. In Settings › AI access, on the Codex card, enter `sk-wrong-000000000000000000` as the OpenAI API key and save.
  2. Enter `sk-valid-dev-0000000000000000` and save.
  3. Reload the page, then call `GET /api/v1/credentials`.
  4. Delete the key on the Codex card.
- **Expected:**
  - Step 1 shows "OpenAI didn't accept this key." and saves nothing.
  - Step 2 shows the hint `sk-…0000`, a valid status and "Uses your API key".
  - The API response has `openai.hint: "sk-…0000"`, has `defaultAccessMode.codex: "api_key"`, and contains no full key.
  - After the delete, the card shows "Signs in for each run".

### T3 — Codex run with an OpenAI key, from start to PR
- **Priority:** must
- **Steps:**
  1. Save the key `sk-valid-dev-0000000000000000` (T2), and keep Codex as the default provider with the models from T1.
  2. Call the MCP tool `start_run` with a short PRD and `repos: [{ fullName: "acme/api" }]`, and no `provider`.
  3. Call `get_run_status` until the run ends, and open the run page from `runUrl`.
- **Expected:**
  - `start_run` answers without a sign-in link.
  - The run page header shows a "Codex" chip, and no text on the page says "Claude".
  - The run ends with a PR on the fake GitHub, and the PR body contains "Agent: Codex · GPT-6.2 Astra (planning and decisions) · GPT-6 Luna (tasks)".

### T4 — Codex run with a ChatGPT sign-in
- **Priority:** must
- **Steps:**
  1. Make sure no OpenAI key is saved.
  2. Call `start_run` with `provider: "codex"` and `repos: [{ fullName: "acme/api" }]`.
  3. Call `get_run_status` until `signIn.url` is set, and open the run page.
  4. Call `submit_sign_in_code` with `code: "anything"`.
  5. Complete the fake sign-in (the fake `codex login --device-auth` finishes as `FakeSignIn` does today for Claude).
- **Expected:**
  - `get_run_status` shows a link and a user code such as `ABCD-1234`, and says that nothing needs to be sent back.
  - The run page's sign-in card shows the link and the code in a copy field, and has no code input.
  - `submit_sign_in_code` returns `400 no_code_needed`.
  - After the sign-in, the Activity feed shows "Signed in to Codex" and the run continues to a PR.

### T5 — Override the provider for one run
- **Priority:** must
- **Steps:**
  1. Set the default provider to "Claude" in Settings, and save an Anthropic key `sk-ant-valid-dev`.
  2. Call `start_run` with `provider: "codex"` and `accessMode: "api_key"`, without an OpenAI key saved.
  3. Call `start_run` again with `provider: "codex"` and no `accessMode`.
  4. Call `start_run` with no `provider`.
  5. Open the runs list at http://localhost:4200/runs.
- **Expected:**
  - Step 2 returns `400 codex_access_missing`, and the message says to add an OpenAI API key at `http://localhost:4200/settings`.
  - Step 3 creates a Codex run that waits for a sign-in.
  - Step 4 creates a Claude run that uses the Anthropic key.
  - The runs list shows "Codex" for the second run and "Claude" for the third.

### T6 — Continue a Codex run
- **Priority:** should
- **Steps:**
  1. Start a Codex run (T3), and cancel it with `cancel_run` after the first task is merged.
  2. Call `continue_run` with its `runId`.
  3. Open the new run's page.
- **Expected:** the new run's header shows "Codex". The finished task isn't redone, and the run ends with a PR.

### T7 — Codex hidden when the flag is off
- **Priority:** should
- **Steps:**
  1. Stop `pnpm dev` and start it again with `FEATURE_CODEX=false pnpm dev`.
  2. Open Settings.
  3. Call `start_run` with `provider: "codex"`.
  4. Start a run with no `provider`.
- **Expected:**
  - Settings shows no Codex radio, no Codex card and no Codex model group.
  - `start_run` with `provider: "codex"` returns `400 provider_unavailable` "Codex isn't available yet."
  - A run with no `provider` runs on Claude as before.
