variable "environment" {
  description = "Environment name; resources are named gx-<environment>-..."
  type        = string
}

variable "region" {
  description = "AWS region (for the VPC endpoint service names)."
  type        = string
}

variable "vpc_cidr" {
  description = "CIDR block of the VPC (a /16 is expected)."
  type        = string
}

variable "sandbox_azs" {
  description = "Number of AZs with a private sandbox subnet and the interface endpoints."
  type        = number
}

variable "bucket_name" {
  description = "The environment's S3 bucket: the only bucket of ours the S3 gateway endpoint allows."
  type        = string
}
