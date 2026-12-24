ALTER TABLE "users" ADD COLUMN "slice_prs" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "pr_size" text DEFAULT 'bigger' NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "slice_prs" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "pr_size" text DEFAULT 'smaller' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_pr_size_check" CHECK ("users"."pr_size" in ('bigger', 'smaller'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_pr_size_check" CHECK ("runs"."pr_size" in ('bigger', 'smaller'));