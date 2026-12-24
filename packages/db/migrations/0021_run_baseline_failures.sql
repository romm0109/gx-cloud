ALTER TABLE "run_repos" DROP CONSTRAINT "run_repos_checks_check";--> statement-breakpoint
ALTER TABLE "decisions" DROP CONSTRAINT "decisions_action_check";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_kind_check";--> statement-breakpoint
-- The setup question and the lighter_checks decision are gone: setup no longer asks.
DELETE FROM "questions" WHERE "kind" = 'setup';--> statement-breakpoint
UPDATE "decisions" SET "action" = 'other' WHERE "action" = 'lighter_checks';--> statement-breakpoint
ALTER TABLE "run_repos" ADD COLUMN "baseline_failures" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "run_repos" DROP COLUMN "checks";--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_action_check" CHECK ("decisions"."action" in ('continue_as_planned', 'adjust_plan', 'drop_tasks', 'assumption', 'other'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_kind_check" CHECK ("questions"."kind" in ('clarify', 'escalation', 'approval', 'follow_up'));--> statement-breakpoint
ALTER TABLE "slice_repos" DROP COLUMN "base_conflict_unresolved";--> statement-breakpoint
ALTER TABLE "slice_repos" DROP COLUMN "restacked_onto";--> statement-breakpoint
ALTER TABLE "slice_repos" DROP COLUMN "merge_order_conflicts";--> statement-breakpoint
ALTER TABLE "usage_ledger" DROP CONSTRAINT IF EXISTS "usage_ledger_reason_check";
