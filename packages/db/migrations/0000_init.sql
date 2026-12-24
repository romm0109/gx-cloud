create extension if not exists citext;
--> statement-breakpoint
CREATE TABLE "agent_credentials" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"kind" text DEFAULT 'api_key' NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"encryption_key_version" integer NOT NULL,
	"hint" text NOT NULL,
	"status" text DEFAULT 'valid' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_credentials_user_provider_unique" UNIQUE("user_id","provider"),
	CONSTRAINT "agent_credentials_provider_check" CHECK ("agent_credentials"."provider" in ('anthropic', 'openai')),
	CONSTRAINT "agent_credentials_status_check" CHECK ("agent_credentials"."status" in ('valid', 'invalid'))
);
--> statement-breakpoint
CREATE TABLE "api_keys" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"prefix" text NOT NULL,
	"key_hash" "bytea" NOT NULL,
	"expires_at" timestamp with time zone,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "api_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"email" "citext" NOT NULL,
	"password_hash" text NOT NULL,
	"email_verified_at" timestamp with time zone,
	"sessions_valid_after" timestamp with time zone DEFAULT now() NOT NULL,
	"arbiter_model" text DEFAULT 'claude-opus-5-5' NOT NULL,
	"default_autonomy" text DEFAULT 'balanced' NOT NULL,
	"default_task_approval" boolean DEFAULT false NOT NULL,
	"plan" text DEFAULT 'free' NOT NULL,
	"timezone" text,
	"suspended_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_unique" UNIQUE("email"),
	CONSTRAINT "users_default_autonomy_check" CHECK ("users"."default_autonomy" in ('ask', 'balanced', 'full'))
);
--> statement-breakpoint
CREATE TABLE "github_connections" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"github_user_id" bigint NOT NULL,
	"github_login" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"encryption_key_version" integer NOT NULL,
	"scopes" text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "github_connections_user_id_unique" UNIQUE("user_id"),
	CONSTRAINT "github_connections_github_user_id_unique" UNIQUE("github_user_id"),
	CONSTRAINT "github_connections_status_check" CHECK ("github_connections"."status" in ('active', 'revoked'))
);
--> statement-breakpoint
CREATE TABLE "repo_secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"repo_id" uuid NOT NULL,
	"name" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"encryption_key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repo_secrets_repo_name_unique" UNIQUE("repo_id","name"),
	CONSTRAINT "repo_secrets_name_format" CHECK ("repo_secrets"."name" ~ '^[A-Z_][A-Z0-9_]*$')
);
--> statement-breakpoint
CREATE TABLE "repo_setups" (
	"repo_id" uuid PRIMARY KEY NOT NULL,
	"spec" jsonb NOT NULL,
	"spec_version" integer NOT NULL,
	"created_by_run_id" uuid,
	"last_succeeded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "repos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"github_repo_id" bigint NOT NULL,
	"full_name" text NOT NULL,
	"is_private" boolean NOT NULL,
	"default_base_branch" text,
	"allowed_hosts" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"last_checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "repos_user_github_repo_unique" UNIQUE("user_id","github_repo_id"),
	CONSTRAINT "repos_allowed_hosts_max" CHECK (cardinality("repos"."allowed_hosts") <= 10),
	CONSTRAINT "repos_status_check" CHECK ("repos"."status" in ('active', 'no_access', 'not_found'))
);
--> statement-breakpoint
CREATE TABLE "run_repos" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"repo_id" uuid,
	"github_repo_id" bigint NOT NULL,
	"full_name" text NOT NULL,
	"position" smallint NOT NULL,
	"base_branch" text NOT NULL,
	"base_sha" text NOT NULL,
	"head_branch" text NOT NULL,
	"final_base_sha" text,
	"setup_source" text,
	"checks" text,
	"removed_files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"pr_number" integer,
	"pr_url" text,
	"pr_state" text,
	CONSTRAINT "run_repos_run_github_repo_unique" UNIQUE("run_id","github_repo_id"),
	CONSTRAINT "run_repos_setup_source_check" CHECK ("run_repos"."setup_source" is null or "run_repos"."setup_source" in ('repo_file', 'saved', 'agent')),
	CONSTRAINT "run_repos_checks_check" CHECK ("run_repos"."checks" is null or "run_repos"."checks" in ('full', 'light')),
	CONSTRAINT "run_repos_pr_state_check" CHECK ("run_repos"."pr_state" is null or "run_repos"."pr_state" in ('draft', 'ready'))
);
--> statement-breakpoint
CREATE TABLE "runner_commands" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"type" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"acked_at" timestamp with time zone,
	CONSTRAINT "runner_commands_type_check" CHECK ("runner_commands"."type" in ('answers', 'approval', 'soft_stop', 'hard_stop', 'cancel', 'prepare_pause', 'shutdown'))
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"title" text NOT NULL,
	"prd_text" text,
	"prd_path" text,
	"provider" text DEFAULT 'anthropic' NOT NULL,
	"access_mode" text NOT NULL,
	"autonomy" text NOT NULL,
	"task_approval" boolean NOT NULL,
	"arbiter_model" text NOT NULL,
	"limits" jsonb NOT NULL,
	"status" text DEFAULT 'starting' NOT NULL,
	"end_reason" text,
	"end_detail" text,
	"compute_used_ms" bigint DEFAULT 0 NOT NULL,
	"compute_counting_since" timestamp with time zone,
	"sign_in_url" text,
	"sign_in_expires_at" timestamp with time zone,
	"recovery_count" integer DEFAULT 0 NOT NULL,
	"checkpoint_ref" text,
	"continued_from_run_id" uuid,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "runs_user_idempotency_key_unique" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "runs_status_check" CHECK ("runs"."status" in ('starting', 'signing_in', 'setting_up', 'planning', 'awaiting_approval', 'running', 'recovering', 'wrapping_up', 'done', 'partial', 'cancelled', 'failed')),
	CONSTRAINT "runs_access_mode_check" CHECK ("runs"."access_mode" in ('api_key', 'subscription')),
	CONSTRAINT "runs_autonomy_check" CHECK ("runs"."autonomy" in ('ask', 'balanced', 'full'))
);
--> statement-breakpoint
CREATE TABLE "sandboxes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"generation" smallint NOT NULL,
	"provider" text DEFAULT 'e2b' NOT NULL,
	"provider_sandbox_id" text,
	"run_token_hash" "bytea" NOT NULL,
	"status" text DEFAULT 'creating' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_event_seq" bigint DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"destroyed_at" timestamp with time zone,
	CONSTRAINT "sandboxes_provider_sandbox_id_unique" UNIQUE("provider_sandbox_id"),
	CONSTRAINT "sandboxes_run_token_hash_unique" UNIQUE("run_token_hash"),
	CONSTRAINT "sandboxes_run_generation_unique" UNIQUE("run_id","generation"),
	CONSTRAINT "sandboxes_status_check" CHECK ("sandboxes"."status" in ('creating', 'running', 'paused', 'lost', 'destroyed'))
);
--> statement-breakpoint
CREATE TABLE "task_deps" (
	"task_id" uuid NOT NULL,
	"depends_on_id" uuid NOT NULL,
	CONSTRAINT "task_deps_pk" PRIMARY KEY("task_id","depends_on_id"),
	CONSTRAINT "task_deps_not_self" CHECK ("task_deps"."task_id" <> "task_deps"."depends_on_id")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"seq" smallint NOT NULL,
	"engine_task_id" text NOT NULL,
	"run_repo_id" uuid NOT NULL,
	"title" text NOT NULL,
	"spec" text NOT NULL,
	"state" text DEFAULT 'not_started' NOT NULL,
	"provider" text NOT NULL,
	"attempt" smallint DEFAULT 1 NOT NULL,
	"activity" text,
	"summary" text,
	"lines_added" integer DEFAULT 0 NOT NULL,
	"lines_deleted" integer DEFAULT 0 NOT NULL,
	"diff_files" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"transcript_ref" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_run_seq_unique" UNIQUE("run_id","seq"),
	CONSTRAINT "tasks_run_engine_task_unique" UNIQUE("run_id","engine_task_id"),
	CONSTRAINT "tasks_state_check" CHECK ("tasks"."state" in ('not_started', 'running', 'validating', 'merging', 'merged', 'escalated', 'dropped', 'not_done'))
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"escalation_id" uuid,
	"question_id" uuid,
	"decided_by" text NOT NULL,
	"action" text NOT NULL,
	"summary" text NOT NULL,
	"reasoning" text NOT NULL,
	"guidance" text,
	"plan_changes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "decisions_decided_by_check" CHECK ("decisions"."decided_by" in ('arbiter', 'user')),
	CONSTRAINT "decisions_action_check" CHECK ("decisions"."action" in ('continue_as_planned', 'adjust_plan', 'drop_tasks', 'assumption', 'lighter_checks', 'other'))
);
--> statement-breakpoint
CREATE TABLE "escalations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"category" text NOT NULL,
	"reason" text NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'reviewing' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "escalations_category_check" CHECK ("escalations"."category" in ('plan', 'spec', 'code')),
	CONSTRAINT "escalations_status_check" CHECK ("escalations"."status" in ('reviewing', 'asked_user', 'resolved', 'dropped'))
);
--> statement-breakpoint
CREATE TABLE "question_blocks" (
	"question_id" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	CONSTRAINT "question_blocks_pk" PRIMARY KEY("question_id","task_id")
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"escalation_id" uuid,
	"parent_question_id" uuid,
	"reasked_from_id" uuid,
	"prompt" text NOT NULL,
	"reason" text NOT NULL,
	"evidence" jsonb,
	"options" jsonb NOT NULL,
	"recommendation_reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"answer_option_id" text,
	"answer_text" text,
	"answered_via" text,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "questions_kind_check" CHECK ("questions"."kind" in ('setup', 'clarify', 'escalation', 'approval', 'follow_up')),
	CONSTRAINT "questions_status_check" CHECK ("questions"."status" in ('open', 'answered', 'expired', 'withdrawn')),
	CONSTRAINT "questions_answered_via_check" CHECK ("questions"."answered_via" is null or "questions"."answered_via" in ('web', 'agent')),
	CONSTRAINT "questions_options_count" CHECK (jsonb_array_length("questions"."options") between 2 and 4),
	CONSTRAINT "questions_escalation_required" CHECK ("questions"."kind" <> 'escalation' or "questions"."escalation_id" is not null)
);
--> statement-breakpoint
CREATE TABLE "run_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "run_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" uuid NOT NULL,
	"task_id" uuid,
	"type" text NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "usage_ledger" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"run_id" uuid,
	"entry" text NOT NULL,
	"amount" smallint NOT NULL,
	"day" date NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "usage_ledger_run_entry_unique" UNIQUE("run_id","entry"),
	CONSTRAINT "usage_ledger_entry_check" CHECK ("usage_ledger"."entry" in ('charge', 'refund')),
	CONSTRAINT "usage_ledger_amount_check" CHECK ("usage_ledger"."amount" in (1, -1)),
	CONSTRAINT "usage_ledger_reason_check" CHECK ("usage_ledger"."reason" is null or "usage_ledger"."reason" in ('internal_failure', 'sign_in_timeout', 'cancelled_before_tasks', 'question_expired_before_tasks', 'approval_expired'))
);
--> statement-breakpoint
CREATE TABLE "notification_deliveries" (
	"id" uuid PRIMARY KEY NOT NULL,
	"notification_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"last_error" text,
	"sent_at" timestamp with time zone,
	CONSTRAINT "notification_deliveries_notification_channel_unique" UNIQUE("notification_id","channel"),
	CONSTRAINT "notification_deliveries_channel_check" CHECK ("notification_deliveries"."channel" in ('email', 'push', 'slack')),
	CONSTRAINT "notification_deliveries_status_check" CHECK ("notification_deliveries"."status" in ('pending', 'sent', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "notification_prefs" (
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"channel" text NOT NULL,
	"enabled" boolean NOT NULL,
	CONSTRAINT "notification_prefs_pk" PRIMARY KEY("user_id","kind","channel"),
	CONSTRAINT "notification_prefs_kind_check" CHECK ("notification_prefs"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'run_partial', 'run_failed', 'daily_limit')),
	CONSTRAINT "notification_prefs_channel_check" CHECK ("notification_prefs"."channel" in ('email', 'dashboard', 'push', 'slack'))
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"run_id" uuid,
	"question_id" uuid,
	"kind" text NOT NULL,
	"dedupe_key" text NOT NULL,
	"text" text NOT NULL,
	"href" text NOT NULL,
	"in_dashboard" boolean NOT NULL,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "notifications_user_dedupe_unique" UNIQUE("user_id","dedupe_key"),
	CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('input_needed', 'reminder', 'question_expired', 'sign_in_needed', 'compute_80', 'pr_ready', 'run_partial', 'run_failed', 'daily_limit'))
);
--> statement-breakpoint
CREATE TABLE "push_subscriptions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"endpoint" text NOT NULL,
	"p256dh" text NOT NULL,
	"auth" text NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "push_subscriptions_endpoint_unique" UNIQUE("endpoint")
);
--> statement-breakpoint
CREATE TABLE "slack_connections" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"encryption_key_version" integer NOT NULL,
	"channel_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_credentials" ADD CONSTRAINT "agent_credentials_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "api_keys" ADD CONSTRAINT "api_keys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "github_connections" ADD CONSTRAINT "github_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_secrets" ADD CONSTRAINT "repo_secrets_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_setups" ADD CONSTRAINT "repo_setups_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repo_setups" ADD CONSTRAINT "repo_setups_created_by_run_id_runs_id_fk" FOREIGN KEY ("created_by_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_repos" ADD CONSTRAINT "run_repos_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_repos" ADD CONSTRAINT "run_repos_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runner_commands" ADD CONSTRAINT "runner_commands_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_continued_from_run_id_runs_id_fk" FOREIGN KEY ("continued_from_run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_deps" ADD CONSTRAINT "task_deps_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_deps" ADD CONSTRAINT "task_deps_depends_on_id_tasks_id_fk" FOREIGN KEY ("depends_on_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_run_repo_id_run_repos_id_fk" FOREIGN KEY ("run_repo_id") REFERENCES "public"."run_repos"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_escalation_id_escalations_id_fk" FOREIGN KEY ("escalation_id") REFERENCES "public"."escalations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_blocks" ADD CONSTRAINT "question_blocks_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "question_blocks" ADD CONSTRAINT "question_blocks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_escalation_id_escalations_id_fk" FOREIGN KEY ("escalation_id") REFERENCES "public"."escalations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_parent_question_id_questions_id_fk" FOREIGN KEY ("parent_question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_reasked_from_id_questions_id_fk" FOREIGN KEY ("reasked_from_id") REFERENCES "public"."questions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_events" ADD CONSTRAINT "run_events_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "usage_ledger" ADD CONSTRAINT "usage_ledger_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_deliveries" ADD CONSTRAINT "notification_deliveries_notification_id_notifications_id_fk" FOREIGN KEY ("notification_id") REFERENCES "public"."notifications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_question_id_questions_id_fk" FOREIGN KEY ("question_id") REFERENCES "public"."questions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_subscriptions" ADD CONSTRAINT "push_subscriptions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slack_connections" ADD CONSTRAINT "slack_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "runner_commands_unacked_idx" ON "runner_commands" USING btree ("run_id") WHERE acked_at is null;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_one_active_per_user" ON "runs" USING btree ("user_id") WHERE status not in ('done', 'partial', 'cancelled', 'failed');--> statement-breakpoint
CREATE INDEX "runs_user_created_idx" ON "runs" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "decisions_run_idx" ON "decisions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "questions_run_idx" ON "questions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "questions_open_expires_idx" ON "questions" USING btree ("expires_at") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "run_events_run_id_idx" ON "run_events" USING btree ("run_id","id");--> statement-breakpoint
CREATE INDEX "usage_ledger_user_day_idx" ON "usage_ledger" USING btree ("user_id","day");--> statement-breakpoint
CREATE INDEX "notifications_user_created_idx" ON "notifications" USING btree ("user_id","created_at");