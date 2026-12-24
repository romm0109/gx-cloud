DELETE FROM "runner_commands" WHERE "type" = 'record_demo';--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_type_check";--> statement-breakpoint
DROP INDEX "runs_demo_gif_token_unique";--> statement-breakpoint
DROP INDEX "runs_demo_deadline_idx";--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "removed_files" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "run_repos" DROP COLUMN "demo_file_changed";--> statement-breakpoint
ALTER TABLE "run_repos" DROP COLUMN "demo_file_key";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "demo";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "demo_gif_token";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "demo_deadline_at";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "pr_publish";--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_type_check" CHECK ("runner_commands"."type" in ('answers', 'approval', 'hard_stop', 'cancel', 'prepare_pause', 'shutdown'));