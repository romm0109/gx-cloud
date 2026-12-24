output "alb_dns_name" {
  value = aws_lb.main.dns_name
}

output "api_url" {
  value = "https://${local.api_host}"
}

# The ECS service may only attach to a target group that belongs to a load balancer: the
# depends_on makes the service wait for the listener.
output "target_group_arn" {
  value      = aws_lb_target_group.server.arn
  depends_on = [aws_lb_listener.https, aws_lb_listener.http]
}

output "acm_certificate_arn" {
  value = aws_acm_certificate.api.arn
}

output "acm_validation_records" {
  description = "CNAME records to add in Cloudflare (DNS only) so ACM issues the certificate."
  value = [for o in aws_acm_certificate.api.domain_validation_options : {
    domain = o.domain_name
    name   = o.resource_record_name
    type   = o.resource_record_type
    value  = o.resource_record_value
  }]
}

# The ARN suffixes are the LoadBalancer and TargetGroup dimensions of the AWS/ApplicationELB metrics.
output "alb_arn_suffix" {
  value = aws_lb.main.arn_suffix
}

output "target_group_arn_suffix" {
  value = aws_lb_target_group.server.arn_suffix
}
