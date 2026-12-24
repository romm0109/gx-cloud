ALTER TABLE "runs" ADD COLUMN "relay_restart_to" text;--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "github_held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_relay_restart_to_check" CHECK ("runs"."relay_restart_to" is null or "runs"."relay_restart_to" in ('running', 'opening_prs'));