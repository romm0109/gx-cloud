locals {
  name = "gx-${var.environment}"

  server_family  = "${local.name}-server"
  sandbox_family = "${local.name}-sandbox"

  # Sandboxes reach the server's gateway at gateway.<env>.gx.internal:8080 and :8081.
  namespace_name = "${var.environment}.gx.internal"
  gateway_host   = "gateway.${local.namespace_name}"

  account_id = data.aws_caller_identity.current.account_id
  partition  = data.aws_partition.current.partition
}

data "aws_caller_identity" "current" {}

data "aws_partition" "current" {}

resource "aws_ecs_cluster" "main" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = var.container_insights ? "enabled" : "disabled"
  }
}

resource "aws_ecs_cluster_capacity_providers" "main" {
  cluster_name       = aws_ecs_cluster.main.name
  capacity_providers = ["FARGATE"]
}

# --- Cloud Map: the gateway's private name ---

resource "aws_service_discovery_private_dns_namespace" "main" {
  name        = local.namespace_name
  description = "gx ${var.environment} private names (the server's egress gateway)"
  vpc         = var.vpc_id
}

resource "aws_service_discovery_service" "gateway" {
  name = "gateway"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"

    dns_records {
      type = "A"
      ttl  = 10
    }
  }

  # ECS reports the task's health to Cloud Map. AWS fixes failure_threshold at 1, but an empty
  # block is not sent to AWS at all, and every later plan would then replace this service.
  health_check_custom_config {
    failure_threshold = 1
  }
}

# --- Logs ---

resource "aws_cloudwatch_log_group" "server" {
  name              = "/gx/${var.environment}/server"
  retention_in_days = 14
}

resource "aws_cloudwatch_log_group" "sandbox" {
  name              = "/gx/${var.environment}/sandbox"
  retention_in_days = 30
}
