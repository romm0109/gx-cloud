CREATE TABLE "agent_calls" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"sandbox_id" uuid,
	"slice_id" uuid,
	"task_id" uuid,
	"run_repo_id" uuid,
	"call_key" text NOT NULL,
	"role" text NOT NULL,
	"source" text NOT NULL,
	"provider" text NOT NULL,
	"model" text,
	"input_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"cost_usd" double precision,
	"duration_ms" integer,
	"turns" integer,
	"ok" boolean DEFAULT true NOT NULL,
	"finished_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_calls_run_key_unique" UNIQUE("run_id","call_key"),
	CONSTRAINT "agent_calls_role_check" CHECK ("agent_calls"."role" in ('setup', 'planner', 'arbiter', 'conflict_resolver', 'demo', 'joint_tester', 'joint_fixer', 'task', 'merge_resolver', 'fixer', 'reviewer', 'tester', 'summarizer', 'other')),
	CONSTRAINT "agent_calls_source_check" CHECK ("agent_calls"."source" in ('runner', 'engine')),
	CONSTRAINT "agent_calls_tokens_check" CHECK ("agent_calls"."input_tokens" >= 0 and "agent_calls"."output_tokens" >= 0 and "agent_calls"."cache_read_tokens" >= 0 and "agent_calls"."cache_write_tokens" >= 0)
);
--> statement-breakpoint
CREATE TABLE "run_merges" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"sandbox_id" uuid,
	"slice_id" uuid,
	"task_id" uuid,
	"run_repo_id" uuid,
	"merge_key" text NOT NULL,
	"kind" text NOT NULL,
	"source_ref" text,
	"target_ref" text,
	"conflicted" boolean NOT NULL,
	"conflicted_files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outcome" text NOT NULL,
	"resolver_attempts" smallint DEFAULT 0 NOT NULL,
	"detail" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "run_merges_run_key_unique" UNIQUE("run_id","merge_key"),
	CONSTRAINT "run_merges_kind_check" CHECK ("run_merges"."kind" in ('task_into_integration', 'parent_into_slice')),
	CONSTRAINT "run_merges_outcome_check" CHECK ("run_merges"."outcome" in ('clean', 'resolved', 'unresolved', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "task_attempts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"attempt" smallint NOT NULL,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"outcome" text,
	"failure_cause" text,
	"retry_verdict" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_attempts_task_attempt_unique" UNIQUE("task_id","attempt"),
	CONSTRAINT "task_attempts_retry_verdict_check" CHECK ("task_attempts"."retry_verdict" is null or "task_attempts"."retry_verdict" in ('likely_to_work', 'unlikely_to_help', 'unclear'))
);
--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "diff_files" jsonb;--> statement-breakpoint
ALTER TABLE "agent_calls" ADD CONSTRAINT "agent_calls_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_calls" ADD CONSTRAINT "agent_calls_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_calls" ADD CONSTRAINT "agent_calls_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_calls" ADD CONSTRAINT "agent_calls_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "agent_calls" ADD CONSTRAINT "agent_calls_run_repo_id_run_repos_id_fk" FOREIGN KEY ("run_repo_id") REFERENCES "public"."run_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_merges" ADD CONSTRAINT "run_merges_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_merges" ADD CONSTRAINT "run_merges_sandbox_id_sandboxes_id_fk" FOREIGN KEY ("sandbox_id") REFERENCES "public"."sandboxes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_merges" ADD CONSTRAINT "run_merges_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_merges" ADD CONSTRAINT "run_merges_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_merges" ADD CONSTRAINT "run_merges_run_repo_id_run_repos_id_fk" FOREIGN KEY ("run_repo_id") REFERENCES "public"."run_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_attempts" ADD CONSTRAINT "task_attempts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_attempts" ADD CONSTRAINT "task_attempts_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "agent_calls_task_idx" ON "agent_calls" USING btree ("task_id");--> statement-breakpoint
CREATE INDEX "task_attempts_run_idx" ON "task_attempts" USING btree ("run_id");