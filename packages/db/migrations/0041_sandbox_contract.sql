CREATE TABLE "sandbox_requests" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"job" text DEFAULT 'main' NOT NULL,
	"slice_id" uuid,
	"generation" smallint NOT NULL,
	"priority" smallint NOT NULL,
	"payload" jsonb NOT NULL,
	"job_key" text NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"granted_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"alerted_at" timestamp with time zone,
	CONSTRAINT "sandbox_requests_job_check" CHECK ("sandbox_requests"."job" in ('main', 'slice', 'demo')),
	CONSTRAINT "sandbox_requests_priority_check" CHECK ("sandbox_requests"."priority" in (0, 1, 2))
);
--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_status_check";--> statement-breakpoint
ALTER TABLE "runs" DROP CONSTRAINT "runs_resume_status_check";--> statement-breakpoint
ALTER TABLE "sandboxes" DROP CONSTRAINT "sandboxes_destroy_reason_check";--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "log_ref" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "runner_version" text;--> statement-breakpoint
ALTER TABLE "sandbox_requests" ADD CONSTRAINT "sandbox_requests_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandbox_requests" ADD CONSTRAINT "sandbox_requests_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sandbox_requests_pending_idx" ON "sandbox_requests" USING btree ("priority","requested_at") WHERE "sandbox_requests"."granted_at" is null and "sandbox_requests"."cancelled_at" is null;--> statement-breakpoint
CREATE INDEX "sandbox_requests_run_idx" ON "sandbox_requests" USING btree ("run_id");--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('queued', 'starting', 'signing_in', 'setting_up', 'planning', 'waiting_for_you', 'running', 'recovering', 'opening_prs', 'waiting_for_github', 'done', 'partial', 'cancelled', 'failed'));--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_resume_status_check" CHECK ("runs"."resume_status" is null or "runs"."resume_status" in ('queued', 'starting', 'signing_in', 'setting_up', 'planning', 'waiting_for_you', 'running', 'recovering', 'opening_prs', 'waiting_for_github', 'done', 'partial', 'cancelled', 'failed'));--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_destroy_reason_check" CHECK ("sandboxes"."destroy_reason" is null or "sandboxes"."destroy_reason" in ('run_ended', 'slice_finished', 'job_finished', 'demo_over', 'replaced', 'relay_restart', 'orphan_sweep', 'run_deleted', 'account_deleted', 'lifetime', 'cold_pause'));