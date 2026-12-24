# One-time, per-account bootstrap. Applied by hand with local state (keep the resulting
# terraform.tfstate somewhere safe, it is not committed):
#
#   terraform -chdir=deploy/aws/bootstrap init
#   terraform -chdir=deploy/aws/bootstrap apply
#
# It creates the S3 bucket that holds every environment's state, GitHub's OIDC provider, and the
# two roles GitHub Actions assume (no stored AWS key):
#   - deploy: only from the GitHub environment `production`; pushes images, deploys, applies.
#   - plan:   from pull requests; read-only, may only write the state lock object.
# The roles are named github-gx-*, outside the gx-* pattern the deploy role may manage in IAM,
# so the deploy role cannot edit its own permissions.

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      project = "gx"
    }
  }
}

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  account_id        = data.aws_caller_identity.current.account_id
  partition         = data.aws_partition.current.partition
  state_bucket_name = coalesce(var.state_bucket_name, "gx-tfstate-${local.account_id}")
  state_bucket_arn  = "arn:${local.partition}:s3:::${local.state_bucket_name}"
}

# --- Terraform state bucket ---

resource "aws_s3_bucket" "state" {
  bucket = local.state_bucket_name

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_s3_bucket_versioning" "state" {
  bucket = aws_s3_bucket.state.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_public_access_block" "state" {
  bucket = aws_s3_bucket.state.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "state" {
  bucket = aws_s3_bucket.state.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

# --- GitHub OIDC ---

resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  # AWS no longer checks these for GitHub's provider, but older providers require a value.
  thumbprint_list = [
    "6938fd4d98bab03faadb97b34396831e3780aea1",
    "1c58a3a8518e8759bf075b76b750d4f2df264fcd",
  ]
}
