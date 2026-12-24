variable "environment" {
  description = "Environment name; resources are named gx-<environment>-..."
  type        = string
}

variable "region" {
  type = string
}

variable "alarm_emails" {
  description = "Email addresses that get the alarms. Each one must click the link in the confirmation email AWS sends before alerts arrive."
  type        = list(string)
  default     = []
}

variable "cluster_name" {
  type = string
}

variable "server_service_name" {
  type = string
}

variable "server_log_group" {
  description = "Log group of the server's JSON logs: the usage and error metric filters read it."
  type        = string
}

variable "sandbox_log_group" {
  description = "Log group of the sandboxes' JSON logs: the sandbox memory widgets read it."
  type        = string
}

variable "alb_arn_suffix" {
  type = string
}

variable "target_group_arn_suffix" {
  type = string
}

variable "rds_instance_id" {
  type = string
}

variable "rds_allocated_storage_gb" {
  description = "Allocated RDS storage, for the storage-used gauge."
  type        = number
}

variable "max_sandboxes" {
  description = "Sandbox cap, the top of the running-sandboxes gauge."
  type        = number
}

variable "server_error_threshold" {
  description = "Server error log lines (level >= 50) in 5 minutes that raise the error alarm."
  type        = number
  default     = 10
}

variable "monthly_budget_usd" {
  description = "Monthly AWS cost budget in USD."
  type        = number
}

variable "budget_email" {
  description = "Email address the budget alerts go to."
  type        = string
}
