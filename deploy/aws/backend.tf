# State lives in the S3 bucket made by ./bootstrap, with S3 native locking (a `.tflock` object
# next to the state, no DynamoDB table). The backend is a partial configuration: the bucket, the
# key and the region are passed at init, so one set of files serves every environment:
#
#   terraform -chdir=deploy/aws init \
#     -backend-config="bucket=<state bucket from the bootstrap output>" \
#     -backend-config="key=gx/production/terraform.tfstate" \
#     -backend-config="region=us-east-1"
#
# CI without AWS credentials runs `init -backend=false` and `validate` only.

terraform {
  required_version = ">= 1.11"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }

  backend "s3" {
    use_lockfile = true
  }
}
