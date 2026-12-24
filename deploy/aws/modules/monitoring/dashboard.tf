# The dashboard: CloudWatch -> Dashboards -> gx-<env>. One 24-column grid, top to bottom:
# alarms, users, runs and sandboxes, API traffic, server, database, server logs.

locals {
  # Colors: categorical slots in fixed order for series, reserved status colors for errors,
  # warnings and alarm thresholds, a blue ramp for the user-activity pie.
  color = {
    blue     = "#257de0"
    orange   = "#f47230"
    aqua     = "#00b894"
    yellow   = "#f2a600"
    critical = "#dc3c3d"
    warning  = "#fbb315"
    good     = "#0aac23"
    gray     = "#9c9c9c"
    blue_650 = "#0f4a96"
    blue_250 = "#84b9f3"
  }

  ns = local.namespace

  # [namespace, metric, dimension name/value pairs..., options]
  alb     = ["LoadBalancer", var.alb_arn_suffix, "TargetGroup", var.target_group_arn_suffix]
  alb_lb  = ["LoadBalancer", var.alb_arn_suffix]
  ecs     = ["ClusterName", var.cluster_name, "ServiceName", var.server_service_name]
  rds     = ["DBInstanceIdentifier", var.rds_instance_id]
  storage = var.rds_allocated_storage_gb * 1024 * 1024 * 1024

  header = <<-MD
    # gx ${var.environment}
    API, server, database and usage at a glance. Usage counts come from the database every 5 minutes (the server's `report_usage_metrics` job).
    [ECS service](https://${var.region}.console.aws.amazon.com/ecs/v2/clusters/${var.cluster_name}/services/${var.server_service_name}/health) ·
    [Server logs](https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#logsV2:log-groups/log-group/${replace(var.server_log_group, "/", "$252F")}) ·
    [Database](https://${var.region}.console.aws.amazon.com/rds/home?region=${var.region}#database:id=${var.rds_instance_id}) ·
    [All alarms](https://${var.region}.console.aws.amazon.com/cloudwatch/home?region=${var.region}#alarmsV2:)
  MD

  all_alarm_arns = [
    aws_cloudwatch_metric_alarm.api_down.arn,
    aws_cloudwatch_metric_alarm.http_5xx_rate.arn,
    aws_cloudwatch_metric_alarm.server_errors.arn,
    aws_cloudwatch_metric_alarm.db_storage_low.arn,
    aws_cloudwatch_metric_alarm.server_cpu.arn,
    aws_cloudwatch_metric_alarm.server_memory.arn,
    aws_cloudwatch_metric_alarm.db_cpu.arn,
    aws_cloudwatch_metric_alarm.db_memory_low.arn,
  ]

  section = { for k, v in {
    users   = "Users"
    runs    = "Runs and sandboxes"
    traffic = "API traffic"
    server  = "Server"
    db      = "Database"
    logs    = "Server logs"
    memory  = "Sandbox memory"
  } : k => { type = "text", width = 24, height = 1, properties = { markdown = "## ${v}", background = "transparent" } } }

  widgets = [
    { type = "text", x = 0, y = 0, width = 24, height = 3, properties = { markdown = local.header } },
    {
      type       = "alarm", x = 0, y = 3, width = 24, height = 3,
      properties = { title = "Alarms", alarms = local.all_alarm_arns, sortBy = "stateUpdatedTimestamp" }
    },

    # Users
    merge(local.section.users, { x = 0, y = 6 }),
    {
      type = "metric", x = 0, y = 7, width = 16, height = 4,
      properties = {
        title = "Users now", view = "singleValue", sparkline = true, region = var.region,
        stat  = "Maximum", period = 300, setPeriodToTimeRange = false,
        metrics = [
          [local.ns, "TotalUsers", { label = "Total users", color = local.color.blue }],
          [local.ns, "ActiveUsers24h", { label = "Active today (ran a run, 24h)", color = local.color.orange }],
          [local.ns, "ActiveUsers7d", { label = "Active this week (7d)", color = local.color.aqua }],
          [local.ns, "ActiveUsers30d", { label = "Active this month (30d)", color = local.color.yellow }],
          [local.ns, "NewUsers24h", { label = "New sign-ups (24h)" }],
          [local.ns, "VerifiedUsers", { label = "Verified email" }],
        ]
      }
    },
    {
      type = "metric", x = 16, y = 7, width = 8, height = 10,
      properties = {
        title                = "Who is active", view = "pie", region = var.region, stat = "Maximum", period = 300,
        setPeriodToTimeRange = false, legend = { position = "right" }, labels = { visible = true },
        metrics = [
          [{ expression = "a24", label = "Active today", id = "today", color = local.color.blue_650 }],
          [{ expression = "IF(a7 > a24, a7 - a24, 0)", label = "Active this week", id = "week", color = local.color.blue }],
          [{ expression = "IF(a30 > a7, a30 - a7, 0)", label = "Active this month", id = "month", color = local.color.blue_250 }],
          [{ expression = "IF(total > a30, total - a30, 0)", label = "Not active in 30 days", id = "idle", color = local.color.gray }],
          [local.ns, "ActiveUsers24h", { id = "a24", visible = false }],
          [local.ns, "ActiveUsers7d", { id = "a7", visible = false }],
          [local.ns, "ActiveUsers30d", { id = "a30", visible = false }],
          [local.ns, "TotalUsers", { id = "total", visible = false }],
        ]
      }
    },
    {
      type = "metric", x = 0, y = 11, width = 16, height = 6,
      properties = {
        title = "Users over time", view = "timeSeries", region = var.region, stat = "Maximum", period = 3600,
        yAxis = { left = { min = 0, label = "Users", showUnits = false } },
        metrics = [
          [local.ns, "TotalUsers", { label = "Total", color = local.color.blue }],
          [local.ns, "ActiveUsers30d", { label = "Active, 30 days", color = local.color.orange }],
          [local.ns, "ActiveUsers7d", { label = "Active, 7 days", color = local.color.aqua }],
          [local.ns, "ActiveUsers24h", { label = "Active, 24 hours", color = local.color.yellow }],
        ]
      }
    },

    # Runs and sandboxes
    merge(local.section.runs, { x = 0, y = 17 }),
    {
      type = "metric", x = 0, y = 18, width = 6, height = 6,
      properties = {
        title = "Running sandboxes (of ${var.max_sandboxes})", view = "gauge", region = var.region,
        stat  = "Maximum", period = 300, setPeriodToTimeRange = false,
        yAxis = { left = { min = 0, max = var.max_sandboxes } },
        annotations = { horizontal = [
          { value = var.max_sandboxes * 0.8, fill = "above", color = local.color.warning, label = "Near the cap" },
        ] },
        metrics = [[local.ns, "RunningSandboxes", { label = "Running", color = local.color.blue }]]
      }
    },
    {
      type = "metric", x = 6, y = 18, width = 6, height = 6,
      properties = {
        title = "Runs", view = "singleValue", sparkline = true, region = var.region,
        stat  = "Maximum", period = 300, setPeriodToTimeRange = false,
        metrics = [
          [local.ns, "ActiveRuns", { label = "Active now", color = local.color.blue }],
          [local.ns, "RunsStarted24h", { label = "Started in 24h", color = local.color.orange }],
        ]
      }
    },
    {
      type = "metric", x = 12, y = 18, width = 12, height = 6,
      properties = {
        title       = "Active runs and running sandboxes", view = "timeSeries", region = var.region,
        stat        = "Maximum", period = 300,
        yAxis       = { left = { min = 0, showUnits = false } },
        annotations = { horizontal = [{ value = var.max_sandboxes, label = "Sandbox cap", color = local.color.warning }] },
        metrics = [
          [local.ns, "ActiveRuns", { label = "Active runs", color = local.color.blue }],
          [local.ns, "RunningSandboxes", { label = "Running sandboxes", color = local.color.orange }],
        ]
      }
    },

    # API traffic
    merge(local.section.traffic, { x = 0, y = 24 }),
    {
      type = "metric", x = 0, y = 25, width = 6, height = 6,
      properties = {
        title   = "Requests per minute", view = "timeSeries", region = var.region, stat = "Sum", period = 60,
        yAxis   = { left = { min = 0, showUnits = false } },
        metrics = [concat(["AWS/ApplicationELB", "RequestCount"], local.alb, [{ label = "Requests", color = local.color.blue }])]
      }
    },
    {
      type = "metric", x = 6, y = 25, width = 6, height = 6,
      properties = {
        title = "Failed requests per minute", view = "timeSeries", stacked = true, region = var.region,
        stat  = "Sum", period = 60, yAxis = { left = { min = 0, showUnits = false } },
        metrics = [
          [{ expression = "FILL(t5, 0) + FILL(e5, 0)", label = "5xx (server errors)", id = "fivexx", color = local.color.critical }],
          [{ expression = "FILL(t4, 0)", label = "4xx (client errors)", id = "fourxx", color = local.color.warning }],
          concat(["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count"], local.alb, [{ id = "t5", visible = false }]),
          concat(["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count"], local.alb_lb, [{ id = "e5", visible = false }]),
          concat(["AWS/ApplicationELB", "HTTPCode_Target_4XX_Count"], local.alb, [{ id = "t4", visible = false }]),
        ]
      }
    },
    {
      type = "metric", x = 12, y = 25, width = 6, height = 6,
      properties = {
        title       = "5xx rate (%)", view = "timeSeries", region = var.region, period = 300,
        yAxis       = { left = { min = 0, showUnits = false } },
        annotations = { horizontal = [{ value = 5, label = "Alarm", color = local.color.critical }] },
        metrics = [
          [{ expression = "IF(req >= 20, 100 * (FILL(t5, 0) + FILL(e5, 0)) / req, 0)", label = "5xx rate", id = "rate", color = local.color.critical }],
          concat(["AWS/ApplicationELB", "RequestCount"], local.alb, [{ id = "req", stat = "Sum", visible = false }]),
          concat(["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count"], local.alb, [{ id = "t5", stat = "Sum", visible = false }]),
          concat(["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count"], local.alb_lb, [{ id = "e5", stat = "Sum", visible = false }]),
        ]
      }
    },
    {
      type = "metric", x = 18, y = 25, width = 6, height = 6,
      properties = {
        title = "Response time (s, long polls included)", view = "timeSeries", region = var.region, period = 60,
        yAxis = { left = { min = 0, showUnits = false } },
        metrics = [
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb, [{ stat = "p50", label = "p50", color = local.color.blue }]),
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb, [{ stat = "p95", label = "p95", color = local.color.orange }]),
          concat(["AWS/ApplicationELB", "TargetResponseTime"], local.alb, [{ stat = "p99", label = "p99", color = local.color.aqua }]),
        ]
      }
    },

    # Server
    merge(local.section.server, { x = 0, y = 31 }),
    {
      type = "metric", x = 0, y = 32, width = 4, height = 6,
      properties = {
        title   = "Healthy servers", view = "singleValue", sparkline = true, region = var.region,
        stat    = "Minimum", period = 60, setPeriodToTimeRange = false,
        metrics = [concat(["AWS/ApplicationELB", "HealthyHostCount"], local.alb, [{ label = "Healthy (needs 1)", color = local.color.good }])]
      }
    },
    {
      type = "metric", x = 4, y = 32, width = 4, height = 6,
      properties = {
        title                = "Server CPU (%)", view = "gauge", region = var.region, stat = "Average", period = 300,
        setPeriodToTimeRange = false, yAxis = { left = { min = 0, max = 100 } },
        annotations          = { horizontal = [{ value = 80, fill = "above", color = local.color.critical, label = "Alarm" }] },
        metrics              = [concat(["AWS/ECS", "CPUUtilization"], local.ecs, [{ label = "CPU", color = local.color.blue }])]
      }
    },
    {
      type = "metric", x = 8, y = 32, width = 4, height = 6,
      properties = {
        title                = "Server memory (%)", view = "gauge", region = var.region, stat = "Average", period = 300,
        setPeriodToTimeRange = false, yAxis = { left = { min = 0, max = 100 } },
        annotations          = { horizontal = [{ value = 85, fill = "above", color = local.color.critical, label = "Alarm" }] },
        metrics              = [concat(["AWS/ECS", "MemoryUtilization"], local.ecs, [{ label = "Memory", color = local.color.orange }])]
      }
    },
    {
      type = "metric", x = 12, y = 32, width = 12, height = 6,
      properties = {
        title = "Server CPU and memory (%)", view = "timeSeries", region = var.region, stat = "Average", period = 300,
        yAxis = { left = { min = 0, max = 100, showUnits = false } },
        metrics = [
          concat(["AWS/ECS", "CPUUtilization"], local.ecs, [{ label = "CPU", color = local.color.blue }]),
          concat(["AWS/ECS", "MemoryUtilization"], local.ecs, [{ label = "Memory", color = local.color.orange }]),
        ]
      }
    },
    {
      type = "metric", x = 0, y = 38, width = 24, height = 5,
      properties = {
        title       = "Server errors and warnings (log lines per 5 minutes)", view = "timeSeries", stacked = true,
        region      = var.region, stat = "Sum", period = 300, yAxis = { left = { min = 0, showUnits = false } },
        annotations = { horizontal = [{ value = var.server_error_threshold, label = "Error alarm", color = local.color.critical }] },
        metrics = [
          [local.ns, "ServerErrors", { label = "Errors", color = local.color.critical }],
          [local.ns, "ServerWarnings", { label = "Warnings", color = local.color.warning }],
        ]
      }
    },

    # Database
    merge(local.section.db, { x = 0, y = 43 }),
    {
      type = "metric", x = 0, y = 44, width = 4, height = 6,
      properties = {
        title                = "Database CPU (%)", view = "gauge", region = var.region, stat = "Average", period = 300,
        setPeriodToTimeRange = false, yAxis = { left = { min = 0, max = 100 } },
        annotations          = { horizontal = [{ value = 80, fill = "above", color = local.color.critical, label = "Alarm" }] },
        metrics              = [concat(["AWS/RDS", "CPUUtilization"], local.rds, [{ label = "CPU", color = local.color.blue }])]
      }
    },
    {
      type = "metric", x = 4, y = 44, width = 4, height = 6,
      properties = {
        title  = "Database storage used (% of ${var.rds_allocated_storage_gb} GiB)", view = "gauge", region = var.region,
        period = 300, setPeriodToTimeRange = false, yAxis = { left = { min = 0, max = 100 } },
        annotations = { horizontal = [
          { value = 100 * (1 - 2 / var.rds_allocated_storage_gb), fill = "above", color = local.color.critical, label = "Alarm (2 GiB left)" },
        ] },
        metrics = [
          [{ expression = "100 - 100 * free / ${local.storage}", label = "Used", id = "used", color = local.color.orange }],
          concat(["AWS/RDS", "FreeStorageSpace"], local.rds, [{ id = "free", stat = "Minimum", visible = false }]),
        ]
      }
    },
    {
      type = "metric", x = 8, y = 44, width = 8, height = 6,
      properties = {
        title   = "Database connections", view = "timeSeries", region = var.region, stat = "Maximum", period = 60,
        yAxis   = { left = { min = 0, showUnits = false } },
        metrics = [concat(["AWS/RDS", "DatabaseConnections"], local.rds, [{ label = "Connections", color = local.color.blue }])]
      }
    },
    {
      type = "metric", x = 16, y = 44, width = 8, height = 6,
      properties = {
        title = "Database latency (ms)", view = "timeSeries", region = var.region, stat = "Average", period = 60,
        yAxis = { left = { min = 0, showUnits = false } },
        metrics = [
          [{ expression = "read * 1000", label = "Read", id = "readms", color = local.color.blue }],
          [{ expression = "write * 1000", label = "Write", id = "writems", color = local.color.orange }],
          concat(["AWS/RDS", "ReadLatency"], local.rds, [{ id = "read", visible = false }]),
          concat(["AWS/RDS", "WriteLatency"], local.rds, [{ id = "write", visible = false }]),
        ]
      }
    },
    {
      type = "metric", x = 0, y = 50, width = 12, height = 5,
      properties = {
        title       = "Database CPU (%)", view = "timeSeries", region = var.region, stat = "Average", period = 300,
        yAxis       = { left = { min = 0, max = 100, showUnits = false } },
        annotations = { horizontal = [{ value = 80, label = "Alarm", color = local.color.critical }] },
        metrics     = [concat(["AWS/RDS", "CPUUtilization"], local.rds, [{ label = "CPU", color = local.color.blue }])]
      }
    },
    {
      type = "metric", x = 12, y = 50, width = 12, height = 5,
      properties = {
        title       = "Database freeable memory (MiB)", view = "timeSeries", region = var.region, stat = "Average", period = 300,
        yAxis       = { left = { min = 0, showUnits = false } },
        annotations = { horizontal = [{ value = 100, label = "Alarm", color = local.color.critical }] },
        metrics = [
          [{ expression = "mem / 1048576", label = "Freeable memory", id = "mib", color = local.color.aqua }],
          concat(["AWS/RDS", "FreeableMemory"], local.rds, [{ id = "mem", visible = false }]),
        ]
      }
    },

    # Server logs
    merge(local.section.logs, { x = 0, y = 55 }),
    {
      type = "log", x = 0, y = 56, width = 16, height = 8,
      properties = {
        title = "Recent server errors", view = "table", region = var.region,
        query = "SOURCE '${var.server_log_group}' | fields @timestamp, msg, err.message, runId | filter level >= 50 | sort @timestamp desc | limit 50"
      }
    },
    {
      type = "log", x = 16, y = 56, width = 8, height = 8,
      properties = {
        title = "Most common errors", view = "pie", region = var.region,
        query = "SOURCE '${var.server_log_group}' | filter level >= 50 | stats count(*) as errors by msg | sort errors desc | limit 8"
      }
    },

    # Sandbox memory: the runner's `sandbox memory` lines (apps/runner/src/memory.ts)
    merge(local.section.memory, { x = 0, y = 64 }),
    {
      type = "log", x = 0, y = 65, width = 16, height = 6,
      properties = {
        title = "Highest sandbox memory peak (% of limit)", view = "timeSeries", region = var.region,
        query = "SOURCE '${var.sandbox_log_group}' | filter msg like /^sandbox memory/ and limitMiB > 0 | stats max(peakMiB / limitMiB * 100) as peak_pct by bin(15m)"
      }
    },
    {
      type = "log", x = 16, y = 65, width = 8, height = 6,
      properties = {
        title = "Out-of-memory kills and high memory", view = "table", region = var.region,
        query = "SOURCE '${var.sandbox_log_group}' | filter level = 'warn' and msg like /^sandbox memory/ | fields @timestamp, @logStream, msg, peakMiB, limitMiB, newOomKills | sort @timestamp desc | limit 50"
      }
    },
  ]
}

resource "aws_cloudwatch_dashboard" "main" {
  dashboard_name = local.name
  dashboard_body = jsonencode({
    start          = "-PT24H"
    periodOverride = "inherit"
    widgets        = local.widgets
  })
}
