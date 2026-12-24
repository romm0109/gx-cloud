variable "region" {
  description = "Region of the state bucket (and the default region of the environments)."
  type        = string
  default     = "us-east-1"
}

variable "state_bucket_name" {
  description = "Name of the Terraform state bucket. Null: gx-tfstate-<account id>."
  type        = string
  default     = null
}

variable "github_subject_prefix" {
  description = <<-EOT
    Start of the subject (sub) of the GitHub OIDC tokens allowed to assume the roles: the
    repository part, before ":environment:...", ":pull_request" or ":ref:...". This repository
    uses GitHub's immutable subjects (owner and repository with their numeric ids), so the
    roles stay bound to it even if its name is reused. Read it with
    `gh api repos/<owner>/<repo>/actions/oidc/customization/sub` (sub_claim_prefix); with
    immutable subjects off it is "repo:<owner>/<repo>".
  EOT
  type        = string
}
