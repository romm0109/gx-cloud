# --- Trust policies ---

data "aws_iam_policy_document" "deploy_trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    # Only jobs running in the GitHub environment `production` (manual dispatch, protected).
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${var.github_subject_prefix}:environment:production"]
    }
  }
}

data "aws_iam_policy_document" "plan_trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      # Pull requests (PR plans), and deploy-infra.yml's plan job on main, which plans for the gated
      # apply job before anyone approves it (that job has no environment, so its subject is the ref).
      values = [
        "${var.github_subject_prefix}:pull_request",
        "${var.github_subject_prefix}:ref:refs/heads/main",
      ]
    }
  }
}

# --- Deploy role ---

resource "aws_iam_role" "deploy" {
  name                 = "github-gx-deploy"
  description          = "GitHub Actions (environment production): deploy gx and apply its Terraform"
  assume_role_policy   = data.aws_iam_policy_document.deploy_trust.json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "deploy" {
  # Terraform state: read/write the state and its .tflock objects.
  statement {
    sid       = "StateBucketList"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation", "s3:GetBucketVersioning"]
    resources = [local.state_bucket_arn]
  }

  statement {
    sid       = "StateObjects"
    actions   = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"]
    resources = ["${local.state_bucket_arn}/*"]
  }

  # Image pushes (deploy:server, deploy:sandbox) and repository management.
  statement {
    sid       = "EcrAuth"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid     = "EcrRepositories"
    actions = ["ecr:*"]
    resources = [
      "arn:${local.partition}:ecr:*:${local.account_id}:repository/gx-*-server",
      "arn:${local.partition}:ecr:*:${local.account_id}:repository/gx-*-runner",
    ]
  }

  # Task definitions, the server service, the one-off migration task, and the cluster itself.
  # Task definition actions don't support resource-level permissions.
  statement {
    sid       = "Ecs"
    actions   = ["ecs:*"]
    resources = ["*"]
  }

  # Hand the gx-* task and execution roles to ECS tasks only.
  statement {
    sid       = "PassGxRolesToEcs"
    actions   = ["iam:PassRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/gx-*"]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }

  # Terraform apply: the services deploy/aws manages.
  statement {
    sid = "TerraformServices"
    actions = [
      "ec2:*",
      "rds:*",
      "logs:*",
      "elasticloadbalancing:*",
      "acm:*",
      "servicediscovery:*",
      "route53:*",
      # modules/monitoring: alarms, the dashboard and the alerts topic.
      "cloudwatch:*",
      "sns:*",
    ]
    resources = ["*"]
  }

  # modules/monitoring: the gx-monthly-cost budget and its notifications. CreateBudget,
  # UpdateBudget and the notification/subscriber calls all need ModifyBudget. Scoped to that one
  # budget, so CI can't change the bootstrap budget gx-monthly.
  statement {
    sid = "TerraformBudget"
    actions = [
      "budgets:ViewBudget",
      "budgets:ModifyBudget",
      "budgets:ListTagsForResource",
      "budgets:TagResource",
      "budgets:UntagResource",
    ]
    resources = ["arn:${local.partition}:budgets::${local.account_id}:budget/gx-monthly-cost"]
  }

  statement {
    sid     = "TerraformIam"
    actions = ["iam:*"]
    resources = [
      "arn:${local.partition}:iam::${local.account_id}:role/gx-*",
      "arn:${local.partition}:iam::${local.account_id}:policy/gx-*",
    ]
  }

  # ECS, ELB and RDS create their service-linked roles on first use.
  statement {
    sid       = "ServiceLinkedRoles"
    actions   = ["iam:CreateServiceLinkedRole", "iam:GetRole"]
    resources = ["arn:${local.partition}:iam::${local.account_id}:role/aws-service-role/*"]
  }

  statement {
    sid       = "TerraformSecrets"
    actions   = ["secretsmanager:*"]
    resources = ["arn:${local.partition}:secretsmanager:*:${local.account_id}:secret:gx/*"]
  }

  statement {
    sid       = "TerraformSecretsList"
    actions   = ["secretsmanager:ListSecrets", "secretsmanager:GetRandomPassword"]
    resources = ["*"]
  }

  # RDS keeps the master password in its own secret (manage_master_user_password), created
  # with the caller's permissions and encrypted with the default aws/secretsmanager key.
  statement {
    sid = "RdsManagedSecret"
    actions = [
      "secretsmanager:CreateSecret",
      "secretsmanager:DeleteSecret",
      "secretsmanager:DescribeSecret",
      "secretsmanager:RotateSecret",
      "secretsmanager:TagResource",
      "secretsmanager:UpdateSecret",
    ]
    resources = ["arn:${local.partition}:secretsmanager:*:${local.account_id}:secret:rds!*"]
  }

  statement {
    sid       = "RdsManagedSecretKms"
    actions   = ["kms:DescribeKey", "kms:Decrypt", "kms:GenerateDataKey"]
    resources = ["*"]
  }

  # The environment buckets (gx-<env>-<account id>). The pattern also matches the state bucket
  # (gx-tfstate-<account id>); the Deny below keeps that one to reads and state object writes.
  statement {
    sid     = "TerraformBuckets"
    actions = ["s3:*"]
    resources = [
      "arn:${local.partition}:s3:::gx-*",
      "arn:${local.partition}:s3:::gx-*/*",
    ]
  }

  # On the state bucket: reads, and putting/deleting objects (state, .tflock) only. No bucket
  # settings (lifecycle, encryption, versioning, policy), no s3:DeleteObjectVersion: with versioning
  # on, a plain delete only adds a delete marker, so the state history stays.
  statement {
    sid         = "DenyStateBucketChanges"
    effect      = "Deny"
    not_actions = ["s3:Get*", "s3:List*", "s3:PutObject", "s3:DeleteObject"]
    resources   = [local.state_bucket_arn, "${local.state_bucket_arn}/*"]
  }

  # CI never opens a shell or a tunnel into a task (ECS Exec, Session Manager); only people do,
  # with their own credentials (README: database tunnel). Overrides the ecs:* above.
  statement {
    sid       = "DenyInteractiveSessions"
    effect    = "Deny"
    actions   = ["ecs:ExecuteCommand", "ssm:StartSession", "ssm:ResumeSession"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "deploy" {
  name   = "deploy"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy.json
}

# --- Plan role ---

resource "aws_iam_role" "plan" {
  name                 = "github-gx-plan"
  description          = "GitHub Actions (pull requests): terraform plan, read-only"
  assume_role_policy   = data.aws_iam_policy_document.plan_trust.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "plan_read_only" {
  role       = aws_iam_role.plan.name
  policy_arn = "arn:${local.partition}:iam::aws:policy/ReadOnlyAccess"
}

data "aws_iam_policy_document" "plan" {
  statement {
    sid       = "StateBucketList"
    actions   = ["s3:ListBucket", "s3:GetBucketLocation"]
    resources = [local.state_bucket_arn]
  }

  statement {
    sid       = "StateRead"
    actions   = ["s3:GetObject"]
    resources = ["${local.state_bucket_arn}/*"]
  }

  # S3 native locking: plan writes and removes <key>.tflock, nothing else.
  statement {
    sid       = "StateLock"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["${local.state_bucket_arn}/*.tflock"]
  }

  # The ephemeral RDS password (modules/data) is generated during plan too. It returns a random
  # string and reads no stored data.
  statement {
    sid       = "RandomPassword"
    actions   = ["secretsmanager:GetRandomPassword"]
    resources = ["*"]
  }

  statement {
    sid       = "NoSecretValues"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue", "secretsmanager:BatchGetSecretValue"]
    resources = ["*"]
  }

  # A PR's own Terraform code runs during plan (external/http data sources), before any review.
  # ReadOnlyAccess would let it read customer data, so deny the data itself: objects in every bucket
  # but the state bucket (run artifacts, checkpoints), log events (run logs), and parameter values.
  # Terraform's refresh only reads resource metadata, which stays allowed.
  statement {
    sid           = "NoBucketObjects"
    effect        = "Deny"
    actions       = ["s3:GetObject*"]
    not_resources = ["${local.state_bucket_arn}/*"]
  }

  statement {
    sid    = "NoDataReads"
    effect = "Deny"
    actions = [
      "logs:GetLogEvents",
      "logs:FilterLogEvents",
      "logs:StartLiveTail",
      "logs:StartQuery",
      "logs:GetQueryResults",
      "ssm:GetParameter*",
      "rds:DownloadDBLogFilePortion",
      "dynamodb:GetItem",
      "dynamodb:BatchGetItem",
      "dynamodb:Query",
      "dynamodb:Scan",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "plan" {
  name   = "plan"
  role   = aws_iam_role.plan.id
  policy = data.aws_iam_policy_document.plan.json
}
