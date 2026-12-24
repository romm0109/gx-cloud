# Demo notes (gx Cloud)

See also `TESTING.md` at the repo root.

## Start

```bash
cd <repo> && nohup pnpm dev > /home/user/work/.demo/app.log 2>&1 &
```

- API (+ worker + egress gateway): http://localhost:3000. It's ready when `GET /health` answers 200, about 50 s after a cold start.
- Dashboard (Vite): http://localhost:4200. It proxies `/api`, `/mcp`, `/media` and `/storage` to :3000. Use it for both the UI and the REST calls (`/api/v1/...`).
- Embedded Postgres: `postgres://postgres:postgres@localhost:5433/gx`. There's no `psql` binary, so query it with node and `apps/server/node_modules/pg`.
- Fake GitHub: http://127.0.0.1:4100. Fake Anthropic: http://127.0.0.1:4101. Both start inside `pnpm dev`.
- The runner runs as a local process with `ENGINE=fake` (fake planner, engine, tester and demo agent). Nothing outside the sandbox is called.

## Playwright (for gx-demo.mjs record)

Set `NODE_PATH=/usr/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright`. Without these the tool says playwright isn't installed or the browser is missing. Never download a browser.

## Test user (create one each time: the data in `.data/` may have been wiped)

There are no secrets. Pick any password of 12 or more characters and keep it in an env var (e.g. `DEMO_PW`).

1. `POST /api/v1/auth/signup {email,password}`.
2. The verification email is the last line of `.data/outbox.jsonl`. The token is a JWT, and the text puts a `.` right after it, so match `token=([\w-]+\.[\w-]+\.[\w-]+)`. Then `POST /api/v1/auth/verify-email {token}`.
3. `POST /api/v1/auth/login` (cookie `gx_session`).
4. `GET /api/v1/github/connect` with `curl -L` and the cookie jar: the fake signs in as `octo-dev` at once.
5. `POST /api/v1/repos {"fullName":"acme/api"}` (or `acme/web`).
6. `PUT /api/v1/credentials/anthropic {"apiKey":"sk-ant-valid-<at least ~30 more chars>"}`. A short key like `sk-ant-valid-dev` is rejected for its format.
7. `PATCH /api/v1/settings {"prdCheck":false}`, otherwise short PRDs are rejected as incomplete.
8. `POST /api/v1/api-keys {"name":"demo","expiresIn":"never"}` gives `key`, for MCP (`POST http://localhost:3000/mcp`, Bearer key, `accept: application/json, text/event-stream`).

Limits that matter:

- Free plan: **2 runs per day** and 1 active run per account. For more runs, make another account.
- `octo-dev` can be linked to only one account at a time. Disconnect the first with `DELETE /api/v1/github/connection`. That revokes `gho_dev_token`, so later fake-GitHub REST calls need a fresh token: `GET /login/oauth/authorize?client_id=gx-dev-client-id&redirect_uri=...`, then `POST /login/oauth/access_token` with `client_secret=gx-dev-client-secret`.

## Seeding runs

Start runs with MCP `start_run` (`{prd, repos:[{fullName}], accessMode:"api_key"}`). Script them with a `<!-- gx-fake: {...} -->` comment in the PRD (`apps/runner/src/agents/scenario.ts`). For example, a stacked forest:

`{"taskSeconds":4,"slices":[{"seq":1,"title":"Cart","tasks":2,"testCases":1},{"seq":2,"title":"Receipts","tasks":2,"testCases":1},{"seq":3,"title":"Checkout","parent":1,"tasks":2,"testCases":1}],"demo":{"api":true,"cli":true}}`

- Add `"testVerdicts":{"TP-1":"fail"}` to fail slice 1. Slice 3 is then skipped and the run ends partial.
- A forest run with 6 s tasks takes about 70 s.
- PRs show up on the fake GitHub: `GET http://127.0.0.1:4100/api/repos/acme/api/pulls/<n>` (Bearer token).

## Mocked

GitHub (in-memory fake on :4100), Anthropic (fake on :4101), and email (written to `.data/outbox.jsonl`). The engine and agents run in fake mode.
