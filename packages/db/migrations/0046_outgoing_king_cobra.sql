ALTER TABLE "usage_days" DROP CONSTRAINT "usage_days_run_id_runs_id_fk";
--> statement-breakpoint
ALTER TABLE "usage_days" ALTER COLUMN "run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "usage_days" ADD CONSTRAINT "usage_days_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;