ALTER TABLE "run_repos" ADD COLUMN "not_done_reason" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "test_plan" jsonb;