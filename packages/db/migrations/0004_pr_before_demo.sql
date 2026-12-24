ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_type_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_status_check";--> statement-breakpoint
ALTER TABLE "notification_prefs" DROP CONSTRAINT "notification_prefs_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "run_repos" ADD COLUMN "pushed_sha" text;--> statement-breakpoint
ALTER TABLE "run_repos" ADD COLUMN "demo_file_key" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "demo_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "pr_publish" jsonb;--> statement-breakpoint
CREATE INDEX "runs_recording_demo_deadline_idx" ON "runs" USING btree ("demo_deadline_at") WHERE status = 'recording_demo';--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_type_check" CHECK ("runner_commands"."type" in ('answers', 'approval', 'soft_stop', 'hard_stop', 'cancel', 'prepare_pause', 'shutdown', 'record_demo'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'signing_in', 'setting_up', 'planning', 'awaiting_approval', 'running', 'recovering', 'wrapping_up', 'recording_demo', 'done', 'partial', 'cancelled', 'failed'));--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_kind_check" CHECK ("notification_prefs"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_ready', 'run_partial', 'run_failed', 'daily_limit'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_ready', 'run_partial', 'run_failed', 'daily_limit'));