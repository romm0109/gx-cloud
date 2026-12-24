output "rds_endpoint" {
  description = "host:port of the Postgres instance."
  value       = aws_db_instance.main.endpoint
}

output "rds_address" {
  value = aws_db_instance.main.address
}

output "rds_database_name" {
  value = aws_db_instance.main.db_name
}

output "rds_username" {
  value = aws_db_instance.main.username
}

output "bucket_name" {
  value = aws_s3_bucket.main.id
}

output "bucket_arn" {
  value = aws_s3_bucket.main.arn
}

output "secret_arns" {
  description = "Server secret name (the environment variable) -> Secrets Manager ARN."
  value       = { for k, s in aws_secretsmanager_secret.server : k => s.arn }
}

# The DBInstanceIdentifier dimension of the AWS/RDS metrics.
output "rds_instance_id" {
  value = aws_db_instance.main.identifier
}

output "rds_allocated_storage_gb" {
  value = aws_db_instance.main.allocated_storage
}
