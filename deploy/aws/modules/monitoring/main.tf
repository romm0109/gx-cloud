# Monitoring for one environment: the alerts topic, metrics from the server's logs (usage counts
# and errors), the alarms (alarms.tf) and the dashboard (dashboard.tf).

locals {
  name = "gx-${var.environment}"

  # Custom metrics (the usage counts and the error count) go to this namespace.
  namespace = "gx/${var.environment}"

  # Field of the server's `gx_usage` log line (apps/server/src/modules/maintenance/usage-metrics.ts,
  # USAGE_METRIC_FIELDS) -> metric name.
  usage_metrics = {
    totalUsers       = "TotalUsers"
    verifiedUsers    = "VerifiedUsers"
    newUsers24h      = "NewUsers24h"
    activeUsers24h   = "ActiveUsers24h"
    activeUsers7d    = "ActiveUsers7d"
    activeUsers30d   = "ActiveUsers30d"
    runsStarted24h   = "RunsStarted24h"
    activeRuns       = "ActiveRuns"
    runningSandboxes = "RunningSandboxes"
  }

  alb_dimensions = {
    LoadBalancer = var.alb_arn_suffix
    TargetGroup  = var.target_group_arn_suffix
  }
  ecs_dimensions = {
    ClusterName = var.cluster_name
    ServiceName = var.server_service_name
  }
  rds_dimensions = {
    DBInstanceIdentifier = var.rds_instance_id
  }
}

# Every alarm notifies this topic when it fires and when it recovers.
resource "aws_sns_topic" "alerts" {
  name = "${local.name}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  for_each = toset(var.alarm_emails)

  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = each.value
}

# The server logs its usage counts every 5 minutes (`report_usage_metrics`); one filter per field.
resource "aws_cloudwatch_log_metric_filter" "usage" {
  for_each = local.usage_metrics

  name           = "${local.name}-usage-${each.key}"
  log_group_name = var.server_log_group
  pattern        = "{ $.metric = \"gx_usage\" }"

  metric_transformation {
    name      = each.value
    namespace = local.namespace
    value     = "$.${each.key}"
    unit      = "Count"
  }
}

# Pino levels: 40 warn, 50 error, 60 fatal. The default 0 gives the metric a value in every
# minute the server logs anything, so a quiet minute reads 0, not missing.
resource "aws_cloudwatch_log_metric_filter" "server_errors" {
  name           = "${local.name}-server-errors"
  log_group_name = var.server_log_group
  pattern        = "{ $.level >= 50 }"

  metric_transformation {
    name          = "ServerErrors"
    namespace     = local.namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}

resource "aws_cloudwatch_log_metric_filter" "server_warnings" {
  name           = "${local.name}-server-warnings"
  log_group_name = var.server_log_group
  pattern        = "{ $.level = 40 }"

  metric_transformation {
    name          = "ServerWarnings"
    namespace     = local.namespace
    value         = "1"
    default_value = "0"
    unit          = "Count"
  }
}
