# gx Cloud

> **Status: released as is, not actively developed.** Issues and pull requests may not get an
> answer. The engine it is built on, [graph-execution](https://github.com/romm0109/graph-execution),
> is a separate project.

gx Cloud runs `graph-execution` for you in the cloud. Your coding agent gives it a PRD and your
GitHub repos over MCP (`start_run`). It plans the work, builds it in isolated sandboxes with Claude
Code or Codex, and opens the pull requests. The dashboard follows each run, answers its questions
and holds your settings.

The repo is a pnpm + Nx monorepo: `apps/server` (API, worker and egress gateway in one process),
`apps/runner` (runs inside each sandbox), `apps/client` (the dashboard), and shared code in
`packages/`.

## Quick start

```bash
pnpm install
pnpm dev
```

Dashboard on http://localhost:4200, API on http://localhost:3000. No Docker, real GitHub or
Anthropic account is needed: `pnpm dev` uses an embedded Postgres and fakes. [`TESTING.md`](TESTING.md)
has everything else: signing up, fake GitHub, real runs, and how to try each run behaviour.

**On a Mac:** if you see `posix_spawnp failed`, `node-pty`'s helper was installed without its
executable bit. Fix it with
`chmod +x node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds/darwin-*/spawn-helper`.
CI runs on Linux; six `runner` tests are known to fail on macOS.

## Sandbox providers

Each run's work happens in sandboxes. `SANDBOX_PROVIDER` picks where they run:

| Provider | What | Used for |
| --- | --- | --- |
| `local` (default) | the runner as a plain process on your machine | `pnpm dev` with the fake engine, most tests |
| `docker` | one container per sandbox from the runner image | real runs in development, the e2e suite |
| `ecs` | one AWS ECS Fargate task per sandbox: its own micro-VM, private subnet, no internet route | production |

Production refuses a provider that doesn't isolate sandboxes in a VM and enforce their outbound
network and lifetime, unless `ALLOW_UNSAFE_SANDBOXES=true`. At most `MAX_SANDBOXES` sandboxes (20)
run at once; other runs wait in a queue. `pnpm dev` runs with `MAX_SANDBOXES=0` (no cap).

## Docs

- [`docs/deployment.md`](docs/deployment.md): how production is hosted (AWS, `deploy/aws`) and deployed.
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
- `deploy/aws/envs/production.tfvars` holds placeholders. AWS resources cost money even when idle.

`docs/prd/` and `docs/grill/` are the original specs and decision logs, kept as history. They can
differ from the code, and they mention tickets and files that aren't public.

## License

[MIT](LICENSE)
