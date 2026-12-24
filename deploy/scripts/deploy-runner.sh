#!/usr/bin/env bash
# Deploys the runner (the sandbox image) to the ECS environment <env> (PRD R8): builds and pushes the
# image tagged with the commit, registers a new revision of the sandbox task definition with it, then
# moves :latest to it (the tag Terraform's own revisions use).
# Nothing is restarted: running sandboxes keep their image, new ones use the latest ACTIVE revision.
# Usage: pnpm deploy:runner <env>
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_env deploy:runner "${1:-}"
ENV_NAME="$1"
require_cmd aws docker jq git
load_tf_outputs

REGION="$(tf_output region)"
FAMILY="$(tf_output sandbox_task_definition_family)"
REPO="$(tf_output runner_ecr_repository_url)"
# SANDBOX_CONTAINER_NAME in apps/server/src/providers/sandbox/ecs.ts.
CONTAINER="runner"

SHA="$(git rev-parse HEAD)"
IMAGE="$REPO:$SHA"

echo "==> [$ENV_NAME] Building $IMAGE"
ecr_login "$REPO" "$REGION"
DOCKER_DEFAULT_PLATFORM=linux/amd64 bash apps/runner/docker/build-image.sh "$IMAGE"
docker push "$IMAGE"

echo "==> [$ENV_NAME] Registering a new revision of $FAMILY"
TASK_DEF_ARN="$(register_task_definition "$FAMILY" "$CONTAINER" "$IMAGE" "$REGION")"
echo "    $TASK_DEF_ARN"
echo "==> [$ENV_NAME] Moving $REPO:latest to $SHA"
move_latest "$IMAGE"
echo "==> [$ENV_NAME] Runner deployed: new sandboxes use $IMAGE"
