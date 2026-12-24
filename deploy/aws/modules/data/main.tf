locals {
  name = "gx-${var.environment}"

  # The server's secrets (task definition `secrets`). Terraform creates the entries; it writes
  # DATABASE_URL itself (during apply, below) and the others are put by hand (deploy/aws/README.md).
  # No secret value is ever in the state.
  secret_names = toset([
    "DATABASE_URL",
    "JWT_SECRET",
    "MASTER_KEYS",
    "OIDC_JWKS",
    "RESEND_API_KEY",
    "GITHUB_CLIENT_SECRET",
    "GOOGLE_CLIENT_SECRET",
    "VAPID_PRIVATE_KEY",
  ])
}

# --- RDS Postgres: single-AZ, private, TLS only ---

# The master password: generated for each run (ephemeral, never in the plan or the state) and sent
# to RDS and into DATABASE_URL only when db_password_version changes. Letters and digits only, so
# it needs no escaping in the URL. RDS-managed passwords are not used: RDS rotates them every
# 7 days, and DATABASE_URL would then hold a stale password.
ephemeral "aws_secretsmanager_random_password" "db" {
  password_length     = 40
  exclude_punctuation = true
}

resource "aws_db_subnet_group" "main" {
  name       = local.name
  subnet_ids = var.db_subnet_ids

  tags = { Name = local.name }
}

resource "aws_db_parameter_group" "main" {
  name   = "${local.name}-postgres${var.postgres_major_version}"
  family = "postgres${var.postgres_major_version}"

  parameter {
    name  = "rds.force_ssl"
    value = "1"
    # What RDS reports for this parameter; "immediate" (the default) shows a change on every plan.
    apply_method = "pending-reboot"
  }
}

resource "aws_db_instance" "main" {
  identifier     = local.name
  engine         = "postgres"
  engine_version = var.postgres_major_version
  instance_class = var.rds_instance_class

  db_name             = "gx"
  username            = "gx"
  password_wo         = ephemeral.aws_secretsmanager_random_password.db.random_password
  password_wo_version = var.db_password_version

  allocated_storage = 20
  storage_type      = "gp3"
  storage_encrypted = true

  multi_az               = false
  publicly_accessible    = false
  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [var.rds_security_group_id]
  parameter_group_name   = aws_db_parameter_group.main.name

  backup_retention_period    = 7
  auto_minor_version_upgrade = true
  copy_tags_to_snapshot      = true

  deletion_protection       = true
  skip_final_snapshot       = false
  final_snapshot_identifier = "${local.name}-final"

  tags = { Name = local.name }
}

# --- S3: run artifacts and checkpoints. Private, no versioning, runs/ expires after 30 days ---

resource "aws_s3_bucket" "main" {
  bucket = var.bucket_name

  tags = { Name = var.bucket_name }
}

resource "aws_s3_bucket_public_access_block" "main" {
  bucket = aws_s3_bucket.main.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "main" {
  bucket = aws_s3_bucket.main.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "main" {
  bucket = aws_s3_bucket.main.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# Versioning stays off: no aws_s3_bucket_versioning resource (a new bucket is unversioned).

resource "aws_s3_bucket_lifecycle_configuration" "main" {
  bucket = aws_s3_bucket.main.id

  rule {
    id     = "expire-runs"
    status = "Enabled"

    filter {
      prefix = "runs/"
    }

    expiration {
      days = 30
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# --- Secrets Manager: the entries; Terraform writes DATABASE_URL, the rest are filled by hand ---

resource "aws_secretsmanager_secret" "server" {
  for_each = local.secret_names

  name = "gx/${var.environment}/${each.key}"
  description = (each.key == "DATABASE_URL"
    ? "gx ${var.environment} server: DATABASE_URL (written by Terraform with the RDS password)"
  : "gx ${var.environment} server: ${each.key} (value set by hand, see deploy/aws/README.md)")
  recovery_window_in_days = 7
}

data "aws_region" "current" {}

# DATABASE_URL: a direct connection, TLS verified against the RDS CA the server image ships
# (NODE_EXTRA_CA_CERTS). Written by `aws secretsmanager put-secret-value` during apply, with the
# same ephemeral password as the instance, in the same run: only when db_password_version changes
# (the replacement runs the provisioner), and after the instance has the password (it references
# it). Not an aws_secretsmanager_secret_version: that resource reads the value back on every
# refresh, and the plan role may not read secret values (bootstrap `NoSecretValues`). The plan never
# reads the secret and the password is never in the plan or the state.
#
# The URL goes in through the environment and stdin (`file:///dev/stdin`), never on a command
# line, and nothing prints it: the CLI prints the new version id only.
resource "terraform_data" "database_url" {
  triggers_replace = var.db_password_version

  provisioner "local-exec" {
    command = "printf '%s' \"$DATABASE_URL\" | aws secretsmanager put-secret-value --region \"$SECRET_REGION\" --secret-id \"$SECRET_ID\" --secret-string file:///dev/stdin --query VersionId --output text"
    environment = {
      SECRET_ID     = aws_secretsmanager_secret.server["DATABASE_URL"].arn
      SECRET_REGION = data.aws_region.current.name
      DATABASE_URL  = "postgres://${aws_db_instance.main.username}:${ephemeral.aws_secretsmanager_random_password.db.random_password}@${aws_db_instance.main.endpoint}/${aws_db_instance.main.db_name}?sslmode=verify-full"
    }
  }
}
