provider "aws" {
  region = var.region

  default_tags {
    tags = {
      project     = "gx"
      environment = var.environment
    }
  }
}

data "aws_caller_identity" "current" {}

locals {
  name        = "gx-${var.environment}"
  bucket_name = coalesce(var.bucket_name, "${local.name}-${data.aws_caller_identity.current.account_id}")
  app_host    = coalesce(var.app_host, "app.${var.domain}")
}

module "network" {
  source = "./modules/network"

  environment = var.environment
  region      = var.region
  vpc_cidr    = var.vpc_cidr
  sandbox_azs = var.sandbox_azs
  bucket_name = local.bucket_name
}

module "ecr" {
  source = "./modules/ecr"

  environment = var.environment
}

module "data" {
  source = "./modules/data"

  environment           = var.environment
  db_subnet_ids         = module.network.db_subnet_ids
  rds_security_group_id = module.network.rds_security_group_id
  rds_instance_class    = var.rds_instance_class
  db_password_version   = var.db_password_version
  bucket_name           = local.bucket_name
}

module "edge" {
  source = "./modules/edge"

  environment                     = var.environment
  domain                          = var.domain
  vpc_id                          = module.network.vpc_id
  public_subnet_ids               = module.network.public_subnet_ids
  alb_security_group_id           = module.network.alb_security_group_id
  wait_for_certificate_validation = var.wait_for_certificate_validation
}

module "ecs" {
  source = "./modules/ecs"

  environment        = var.environment
  region             = var.region
  domain             = var.domain
  app_host           = local.app_host
  container_insights = var.container_insights
  enable_db_tunnel   = var.enable_db_tunnel

  vpc_id                            = module.network.vpc_id
  public_subnet_ids                 = module.network.public_subnet_ids
  server_security_group_id          = module.network.server_security_group_id
  sandbox_subnet_ids                = module.network.sandbox_subnet_ids
  sandbox_security_group_id         = module.network.sandbox_security_group_id
  target_group_arn                  = module.edge.target_group_arn
  health_check_grace_period_seconds = var.health_check_grace_period_seconds

  server_repository_url = module.ecr.server_repository_url
  server_repository_arn = module.ecr.server_repository_arn
  runner_repository_url = module.ecr.runner_repository_url
  runner_repository_arn = module.ecr.runner_repository_arn
  server_image_tag      = var.server_image_tag
  runner_image_tag      = var.runner_image_tag

  server_cpu               = var.server_cpu
  server_memory            = var.server_memory
  max_sandboxes            = var.max_sandboxes
  sandbox_new_run_headroom = var.sandbox_new_run_headroom
  bucket_name              = module.data.bucket_name
  bucket_arn               = module.data.bucket_arn
  secret_arns              = module.data.secret_arns

  email_from            = var.email_from
  signup_approval_email = var.signup_approval_email
  signup_allowlist      = var.signup_allowlist
  github_client_id      = var.github_client_id
  google_client_id      = var.google_client_id
  master_key_version    = var.master_key_version
  vapid_public_key      = var.vapid_public_key
  vapid_subject         = var.vapid_subject
}

module "monitoring" {
  source = "./modules/monitoring"

  environment  = var.environment
  region       = var.region
  alarm_emails = var.alarm_emails

  monthly_budget_usd = var.monthly_budget_usd
  budget_email       = var.budget_email

  cluster_name             = module.ecs.cluster_name
  server_service_name      = module.ecs.server_service_name
  server_log_group         = module.ecs.server_log_group
  sandbox_log_group        = module.ecs.sandbox_log_group
  alb_arn_suffix           = module.edge.alb_arn_suffix
  target_group_arn_suffix  = module.edge.target_group_arn_suffix
  rds_instance_id          = module.data.rds_instance_id
  rds_allocated_storage_gb = module.data.rds_allocated_storage_gb
  max_sandboxes            = var.max_sandboxes
}
