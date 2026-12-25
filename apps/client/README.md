# apps/client — gx Cloud dashboard

React 19 + Vite, React Router and TanStack Query. The design it started from is in
`docs/design/dashboard/`. Every screen reads the server's API (`src/api/`); in dev the Vite server
proxies `/api` to the server (`GX_DEV_API_URL`, default `http://localhost:3000`), so run `pnpm dev`
from the repo root to get both. Two places still read sample data from `src/data/mock.ts`: the
sample questions on the question page, and the run count in the delete-account dialog in Settings.

Runs are started from a coding agent over MCP (`start_run`); the dashboard watches them, answers
questions and holds the settings.

```sh
pnpm --filter @graph-execution-cloud/client dev    # http://localhost:4200
pnpm --filter @graph-execution-cloud/client build
```

In production it is static files on Cloudflare Workers (`wrangler.jsonc`), built with
`VITE_API_URL` pointing at the API.

## Routes

The full list is `src/router.tsx`.

| Route | Screen |
| --- | --- |
| `/` | Landing page, for everyone |
| `/home` | Redirect: onboarding until it is done, then the runs |
| `/signup`, `/signup/email`, `/login`, `/check-email`, `/verify`, `/reset`, `/reset/sent`, `/reset/new` | Auth |
| `/signup-review` | The owner approves or rejects a sign-up from their email (invite-only sign-up) |
| `/terms`, `/privacy` | Legal pages |
| `/connect/:uid`, `/connect/expired` | Allow an MCP app to connect (OAuth consent) |
| `/onboarding` | Setup checklist after sign-up |
| `/runs` (`?filter=active\|needs\|finished`) | Runs list |
| `/runs/:runId` | Run page; phone layout below 720 px |
| `/runs/:runId/tasks/:seq` | Full-screen task view on a phone |
| `/runs/:runId/questions/:questionId` | Question form (`?state=sent\|followup\|answered\|expired` previews the sample questions) |
| `/notifications` (+ bell dropdown in the app bar) | Notifications |
| `/usage` | Active runs and working time by day |
| `/settings`, `/settings/repos/:owner/:repo` | Settings, repo detail |
| `/dev/emails` | Email template previews (local development only) |

Theme follows the system; the app-bar button cycles system → light → dark.
