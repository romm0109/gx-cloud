# gx Cloud

> **Status: released as is, not actively developed.** Issues and pull requests may not get an
> answer. The engine it is built on, [graph-execution](https://github.com/romm0109/graph-execution),
> is a separate project.

**Send a spec from your coding agent, get pull requests back.**

You write a PRD (a short product spec) and tell Claude Code or Codex to build it with gx Cloud.
gx Cloud then:

1. **Plans** the work and splits it into a graph of tasks.
2. **Builds** the tasks with AI agents, in parallel where it can, in isolated sandboxes.
3. **Checks** the result with reviewer, tester and fixer agents.
4. **Opens pull requests** on your GitHub repos, with a recorded demo when it can make one.

You follow all of it on a web dashboard.

### What's different: the arbiter

When an agent finds that the spec doesn't fit the code, it stops and explains why instead of
guessing. Only the work that depends on that problem waits. A separate agent, the **arbiter**, then
decides what it is allowed to decide, or asks you a short question. The pull request records each
decision and who made it.

### How it fits together

```mermaid
flowchart LR
  A["Your coding agent"] -- "PRD over MCP" --> S["Server"]
  B["Dashboard"] <--> S
  S --> DB[("Postgres")]
  S -- "starts" --> X["Sandboxes: runner + AI agents"]
  X -- "progress, finished code" --> S
  S -- "pull requests" --> G["GitHub"]
```

| Folder | What it is |
| --- | --- |
| `apps/server` | API, background worker and egress gateway, in one process |
| `apps/runner` | the program that runs inside each sandbox |
| `apps/client` | the dashboard (React) |
| `packages/` | shared code: database schema, API contracts, test helpers |
| `deploy/` | OpenShift manifests, and deploy scripts |

## Run it on your machine

You need **Node.js 22 or newer**, **pnpm** and **git**. This mode uses fakes for GitHub and the AI
providers, so you need no accounts or keys, and it costs nothing.

```bash
git clone https://github.com/romm0109/gx-cloud.git
cd gx-cloud
pnpm install
pnpm dev
```

1. Open http://localhost:4200/signup and create an account. Any email works, with a password of at
   least 12 characters.
2. No email is really sent. Get your verification link with this command, and open it:

   ```bash
   tail -n 1 .data/outbox.jsonl | node -e 'process.stdin.on("data", d => console.log(JSON.parse(d).text.match(/http\S+?(?=\.?\s|\.?$)/)[0]))'
   ```

3. Log in and connect GitHub. It signs you in to a fake GitHub with two sample repos, `acme/api` and
   `acme/web`. Select them.
4. In **Settings › AI access**, save the fake key `sk-ant-valid-dev-0000000000000000`.
5. Create an API key, then use **Connect your agent** in Settings to connect Claude Code or Codex.
   Install the `/gx-prd` skill from the same place.
6. Ask your agent to write a PRD with `/gx-prd`, then to build it in `acme/api` with gx Cloud.
   `/gx-prd` matters: a PRD without the required sections (Goals, User stories, Test plan and so on)
   is refused.
7. Follow the run on the dashboard. The agents are fakes here, so the run finishes in seconds and
   its pull request holds sample changes, not your feature.

To start over, stop `pnpm dev` and delete the `.data` folder.

**On a Mac:** if you see `posix_spawnp failed`, `node-pty`'s helper was installed without its
executable bit. Fix it with
`chmod +x node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds/darwin-*/spawn-helper`.
CI runs on Linux; six `runner` tests are known to fail on macOS.

## Run it for real

This uses real AI agents on your real repos, and **uses your AI plan or API credit**. You also need
Docker.

1. Create an OAuth App on GitHub (Settings › Developer settings › OAuth Apps) with the callback URL
   `http://localhost:4200/api/v1/github/callback`.
2. Put your settings in a `.env` file in the project folder. Git ignores it.

   ```bash
   SANDBOX_PROVIDER=docker
   ENGINE=real
   GITHUB_MODE=real
   GITHUB_CLIENT_ID=your-client-id
   GITHUB_CLIENT_SECRET=your-client-secret
   PUBLIC_API_URL=http://localhost:4200
   ```

3. Build the sandbox image once, then start:

   ```bash
   pnpm sandbox:image
   pnpm dev
   ```

Docker sandboxes don't restrict the agents' internet access; only the OpenShift setup does. Use repos you
trust. [`TESTING.md`](TESTING.md) covers real runs and every test scenario in detail.

## Sandbox providers

Each run's work happens in sandboxes. `SANDBOX_PROVIDER` picks where they run:

| Provider | What | Used for |
| --- | --- | --- |
| `local` (default) | the runner as a plain process on your machine | `pnpm dev` with the fake engine, most tests |
| `docker` | one container per sandbox from the runner image | real runs in development, the e2e suite |
| `openshift` | one pod per sandbox, whose only way out is the server | hosting it |

Production refuses a provider that doesn't isolate sandboxes in a VM and enforce their outbound
network and lifetime, unless `ALLOW_UNSAFE_SANDBOXES=true`. On OpenShift that needs Kata
containers; plain pods need the override. At most `MAX_SANDBOXES` sandboxes (20)
run at once; other runs wait in a queue. `pnpm dev` runs with `MAX_SANDBOXES=0` (no cap).

## Host it on OpenShift

The server, the dashboard, Postgres and the sandboxes run on one cluster, and the images are built
there. After the one-time setup, a deploy is one command:

```bash
pnpm deploy:openshift
```

[`deploy/openshift/README.md`](deploy/openshift/README.md) is the step-by-step guide: what the
cluster needs, the GitHub app, settings and secrets, updates, backups, and what isolates a sandbox.

It also works with a **GitLab of your own** instead of GitHub, with an **AI model of your own** that speaks
Anthropic's Messages API, and in a network without internet: see "GitLab, your own AI model, and a
network without internet" in that guide.

## Docs

- [`TESTING.md`](TESTING.md): running it locally, in detail.
- [`deploy/openshift/README.md`](deploy/openshift/README.md): hosting it on OpenShift, step by step.
- [`docs/deployment.md`](docs/deployment.md): every setting, and how the server behaves in production.
- [`docs/architecture.md`](docs/architecture.md): the parts of the system and how a run moves through them.
- [`docs/runs.md`](docs/runs.md): run statuses, deadlines, sandboxes, the queue.
- [`AGENTS.md`](AGENTS.md): how to check your work in this repo (targeted tests, typecheck).

## Before you host it for other people

- Read the terms of the AI providers you use. In subscription mode a run signs in with the user's
  own Claude or ChatGPT plan, and a relay lets the run's other sandboxes use that login
  ([`docs/architecture.md`](docs/architecture.md)). Check that your use is allowed, or offer API
  keys only.
- Replace the terms, privacy policy and contact address (`apps/client/src/pages/legal/`,
  `CONTACT_EMAIL` in `packages/shared/src/index.ts`) with your own.
- `deploy/openshift/app/config.env` holds placeholders. Sign-up is open until you set
  `SIGNUP_APPROVAL_EMAIL`.

`docs/prd/` and `docs/grill/` are the original specs and decision logs, kept as history. They can
differ from the code, and they mention tickets and files that aren't public.

## License

[MIT](LICENSE)
