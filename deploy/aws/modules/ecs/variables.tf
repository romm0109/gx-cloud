variable "environment" {
  description = "Environment name; resources are named gx-<environment>-..."
  type        = string
}

variable "region" {
  type = string
}

variable "domain" {
  description = "Registrable domain: PUBLIC_API_URL is https://api.<domain>."
  type        = string
}

variable "app_host" {
  description = "Host of the dashboard: APP_URL is https://<app_host>."
  type        = string
}

variable "container_insights" {
  description = "Turn on CloudWatch Container Insights for the cluster (extra cost)."
  type        = bool
  default     = false
}

variable "enable_db_tunnel" {
  description = "ECS Exec on the server service only (never on sandboxes), for an SSM tunnel to RDS."
  type        = bool
  default     = false
}

# --- Network ---

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  description = "Subnets of the server task (it gets a public IP)."
  type        = list(string)
}

variable "server_security_group_id" {
  type = string
}

variable "sandbox_subnet_ids" {
  description = "Private subnets sandboxes run in (ECS_SANDBOX_SUBNETS)."
  type        = list(string)
}

variable "sandbox_security_group_id" {
  description = "Security group of sandbox tasks (ECS_SANDBOX_SECURITY_GROUPS)."
  type        = string
}

variable "target_group_arn" {
  description = "ALB target group of the server (port 3000)."
  type        = string
}

variable "health_check_grace_period_seconds" {
  description = "Seconds the service ignores ALB health checks after a task starts."
  type        = number
  default     = 120
}

# --- Images ---

variable "server_repository_url" {
  type = string
}

variable "server_repository_arn" {
  type = string
}

variable "runner_repository_url" {
  type = string
}

variable "runner_repository_arn" {
  type = string
}

variable "server_image_tag" {
  type = string
}

variable "runner_image_tag" {
  type = string
}

# --- Server ---

variable "server_cpu" {
  type = number
}

variable "server_memory" {
  type = number
}

variable "max_sandboxes" {
  type = number
}

variable "sandbox_new_run_headroom" {
  type = number
}

variable "bucket_name" {
  type = string
}

variable "bucket_arn" {
  type = string
}

variable "secret_arns" {
  description = "Environment variable name -> Secrets Manager ARN, injected as the server's secrets."
  type        = map(string)
}

variable "email_from" {
  type = string
}

variable "signup_approval_email" {
  type = string
}

variable "signup_allowlist" {
  type = string
}

variable "github_client_id" {
  type = string
}

variable "google_client_id" {
  type = string
}

variable "master_key_version" {
  type = number
}

variable "vapid_public_key" {
  type = string
}

variable "vapid_subject" {
  type = string
}
