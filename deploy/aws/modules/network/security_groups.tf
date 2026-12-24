# All five security groups of the environment live here, so the ecs, data and edge modules only
# take their ids: no module depends on another, and no rule needs a group from a module that in
# turn needs this one (no dependency cycle).
#
# Groups are declared without inline rules; every rule is its own resource below. Terraform
# removes the allow-all egress rule AWS adds to a new group, so a group with no egress rule
# resource has no outbound access at all.
#
# | Group     | Inbound                                   | Outbound                                          |
# | --------- | ----------------------------------------- | ------------------------------------------------- |
# | alb       | 443 and 80 from anywhere                  | 3000 to server                                    |
# | server    | 3000 from alb; 8080 and 8081 from sandbox | all                                               |
# | sandbox   | none                                      | 8080, 8081 to server; 443 to endpoints; 443 to S3 |
# | endpoints | 443 from sandbox (and server, see below)  | none                                              |
# | rds       | 5432 from server                          | none                                              |

resource "aws_security_group" "alb" {
  name        = "${local.name}-alb"
  description = "gx ${var.environment} public ALB"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-alb" }
}

resource "aws_security_group" "server" {
  name        = "${local.name}-server"
  description = "gx ${var.environment} server task"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-server" }
}

resource "aws_security_group" "sandbox" {
  name        = "${local.name}-sandbox"
  description = "gx ${var.environment} sandboxes: no inbound, outbound to the gateway, endpoints and S3 only"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-sandbox" }
}

resource "aws_security_group" "endpoints" {
  name        = "${local.name}-endpoints"
  description = "gx ${var.environment} interface VPC endpoints (ECR, Logs)"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-endpoints" }
}

resource "aws_security_group" "rds" {
  name        = "${local.name}-rds"
  description = "gx ${var.environment} Postgres"
  vpc_id      = aws_vpc.main.id

  tags = { Name = "${local.name}-rds" }
}

# --- alb ---

resource "aws_vpc_security_group_ingress_rule" "alb_https" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from anywhere"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_ingress_rule" "alb_http" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTP from anywhere (redirected to HTTPS)"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 80
  to_port           = 80
}

resource "aws_vpc_security_group_egress_rule" "alb_to_server" {
  security_group_id            = aws_security_group.alb.id
  description                  = "To the server HTTP port"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
}

# --- server ---

resource "aws_vpc_security_group_ingress_rule" "server_from_alb" {
  security_group_id            = aws_security_group.server.id
  description                  = "HTTP from the ALB"
  referenced_security_group_id = aws_security_group.alb.id
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
}

resource "aws_vpc_security_group_ingress_rule" "server_from_sandbox_api" {
  security_group_id            = aws_security_group.server.id
  description                  = "API from sandboxes (runner calls, private name)"
  referenced_security_group_id = aws_security_group.sandbox.id
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
}

resource "aws_vpc_security_group_ingress_rule" "server_from_sandbox_gateway" {
  security_group_id            = aws_security_group.server.id
  description                  = "Egress gateway from sandboxes"
  referenced_security_group_id = aws_security_group.sandbox.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_vpc_security_group_ingress_rule" "server_from_sandbox_proxy" {
  security_group_id            = aws_security_group.server.id
  description                  = "Egress proxy from sandboxes"
  referenced_security_group_id = aws_security_group.sandbox.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
}

resource "aws_vpc_security_group_egress_rule" "server_all" {
  security_group_id = aws_security_group.server.id
  description       = "All outbound (AWS APIs, GitHub, model providers, RDS)"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# --- sandbox: no ingress rule may reference this group as its security_group_id ---

resource "aws_vpc_security_group_egress_rule" "sandbox_to_server_api" {
  security_group_id            = aws_security_group.sandbox.id
  description                  = "API on the server (runner calls, private name)"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 3000
  to_port                      = 3000
}

resource "aws_vpc_security_group_egress_rule" "sandbox_to_server_gateway" {
  security_group_id            = aws_security_group.sandbox.id
  description                  = "Egress gateway on the server"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 8080
  to_port                      = 8080
}

resource "aws_vpc_security_group_egress_rule" "sandbox_to_server_proxy" {
  security_group_id            = aws_security_group.sandbox.id
  description                  = "Egress proxy on the server"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 8081
  to_port                      = 8081
}

resource "aws_vpc_security_group_egress_rule" "sandbox_to_endpoints" {
  security_group_id            = aws_security_group.sandbox.id
  description                  = "ECR and CloudWatch Logs interface endpoints"
  referenced_security_group_id = aws_security_group.endpoints.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

resource "aws_vpc_security_group_egress_rule" "sandbox_to_s3" {
  security_group_id = aws_security_group.sandbox.id
  description       = "S3 through the gateway endpoint (ECR image layers)"
  prefix_list_id    = aws_vpc_endpoint.s3.prefix_list_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# --- endpoints ---

resource "aws_vpc_security_group_ingress_rule" "endpoints_from_sandbox" {
  security_group_id            = aws_security_group.endpoints.id
  description                  = "HTTPS from sandboxes"
  referenced_security_group_id = aws_security_group.sandbox.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

# Not in the PRD's table, but required: the endpoints' private DNS names apply to the whole VPC,
# so the server task (public subnet) also resolves ecr.api, ecr.dkr and logs to the endpoint
# ENIs. Without this rule the server could not pull its image or write its logs. It only opens
# the endpoints to the server; the sandbox group is unchanged.
resource "aws_vpc_security_group_ingress_rule" "endpoints_from_server" {
  security_group_id            = aws_security_group.endpoints.id
  description                  = "HTTPS from the server (VPC-wide private DNS of the endpoints)"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 443
  to_port                      = 443
}

# --- rds ---

resource "aws_vpc_security_group_ingress_rule" "rds_from_server" {
  security_group_id            = aws_security_group.rds.id
  description                  = "Postgres from the server"
  referenced_security_group_id = aws_security_group.server.id
  ip_protocol                  = "tcp"
  from_port                    = 5432
  to_port                      = 5432
}
