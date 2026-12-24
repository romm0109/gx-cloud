# The sandbox task definition. The server starts one task per sandbox with RunTask and overrides
# cpu, memory, ephemeral storage (above 20 GiB), the command and the environment
# (apps/server/src/providers/sandbox/ecs.ts).
#
# No task role: task_role_arn is deliberately not set, so code in a sandbox has no AWS
# credentials. The execution role is used by Fargate only (image pull, logs).

resource "aws_ecs_task_definition" "sandbox" {
  family                   = local.sandbox_family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 2048
  memory                   = 4096
  execution_role_arn       = aws_iam_role.sandbox_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    # SANDBOX_CONTAINER_NAME in apps/server/src/providers/sandbox/ecs.ts.
    name      = "runner"
    image     = "${var.runner_repository_url}:${var.runner_image_tag}"
    essential = true

    # The runner writes its workspace under /home/user/work; it runs as the image's user `user`.
    readonlyRootFilesystem = false

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group  = aws_cloudwatch_log_group.sandbox.name
        awslogs-region = var.region
        # Streams are sandbox/runner/<task id>: the provider's logRef.
        awslogs-stream-prefix = "sandbox"
      }
    }
  }])
}
