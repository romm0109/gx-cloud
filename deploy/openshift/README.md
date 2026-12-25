# Deploy gx Cloud on OpenShift

The server, the dashboard and Postgres run in one project (`gx`). Each sandbox is a pod in a second
project (`gx-sandboxes`), created when a run needs it and deleted afterwards. Everything is on one
address, for example `https://gx.apps.mycluster.example.com`.

```mermaid
flowchart LR
  U["Browser / coding agent"] -- "HTTPS" --> R["OpenShift router"]
  subgraph gx["project gx"]
    D["Dashboard"]
    S["Server"]
    P[("Postgres")]
  end
  subgraph sb["project gx-sandboxes"]
    X["Sandbox pods"]
  end
  R -- "/" --> D
  R -- "/api, /mcp, ..." --> S
  S --> P
  S -- "creates and deletes" --> X
  X -- "the only way out" --> S
  S --> E["GitHub, Anthropic, OpenAI"]
```

> These manifests are checked by tests that read them, but they haven't run on a real cluster yet.
> Expect to fix a detail or two on your first deploy.

## What you need

- An **OpenShift 4.14 or newer** cluster on x86-64 whose pods can reach the internet, with its
  **internal image registry** turned on and a **default storage class**. The images are built and
  kept in the cluster.
- **A cluster admin** for step 1. A user with the `admin` role in `gx` can do the rest.
- **Room.** The server and Postgres need little. Each sandbox reserves 2 CPUs and 4 GB, a build
  sandbox 4 CPUs and 16 GB, and each 20 GB of its node's disk. A small run needs one of each at the
  same time. The sizes are in [`app/config.env`](app/config.env). The node that builds the sandbox
  image needs about 40 GB free.
