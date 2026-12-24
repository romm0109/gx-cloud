locals {
  name = "gx-${var.environment}"

  # Subnet layout inside the /16 (10.20.0.0/16 by default):
  #   public   10.20.0.0/24, 10.20.1.0/24      (ALB and the server, 2 AZs)
  #   db       10.20.10.0/24, 10.20.11.0/24    (RDS subnet group needs 2 AZs)
  #   sandbox  10.20.16.0/20, 10.20.32.0/20... (one per sandbox AZ, room for many tasks)
  public_azs  = slice(data.aws_availability_zones.available.names, 0, 2)
  db_azs      = slice(data.aws_availability_zones.available.names, 0, 2)
  sandbox_azs = slice(data.aws_availability_zones.available.names, 0, var.sandbox_azs)

  bucket_arn = "arn:aws:s3:::${var.bucket_name}"
}

data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = local.name }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id

  tags = { Name = local.name }
}

# --- Public subnets: ALB and the server (which asks for its own public IP) ---

resource "aws_subnet" "public" {
  count = length(local.public_azs)

  vpc_id                  = aws_vpc.main.id
  availability_zone       = local.public_azs[count.index]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, count.index)
  map_public_ip_on_launch = false

  tags = { Name = "${local.name}-public-${local.public_azs[count.index]}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id

  tags = { Name = "${local.name}-public" }
}

resource "aws_route" "public_internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.main.id
}

resource "aws_route_table_association" "public" {
  count = length(aws_subnet.public)

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# --- Private subnets: sandboxes and RDS. No NAT gateway and no internet route, anywhere. ---

resource "aws_subnet" "sandbox" {
  count = length(local.sandbox_azs)

  vpc_id            = aws_vpc.main.id
  availability_zone = local.sandbox_azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index + 1)

  tags = { Name = "${local.name}-sandbox-${local.sandbox_azs[count.index]}" }
}

resource "aws_subnet" "db" {
  count = length(local.db_azs)

  vpc_id            = aws_vpc.main.id
  availability_zone = local.db_azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 8, count.index + 10)

  tags = { Name = "${local.name}-db-${local.db_azs[count.index]}" }
}

# Only the implicit local route and the S3 gateway endpoint's prefix-list route (added by
# aws_vpc_endpoint_route_table_association). Never add a default route here.
resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id

  tags = { Name = "${local.name}-private" }
}

resource "aws_route_table_association" "sandbox" {
  count = length(aws_subnet.sandbox)

  subnet_id      = aws_subnet.sandbox[count.index].id
  route_table_id = aws_route_table.private.id
}

resource "aws_route_table_association" "db" {
  count = length(aws_subnet.db)

  subnet_id      = aws_subnet.db[count.index].id
  route_table_id = aws_route_table.private.id
}
