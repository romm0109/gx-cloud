# The gx Cloud server (the monolith: roles api, worker and egress). Production runs it on AWS ECS
# Fargate (deploy/aws, docs/deployment.md); the legacy Fly.io setup (deploy/fly) builds it too.
# Build from the repo root:  docker build -f apps/server/Dockerfile .

# ---- build: install the workspace, build the server and its packages, deploy to /out ----
FROM node:22-slim AS build
ENV NX_DAEMON=false \
    NX_NO_CLOUD=true \
    CI=true
# The install covers the whole workspace, so it compiles the runner's node-pty (no linux-x64
# prebuild): node-gyp needs Python and a C++ toolchain. Build stage only; the runtime image has none.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /repo

# Manifests first, so the install layer is cached until a dependency changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml nx.json tsconfig.json tsconfig.base.json ./
# The engine tarball the runner and the client depend on (`file:../../graph-execution-2.0.8.tgz`).
COPY graph-execution-2.0.8.tgz ./
COPY apps/client/package.json apps/client/
COPY apps/runner/package.json apps/runner/
COPY apps/server/package.json apps/server/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
COPY packages/testing/package.json packages/testing/
RUN pnpm install --frozen-lockfile

COPY apps/server apps/server
COPY apps/runner apps/runner
COPY packages packages
RUN pnpm nx run-many -t build -p server db contracts shared

# /out: the server's dist, its package.json and production node_modules, with the workspace
# packages (their dist, and db's migrations) copied in. The workspace doesn't inject workspace
# packages, so pnpm 10+ needs --legacy.
RUN pnpm --filter @graph-execution-cloud/server deploy --prod --legacy /out
# `migrate()` reads the Drizzle migrations from `../migrations` next to db's dist
# (packages/db/src/index.ts, MIGRATIONS_FOLDER). Make sure they're there: newer pnpm deploys
# already include them (hard-linked to these very files, so a second cp fails with "same file").
RUN DB="$(readlink -f /out/node_modules/@graph-execution-cloud/db)" \
 && if [ ! -f "$DB/migrations/meta/_journal.json" ]; then \
      mkdir -p "$DB/migrations" && cp -r packages/db/migrations/. "$DB/migrations/"; \
    fi \
 && test -f "$DB/migrations/meta/_journal.json" \
 && test -f "$DB/dist/index.js" && test -f /out/dist/main.js && test -f /out/dist/migrate.js

# ---- runtime ----
FROM node:22-slim AS runtime
# Workers clone and push branches with git. The Docker CLI starts sandboxes on DOCKER_HOST
# (the daemon runs elsewhere, on the self-hosted Docker host).
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates docker.io \
 && rm -rf /var/lib/apt/lists/*
RUN groupadd --system --gid 10001 gx \
 && useradd --system --uid 10001 --gid gx --create-home --home-dir /home/gx gx

# The Amazon RDS CA bundle (every region), so TLS to RDS verifies the server certificate
# (DATABASE_URL `sslmode=verify-full`, deploy/aws/README.md). Node trusts it on top of its own CAs;
# connections to other databases are unaffected.
ADD https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem /etc/ssl/certs/rds-global-bundle.pem
RUN chmod 644 /etc/ssl/certs/rds-global-bundle.pem
ENV NODE_EXTRA_CA_CERTS=/etc/ssl/certs/rds-global-bundle.pem

WORKDIR /app
COPY --from=build /out /app
# Local scratch space (console email outbox, fs store): the only place the server writes.
RUN mkdir -p /app/.data && chown gx:gx /app/.data

ENV NODE_ENV=production
USER gx
# 3000: API. 8080: gateway HTTP side (/anthropic, /git). 8081: gateway CONNECT proxy.
EXPOSE 3000 8080 8081
CMD ["node", "dist/main.js"]
