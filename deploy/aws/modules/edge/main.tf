locals {
  name     = "gx-${var.environment}"
  api_host = "api.${var.domain}"

  # With validation on, the listener waits until the certificate is issued.
  certificate_arn = (
    var.wait_for_certificate_validation
    ? aws_acm_certificate_validation.api[0].certificate_arn
    : aws_acm_certificate.api.arn
  )
}

# --- ACM certificate for api.<domain>, validated by a DNS record added by hand in Cloudflare ---

resource "aws_acm_certificate" "api" {
  domain_name       = local.api_host
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true
  }

  tags = { Name = local.api_host }
}

# Off by default: DNS is not managed here, so waiting for validation would block the apply until
# someone adds the record. Turn it on (wait_for_certificate_validation = true) for an apply that
# should wait until the certificate is issued (deploy/aws/README.md, first deploy).
resource "aws_acm_certificate_validation" "api" {
  count = var.wait_for_certificate_validation ? 1 : 0

  certificate_arn = aws_acm_certificate.api.arn
}

# --- Internet-facing ALB ---

resource "aws_lb" "main" {
  name               = local.name
  load_balancer_type = "application"
  internal           = false
  subnets            = var.public_subnet_ids
  security_groups    = [var.alb_security_group_id]

  # SSE streams (run logs, events) stay open; the server sends keep-alives well within this.
  idle_timeout               = 120
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "server" {
  name        = "${local.name}-server"
  target_type = "ip"
  protocol    = "HTTP"
  port        = 3000
  vpc_id      = var.vpc_id

  # The service is stop-first (one task): there is nothing to drain to, so don't wait long.
  deregistration_delay = 10

  health_check {
    protocol            = "HTTP"
    path                = "/health"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = local.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.server.arn
  }
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      protocol    = "HTTPS"
      port        = "443"
      status_code = "HTTP_301"
    }
  }
}
