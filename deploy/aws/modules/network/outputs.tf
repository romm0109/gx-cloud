output "vpc_id" {
  value = aws_vpc.main.id
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "sandbox_subnet_ids" {
  value = aws_subnet.sandbox[*].id
}

output "db_subnet_ids" {
  value = aws_subnet.db[*].id
}

output "alb_security_group_id" {
  value = aws_security_group.alb.id
}

output "server_security_group_id" {
  value = aws_security_group.server.id
}

output "sandbox_security_group_id" {
  value = aws_security_group.sandbox.id
}

output "endpoints_security_group_id" {
  value = aws_security_group.endpoints.id
}

output "rds_security_group_id" {
  value = aws_security_group.rds.id
}
