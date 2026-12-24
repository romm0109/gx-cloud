#!/usr/bin/env bash
# Deploys gx Cloud to the OpenShift cluster `oc` is logged in to (deploy/openshift/README.md).
# The images are built in the cluster, from the last commit.
#
# Usage: pnpm deploy:openshift [all|server|dashboard|runner|config]
#   all (default)  builds the three images, then applies the app
#   server         builds the server, then applies the app
#   dashboard      builds the dashboard, then applies the app
#   runner         builds the sandbox image; new sandboxes use it, nothing restarts
#   config         applies the app with the images of the last good deploy (settings, or a rollback)
#
# Applying the app runs the migrations first. If they fail, the server isn't touched. `:latest` moves
# to a new server or dashboard image only once it is running.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"
APP=deploy/openshift/app
REGISTRY=image-registry.openshift-image-registry.svc:5000/gx

case "${1:-all}" in
  all) BUILD="runner server dashboard" ;;
  server | dashboard | runner) BUILD="$1" ;;
  config) BUILD="" ;;
  *) echo "usage: pnpm deploy:openshift [all|server|dashboard|runner|config]" >&2; exit 1 ;;
esac

fail() { echo "error: $*" >&2; exit 1; }

command -v oc >/dev/null 2>&1 || fail "'oc' is not on the PATH (README, \"What you need\")"
SERVER="$(oc whoami --show-server 2>/dev/null)" && oc whoami >/dev/null 2>&1 ||
  fail "not logged in: run 'oc login' first"
echo "==> Cluster: $SERVER"
oc get buildconfig gx-server -n gx >/dev/null 2>&1 ||
  fail "the projects aren't set up: a cluster admin runs 'oc apply -k deploy/openshift/setup' first"
if [ "$BUILD" != runner ]; then
  if grep -qE '^(APP_URL=.*example\.com|GITHUB_CLIENT_ID=your-client-id)' "$APP/config.env"; then
    fail "fill in APP_URL and GITHUB_CLIENT_ID in $APP/config.env"
  fi
  for secret in gx-server gx-postgres; do
    oc get secret "$secret" -n gx >/dev/null 2>&1 || fail "secret '$secret' is missing (README, step 4)"
  done
fi

TMP="$(mktemp -d "${TMPDIR:-/tmp}/gx-openshift.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

# digest <image> <tag>: the image's address by digest; nothing when the tag doesn't exist.
digest() {
  oc get istag "$1:$2" -n gx --ignore-not-found -o 'jsonpath={.image.dockerImageReference}'
}

build() {
  local name="$1" archive="$TMP/$1.tar.gz"
  echo "==> Building gx-$name in the cluster"
  if [ "$name" = runner ]; then
    CONTEXT_ARCHIVE="$archive" bash apps/runner/docker/build-image.sh
  else
    git archive --format=tar.gz -o "$archive" HEAD
  fi
  oc start-build "gx-$name" -n gx --from-archive="$archive" --follow --wait
}

if [ -n "$BUILD" ] && [ -n "$(git status --porcelain)" ]; then
  echo "note: the server and dashboard are built from the last commit, without your uncommitted changes"
fi
for name in $BUILD; do build "$name"; done

case " $BUILD " in *" runner "*)
  oc tag gx/gx-runner:build gx/gx-runner:latest -n gx
  echo "==> New sandboxes use the new runner image" ;;
esac
[ "$BUILD" = runner ] && exit 0

# The manifests say `:latest`; each apply pins the exact images instead: the ones just built, else the
# ones of the last good deploy.
image() {
  local ref=""
  case " $BUILD " in
    *" $1 "*) ref="$(digest "gx-$1" build)" ;;
    *) ref="$(digest "gx-$1" latest)" ;;
  esac
  [ -n "$ref" ] || fail "there is no gx-$1 image yet: run 'pnpm deploy:openshift' without arguments"
  echo "$ref"
}
SERVER_IMAGE="$(image server)"
DASHBOARD_IMAGE="$(image dashboard)"
oc kustomize "$APP" |
  sed -e "s#$REGISTRY/gx-server:latest#$SERVER_IMAGE#" \
    -e "s#$REGISTRY/gx-dashboard:latest#$DASHBOARD_IMAGE#" >"$TMP/app.yaml"

echo "==> Applying everything but the server"
oc delete job gx-migrate -n gx --ignore-not-found
oc apply -f "$TMP/app.yaml" -l 'gx-phase!=serve'
oc rollout status statefulset/gx-postgres -n gx --timeout=10m

echo "==> Running the migrations"
RESULT=""
for _ in $(seq 1 200); do
  RESULT="$(oc get job gx-migrate -n gx -o 'jsonpath={.status.conditions[?(@.status=="True")].type}')"
  case "$RESULT" in *Complete* | *Failed*) break ;; esac
  sleep 5
done
oc logs job/gx-migrate -n gx --tail=30 || true
case "$RESULT" in
  *Complete*) ;;
  *) fail "the migrations didn't finish; the server was not touched" ;;
esac

echo "==> Applying the server"
oc apply -f "$TMP/app.yaml" -l gx-phase=serve
for name in server dashboard; do
  oc rollout status "deployment/gx-$name" -n gx --timeout=10m ||
    fail "gx-$name didn't start: see 'oc logs deployment/gx-$name -n gx'. 'pnpm deploy:openshift config' puts the last good images back"
done
for name in $BUILD; do
  [ "$name" = runner ] || oc tag "gx/gx-$name:build" "gx/gx-$name:latest" -n gx
done
echo "==> Deployed: https://$(oc get route gx-dashboard -n gx -o 'jsonpath={.spec.host}')"
