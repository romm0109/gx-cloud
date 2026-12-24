variable "environment" {
  description = "Environment name; repositories are named gx-<environment>-server and gx-<environment>-runner."
  type        = string
}

variable "keep_images" {
  description = "Number of most recent images kept in each repository."
  type        = number
  default     = 20
}
