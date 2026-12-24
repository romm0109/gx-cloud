#!/usr/bin/env bash
# Deploys the server to the ECS environment <env> (PRD R8): builds and pushes the image tagged with
# the commit, registers a new revision of the server task definition, runs the database migrations
# as a one-off task with that revision, and only when they succeed updates the service. Once the
# service is stable, :latest moves to the image (the tag Terraform's own revisions use).
# Usage: pnpm deploy:server <env>
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_env deploy:server "${1:-}"
ENV_NAME="$1"
require_cmd aws docker jq git
load_tf_outputs

REGION="$(tf_output region)"
CLUSTER="$(tf_output cluster_name)"
SERVICE="$(tf_output server_service_name)"
FAMILY="$(tf_output server_task_definition_family)"
REPO="$(tf_output server_ecr_repository_url)"
SUBNETS="$(tf_output server_subnet_ids | jq -r 'join(",")')"
SECURITY_GROUP="$(tf_output server_security_group_id)"
CONTAINER="server"

SHA="$(git rev-parse HEAD)"
IMAGE="$REPO:$SHA"

echo "==> [$ENV_NAME] Building $IMAGE"
ecr_login "$REPO" "$REGION"
docker build --platform linux/amd64 -f apps/server/Dockerfile -t "$IMAGE" .
docker push "$IMAGE"

echo "==> [$ENV_NAME] Registering a new revision of $FAMILY"
TASK_DEF_ARN="$(register_task_definition "$FAMILY" "$CONTAINER" "$IMAGE" "$REGION")"
echo "    $TASK_DEF_ARN"

echo "==> [$ENV_NAME] Running the migrations (node dist/migrate.js)"
OVERRIDES="$(jq -cn --arg c "$CONTAINER" \
  '{containerOverrides: [{name: $c, command: ["node", "dist/migrate.js"]}]}')"
NETWORK="awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SECURITY_GROUP],assignPublicIp=ENABLED}"
RUN="$(aws ecs run-task --region "$REGION" --cluster "$CLUSTER" \
  --task-definition "$TASK_DEF_ARN" --launch-type FARGATE --count 1 \
  --network-configuration "$NETWORK" --overrides "$OVERRIDES" \
  --started-by gx-deploy-migrate --output json)"
if [ "$(printf '%s' "$RUN" | jq '.failures | length')" != "0" ]; then
  echo "error: the migration task didn't start; the service was not touched:" >&2
  printf '%s' "$RUN" | jq '.failures' >&2
  exit 1
fi
TASK_ARN="$(printf '%s' "$RUN" | jq -er '.tasks[0].taskArn')"
echo "    $TASK_ARN"

aws ecs wait tasks-stopped --region "$REGION" --cluster "$CLUSTER" --tasks "$TASK_ARN"
TASK="$(aws ecs describe-tasks --region "$REGION" --cluster "$CLUSTER" --tasks "$TASK_ARN" \
  --query 'tasks[0]' --output json)"
EXIT_CODE="$(printf '%s' "$TASK" | jq -r --arg c "$CONTAINER" \
  '(.containers[] | select(.name == $c) | .exitCode) // empty')"
if [ "$EXIT_CODE" != "0" ]; then
  echo "error: the migrations failed (exit code: ${EXIT_CODE:-none}); the service was not touched." >&2
  echo "  stopped reason: $(printf '%s' "$TASK" | jq -r '.stoppedReason // "-"')" >&2
  echo "  container reason: $(printf '%s' "$TASK" | jq -r --arg c "$CONTAINER" \
    '(.containers[] | select(.name == $c) | .reason) // "-"')" >&2
  exit 1
fi
echo "    migrations done"

echo "==> [$ENV_NAME] Updating $SERVICE"
aws ecs update-service --region "$REGION" --cluster "$CLUSTER" --service "$SERVICE" \
  --task-definition "$TASK_DEF_ARN" --output text --query 'service.serviceArn' >/dev/null
aws ecs wait services-stable --region "$REGION" --cluster "$CLUSTER" --services "$SERVICE"
echo "==> [$ENV_NAME] Moving $REPO:latest to $SHA"
move_latest "$IMAGE"
echo "==> [$ENV_NAME] Server deployed: $IMAGE"
