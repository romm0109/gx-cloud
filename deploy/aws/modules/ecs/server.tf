# The server: one task (ROLE=all) behind the ALB, registered as gateway.<env>.gx.internal.

locals {
  # Google sign-in is on once google_client_id is set. Off, the server neither gets nor needs
  # GOOGLE_CLIENT_SECRET, so its Secrets Manager entry may stay empty (an empty one would stop the
  # task from starting).
  google_sign_in = var.google_client_id != ""
  server_secret_arns = {
    for k, arn in var.secret_arns : k => arn
    if k != "GOOGLE_CLIENT_SECRET" || local.google_sign_in
  }

  # The server's non-secret environment. Every key is a server config key
  # (apps/server/src/config.ts, checked by apps/server/test/deploy-aws.spec.ts).
  server_environment = {
    NODE_ENV                    = "production"
    ROLE                        = "all"
    PORT                        = "3000"
    EGRESS_PORT                 = "8080"
    EGRESS_PROXY_PORT           = "8081"
    MIGRATE_ON_START            = "false"
    TRUST_PROXY                 = "aws-alb"
    LOG_DIR                     = ""
    SANDBOX_PROVIDER            = "ecs"
    ECS_CLUSTER                 = aws_ecs_cluster.main.name
    ECS_SANDBOX_TASK_DEFINITION = local.sandbox_family
    ECS_SANDBOX_SUBNETS         = join(",", var.sandbox_subnet_ids)
    ECS_SANDBOX_SECURITY_GROUPS = var.sandbox_security_group_id
    AWS_REGION                  = var.region
    MAX_SANDBOXES               = tostring(var.max_sandboxes)
    SANDBOX_NEW_RUN_HEADROOM    = tostring(var.sandbox_new_run_headroom)
    OBJECT_STORE                = "s3"
    S3_REGION                   = var.region
    S3_BUCKET                   = var.bucket_name
    EGRESS_PUBLIC_URL           = "http://${local.gateway_host}:8080"
    EGRESS_PROXY_PUBLIC_URL     = "http://${local.gateway_host}:8081"
    APP_URL                     = "https://${var.app_host}"
    PUBLIC_API_URL              = "https://api.${var.domain}"
    # Sandboxes have no route to the internet: they reach the API on the server's private name.
    SANDBOX_API_URL    = "http://${local.gateway_host}:3000"
    EMAIL_MODE         = "resend"
    EMAIL_FROM         = var.email_from
    GITHUB_MODE        = "real"
    GOOGLE_MODE        = local.google_sign_in ? "real" : "off"
    GOOGLE_CLIENT_ID   = var.google_client_id
    GITHUB_CLIENT_ID   = var.github_client_id
    ENGINE             = "real"
    MASTER_KEY_VERSION = tostring(var.master_key_version)
    VAPID_PUBLIC_KEY   = var.vapid_public_key
    VAPID_SUBJECT      = var.vapid_subject
    # Invite-only sign-up: set, new accounts wait for this address to approve them.
    SIGNUP_APPROVAL_EMAIL = var.signup_approval_email
    SIGNUP_ALLOWLIST      = var.signup_allowlist
  }
}

resource "aws_ecs_task_definition" "server" {
  family                   = local.server_family
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.server_cpu
  memory                   = var.server_memory
  task_role_arn            = aws_iam_role.server_task.arn
  execution_role_arn       = aws_iam_role.server_execution.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  container_definitions = jsonencode([{
    name      = "server"
    image     = "${var.server_repository_url}:${var.server_image_tag}"
    essential = true

    # 3000: API (ALB). 8080: gateway HTTP side. 8081: gateway CONNECT proxy (sandboxes only).
    portMappings = [
      { containerPort = 3000, protocol = "tcp" },
      { containerPort = 8080, protocol = "tcp" },
      { containerPort = 8081, protocol = "tcp" },
    ]

    # SIGTERM, then up to 60 s of graceful shutdown before SIGKILL.
    stopTimeout = 60

    environment = [for k, v in local.server_environment : { name = k, value = v }]
    secrets     = [for k, arn in local.server_secret_arns : { name = k, valueFrom = arn }]

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.server.name
        awslogs-region        = var.region
        awslogs-stream-prefix = "server"
      }
    }
  }])
}

resource "aws_ecs_service" "server" {
  name            = local.server_family
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.server.arn
  launch_type     = "FARGATE"

  # Stop-first: never more than one server (worker loops, LISTEN connections, the gateway).
  desired_count                      = 1
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  health_check_grace_period_seconds = var.health_check_grace_period_seconds

  # ECS Exec, for the database tunnel (README: database tunnel). Only the server service gets it;
  # sandbox tasks are started by the server without it. A running task picks the change up only
  # after a new deployment (aws ecs update-service --force-new-deployment).
  enable_execute_command = var.enable_db_tunnel

  network_configuration {
    subnets          = var.public_subnet_ids
    security_groups  = [var.server_security_group_id]
    assign_public_ip = true
  }

  load_balancer {
    target_group_arn = var.target_group_arn
    container_name   = "server"
    container_port   = 3000
  }

  service_registries {
    registry_arn = aws_service_discovery_service.gateway.arn
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  # The deploy script (pnpm deploy:server) registers new revisions and updates the service.
  lifecycle {
    ignore_changes = [task_definition]
  }
}
