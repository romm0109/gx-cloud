# Read by the deploy scripts (deploy/scripts) and the README; keep the names stable.

output "region" {
  value = var.region
}

output "vpc_id" {
  value = module.network.vpc_id
}

output "cluster_name" {
  value = module.ecs.cluster_name
}

output "server_service_name" {
  value = module.ecs.server_service_name
}

output "server_task_definition_family" {
  value = module.ecs.server_task_definition_family
}

output "sandbox_task_definition_family" {
  value = module.ecs.sandbox_task_definition_family
}

output "server_ecr_repository_url" {
  value = module.ecr.server_repository_url
}

output "runner_ecr_repository_url" {
  value = module.ecr.runner_repository_url
}

# The server runs in the public subnets with a public IP (also used by the migration task).
output "server_subnet_ids" {
  value = module.network.public_subnet_ids
}

output "server_security_group_id" {
  value = module.network.server_security_group_id
}

output "sandbox_subnet_ids" {
  value = module.network.sandbox_subnet_ids
}

output "sandbox_security_group_ids" {
  value = [module.network.sandbox_security_group_id]
}

output "gateway_dns_name" {
  description = "The server's gateway as sandboxes reach it (Cloud Map private DNS), ports 8080 and 8081."
  value       = module.ecs.gateway_dns_name
}

output "alb_dns_name" {
  description = "Target of the Cloudflare CNAME api.<domain> (DNS only, grey cloud)."
  value       = module.edge.alb_dns_name
}

output "api_url" {
  value = module.edge.api_url
}

output "bucket_name" {
  value = module.data.bucket_name
}

output "acm_validation_records" {
  description = "Add these CNAMEs in Cloudflare so ACM issues the api.<domain> certificate."
  value       = module.edge.acm_validation_records
}

output "secret_arns" {
  description = "Server secret name -> Secrets Manager ARN; fill the values by hand (README)."
  value       = module.data.secret_arns
}

output "rds_endpoint" {
  value = module.data.rds_endpoint
}


output "dashboard_url" {
  value = module.monitoring.dashboard_url
}

output "alerts_topic_arn" {
  value = module.monitoring.alerts_topic_arn
}
