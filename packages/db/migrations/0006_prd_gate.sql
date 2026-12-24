ALTER TABLE "runs" DROP CONSTRAINT "runs_status_check";--> statement-breakpoint
ALTER TABLE "usage_ledger" DROP CONSTRAINT "usage_ledger_reason_check";--> statement-breakpoint
ALTER TABLE "notification_prefs" DROP CONSTRAINT "notification_prefs_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
DROP INDEX "runs_one_active_per_user";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "rejection" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_active_per_user" ON "runs" USING btree ("user_id") WHERE status not in ('done', 'partial', 'cancelled', 'failed', 'rejected');--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'signing_in', 'checking_prd', 'setting_up', 'planning', 'awaiting_approval', 'running', 'recovering', 'wrapping_up', 'recording_demo', 'done', 'partial', 'cancelled', 'failed', 'rejected'));--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_reason_check" CHECK ("usage_ledger"."reason" is null or "usage_ledger"."reason" in ('internal_failure', 'sign_in_timeout', 'cancelled_before_tasks', 'question_expired_before_tasks', 'approval_expired', 'prd_incomplete'));--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_kind_check" CHECK ("notification_prefs"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_ready', 'run_partial', 'run_failed', 'daily_limit', 'prd_rejected'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_ready', 'run_partial', 'run_failed', 'daily_limit', 'prd_rejected'));