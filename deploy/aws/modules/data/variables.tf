variable "environment" {
  description = "Environment name; resources are named gx-<environment>-..."
  type        = string
}

variable "db_subnet_ids" {
  description = "Private subnets of the RDS subnet group (two AZs)."
  type        = list(string)
}

variable "rds_security_group_id" {
  description = "The `rds` security group (5432 from the server only)."
  type        = string
}

variable "rds_instance_class" {
  description = "RDS instance class."
  type        = string
}

variable "db_password_version" {
  description = "Bump to set a new RDS master password and DATABASE_URL (then redeploy the server)."
  type        = number
}

variable "postgres_major_version" {
  description = "Postgres major version (engine version and parameter group family)."
  type        = string
  default     = "16"
}

variable "bucket_name" {
  description = "Name of the environment's S3 bucket."
  type        = string
}
