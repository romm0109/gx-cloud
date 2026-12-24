# gx Cloud on AWS (`deploy/aws`)

Terraform (>= 1.11, or OpenTofu >= 1.11) for one environment of gx Cloud: the server on ECS Fargate
behind an ALB, sandboxes as Fargate tasks in a private subnet with no internet route, RDS Postgres,
an S3 bucket and the secrets. Every name carries the environment (`gx-production-...`), so a second
environment is a second var file. The Fly.io setup (`deploy/fly`) is unchanged.

## Layout

```
deploy/aws/
  bootstrap/          once per account: state bucket, GitHub OIDC provider, deploy/plan roles (local state)
  modules/
    network/          VPC, public/db/sandbox subnets, routes (no NAT), S3 gateway + ECR/Logs interface endpoints, all security groups
    ecr/              gx-<env>-server and gx-<env>-runner repositories, last 20 images kept
    data/             RDS Postgres, S3 bucket, Secrets Manager entries (no values)
    ecs/              cluster, Cloud Map <env>.gx.internal, log groups, IAM, server + sandbox task definitions, server service
    edge/             ACM certificate for api.<domain>, ALB, HTTPS listener, HTTP -> HTTPS redirect
  envs/production.tfvars
  main.tf  variables.tf  outputs.tf  backend.tf
```

## 1. Bootstrap (once per AWS account)

```bash
cd deploy/aws/bootstrap
terraform init
terraform apply          # local state, keep terraform.tfstate somewhere safe
terraform output
```

Copy the outputs into the GitHub repository's **variables** (Settings -> Secrets and variables ->
Actions -> Variables): the state bucket and the role ARNs the workflows assume through OIDC. No AWS
key goes into GitHub.

## 2. Init, plan, apply

```bash
terraform -chdir=deploy/aws init \
  -backend-config="bucket=<state bucket from the bootstrap output>" \
  -backend-config="key=gx/production/terraform.tfstate" \
  -backend-config="region=us-east-1"

terraform -chdir=deploy/aws plan  -var-file=envs/production.tfvars
terraform -chdir=deploy/aws apply -var-file=envs/production.tfvars
```

Before the first apply, replace the placeholders in `envs/production.tfvars`: `domain`,
`app_host` (the dashboard's host; unset, `app.<domain>`), `email_from`, `github_client_id`, `vapid_public_key`, `vapid_subject`.
`google_client_id` is optional: set, it turns Google sign-in on (put `GOOGLE_CLIENT_SECRET` first).

`terraform -chdir=deploy/aws output` lists what the deploy scripts read (`cluster_name`,
`server_service_name`, the task definition families, ECR URLs, subnets, security groups,
`gateway_dns_name`, `alb_dns_name`, `api_url`, `bucket_name`, `acm_validation_records`,
`secret_arns`, ...).

## 3. Fill the secrets

Terraform creates the eight entries `gx/<env>/<NAME>`. It writes `DATABASE_URL` itself; put each
of the others once by hand; nothing secret is in the state, the repo or GitHub. `GOOGLE_CLIENT_SECRET`
is only needed for Google sign-in:

```bash
aws secretsmanager put-secret-value --secret-id gx/production/JWT_SECRET --secret-string "$(openssl rand -base64 48)"
```

| Secret | Value |
| --- | --- |
| `DATABASE_URL` | written by Terraform, see below |
| `JWT_SECRET` | at least 32 random characters |
| `MASTER_KEYS` | `{"1":"<base64 of 32 random bytes>"}` (`openssl rand -base64 32`); version = `master_key_version` |
| `OIDC_JWKS` | a private JWKS, `{"keys":[...]}` (`generateOidcJwksJson()`, see docs/deployment.md 2.6) |
| `RESEND_API_KEY` | the Resend API key |
| `GITHUB_CLIENT_SECRET` | the GitHub OAuth app's client secret |
| `GOOGLE_CLIENT_SECRET` | the Google OAuth client's secret; required before `google_client_id` is set, otherwise leave it empty |
| `VAPID_PRIVATE_KEY` | the private half of `vapid_public_key` (`npx web-push generate-vapid-keys`) |

`DATABASE_URL`: Terraform generates the RDS master password (an ephemeral
`aws_secretsmanager_random_password`), sets it on the instance (`password_wo`, write-only) and, in
the same apply, writes `postgres://gx:<password>@<endpoint>/gx?sslmode=verify-full` into the secret
with `aws secretsmanager put-secret-value` (`terraform_data.database_url`, a `local-exec`
provisioner that gets the URL through its environment and stdin). The password is never in the plan
or the state, and the plan never reads the secret: an `aws_secretsmanager_secret_version` would read
the value back on every refresh, and the plan role is denied secret values (bootstrap
`NoSecretValues`). The write runs on apply under the deploy role, which needs the AWS CLI on the
machine that applies. TLS is verified against the Amazon RDS CA, which the server image ships
(`NODE_EXTRA_CA_CERTS`, see `apps/server/Dockerfile`).

The password does not rotate: an RDS-managed password (`manage_master_user_password`) rotates every
7 days, and `DATABASE_URL` would then hold a stale one. For a new password, bump
`db_password_version` (default 1; production sets it in `envs/production.tfvars`), apply, then
redeploy the server. The server reads its secrets when its task starts, so new database connections
fail between the apply and the redeploy (a few minutes): do it at a quiet time.

`terraform_data.database_url` replaces the `aws_secretsmanager_secret_version` an environment
created before it. An existing environment drops the old resource from its state once, before its
first plan with the new code (the secret in AWS stays as it is), and bumps `db_password_version` in
the same change, because creating the `terraform_data` writes a new password:

```bash
AWS_PROFILE=gx terraform -chdir=deploy/aws state rm module.data.aws_secretsmanager_secret_version.database_url
```

## 4. Fargate vCPU quota

New accounts have a low Fargate limit. In Service Quotas -> AWS Fargate -> **"Fargate On-Demand
vCPU resource count"**, request at least `MAX_SANDBOXES x 4 + 4` (a slice sandbox is 4 vCPU and
16 GB, a main or demo sandbox 2 vCPU; plus the server and a migration task): 44 for
`max_sandboxes = 10`. To allow more sandboxes, raise the quota first, then `max_sandboxes`.

