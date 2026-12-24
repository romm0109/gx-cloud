#!/usr/bin/env bash
# Renders the OpenShift manifests, without a cluster, and fails when they don't build. CI runs it;
# apps/server/test/deploy-openshift.spec.ts checks what they say. Usage: pnpm infra:check
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

if command -v oc >/dev/null 2>&1; then KUBE=oc; else KUBE=kubectl; fi
command -v "$KUBE" >/dev/null 2>&1 || {
  echo "infra:check: neither oc nor kubectl is on the PATH." >&2
  exit 1
}
for dir in setup app; do
  "$KUBE" kustomize "deploy/openshift/$dir" >/dev/null
  echo "deploy/openshift/$dir: ok"
done
