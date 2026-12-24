variable "environment" {
  description = "Environment name; resources are named gx-<environment>-..."
  type        = string
}

variable "domain" {
  description = "Registrable domain; the certificate is for api.<domain>."
  type        = string
}

variable "vpc_id" {
  type = string
}

variable "public_subnet_ids" {
  description = "Public subnets of the ALB (two AZs)."
  type        = list(string)
}

variable "alb_security_group_id" {
  type = string
}

variable "wait_for_certificate_validation" {
  description = "Wait (during apply) until the ACM certificate is issued. Off: the DNS record is added by hand."
  type        = bool
  default     = false
}