## 5. DNS (Cloudflare)

DNS is not managed here.

1. `terraform output acm_validation_records`: add each record as a CNAME in Cloudflare, **DNS
   only** (grey cloud). ACM issues the certificate a few minutes later.
2. CNAME `api.<domain>` -> `alb_dns_name`, **DNS only** (grey cloud): TLS ends at the ALB with the
   ACM certificate, and Cloudflare's proxy would cut long SSE streams.

## 6. First deploy, in order

The HTTPS listener needs an issued certificate, so the first apply goes in two steps:

1. `apply -var-file=envs/production.tfvars -target=module.edge.aws_acm_certificate.api`, add the
   validation record (step 5.1) and wait until the certificate is **Issued**
   (or apply with `-var=wait_for_certificate_validation=true`, which waits for it).
2. Full `apply`. The server service starts with `:latest` images that don't exist yet; that is fine.
3. Fill the secrets (step 3).
4. Push the images: `pnpm deploy:runner production`, then `pnpm deploy:server production` (it runs
   the migrations as a one-off task first, then updates the service). Both are also GitHub workflows.

Images: deploys push `:<git sha>` and register a task definition revision with it; after a
successful deploy they also move `:latest` to that image. Terraform's own revisions use `:latest`
(`server_image_tag`, `runner_image_tag`), so when an apply registers a new sandbox revision (the
newest revision is the one sandboxes start with) it runs the last deployed runner, not a missing tag.
5. The service becomes healthy (`GET /health` through the ALB); then add the `api.<domain>` CNAME
   and deploy the dashboard (`pnpm deploy:dashboard production`).

Later deploys register new task definition revisions; Terraform ignores the service's
`task_definition`, so `apply` doesn't roll the server back.

## GitHub setup

