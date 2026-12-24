environment = "production"
region      = "us-east-1"

# The API is served at api.<domain>; the dashboard at app_host (default app.<domain>).
domain   = "example.com"
app_host = "app.example.com"

sandbox_azs = 1

server_cpu               = 1024
server_memory            = 2048
max_sandboxes            = 20
sandbox_new_run_headroom = 2
rds_instance_class       = "db.t4g.micro"

# Bump to set a new RDS master password and DATABASE_URL in the same apply, then redeploy the
# server (README, "Fill the secrets"). 2: DATABASE_URL moved to a terraform_data provisioner,
# whose first apply writes a new password, so the instance gets the same one.
db_password_version = 2

# Non-secret server settings. Placeholders: set the real values before the first apply.
email_from       = "gx Cloud <noreply@example.com>"
github_client_id = "your-github-oauth-client-id"
# Google sign-in: the Google OAuth client's id turns it on (put GOOGLE_CLIENT_SECRET first). "" = off.
google_client_id   = ""
master_key_version = 1
vapid_public_key   = "your-vapid-public-key"
vapid_subject      = "mailto:support@example.com"

# Invite-only sign-up. While signup_approval_email is set, every new account waits until that
# address approves it from the email it gets. Set it to "" to let everyone in (waiting accounts too).
# signup_allowlist: emails or *@domain entries, comma-separated, that are let in without asking.
signup_approval_email = "you@example.com"
signup_allowlist      = ""

# Who gets the CloudWatch alarms (modules/monitoring). Each address gets a confirmation email
# from AWS and must click its link before alerts arrive. Empty: alarms fire with no email.
alarm_emails = ["you@example.com"]

# Monthly AWS cost budget (modules/monitoring): emails at 80 % and 100 % of actual spend and at
# 100 % of forecasted spend.
monthly_budget_usd = 150
budget_email       = "you@example.com"
