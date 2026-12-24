ALTER TABLE "users" ADD COLUMN "prd_check" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "prd_check" boolean DEFAULT true NOT NULL;