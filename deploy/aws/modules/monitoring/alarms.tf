# The alarms. Each notifies the alerts topic when it fires and when it is OK again.
# Thresholds are starting points: tune them once there are a few weeks of data.

locals {
  alarm_actions = [aws_sns_topic.alerts.arn]
}

# No healthy server behind the ALB for 5 minutes. A deploy (one task, stop-first) leaves none
# for about 2-3 minutes, which this rides out. Missing data counts as down.
resource "aws_cloudwatch_metric_alarm" "api_down" {
  alarm_name        = "${local.name}-api-down"
  alarm_description = "No healthy server task behind the load balancer for 5 minutes: the API and dashboard are down. Check the ECS service events and /gx/${var.environment}/server logs."

  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = local.alb_dimensions
  statistic           = "Maximum"
  period              = 60
  evaluation_periods  = 5
  datapoints_to_alarm = 5
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

# More than 5% of requests failed with a 5xx (from the server or from the ALB itself) over
# 5 minutes, counted only once there are at least 20 requests.
resource "aws_cloudwatch_metric_alarm" "http_5xx_rate" {
  alarm_name        = "${local.name}-http-5xx-rate"
  alarm_description = "More than 5% of API requests returned a 5xx over 5 minutes."

  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = 5
  treat_missing_data  = "notBreaching"

  metric_query {
    id          = "rate"
    expression  = "IF(requests >= 20, 100 * (FILL(target5xx, 0) + FILL(alb5xx, 0)) / requests, 0)"
    label       = "5xx rate (%)"
    return_data = true
  }

  metric_query {
    id = "requests"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "RequestCount"
      dimensions  = local.alb_dimensions
      stat        = "Sum"
      period      = 300
    }
  }

  metric_query {
    id = "target5xx"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_Target_5XX_Count"
      dimensions  = local.alb_dimensions
      stat        = "Sum"
      period      = 300
    }
  }

  metric_query {
    id = "alb5xx"
    metric {
      namespace   = "AWS/ApplicationELB"
      metric_name = "HTTPCode_ELB_5XX_Count"
      dimensions  = { LoadBalancer = var.alb_arn_suffix }
      stat        = "Sum"
      period      = 300
    }
  }

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

# Error log lines (pino level >= 50): catches failures that still answer 200, such as a job or
# a run failing inside the server.
resource "aws_cloudwatch_metric_alarm" "server_errors" {
  alarm_name        = "${local.name}-server-errors"
  alarm_description = "More than ${var.server_error_threshold} error log lines from the server in 5 minutes. See the Recent server errors panel on the ${local.name} dashboard."

  namespace           = local.namespace
  metric_name         = "ServerErrors"
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.server_error_threshold
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "server_cpu" {
  alarm_name        = "${local.name}-server-cpu-high"
  alarm_description = "Server CPU above 80% for 15 minutes: the task is short of CPU (server_cpu)."

  namespace           = "AWS/ECS"
  metric_name         = "CPUUtilization"
  dimensions          = local.ecs_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = 80
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "server_memory" {
  alarm_name        = "${local.name}-server-memory-high"
  alarm_description = "Server memory above 85% for 15 minutes: the task may be killed for running out of memory (server_memory)."

  namespace           = "AWS/ECS"
  metric_name         = "MemoryUtilization"
  dimensions          = local.ecs_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = 85
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

# A full database stops every write.
resource "aws_cloudwatch_metric_alarm" "db_storage_low" {
  alarm_name        = "${local.name}-db-storage-low"
  alarm_description = "Less than 2 GiB free on the database. Raise allocated_storage before it fills up."

  namespace           = "AWS/RDS"
  metric_name         = "FreeStorageSpace"
  dimensions          = local.rds_dimensions
  statistic           = "Minimum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 2 * 1024 * 1024 * 1024
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "db_cpu" {
  alarm_name        = "${local.name}-db-cpu-high"
  alarm_description = "Database CPU above 80% for 15 minutes (rds_instance_class). On a burstable t4g class this can also mean its CPU credits ran out."

  namespace           = "AWS/RDS"
  metric_name         = "CPUUtilization"
  dimensions          = local.rds_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  comparison_operator = "GreaterThanThreshold"
  threshold           = 80
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "db_memory_low" {
  alarm_name        = "${local.name}-db-memory-low"
  alarm_description = "Less than 100 MiB of freeable memory on the database for 15 minutes (rds_instance_class)."

  namespace           = "AWS/RDS"
  metric_name         = "FreeableMemory"
  dimensions          = local.rds_dimensions
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  comparison_operator = "LessThanThreshold"
  threshold           = 100 * 1024 * 1024
  treat_missing_data  = "notBreaching"

  alarm_actions = local.alarm_actions
  ok_actions    = local.alarm_actions
}
