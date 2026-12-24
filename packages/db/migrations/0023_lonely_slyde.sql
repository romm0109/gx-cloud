ALTER TABLE "slices" DROP CONSTRAINT "slices_state_check";--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "checkpoint_ref" text;--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "checkpoint_merged_task_ids" jsonb;--> statement-breakpoint
ALTER TABLE "slices" ADD CONSTRAINT "slices_state_check" CHECK ("slices"."state" in ('pending', 'running', 'testing', 'recovering', 'passed', 'failed', 'skipped'));