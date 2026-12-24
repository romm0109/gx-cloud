CREATE TABLE "slice_repos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slice_id" uuid NOT NULL,
	"run_repo_id" uuid NOT NULL,
	"head_branch" text NOT NULL,
	"base_ref" text NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"pr_state" text,
	"pushed_sha" text,
	"engine_graph" jsonb,
	"not_done_reason" text,
	CONSTRAINT "slice_repos_slice_run_repo_unique" UNIQUE("slice_id","run_repo_id"),
	CONSTRAINT "slice_repos_pr_state_check" CHECK ("slice_repos"."pr_state" is null or "slice_repos"."pr_state" in ('draft', 'ready'))
);
--> statement-breakpoint
CREATE TABLE "slices" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" smallint NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"parent_slice_id" uuid,
	"state" text DEFAULT 'pending' NOT NULL,
	"demo" jsonb,
	"demo_gif_token" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slices_run_seq_unique" UNIQUE("run_id","seq"),
	CONSTRAINT "slices_state_check" CHECK ("slices"."state" in ('pending', 'running', 'testing', 'passed', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "slice_prs" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "slice_prs" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "slice_id" uuid;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD CONSTRAINT "slice_repos_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD CONSTRAINT "slice_repos_run_repo_id_run_repos_id_fk" FOREIGN KEY ("run_repo_id") REFERENCES "public"."run_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slices" ADD CONSTRAINT "slices_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slices" ADD CONSTRAINT "slices_parent_slice_id_slices_id_fk" FOREIGN KEY ("parent_slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "slices_demo_gif_token_unique" ON "slices" USING btree ("demo_gif_token");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_slice_id_slices_id_fk" FOREIGN KEY ("slice_id") REFERENCES "public"."slices"("id") ON DELETE cascade ON UPDATE no action;