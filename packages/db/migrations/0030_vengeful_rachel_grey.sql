CREATE TABLE "repo_reviewers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo_id" uuid NOT NULL,
	"reviewer_id" text NOT NULL,
	"name" text NOT NULL,
	"instructions" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"block" text DEFAULT 'advice' NOT NULL,
	"files" text[] DEFAULT '{}'::text[] NOT NULL,
	"repo_file" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_reviewers_repo_reviewer_unique" UNIQUE("repo_id","reviewer_id"),
	CONSTRAINT "repo_reviewers_block_check" CHECK ("repo_reviewers"."block" in ('advice', 'block'))
);
--> statement-breakpoint
ALTER TABLE "run_repos" ADD COLUMN "reviewers" jsonb;--> statement-breakpoint
ALTER TABLE "run_repos" ADD COLUMN "review_results" jsonb;--> statement-breakpoint
ALTER TABLE "slice_repos" ADD COLUMN "review_results" jsonb;--> statement-breakpoint
ALTER TABLE "repo_reviewers" ADD CONSTRAINT "repo_reviewers_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;