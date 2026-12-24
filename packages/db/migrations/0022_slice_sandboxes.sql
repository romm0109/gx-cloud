ALTER TABLE "runner_commands" ADD COLUMN "sandbox_id" uuid;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "planned_test_cases" jsonb;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "test_cases" jsonb;--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "sandbox_id" uuid;--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;