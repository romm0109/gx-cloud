-- Wipe: the run redesign changes what a run is, so every run goes, with what points at it
-- (sandboxes, tasks, slices, questions, decisions and events cascade). No data mapping.
DELETE FROM "usage_ledger" WHERE "run_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "notifications" WHERE "run_id" IS NOT NULL OR "kind" = 'prd_rejected';--> statement-breakpoint
DELETE FROM "notification_prefs" WHERE "kind" IN ('prd_rejected', 'question_expired', 'demo_ready');--> statement-breakpoint
DELETE FROM "runs";--> statement-breakpoint
ALTER TABLE "run_attempts" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "run_attempts" CASCADE;--> statement-breakpoint
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_run_generation_unique";--> statement-breakpoint
ALTER TABLE "users" DROP CONSTRAINT "users_default_autonomy_check";--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_type_check";--> statement-breakpoint
ALTER TABLE "usage_ledger" DROP CONSTRAINT "usage_ledger_reason_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_status_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_autonomy_check";--> statement-breakpoint
ALTER TABLE "slice_repos" DROP CONSTRAINT "slice_repos_publish_state_check";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_kind_check";--> statement-breakpoint
ALTER TABLE "notification_prefs" DROP CONSTRAINT "notification_prefs_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
-- Autonomy is Ask or Decide: balanced becomes ask, full becomes decide.
UPDATE "users" SET "default_autonomy" = CASE "default_autonomy" WHEN 'full' THEN 'decide' ELSE 'ask' END;--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_continued_from_run_id_runs_id_fk";
--> statement-breakpoint
DROP INDEX "runs_recording_demo_deadline_idx";--> statement-breakpoint
DROP INDEX "runs_awaiting_github_hold_idx";--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "default_autonomy" SET DEFAULT 'ask';--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "end_kind" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "end_cause" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "cancel_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "resume_status" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "step_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "checkpoint_phase" text;--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "prd_excerpt" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "job" text DEFAULT 'main' NOT NULL;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "slice_id" uuid;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "step_deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "restarts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runs_demo_deadline_idx" ON "runs" USING btree ("demo_deadline_at") WHERE status = 'opening_prs';--> statement-breakpoint
CREATE INDEX "runs_waiting_for_github_hold_idx" ON "runs" USING btree ("github_hold_until") WHERE status = 'waiting_for_github';--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "prd_check";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "tour_seen_at";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "prd_check";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "continued_from_run_id";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "rejection";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "prd_warnings";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "attempt";--> statement-breakpoint
ALTER TABLE "runs" DROP COLUMN "retry_bonus_ms";--> statement-breakpoint
ALTER TABLE "slices" DROP COLUMN "attempts";--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_run_job_slice_generation_unique" UNIQUE NULLS NOT DISTINCT("run_id","job","slice_id","generation");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_default_autonomy_check" CHECK ("users"."default_autonomy" in ('ask', 'decide'));--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_type_check" CHECK ("runner_commands"."type" in ('answers', 'approval', 'hard_stop', 'cancel', 'prepare_pause', 'shutdown', 'record_demo'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_end_kind_check" CHECK ("runs"."end_kind" is null or "runs"."end_kind" in ('ours', 'user', 'work', 'none'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_resume_status_check" CHECK ("runs"."resume_status" is null or "runs"."resume_status" in ('starting', 'signing_in', 'setting_up', 'planning', 'waiting_for_you', 'running', 'recovering', 'opening_prs', 'waiting_for_github', 'done', 'partial', 'cancelled', 'failed'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'signing_in', 'setting_up', 'planning', 'waiting_for_you', 'running', 'recovering', 'opening_prs', 'waiting_for_github', 'done', 'partial', 'cancelled', 'failed'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_autonomy_check" CHECK ("runs"."autonomy" in ('ask', 'decide'));--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_job_check" CHECK ("sandboxes"."job" in ('main', 'slice', 'demo'));--> statement-breakpoint
ALTER TABLE "slice_repos" ADD CONSTRAINT "slice_repos_publish_state_check" CHECK ("slice_repos"."publish_state" is null or "slice_repos"."publish_state" in ('pending', 'published', 'retrying', 'waiting_for_github', 'failed'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_kind_check" CHECK ("questions"."kind" in ('setup', 'clarify', 'escalation', 'approval', 'follow_up'));--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_kind_check" CHECK ("notification_prefs"."kind" in ('input_needed', 'reminder', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_skipped', 'run_partial', 'run_failed', 'github_needed', 'daily_limit'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('input_needed', 'reminder', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_skipped', 'run_partial', 'run_failed', 'github_needed', 'daily_limit'));
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_reason_check" CHECK ("usage_ledger"."reason" is null or "usage_ledger"."reason" in ('internal_failure', 'sign_in_timeout', 'cancelled_before_tasks', 'question_expired_before_tasks', 'approval_expired', 'github_revoked', 'setup_failed', 'prd_incomplete'));