The workflows in `.github/workflows` reach AWS only through OIDC (the bootstrap's roles), never
with an access key.

Repository **variables** (Settings -> Secrets and variables -> Actions -> Variables):

| Variable | Value |
| --- | --- |
| `AWS_DEPLOY_ROLE_ARN` | bootstrap output `deploy_role_arn` |
| `AWS_PLAN_ROLE_ARN` | bootstrap output `plan_role_arn` |
| `AWS_REGION` | the region of the environment, e.g. `us-east-1` |
| `TF_STATE_BUCKET` | bootstrap output `state_bucket` |
| `VITE_API_URL` | `https://api.<domain>` (the `api_url` output) |

Repository **secret**: `CLOUDFLARE_API_TOKEN`, a Cloudflare token allowed to deploy the dashboard.

Environment **`production`** (Settings -> Environments): add a required reviewer, and limit
deployment branches to `main`. The deploy role trusts only jobs of this environment.

| Workflow | Trigger | Does |
| --- | --- | --- |
| CI | pull requests, pushes to `main` | typecheck, lint, unit tests, `pnpm infra:check` on Terraform 1.11.4 (`fmt -check`, then `validate` for this root and `bootstrap/`, no AWS) |
| Deploy infra | pull requests touching `deploy/aws/**` | `terraform plan`, posted as one PR comment (plan role) |
| Deploy infra | **Run workflow** on `main` | a plan job (plan role, plan in the job summary), then, once a `production` reviewer has read it and approved, `apply` of exactly that saved plan |
| Deploy server | **Run workflow** on `main` | `pnpm deploy:server production`: image, migrations, then the service |
| Deploy runner | **Run workflow** on `main` | `pnpm deploy:runner production`: sandbox image and task definition revision |
| Deploy dashboard | **Run workflow** on `main` | `pnpm deploy:dashboard production` to Cloudflare (no AWS) |

Nothing deploys on push. Locally, the same `pnpm deploy:*` commands need `aws`, `docker`, `jq` and
an initialized `deploy/aws` (step 2); set `GX_TF_OUTPUTS_FILE` to a saved
`terraform output -json` to skip Terraform.

## Adding staging later

Copy `envs/production.tfvars` to `envs/staging.tfvars`, set `environment = "staging"` and its own
`domain`/settings, then init with `key=gx/staging/terraform.tfstate` (`-reconfigure`) and apply
with `-var-file=envs/staging.tfvars`. Every resource name and the state key include the
environment, so staging is a full separate copy. Allow the GitHub `staging` environment in the
bootstrap's trust policy if workflows deploy it.

## Database tunnel (looking at the data)

RDS is private: no public address, no route to the internet, port 5432 open only to the server's
security group. To look at the data from your machine, open an SSM port-forwarding tunnel through
the running server task (ECS Exec). It opens no port and authenticates with your AWS credentials.
It is off by default; turn it on only while you need it.

Who can use it: anyone with `ecs:ExecuteCommand` on the cluster. ECS Exec can also open a shell in
the server container, which holds every server secret, so keep that permission to admins. The
GitHub deploy role is denied it (`DenyInteractiveSessions` in `bootstrap/iam.tf`). CloudTrail
records each `ExecuteCommand` and `StartSession` call.

Needs the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
for the AWS CLI (`brew install --cask session-manager-plugin` on macOS).

1. Turn it on and roll the server (a running task picks ECS Exec up only after a new deployment;
   the server is stop-first, so this is a short outage):

   ```bash
   terraform -chdir=deploy/aws plan  -var-file=envs/production.tfvars -var=enable_db_tunnel=true
   terraform -chdir=deploy/aws apply -var-file=envs/production.tfvars -var=enable_db_tunnel=true
   aws ecs update-service --cluster gx-production --service gx-production-server --force-new-deployment
   ```

2. When the new task is running, open the tunnel (leave it running in its own terminal):

   ```bash
   TASK=$(aws ecs list-tasks --cluster gx-production --service-name gx-production-server --query 'taskArns[0]' --output text)
   RUNTIME=$(aws ecs describe-tasks --cluster gx-production --tasks "$TASK" --query 'tasks[0].containers[?name==`server`].runtimeId | [0]' --output text)
   DB=$(aws rds describe-db-instances --db-instance-identifier gx-production --query 'DBInstances[0].Endpoint.Address' --output text)
   aws ssm start-session --target "ecs:gx-production_${TASK##*/}_${RUNTIME}" \
     --document-name AWS-StartPortForwardingSessionToRemoteHost \
     --parameters "host=$DB,portNumber=5432,localPortNumber=5432"
   ```

3. Connect any Postgres client to `localhost:5432`, database `gx`, user `gx`, SSL mode `require`
   (not `verify-full`: the certificate names the RDS host, not `localhost`). The password is the
   one in the `gx/production/DATABASE_URL` secret; copy it from the Secrets Manager console. This
   is the master user, so it can write and delete: prefer a read-only Postgres role for browsing.

4. Turn it off again: the same plan and apply without `-var=enable_db_tunnel=true`, then
   `--force-new-deployment` once more. Any later apply without the variable (the Deploy infra
   workflow's too) also turns it off.

## Cost notes

- No NAT gateway. The interface endpoints (ECR API, ECR Docker, CloudWatch Logs) cost about
  **$7.30 a month each per AZ** (3 endpoints x `sandbox_azs`), plus data processed; the S3 gateway
  endpoint is free.
- RDS `db.t4g.micro`, single-AZ, 20 GB gp3: the smallest sensible Postgres.
- The ALB: about $16 a month plus LCUs. The server (1 vCPU, 2 GB) runs all the time.
- Sandboxes (2 vCPU, 4 GB Fargate on demand): about **$0.10 per sandbox hour**, only while they run.
- Logs: server kept 14 days, sandboxes 30 days. Container Insights off (`container_insights`).
