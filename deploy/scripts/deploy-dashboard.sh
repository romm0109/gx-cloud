#!/usr/bin/env bash
# Deploys the dashboard (apps/client, Cloudflare) for the environment <env> (PRD R8), pointed at that
# environment's API: VITE_API_URL from the environment when set, otherwise the `api_url` output.
# Needs CLOUDFLARE_API_TOKEN (or a `wrangler login`). Usage: pnpm deploy:dashboard <env>
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_env deploy:dashboard "${1:-}"
ENV_NAME="$1"

if [ -z "${VITE_API_URL:-}" ]; then
  require_cmd jq
  load_tf_outputs
  VITE_API_URL="$(tf_output api_url)"
fi
export VITE_API_URL

# The client type-checks against the built declarations of its workspace packages (project
# references), and a fresh checkout (CI) has none: build them first. With tsc itself, not Nx:
# Nx refuses to run tasks in CI while its TypeScript project references are out of sync.
require_cmd jq
for ref in $(jq -r '.references[]?.path' apps/client/tsconfig.app.json); do
  echo "==> [$ENV_NAME] Building ${ref#../../}"
  pnpm --filter @graph-execution-cloud/client exec tsc --build "$ref"
done

echo "==> [$ENV_NAME] Deploying the dashboard (VITE_API_URL=$VITE_API_URL)"
pnpm --filter @graph-execution-cloud/client run deploy
