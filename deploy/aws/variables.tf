variable "environment" {
  description = "Environment name (`production`). Every resource is named gx-<environment>-..."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.environment))
    error_message = "environment must be lowercase letters, digits and dashes (2-21 characters)."
  }
}

variable "region" {
  description = "AWS region for every resource of this environment."
  type        = string
  default     = "us-east-1"
}

variable "domain" {
  description = "Registrable domain. The API is served at api.<domain>, the dashboard at app.<domain>."
  type        = string
}

variable "app_host" {
  description = "Host of the dashboard (APP_URL is https://<app_host>). Null: app.<domain>. Keep it under domain: the session cookie needs the dashboard and the API on the same site."
  type        = string
  default     = null
}

variable "vpc_cidr" {
  description = "CIDR block of the environment's VPC (/16 expected: subnets are carved as /20 and /24)."
  type        = string
  default     = "10.20.0.0/16"
}

variable "sandbox_azs" {
  description = "Number of availability zones with a private sandbox subnet (and the ECR/Logs interface endpoints)."
  type        = number
  default     = 1

  validation {
    condition     = var.sandbox_azs >= 1 && var.sandbox_azs <= 3
    error_message = "sandbox_azs must be between 1 and 3."
  }
}

variable "bucket_name" {
  description = "Name of the environment's S3 bucket. Null: gx-<environment>-<account id>."
  type        = string
  default     = null
}

# Sizes used by the ecs and data modules.

variable "server_cpu" {
  description = "Server task CPU units (1024 = 1 vCPU)."
  type        = number
  default     = 1024
}

variable "server_memory" {
  description = "Server task memory in MiB."
  type        = number
  default     = 2048
}

variable "max_sandboxes" {
  description = "Global cap on running sandboxes, passed to the server as MAX_SANDBOXES. Sized to the 44 vCPU Fargate quota: slice sandboxes are 4 vCPU (deploy/aws/README.md, section 4)."
  type        = number
  default     = 10
}

variable "sandbox_new_run_headroom" {
  description = "Sandbox slots kept for new runs, passed to the server as SANDBOX_NEW_RUN_HEADROOM."
  type        = number
  default     = 2
}

variable "rds_instance_class" {
  description = "RDS Postgres instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_password_version" {
  description = "Bump to set a new RDS master password and DATABASE_URL, then redeploy the server."
  type        = number
  default     = 1
}

# --- ecs ---

variable "server_image_tag" {
  description = "Server image tag the task definition starts with. Deploys register new revisions (pnpm deploy:server) and move :latest to their image."
  type        = string
  default     = "latest"
}

variable "runner_image_tag" {
  description = "Runner (sandbox) image tag the task definition starts with. Deploys register new revisions (pnpm deploy:runner) and move :latest to their image."
  type        = string
  default     = "latest"
}

variable "container_insights" {
  description = "CloudWatch Container Insights on the cluster (extra cost)."
  type        = bool
  default     = false
}

variable "alarm_emails" {
  description = "Email addresses the CloudWatch alarms notify (modules/monitoring). Each must confirm the subscription email AWS sends."
  type        = list(string)
  default     = []
}

variable "monthly_budget_usd" {
  description = "Monthly AWS cost budget in USD (modules/monitoring). Emails go out at 80 % and 100 % of actual spend and at 100 % of forecasted spend."
  type        = number
  default     = 150
}

variable "budget_email" {
  description = "Email address the AWS budget alerts go to (modules/monitoring)."
  type        = string
}

variable "enable_db_tunnel" {
  description = "ECS Exec on the server service, for an SSM port-forwarding tunnel to RDS (README: database tunnel). Off by default."
  type        = bool
  default     = false
}

variable "health_check_grace_period_seconds" {
  description = "Seconds the server service ignores ALB health checks after a task starts."
  type        = number
  default     = 120
}

# Non-secret server settings that differ per environment (secrets are in Secrets Manager).

variable "email_from" {
  description = "EMAIL_FROM: sender of the server's emails (a domain verified in Resend)."
  type        = string
}

variable "github_client_id" {
  description = "GITHUB_CLIENT_ID of the environment's GitHub OAuth app."
  type        = string
}

variable "google_client_id" {
  description = "GOOGLE_CLIENT_ID of the environment's Google OAuth client. Set: Google sign-in is on (GOOGLE_MODE=real) and the server reads GOOGLE_CLIENT_SECRET. Empty: Google sign-in is off."
  type        = string
  default     = ""
}

variable "master_key_version" {
  description = "MASTER_KEY_VERSION: the MASTER_KEYS version new values are encrypted with."
  type        = number
  default     = 1
}

variable "vapid_public_key" {
  description = "VAPID_PUBLIC_KEY for web push (the private key is a secret)."
  type        = string
}

variable "vapid_subject" {
  description = "VAPID_SUBJECT, a mailto: or https: URL."
  type        = string
}

variable "signup_approval_email" {
  description = "SIGNUP_APPROVAL_EMAIL: who approves new sign-ups. Empty: anyone can sign up."
  type        = string
  default     = ""
}

variable "signup_allowlist" {
  description = "SIGNUP_ALLOWLIST: comma-separated emails or *@domain entries that skip the approval."
  type        = string
  default     = ""
}

# --- edge ---

variable "wait_for_certificate_validation" {
  description = "Wait during apply until the ACM certificate for api.<domain> is issued (README: first deploy)."
  type        = bool
  default     = false
}
