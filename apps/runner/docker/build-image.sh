#!/usr/bin/env bash
# Builds the runner's sandbox image for SANDBOX_PROVIDER=docker from apps/runner/docker/runner.Dockerfile:
# builds the runner, deploys it with its production dependencies, and builds the image from them.
# Usage: pnpm sandbox:image [tag]   (default tag: gx-runner:dev, the server's DOCKER_IMAGE default)
# With CONTEXT_ARCHIVE=<file.tar.gz> it writes the build's files there instead of building, for a
# build that runs somewhere else (deploy/scripts/deploy-openshift.sh). That needs no Docker.
set -euo pipefail

TAG="${1:-gx-runner:dev}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
CONTEXT="$(mktemp -d "${TMPDIR:-/tmp}/gx-runner-image.XXXXXX")"
trap 'rm -rf "$CONTEXT"' EXIT

cd "$ROOT"
echo "==> Building the runner"
pnpm nx build runner

echo "==> Preparing the runner with its production dependencies"
# `pnpm deploy --prod` records the workspace as a production install, and every later pnpm
# command then wants to reinstall without dev dependencies: put the record back afterwards.
STATE="$ROOT/node_modules/.pnpm-workspace-state-v1.json"
[ -f "$STATE" ] && cp "$STATE" "$CONTEXT/workspace-state.json"
pnpm --filter @graph-execution-cloud/runner deploy --legacy --prod "$CONTEXT/runner-out" >/dev/null
[ -f "$CONTEXT/workspace-state.json" ] && cp "$CONTEXT/workspace-state.json" "$STATE"
test -f "$CONTEXT/runner-out/dist/main.js"
test -f "$CONTEXT/runner-out/dist/agents/prompts/arbiter.md"
test -f "$CONTEXT/runner-out/dist/agents/demo-kit/gx-demo.mjs"

# The version the runner sends in `hello` (sandboxes.runner_version) is its package.json version.
# Stamp the image's copy with the commit as semver build metadata (`0.0.1+<sha>`), so the server
# can tell which sandboxes still run an older image after a runner deploy.
BUILD="$(git rev-parse --short=12 HEAD 2>/dev/null || echo unknown)"
if [ "$BUILD" != unknown ] && [ -n "$(git status --porcelain 2>/dev/null)" ]; then BUILD="$BUILD.dirty"; fi
node -e '
  const fs = require("node:fs");
  const [file, build] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync(file, "utf8"));
  pkg.version = `${pkg.version.split("+")[0]}+${build}`;
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  console.log(`    runner version ${pkg.version}`);
' "$CONTEXT/runner-out/package.json" "$BUILD"

cp apps/runner/docker/runner.Dockerfile "$CONTEXT/runner.Dockerfile"
# The engine tarball the Dockerfile installs the engine CLI from (GRAPH_EXECUTION_VERSION).
cp graph-execution-2.0.8.tgz "$CONTEXT/"

if [ -n "${CONTEXT_ARCHIVE:-}" ]; then
  # COPYFILE_DISABLE: no `._*` files from macOS's tar.
  COPYFILE_DISABLE=1 tar -C "$CONTEXT" -czf "$CONTEXT_ARCHIVE" \
    runner.Dockerfile graph-execution-2.0.8.tgz runner-out
  echo "==> Wrote the build's files to $CONTEXT_ARCHIVE"
  exit 0
fi

echo "==> Building the image $TAG"
docker build -f "$CONTEXT/runner.Dockerfile" -t "$TAG" "$CONTEXT"

echo "==> Built $TAG. Start the server with SANDBOX_PROVIDER=docker to use it."
