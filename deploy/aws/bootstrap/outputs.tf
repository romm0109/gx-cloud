output "state_bucket" {
  description = "Pass as -backend-config=\"bucket=...\" to `terraform init` in deploy/aws."
  value       = aws_s3_bucket.state.bucket
}

output "deploy_role_arn" {
  description = "GitHub Actions role for the production environment (deploys and terraform apply)."
  value       = aws_iam_role.deploy.arn
}

output "plan_role_arn" {
  description = "GitHub Actions role for pull requests (terraform plan)."
  value       = aws_iam_role.plan.arn
}
