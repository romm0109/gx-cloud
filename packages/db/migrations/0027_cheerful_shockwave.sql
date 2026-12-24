ALTER TABLE "slice_repos" ADD COLUMN "publish_failing_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "publish_retries" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "replaced_branch" text;