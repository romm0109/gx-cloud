# Three roles. The sandbox has no task role at all: code in a sandbox gets no AWS credentials.
#
#   gx-<env>-server            server task role: run/stop/list sandbox tasks, the bucket
#                              (and the ECS Exec channels while enable_db_tunnel is on)
#   gx-<env>-server-execution  Fargate, for the server: image pull, its logs, its secrets
#   gx-<env>-sandbox-execution Fargate, for sandboxes: image pull and the sandbox logs only

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

locals {
  task_arns_of_cluster = "arn:${local.partition}:ecs:${var.region}:${local.account_id}:task/${aws_ecs_cluster.main.name}/*"
  sandbox_family_arn   = "arn:${local.partition}:ecs:${var.region}:${local.account_id}:task-definition/${local.sandbox_family}:*"
}

# --- Server task role ---

resource "aws_iam_role" "server_task" {
  name               = "${local.name}-server"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "server_task" {
  statement {
    sid       = "RunSandboxes"
    effect    = "Allow"
    actions   = ["ecs:RunTask"]
    resources = [local.sandbox_family_arn]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }

  statement {
    sid       = "ManageSandboxTasks"
    effect    = "Allow"
    actions   = ["ecs:StopTask", "ecs:DescribeTasks", "ecs:TagResource"]
    resources = [local.task_arns_of_cluster]
  }

  # ListTasks has no task resource; it is scoped by the cluster condition.
  statement {
    sid       = "ListSandboxTasks"
    effect    = "Allow"
    actions   = ["ecs:ListTasks"]
    resources = ["*"]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.main.arn]
    }
  }

  statement {
    sid       = "PassSandboxExecutionRole"
    effect    = "Allow"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.sandbox_execution.arn]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  statement {
    sid       = "BucketObjects"
    effect    = "Allow"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${var.bucket_arn}/*"]
  }

  statement {
    sid       = "BucketList"
    effect    = "Allow"
    actions   = ["s3:ListBucket"]
    resources = [var.bucket_arn]
  }
}

resource "aws_iam_role_policy" "server_task" {
  name   = "server"
  role   = aws_iam_role.server_task.id
  policy = data.aws_iam_policy_document.server_task.json
}

# The SSM agent ECS Exec runs in the server task opens its channels with these (only while
# enable_db_tunnel is on). The messages actions have no resource-level permissions.
data "aws_iam_policy_document" "server_exec" {
  statement {
    sid    = "EcsExecChannels"
    effect = "Allow"
    actions = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "server_exec" {
  count = var.enable_db_tunnel ? 1 : 0

  name   = "server-exec"
  role   = aws_iam_role.server_task.id
  policy = data.aws_iam_policy_document.server_exec.json
}

# --- Server execution role ---

resource "aws_iam_role" "server_execution" {
  name               = "${local.name}-server-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "server_execution" {
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "EcrPull"
    effect    = "Allow"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [var.server_repository_arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.server.arn}:*"]
  }

  statement {
    sid       = "Secrets"
    effect    = "Allow"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = values(var.secret_arns)
  }
}

resource "aws_iam_role_policy" "server_execution" {
  name   = "server-execution"
  role   = aws_iam_role.server_execution.id
  policy = data.aws_iam_policy_document.server_execution.json
}

# --- Sandbox execution role ---

resource "aws_iam_role" "sandbox_execution" {
  name               = "${local.name}-sandbox-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "sandbox_execution" {
  statement {
    sid       = "EcrAuth"
    effect    = "Allow"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "EcrPull"
    effect    = "Allow"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [var.runner_repository_arn]
  }

  statement {
    sid       = "Logs"
    effect    = "Allow"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.sandbox.arn}:*"]
  }
}

resource "aws_iam_role_policy" "sandbox_execution" {
  name   = "sandbox-execution"
  role   = aws_iam_role.sandbox_execution.id
  policy = data.aws_iam_policy_document.sandbox_execution.json
}
