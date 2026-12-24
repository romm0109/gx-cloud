output "cluster_name" {
  value = aws_ecs_cluster.main.name
}

output "cluster_arn" {
  value = aws_ecs_cluster.main.arn
}

output "server_service_name" {
  value = aws_ecs_service.server.name
}

output "server_task_definition_family" {
  value = aws_ecs_task_definition.server.family
}

output "sandbox_task_definition_family" {
  value = aws_ecs_task_definition.sandbox.family
}

output "gateway_dns_name" {
  value = local.gateway_host
}

output "namespace_name" {
  value = aws_service_discovery_private_dns_namespace.main.name
}

output "server_log_group" {
  value = aws_cloudwatch_log_group.server.name
}

output "sandbox_log_group" {
  value = aws_cloudwatch_log_group.sandbox.name
}

output "server_task_role_arn" {
  value = aws_iam_role.server_task.arn
}

output "server_execution_role_arn" {
  value = aws_iam_role.server_execution.arn
}

output "sandbox_execution_role_arn" {
  value = aws_iam_role.sandbox_execution.arn
}