- On your computer: `oc`, `git`, Node.js 22 or newer and `pnpm`. No Docker.
- A **GitHub** account, and optionally a [Resend](https://resend.com) account for emails.

```bash
git clone https://github.com/romm0109/gx-cloud.git
cd gx-cloud
pnpm install
oc login https://api.mycluster.example.com:6443
```

## First deploy

### 1. Create the projects (cluster admin, once)

```bash
oc apply -k deploy/openshift/setup
```

This creates both projects, the image builds, the sandboxes' network rules, and the server's
permission to manage pods in `gx-sandboxes` only. It needs an admin because it creates projects and
gives permissions in them. Every pod runs under OpenShift's default policy (`restricted-v2`).

### 2. Create a GitHub OAuth App

Choose the address first. A name under your cluster's apps domain needs no DNS or certificate work:

```bash
oc get ingresses.config cluster -o jsonpath='{.spec.domain}'
```

If that prints `apps.mycluster.example.com`, use `https://gx.apps.mycluster.example.com`.

On GitHub open **Settings › Developer settings › OAuth Apps › New OAuth App**:

- Homepage URL: your address
- Authorization callback URL: your address followed by `/api/v1/github/callback`

Keep its client ID and a new client secret for the next steps.

### 3. Fill in the settings

Edit [`app/config.env`](app/config.env): at least `APP_URL`, `GITHUB_CLIENT_ID`, and the email
settings. The file explains each one. Three to decide on:

- **Email.** With Resend, set `EMAIL_FROM` to an address on a domain you verified there. Without it,
  see [Without an email service](#without-an-email-service).
- **Who can sign up.** Set `SIGNUP_APPROVAL_EMAIL` unless everyone who can open the address may use
  your cluster.
- **Isolation.** See [How sandboxes are isolated](#how-sandboxes-are-isolated).

### 4. Create the secrets

```bash
pnpm openshift:secrets
```

It writes random keys and a database password to `deploy/openshift/secrets/`, which git ignores. Open
`server.env` there and fill in `GITHUB_CLIENT_SECRET`, and `RESEND_API_KEY` if you use Resend. Then:

```bash
oc create secret generic gx-server -n gx --from-env-file=deploy/openshift/secrets/server.env
```

```bash
oc create secret generic gx-postgres -n gx --from-env-file=deploy/openshift/secrets/postgres.env
```

**Save `MASTER_KEYS` in your password manager.** Without it, the GitHub tokens and API keys in the
database can't be read, not even from a backup.

### 5. Deploy

```bash
pnpm deploy:openshift
```

It builds the three images in the cluster, starts Postgres, runs the migrations, then starts the
server and the dashboard. The sandbox image is large, so the first build is slow. At the end it
prints your address. Check that the server answers:

```bash
curl https://gx.apps.mycluster.example.com/health
```

Open the address, sign up, connect GitHub, and save an AI key in **Settings › AI access**. Then try
a small run.

## Changing things

| You changed | Run |
| --- | --- |
| Settings in `app/config.env`, or a manifest in `app/` | `pnpm deploy:openshift config` |
| The server's code, or anything in `packages/` | `pnpm deploy:openshift server` |
| The dashboard's code | `pnpm deploy:openshift dashboard` |
| The runner's code or its Dockerfile | `pnpm deploy:openshift runner` |
| Several of these | `pnpm deploy:openshift` |

The server and the dashboard are built **from the last commit**, so commit first. Settings are read
from the file as it is. Each deploy of the app runs the migrations first; if they fail, the server
isn't touched. A server deploy takes the API down for about a minute, and runs continue afterwards.

If a new version doesn't start, `pnpm deploy:openshift config` puts the last good images back. It
doesn't undo database migrations.

To change a secret, edit `secrets/server.env`, then:

```bash
oc create secret generic gx-server -n gx --from-env-file=deploy/openshift/secrets/server.env --dry-run=client -o yaml | oc replace -f -
```

```bash
oc rollout restart deployment/gx-server -n gx
```

Don't change the database password this way: Postgres keeps the one it started with.

### Without an email service

Set `EMAIL_MODE=console` and `ALLOW_CONSOLE_EMAIL=true`. No email is sent. The server writes each one
to a file instead, and you read the sign-up links there:

```bash
oc exec deployment/gx-server -n gx -- tail -n 3 /app/.data/outbox.jsonl
```

### Your own domain

Point a DNS record at the router, and set `APP_URL` and the OAuth App's callback URL to the new
address. The routes use the router's default certificate, which doesn't cover your domain: add yours
to every route in `app/routes.yaml`
([OpenShift docs](https://docs.redhat.com/en/documentation/openshift_container_platform/)).

### GitLab, your own AI model, and a network without internet

The same app runs inside an organization that has its own GitLab, model server and package registry.
Set these in `app/config.env` ([`docs/deployment.md`](../../docs/deployment.md) explains each):

| Setting | For example |
| --- | --- |
| `GIT_HOST`, `GITLAB_URL`, `GITLAB_CLIENT_ID` | `gitlab`, `https://gitlab.example.com`, the application's ID. The secret, `GITLAB_CLIENT_SECRET`, goes in `secrets/server.env`. |
| `ANTHROPIC_API_URL`, `AI_MODEL` | A server that speaks Anthropic's Messages API, and the model's name on it. Each user saves a key for it. |
| `INTERNAL_HOSTS` | `npm.example.com,pypi.example.com:8443`: hosts sandboxes may reach although their addresses are private. |
| `SANDBOX_ENV` | `{"npm_config_registry":"https://npm.example.com/"}` |
| `OPENSHIFT_SANDBOX_CA_CONFIGMAP` | A ConfigMap in `gx-sandboxes` with your CA certificates in `ca-bundle.crt`. |

In GitLab, create the application with the scope `api` and the callback URL
`<APP_URL>/api/v1/github/callback` (the path says `github` for both). GitLab users' primary email
must be confirmed.

The server needs your CA too: mount the certificates in its pod and set `NODE_EXTRA_CA_CERTS` and
`GIT_SSL_CAINFO` to the file. Models other than Claude are not tested or supported by Claude Code's
makers: expect weaker results, and try a small run first. Runtime versions that are not in the
sandbox image (Node 22, Python 3.12, Java 21, Ruby 3.4) can't be downloaded without internet.

## How sandboxes are isolated

Agents run code from your repos in the sandboxes. This is what stands between that code and the rest
of the cluster:

| | |
| --- | --- |
| **Network** | Nothing can connect to a sandbox. A sandbox can connect only to the server and the cluster's DNS. Calls to GitHub, AI providers and package registries go through the server's gateway, which refuses private addresses. |
| **Permissions** | Non-root, no Linux capabilities, no privilege escalation. Its service account has no role and its token isn't mounted. |
| **Size** | Fixed CPU, memory and disk, and at most `MAX_SANDBOXES` at once. |
| **Lifetime** | 48 hours at most. The pod ends by itself, even when the server is down. |

Two limits to know:

- **Plain pods share the node's Linux kernel.** A kernel bug could let code out of its sandbox. That
  is why `config.env` has to say `ALLOW_UNSAFE_SANDBOXES=true`, and why the server logs a warning at
  each start. It's reasonable for repos and people you trust. Otherwise, have an admin install the
  **OpenShift sandboxed containers** operator, then set `OPENSHIFT_SANDBOX_RUNTIME_CLASS=kata` and
  `ALLOW_UNSAFE_SANDBOXES=false`: each sandbox pod gets its own virtual machine.
- **DNS is open**, so code in a sandbox could leak small amounts of data through DNS lookups.

The rules need a network plugin that enforces egress policies. OpenShift's default,
OVN-Kubernetes, does. Anyone who can read pods in `gx-sandboxes` can see the sandboxes' short-lived
run tokens, so don't give people access to that project.

## Logs

```bash
oc logs deployment/gx-server -n gx --follow
```

```bash
oc get pods -n gx-sandboxes
```

`oc logs <pod> -n gx-sandboxes` shows a running sandbox. When a sandbox is deleted, the server first
saves its log on its own volume, in `/app/.data/sandboxes/<pod>.log`. Nothing removes old logs, demo
videos or checkpoints of runs you keep, so watch how full the volume gets.

## Backups

**Nothing is backed up by default.** This saves the database to a file on your computer:

```bash
oc exec gx-postgres-0 -n gx -- bash -c 'pg_dump -Fc "$POSTGRESQL_DATABASE"' > gx.dump
```

Also take snapshots of the volume `gx-server-data` if your storage supports them. It holds
checkpoints and demo videos. To use S3-compatible storage instead, set `OBJECT_STORE=s3` and the
`S3_*` variables ([`docs/deployment.md`](../../docs/deployment.md)). Sandboxes then need a way to the
storage: they go through the server's proxy, so it needs a public HTTPS address.

## When something goes wrong

| What you see | Likely cause |
| --- | --- |
| A build stays `New` or fails with `InvalidOutputReference` | The internal registry is off. An admin sets it up in `configs.imageregistry.operator.openshift.io/cluster`. |
| The runner build is evicted or runs out of space | Its node has too little free disk (about 40 GB). |
| `gx-postgres-0` stays `Pending` | There is no default storage class (`oc get storageclass`). |
| The migrations fail with `Refusing to start in production` | A setting or secret is missing. The message names it. |
| The server's log says `unable to validate against any security context constraint` | Something in the cluster changes the sandbox pods, or `gx-sandboxes` lost its default policy. `restricted-v2` is enough for them. |
| A sandbox pod stays `Pending` | No node has room. `oc describe pod <pod> -n gx-sandboxes` says what is missing. Lower the sizes in `config.env`. |
| Runs say the sandbox didn't say hello | The sandbox image took too long to pull, or the network rules block the server. Look at the pod's events. |
| GitHub says the redirect URI doesn't match | The OAuth App's callback URL isn't `<APP_URL>/api/v1/github/callback`. |

## Remove it

**This deletes the database and every file for good.** Back up first if you may want them.

```bash
oc delete project gx-sandboxes gx
```
