#!/usr/bin/env bash
# Shared helpers of the deploy scripts (sourced, not run). The scripts read the Terraform outputs of
# deploy/aws: from `terraform -chdir=deploy/aws output -json` (the caller has run `init`), or from the
# JSON file named by GX_TF_OUTPUTS_FILE when it is set (fetched once by a workflow, or written by hand
# to try the scripts without AWS).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT"

# require_cmd <cmd>...: fails when one of the commands is not on the PATH.
require_cmd() {
  local cmd
  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "error: '$cmd' is required but was not found on the PATH" >&2
      exit 1
    fi
  done
}

# require_env <script name> <env>: fails with a usage line without an environment name, or when
# deploy/aws/envs/<env>.tfvars doesn't exist. Prints nothing on success.
require_env() {
  local script="$1" env="${2:-}"
  if [ -z "$env" ] || [ ! -f "$ROOT/deploy/aws/envs/$env.tfvars" ]; then
    echo "usage: pnpm $script <environment>   (one of: $(cd "$ROOT/deploy/aws/envs" && ls -1 *.tfvars 2>/dev/null | sed 's/\.tfvars$//' | tr '\n' ' '))" >&2
    [ -n "$env" ] && echo "error: deploy/aws/envs/$env.tfvars doesn't exist" >&2
    exit 1
  fi
}

_TF_OUTPUTS_JSON=""

# load_tf_outputs: reads every output of deploy/aws once ({"name": {"value": ...}, ...}). Call it in
# the script's own shell (not in `$(...)`), so later `$(tf_output ...)` subshells inherit the cache.
load_tf_outputs() {
  [ -n "$_TF_OUTPUTS_JSON" ] && return 0
  if [ -n "${GX_TF_OUTPUTS_FILE:-}" ]; then
    if [ ! -f "$GX_TF_OUTPUTS_FILE" ]; then
      echo "error: GX_TF_OUTPUTS_FILE=$GX_TF_OUTPUTS_FILE doesn't exist" >&2
      exit 1
    fi
    _TF_OUTPUTS_JSON="$(cat "$GX_TF_OUTPUTS_FILE")"
  else
    require_cmd terraform
    _TF_OUTPUTS_JSON="$(terraform -chdir="$ROOT/deploy/aws" output -json)"
  fi
}

# tf_output <name>: one output. Strings print raw; lists and maps print as compact JSON.
tf_output() {
  local name="$1"
  require_cmd jq
  load_tf_outputs
  printf '%s' "$_TF_OUTPUTS_JSON" | jq -cer --arg n "$name" \
    '.[$n].value // error("missing") | if type == "string" then . else tojson end' 2>/dev/null || {
    echo "error: Terraform output '$name' is missing" >&2
    exit 1
  }
}

# register_task_definition <family> <container name> <image> <region>: registers a new revision of
# the family's current task definition with the container's image replaced; prints its ARN.
register_task_definition() {
  local family="$1" container="$2" image="$3" region="$4" current new
  current="$(aws ecs describe-task-definition --region "$region" --task-definition "$family" \
    --query taskDefinition --output json)"
  if ! printf '%s' "$current" | jq -e --arg c "$container" \
    'any(.containerDefinitions[]; .name == $c)' >/dev/null; then
    echo "error: task definition $family has no container named '$container'" >&2
    exit 1
  fi
  new="$(printf '%s' "$current" | jq -c --arg c "$container" --arg img "$image" '
    .containerDefinitions |= map(if .name == $c then .image = $img else . end)
    | del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities,
          .registeredAt, .registeredBy)')"
  aws ecs register-task-definition --region "$region" --cli-input-json "$new" \
    --query taskDefinition.taskDefinitionArn --output text
}

# move_latest <image ref repo:sha>: points <repo>:latest at the image. Terraform registers its task
# definition revisions with :latest (var.*_image_tag), so any revision Terraform registers later
# (a change to the container definition, a provider upgrade) runs the last deployed image, not a
# tag that was never pushed. Call it only once the deploy succeeded.
move_latest() {
  local image="$1" latest
  latest="${image%:*}:latest"
  docker tag "$image" "$latest"
  docker push "$latest"
}

# ecr_login <repository url> <region>
ecr_login() {
  local repo="$1" region="$2"
  aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "${repo%%/*}"
}
