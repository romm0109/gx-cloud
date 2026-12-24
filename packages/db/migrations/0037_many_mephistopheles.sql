ALTER TABLE "runs" ADD COLUMN "github_hold_reason" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "github_hold_repo" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "waiting_for_ai_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "waiting_for_ai_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_github_hold_reason_check" CHECK ("runs"."github_hold_reason" is null or "runs"."github_hold_reason" in ('github_revoked', 'repo_access_lost'));