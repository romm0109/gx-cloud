# OAuth for the MCP server

| | |
| --- | --- |
| Status | Done |
| Date | 2026-11-23 |
| Product spec | [`cloud-product.md`](../cloud-product.md) |

## Problem

The gx MCP server (`POST /mcp`, `apps/server/src/mcp/server.ts`) accepts only a `gx_…` API key in `Authorization: Bearer` (`requireApiKey`, `apps/server/src/lib/auth.ts`). That works for coding agents whose MCP config takes a static header, but not for claude.ai connectors. They are the only way to add gx to Claude on the web, desktop and **mobile**, and they authenticate with OAuth (or not at all): there is nowhere to paste an API key. Other MCP clients (ChatGPT, Codex, Claude Code's own OAuth support) work the same way. Today a gx user cannot use gx from Claude on their phone.

## Goals

1. A user can add `https://<api host>/mcp` as a custom connector in claude.ai (web, desktop, mobile), log in to gx, tap **Allow**, and then use every gx MCP tool from Claude.
2. Any spec-compliant MCP client can connect the same way: open client registration (RFC 7591), authorization code with PKCE (S256), refresh tokens.
3. `gx_…` API keys keep working on `/mcp` exactly as today.
4. A connection obeys the same rules as an API key: a suspended account, "log out everywhere" (`users.sessions_valid_after`) and account deletion cut it off.
5. A user sees their connected apps in **Settings › Connected apps** and can disconnect any of them, which stops that app at once.
6. The OAuth protocol work (authorize, token, registration, PKCE, codes, refresh rotation) is done by the [`oidc-provider`](https://github.com/panva/node-oidc-provider) library, not by our own code.

## Flow

```mermaid
sequenceDiagram
  participant U as User browser
  participant C as MCP client (Claude)
  participant M as gx /mcp
  participant A as gx /oidc (oidc-provider)
  participant W as gx dashboard /connect
  C->>M: POST /mcp (no token)
  M-->>C: 401 WWW-Authenticate resource_metadata
  C->>M: GET /.well-known/oauth-protected-resource
  M-->>C: resource + authorization_servers
  C->>A: GET /.well-known/oauth-authorization-server/oidc
  A-->>C: endpoints, S256, registration_endpoint
  C->>A: POST /oidc/reg
  A-->>C: client_id
  U->>A: GET /oidc/auth (code_challenge, resource)
  A-->>U: 302 /oidc/interaction/uid
  alt logged in and already approved
    U->>A: interaction finishes by itself
  else needs login or Allow
    A-->>U: 302 dashboard /connect/uid
    U->>W: log in if needed, tap Allow
    W->>A: POST /oidc/interaction/uid/confirm
    A-->>W: redirectTo
    U->>A: GET resume URL
  end
  A-->>U: 302 client callback with code
  C->>A: POST /oidc/token (code + code_verifier)
  A-->>C: access_token 1 h + refresh_token
  C->>M: POST /mcp Bearer access_token
  M-->>C: tool result
  C->>A: POST /oidc/token (refresh_token)
  A-->>C: new access_token + new refresh_token
```

## Decisions

| Decision | Why |
| --- | --- |
| gx is its own authorization server, using `oidc-provider` (panva), pinned to an exact 9.x version in `apps/server/package.json`. | There is no external identity provider: users log in with gx email and password. `oidc-provider` is mature, implements PKCE, registration, resource indicators and refresh rotation, and can be mounted in an existing server. Writing these ourselves is where the security bugs would be. |
| The provider is mounted inside the existing API server (role `api`) under `/oidc`. Issuer: `${PUBLIC_API_URL}/oidc`. | One deployment, one database, and the provider can read the gx session cookie, which lives on the API host. |
| Open Dynamic Client Registration (`POST /oidc/reg`) with no initial access token. Any MCP client may register. | The user chose "any MCP client". Registration alone grants nothing: every connection still needs the user to log in and tap Allow. |
| Registered `redirect_uris` must be `https://` URLs, or `http://localhost`, `http://127.0.0.1` or `http://[::1]` with any port. Anything else is rejected with `invalid_redirect_uri`. | Blocks plain-http redirects to other hosts, while allowing desktop and CLI clients that use a loopback redirect. |
| CIMD (Client ID Metadata Documents) is not built now. | Claude falls back to DCR when the server doesn't advertise CIMD (Claude connector docs). It's a follow-up once library support is confirmed. |
| One scope, `mcp`, which allows every MCP tool. `openid` and `offline_access` are also accepted. | A connection can do what an API key can. Finer scopes have no use yet. |
| Tokens are bound to the resource `${PUBLIC_API_URL}/mcp` (RFC 8707 `resource` parameter, the library's resource indicators feature). A token for any other audience is rejected at `/mcp`. | Required by the MCP authorization spec, and stops a token minted for something else from being replayed against `/mcp`. |
| Access tokens are **opaque** and looked up in the database on each `/mcp` call. | Disconnecting takes effect on the next call, with no signing-key handling on the resource side. One indexed lookup per call is cheap. |
| Lifetimes: access token 1 hour; refresh token 90 days, rotated on every use, so a connection lasts while it is used at least once every 90 days; authorization code 60 seconds, single use; interaction 10 minutes. | The user chose 1 h / 90 d. |
| Reuse of an already rotated refresh token revokes the whole grant. | Standard refresh-token theft detection (OAuth 2.1 §4.3.1). |
| Login is the existing gx session (`gx_session` cookie, `requireUser`). The provider's own login session is not relied on: every interaction checks the gx session. | One login system. Logging out of the dashboard also stops new approvals. |
| The Allow screen is skipped when the user already has an active grant for the same client covering the requested scopes. | The user chose "skip if already approved". |
| The Allow screen is a dashboard page (`${APP_URL}/connect/:uid`) behind `RequireAuth`. It talks to the API through `/oidc/interaction/:uid/*` JSON routes. | Reuses the dashboard's login redirect, styles and components. The routes must sit under `/oidc/interaction/:uid` because the library's interaction cookie is scoped to that path. |
| `/oidc/interaction/*` answers credentialed CORS requests from the same origins as `/api/*`. | The dashboard may be on `app.<domain>` while the API is on `api.<domain>` (`app.ts`). |
| `/mcp` accepts both: a bearer starting with `gx_` goes down the existing API key path, anything else is treated as an OAuth access token. | Keeps API keys unchanged with no new header or endpoint. |
| A connection is cut off when the user is suspended, when the token was issued before `users.sessions_valid_after`, when the grant is deleted, or when the user is deleted. | Goal 4: the same rules as sessions and API keys. |
| OAuth state lives in one generic table, `oidc_payloads`, through a Drizzle-based adapter. | `oidc-provider`'s adapter interface is one key-value store per model. One table with a few indexed columns covers every model. |
| `/oidc/reg` is rate-limited to 30 requests per hour per IP; `/oidc/token` to 120 per minute per IP. | Open registration and token endpoints need abuse limits. The library has none of its own. |
| Signing keys come from a new `OIDC_JWKS` setting (a private JWKS as JSON), required in production. Development and tests generate a key at boot. Cookie keys derive from `JWT_SECRET`. | The library needs a signing key for ID tokens even though `/mcp` doesn't use them. Same pattern as `MASTER_KEYS`. |

## Non-goals

- CIMD client registration.
- Fine-grained scopes (read-only, per-repo, per-tool).
- Using gx as a "Log in with gx" identity provider for other websites.
- Replacing or deprecating `gx_` API keys.
- Admin tools for listing or deleting registered clients, or a cleanup job for clients nobody uses.
- Changing the MCP tools themselves.
- OAuth for `/api/*`, `/runner/*` or anything other than `/mcp`.

## User stories

- As a gx user on my phone, I add gx as a connector in the Claude app, log in, tap Allow, and ask Claude to start a run.
- As a gx user who already approved Claude, I reconnect it after removing it in Claude, and I'm not asked to tap Allow again.
- As a gx user, I see which apps are connected and when each was last used, and I disconnect one I don't use anymore.
- As a gx user who clicks "log out everywhere" or changes my password, every connected app has to be approved again.
- As a gx user with an existing `gx_` API key in Claude Code, nothing changes for me.
- As an operator, I can suspend an account and its connected apps stop working on their next call.

## Requirements

### Configuration (`apps/server/src/config.ts`)

- New `OIDC_JWKS`: optional JSON, a JWKS `{ "keys": [ … ] }` holding at least one private RSA or EC signing key.
  - When `NODE_ENV=production` and it is unset: throw `ConfigError('OIDC_JWKS must be set in production: a private JWKS as JSON.')`.
  - When it isn't valid JSON or has no keys: throw `ConfigError('OIDC_JWKS must be a JSON object like {"keys":[…]} with at least one private key.')`.
  - Development and test: when unset, generate one RS256 key at boot.
- Add `generateOidcJwksJson()` next to `generateMasterKeysJson()`.
- Add `OIDC_JWKS` to `docs/deployment.md`, with how to generate it.
- Cookie signing keys for the provider: `[`${JWT_SECRET}:oidc-cookies`]`.

### Database (`packages/db`)

- New schema file `packages/db/src/schema/oauth.ts`, exported from `schema/index.ts`, and the next numbered migration in `packages/db/migrations/`.
- Table `oidc_payloads`:

  | column | type | notes |
  | --- | --- | --- |
  | `model` | text, not null | `oidc-provider` model name: `Client`, `Grant`, `AccessToken`, `RefreshToken`, `AuthorizationCode`, `Interaction`, `Session`, … |
  | `id` | text, not null | the library's id |
  | `payload` | jsonb, not null | |
  | `grant_id` | text, null | from `payload.grantId` |
  | `uid` | text, null | from `payload.uid` |
  | `user_code` | text, null | from `payload.userCode` |
  | `user_id` | uuid, null | from `payload.accountId`; FK `users.id` `on delete cascade` |
  | `expires_at` | timestamptz, null | `now + expiresIn` |
  | `consumed_at` | timestamptz, null | |
  | `last_used_at` | timestamptz, null | used for `Grant` rows only |
  | `created_at` | timestamptz, not null, default now | |

  Primary key `(model, id)`. Indexes on `(model, grant_id)`, `(model, uid)`, `(model, user_code)` and `(model, user_id)`.
- Expired rows are deleted by an hourly graphile-worker cron job, `oidc_payloads_cleanup`: `delete … where expires_at < now()`.
- Document the table in `docs/data_models.md`.

### Adapter (`apps/server/src/modules/oauth/adapter.ts`)

- A class implementing the `oidc-provider` adapter interface over `deps.db`: `upsert`, `find`, `findByUid`, `findByUserCode`, `consume`, `destroy`, `revokeByGrantId`.
- `find` returns `undefined` for rows past `expires_at`.
- `consume` sets `consumed_at` and writes `consumed` (epoch seconds) into the payload.
- `revokeByGrantId(grantId)` deletes every row of that adapter's model with that `grant_id`.

### Provider (`apps/server/src/modules/oauth/provider.ts`)

- `createOidcProvider(deps)` builds the `Provider` with:
  - issuer `${PUBLIC_API_URL}/oidc`, the adapter, `findAccount`, `jwks` from config, cookie keys, and `proxy = true`
  - `pkce.required: () => true`, S256 only
  - `features.registration: { enabled: true }`; `features.revocation`; `features.resourceIndicators` with `defaultResource` → `${PUBLIC_API_URL}/mcp`, `useGrantedResource` → `true`, and `getResourceServerInfo` returning `{ scope: 'mcp', audience: '${PUBLIC_API_URL}/mcp', accessTokenFormat: 'opaque', accessTokenTTL: 3600 }` for that resource only (any other resource → `invalid_target`)
  - `scopes: ['openid', 'offline_access', 'mcp']`
  - `ttl`: `AccessToken` 3600, `AuthorizationCode` 60, `Interaction` 600, `RefreshToken` 90 days, `Grant` 90 days (extended to now + 90 days on each refresh). `Session` is 10 minutes, since the gx session is the real login.
  - `rotateRefreshToken: true`; `issueRefreshToken` always true for clients with the `refresh_token` grant
  - `interactions.url: (ctx, i) => `/oidc/interaction/${i.uid}``
  - `clientDefaults`: `grant_types: ['authorization_code', 'refresh_token']`, `response_types: ['code']`, `token_endpoint_auth_method: 'none'`
  - registration validation of `redirect_uris` as in Decisions, via `extraClientMetadata` or the `registration` policy hook. Error: `invalid_redirect_uri`, description `Redirect URIs must use https, or http on localhost.`
- `findAccount(ctx, id)` loads the `users` row and returns `undefined` for an unknown or suspended user. Claims: `{ sub: toApiId('usr', id), email }`.
- Reuse of a rotated refresh token destroys the grant (the library's `rotateRefreshToken` behaviour plus `Grant.destroy`).

### Routes (`apps/server/src/modules/oauth/routes.ts`, registered in `modules/index.ts`)

- **Mount.** In an encapsulated Fastify plugin:
  - Register a pass-through content-type parser for `*`, so the library reads the raw body itself.
  - Forward `/oidc/*` (all methods) except `/oidc/interaction/*` with `reply.hijack()` and `provider.callback()(req.raw, reply.raw)`.
  - Rate limits as in Decisions, via `@fastify/rate-limit` route config.
- **Protected resource metadata.** `GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-protected-resource/mcp` return:
  ```json
  { "resource": "<PUBLIC_API_URL>/mcp",
    "authorization_servers": ["<PUBLIC_API_URL>/oidc"],
    "scopes_supported": ["mcp"],
    "bearer_methods_supported": ["header"],
    "resource_name": "gx Cloud" }
  ```
- **Authorization server metadata.** `GET /.well-known/oauth-authorization-server/oidc` and `GET /.well-known/oauth-authorization-server` return the provider's discovery document, the same JSON as `/oidc/.well-known/openid-configuration`. It must include `code_challenge_methods_supported: ["S256"]` and `registration_endpoint`.
- **`GET /oidc/interaction/:uid`:**
  - Calls `provider.interactionDetails`. Unknown or expired: render the dashboard's error by redirecting to `${APP_URL}/connect/expired`.
  - If the gx session is valid (`readSession` plus the same checks as `requireUser`) and an existing `Grant` for this user and client covers the requested scopes and resource, finish the interaction at once (`login` + `consent` with that grant id) and redirect to the resume URL.
  - Otherwise 302 to `${APP_URL}/connect/:uid`.
- **`GET /oidc/interaction/:uid/details`** (JSON, credentialed CORS, `requireUser`) returns `200 { clientName, clientUri: string | null, redirectHost, scopes: string[], email }`. `clientName` defaults to `"An MCP app"` when the client sent none. `redirectHost` is the host of the `redirect_uri`.
- **`POST /oidc/interaction/:uid/confirm`** (`requireUser`):
  - Creates or extends a `Grant` for `{ accountId: user.id, clientId }` with scopes `mcp` (plus `openid`/`offline_access` if requested) and the `/mcp` resource.
  - Calls `provider.interactionResult` with `login: { accountId }` and `consent: { grantId }`.
  - Returns `200 { redirectTo }`.
- **`POST /oidc/interaction/:uid/abort`** (`requireUser`) returns `200 { redirectTo }` with result `{ error: 'access_denied', error_description: 'The user declined.' }`.
- Interaction errors:
  - Expired or unknown uid: `404 interaction_expired` "This connection request expired. Start again from your app."
  - Not logged in: `401 not_logged_in` (existing).
  - Suspended: `403 account_suspended` (existing).
- `app.ts` CORS delegator: also allow credentialed requests to paths starting with `/oidc/interaction/` from the same origins as `/api/*`.

### `/mcp` authentication (`apps/server/src/lib/auth.ts`, `apps/server/src/mcp/*`)

- New `requireMcpAuth(req, deps)` returns `{ user, auth }`, where `auth` is `{ kind: 'api_key', apiKey }` or `{ kind: 'oauth', grantId, clientId }`.
  - Bearer missing: `401 invalid_api_key` (existing message).
  - Bearer starts with `gx_`: the existing `requireApiKey` logic, unchanged.
  - Otherwise, `provider.AccessToken.find(token)`. Reject with `401 invalid_token` "This connection expired or was disconnected. Reconnect gx in your app." when:
    - it's missing or expired
    - its audience isn't `${PUBLIC_API_URL}/mcp`, or its scope lacks `mcp`
    - its grant no longer exists
    - the user is gone
    - its `iat` is before `users.sessions_valid_after`
  - A suspended user: `403 account_suspended`.
  - Set `oidc_payloads.last_used_at` on the grant row at most once a minute.
- Every `401` from `/mcp` carries `WWW-Authenticate: Bearer resource_metadata="${PUBLIC_API_URL}/.well-known/oauth-protected-resource"`, plus `, error="invalid_token"` when a non-`gx_` token was rejected.
- `ToolContext` (`mcp/tool.ts`): replace `apiKey: ApiKeyRow` with `auth` as above. Update tools and specs that read `ctx.apiKey`.

### Connected apps API

- Contracts in `packages/contracts/src/connected-apps.ts`, exported from the index:
  ```ts
  ConnectedAppDto = { id: string; clientName: string; clientUri: string | null;
                      connectedAt: string; lastUsedAt: string | null }
  ListConnectedAppsResponse = { items: ConnectedAppDto[] }
  ```
  - `id` is the library's grant id.
  - `connectedAt` is the grant row's `created_at`.
  - Items are sorted by `lastUsedAt` (falling back to `connectedAt`), newest first.
- `GET /api/v1/connected-apps` (`requireUser`) lists the user's grants.
- `DELETE /api/v1/connected-apps/:id` (`requireUser`):
  - Revokes the grant: destroys the `Grant` and calls `revokeByGrantId` for `AccessToken`, `RefreshToken` and `AuthorizationCode`.
  - Returns `204`.
  - For another user's grant or an unknown id: `404 connected_app_not_found` "This app isn't connected anymore."

### Dashboard (`apps/client`)

- **Route `/connect/:uid`** in `router.tsx`, inside `RequireAuth`, rendered with the auth-page layout (`AuthLayout`).
  - Heading: `Connect {clientName} to gx?`
  - Body: `{clientName} wants to use gx Cloud as {email}: start and continue runs, check their status and answer questions. It can do everything an API key can.`
  - Small print: `You'll be sent back to {redirectHost}.`
  - Buttons: **Allow** (primary) and **Cancel**. Each calls confirm or abort, then sets `window.location.href = redirectTo`.
  - `interaction_expired`: show `This connection request expired. Start again from your app.` with no buttons.
- **Route `/connect/expired`**: the same expired message.
- **Settings › Connected apps.** A new section `ConnectedAppsSection` in `Sections.tsx`, with id `connected-apps` and label `Connected apps`, placed after **Connect your agent** in `SETTINGS_SECTIONS`.
  - One row per app: name, `Connected {D MMM YYYY}`, `Last used {relative time}` or `Never used`, and a **Disconnect** button.
  - Disconnect asks for confirmation in the page (no `confirm()`): `Disconnect {clientName}? It will need your approval to connect again.` with **Disconnect** and **Keep**.
  - Empty state: `No apps connected. To use gx from Claude on the web, desktop or phone, add a custom connector with this URL:` followed by a `CopyField` with `${PUBLIC_API_URL}/mcp`.
- API hooks in `apps/client/src/api/connected-apps.ts` and `apps/client/src/api/oauth.ts`, following the existing `api-keys.ts` pattern.

### Tests

- Server specs next to the code (`apps/server/src/modules/oauth/*.spec.ts`), using `createTestDeps` and `buildApp`.
- One end-to-end spec, `apps/server/test/e2e/mcp-oauth.e2e.spec.ts`, that drives the whole flow over HTTP:
  - metadata
  - registration
  - `/oidc/auth` with PKCE
  - the interaction, with a session from `signUpAndLogIn`
  - confirm
  - resume
  - the code at the callback
  - the token exchange
  - `tools/call whoami` on `/mcp`
  - a refresh
- Client specs for the connect page and the Connected apps section, following `ApiKeys.spec.tsx`.
- `pnpm test` and `pnpm typecheck` pass.

## Acceptance criteria

### Discovery and registration

- [ ] `POST /mcp` with no `Authorization` returns `401` and `WWW-Authenticate: Bearer resource_metadata="<PUBLIC_API_URL>/.well-known/oauth-protected-resource"`.
- [ ] `GET /.well-known/oauth-protected-resource` returns `200` with `resource` = `<PUBLIC_API_URL>/mcp` and `authorization_servers` = `["<PUBLIC_API_URL>/oidc"]`.
- [ ] `GET /.well-known/oauth-authorization-server/oidc` returns `200` with `issuer` = `<PUBLIC_API_URL>/oidc`, `code_challenge_methods_supported` containing `S256`, and a `registration_endpoint`.
- [ ] `POST /oidc/reg` with `redirect_uris: ["https://claude.ai/api/mcp/auth_callback"]` and `token_endpoint_auth_method: "none"` returns `201` with a `client_id`.
- [ ] `POST /oidc/reg` with `redirect_uris: ["http://evil.example/cb"]` returns `400` `invalid_redirect_uri`. With `http://localhost:33418/callback` it returns `201`.
- [ ] The 31st `POST /oidc/reg` from one IP within an hour returns `429`.

### Authorization

- [ ] `GET /oidc/auth` without `code_challenge` is rejected with a redirect that carries `error=invalid_request`.
- [ ] `GET /oidc/auth` with a `resource` other than `<PUBLIC_API_URL>/mcp` is rejected with `error=invalid_target`.
- [ ] A user with no gx session who opens the auth URL lands on `/connect/:uid`, is sent to `/login`, and after logging in comes back to `/connect/:uid` showing `Connect Claude to gx?`.
- [ ] Tapping **Allow** redirects the browser to the client's `redirect_uri` with `code` and the original `state`.
- [ ] Tapping **Cancel** redirects to the `redirect_uri` with `error=access_denied`.
- [ ] A second authorization by the same user for the same client, with an active grant, reaches the `redirect_uri` with a `code` without showing `/connect/:uid`.
- [ ] Opening `/connect/:uid` after the interaction expired (10 minutes) shows `This connection request expired. Start again from your app.`

### Tokens

- [ ] `POST /oidc/token` with the code and the right `code_verifier` returns `access_token`, `token_type: "Bearer"`, `expires_in: 3600` and a `refresh_token`.
- [ ] The same code used twice fails the second time with `invalid_grant`. A wrong `code_verifier` fails with `invalid_grant`. A code older than 60 seconds fails with `invalid_grant`.
- [ ] `grant_type=refresh_token` returns a new access token and a new refresh token, and the old refresh token then fails with `invalid_grant`.
- [ ] Reusing a rotated refresh token also makes the newest access token fail on `/mcp` with `401 invalid_token`.

### Using `/mcp`

- [ ] `tools/call whoami` on `/mcp` with the OAuth access token returns the user's `userId` and `email`.
- [ ] `/mcp` with a `gx_` API key behaves exactly as before. The existing `mcp.spec.ts` passes unchanged, apart from the `ctx.auth` rename.
- [ ] An access token older than 1 hour gets `401` with `error="invalid_token"` in `WWW-Authenticate`.
- [ ] After `logOutEverywhere`, the user's existing access token gets `401 invalid_token`.
- [ ] For a suspended user the access token gets `403 account_suspended`. In the interaction, `/connect/:uid` shows the suspended message and no **Allow** button.
- [ ] After the user is deleted, their `oidc_payloads` rows are gone.

### Connected apps

- [ ] `GET /api/v1/connected-apps` lists the grant with `clientName: "Claude"`, `connectedAt` set, and `lastUsedAt` set after one `/mcp` call.
- [ ] Settings shows **Connected apps** after **Connect your agent**, with a row `Claude · Connected … · Last used …` and **Disconnect**.
- [ ] Disconnecting asks `Disconnect Claude? It will need your approval to connect again.` After confirming, the row disappears, `DELETE /api/v1/connected-apps/:id` returned `204`, the access token gets `401 invalid_token`, and the refresh token fails with `invalid_grant`.
- [ ] `DELETE /api/v1/connected-apps/:id` for another user's grant returns `404 connected_app_not_found`.
- [ ] With no grants, the section shows the empty state with `<PUBLIC_API_URL>/mcp` in a copy field.

### Operations

- [ ] Starting with `NODE_ENV=production` and no `OIDC_JWKS` fails with `OIDC_JWKS must be set in production: a private JWKS as JSON.`
- [ ] The `oidc_payloads_cleanup` job deletes rows whose `expires_at` has passed and keeps the rest.
- [ ] `pnpm typecheck` and `pnpm test` pass.
