# The dashboard as a container: the static build behind nginx. Built for a server on the same host
# (no VITE_API_URL): something in front sends /api and the other API paths to the server, as the
# OpenShift routes do (deploy/openshift/app/routes.yaml).
# Build from the repo root:  docker build -f apps/client/Dockerfile .

FROM node:22-slim AS build
ENV CI=true
RUN corepack enable
WORKDIR /repo
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json tsconfig.base.json ./
COPY graph-execution-2.0.8.tgz ./
COPY apps/client/package.json apps/client/
COPY packages/contracts/package.json packages/contracts/
COPY packages/shared/package.json packages/shared/
# --ignore-scripts: the engine package brings node-pty, which would need a C++ compiler. The page
# doesn't use it.
RUN pnpm install --frozen-lockfile --ignore-scripts --filter "@graph-execution-cloud/client..."
COPY apps/client apps/client
COPY packages/contracts packages/contracts
COPY packages/shared packages/shared
# Vite reads the workspace packages' sources. CI does the type check.
RUN pnpm --filter @graph-execution-cloud/client exec vite build

# Runs as any non-root UID and listens on 8080.
FROM nginxinc/nginx-unprivileged:stable-alpine
COPY apps/client/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/client/dist /usr/share/nginx/html
