locals {
  # server: apps/server/Dockerfile. runner: the sandbox image (apps/runner/docker/runner.Dockerfile).
  repositories = toset(["server", "runner"])
}

resource "aws_ecr_repository" "this" {
  for_each = local.repositories

  name = "gx-${var.environment}-${each.key}"

  # pnpm deploy:server|runner push :<git sha> and, once the deploy succeeded, move :latest to it
  # (the tag of the revisions Terraform registers), so tags stay mutable.
  image_tag_mutability = "MUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }
}

resource "aws_ecr_lifecycle_policy" "this" {
  for_each = aws_ecr_repository.this

  repository = each.value.name
  policy = jsonencode({
    rules = [{
      rulePriority = 1
      description  = "Keep the last ${var.keep_images} images"
      selection = {
        tagStatus   = "any"
        countType   = "imageCountMoreThan"
        countNumber = var.keep_images
      }
      action = { type = "expire" }
    }]
  })
}
