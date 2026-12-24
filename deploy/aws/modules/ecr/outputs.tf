output "server_repository_url" {
  value = aws_ecr_repository.this["server"].repository_url
}

output "server_repository_arn" {
  value = aws_ecr_repository.this["server"].arn
}

output "runner_repository_url" {
  value = aws_ecr_repository.this["runner"].repository_url
}

output "runner_repository_arn" {
  value = aws_ecr_repository.this["runner"].arn
}
