CREATE TABLE "run_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"n" smallint NOT NULL,
	"trigger" text NOT NULL,
	"slice_seqs" smallint[],
	"note" text,
	"bonus_ms" integer DEFAULT 0 NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"compute_ms" integer DEFAULT 0 NOT NULL,
	"ended_status" text,
	"end_reason" text,
	"end_detail" text,
	CONSTRAINT "run_attempts_trigger_check" CHECK ("run_attempts"."trigger" in ('start', 'live', 'after_end'))
);
--> statement-breakpoint
ALTER TABLE "runner_commands" DROP CONSTRAINT "runner_commands_type_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_status_check";--> statement-breakpoint
ALTER TABLE "questions" DROP CONSTRAINT "questions_kind_check";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "github_blocked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "github_hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "finished_payload" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "attempt" smallint DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "retry_bonus_ms" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "sign_in_link_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "bundle_key" text;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "final_base_sha" text;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "base_conflict_unresolved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "setup_file_added" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "publish_state" text;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "publish_error" text;--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "slices" ADD COLUMN "attempts" smallint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "failure_cause" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "retry_verdict" text;--> statement-breakpoint
ALTER TABLE "run_attempts" ADD CONSTRAINT "run_attempts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "run_attempts_run_n_unique" ON "run_attempts" USING btree ("run_id","n");--> statement-breakpoint
CREATE INDEX "runs_awaiting_github_hold_idx" ON "runs" USING btree ("github_hold_until") WHERE status = 'awaiting_github';--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_type_check" CHECK ("runner_commands"."type" in ('answers', 'approval', 'soft_stop', 'hard_stop', 'cancel', 'prepare_pause', 'shutdown', 'record_demo', 'retry', 'finish_without_retry'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'signing_in', 'checking_prd', 'setting_up', 'planning', 'awaiting_approval', 'running', 'recovering', 'wrapping_up', 'recording_demo', 'awaiting_github', 'done', 'partial', 'cancelled', 'failed', 'rejected'));--> statement-breakpoint
ALTER TABLE "slice_repos" ADD CONSTRAINT "slice_repos_publish_state_check" CHECK ("slice_repos"."publish_state" is null or "slice_repos"."publish_state" in ('pending', 'published', 'blocked', 'failed'));--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_retry_verdict_check" CHECK ("tasks"."retry_verdict" is null or "tasks"."retry_verdict" in ('likely_to_work', 'unlikely_to_help', 'unclear'));--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_kind_check" CHECK ("questions"."kind" in ('setup', 'clarify', 'escalation', 'approval', 'follow_up', 'retry'));--> statement-breakpoint
-- Backfill: attempt 1 for every existing run, with its current end fields (`id` has no SQL default).
INSERT INTO "run_attempts" ("id","run_id","n","trigger","started_at","ended_at","ended_status","end_reason","end_detail")
SELECT gen_random_uuid(),"id",1,'start',"created_at","ended_at",
  CASE WHEN "status" IN ('done','partial','cancelled','failed','rejected') THEN "status" END,
  "end_reason","end_detail" FROM "runs";