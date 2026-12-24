#!/usr/bin/env bash
# Checks the Terraform of deploy/aws without AWS access: `fmt -check` over the whole tree, then
# `init -backend=false` and `validate` for both roots (deploy/aws and deploy/aws/bootstrap).
# CI runs this script on every pull request. It uses `terraform` (>= 1.11), or `tofu` (>= 1.11) when
# Terraform isn't installed; set GX_TF_BIN to pick another binary. `init` downloads the AWS provider
# from the Terraform registry, so it needs internet access (but no AWS credentials).
# Usage: pnpm infra:check
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

TF="${GX_TF_BIN:-}"
if [[ -z "$TF" ]]; then
  if command -v terraform >/dev/null 2>&1; then
    TF=terraform
  elif command -v tofu >/dev/null 2>&1; then
    TF=tofu
  else
    echo "infra:check: neither terraform (>= 1.11) nor tofu (>= 1.11) is on the PATH." >&2
    echo "Install one (https://developer.hashicorp.com/terraform/install) or set GX_TF_BIN." >&2
    exit 1
  fi
fi

echo "== $("$TF" version | head -n 1)"
echo "== fmt -check deploy/aws"
"$TF" fmt -check -recursive -diff deploy/aws

for dir in deploy/aws deploy/aws/bootstrap; do
  echo "== validate $dir"
  "$TF" -chdir="$dir" init -backend=false -input=false >/dev/null
  "$TF" -chdir="$dir" validate
done

echo "infra:check: ok"
