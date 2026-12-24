#!/usr/bin/env bash
# Deploys the dashboard (apps/client) to Cloudflare, for a server on another host. On OpenShift you
# don't need it: `pnpm deploy:openshift` deploys the dashboard next to the server.
# Needs VITE_API_URL (the server's address) and CLOUDFLARE_API_TOKEN (or a `wrangler login`).
# Usage: VITE_API_URL=https://api.example.com pnpm deploy:dashboard
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

: "${VITE_API_URL:?set it to the server address, for example https://api.example.com}"
export VITE_API_URL
command -v jq >/dev/null 2>&1 || { echo "error: 'jq' is required" >&2; exit 1; }

# The client type-checks against the built declarations of its workspace packages (project
# references), and a fresh checkout (CI) has none: build them first. With tsc itself, not Nx:
# Nx refuses to run tasks in CI while its TypeScript project references are out of sync.
for ref in $(jq -r '.references[]?.path' apps/client/tsconfig.app.json); do
  echo "==> Building ${ref#../../}"
  pnpm --filter @graph-execution-cloud/client exec tsc --build "$ref"
done

echo "==> Deploying the dashboard (VITE_API_URL=$VITE_API_URL)"
pnpm --filter @graph-execution-cloud/client run deploy
