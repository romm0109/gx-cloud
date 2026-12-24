CREATE TABLE "hour_grants" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ms" bigint NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "hour_grants_kind_check" CHECK ("hour_grants"."kind" in ('trial', 'admin'))
);
--> statement-breakpoint
CREATE TABLE "trial_claims" (
	"github_user_id" bigint PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"claimed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notification_prefs" DROP CONSTRAINT "notification_prefs_kind_check";--> statement-breakpoint
ALTER TABLE "notifications" DROP CONSTRAINT "notifications_kind_check";--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "balance_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "hour_grants" ADD CONSTRAINT "hour_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trial_claims" ADD CONSTRAINT "trial_claims_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "hour_grants_user_idx" ON "hour_grants" USING btree ("user_id");--> statement-breakpoint
ALTER TABLE "notification_prefs" ADD CONSTRAINT "notification_prefs_kind_check" CHECK ("notification_prefs"."kind" in ('input_needed', 'reminder', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_skipped', 'run_partial', 'run_failed', 'github_needed', 'daily_limit', 'low_balance', 'no_balance', 'hours_added'));--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_kind_check" CHECK ("notifications"."kind" in ('input_needed', 'reminder', 'sign_in_needed', 'compute_80', 'pr_ready', 'demo_skipped', 'run_partial', 'run_failed', 'github_needed', 'daily_limit', 'low_balance', 'no_balance', 'hours_added'));--> statement-breakpoint
-- Data step: every free user with a GitHub connection gets the trial (10 hours), once per GitHub id, oldest user first.
WITH eligible AS (
	SELECT u."id" AS user_id, c."github_user_id"
	FROM "users" u
	JOIN "github_connections" c ON c."user_id" = u."id"
	WHERE u."plan" = 'free'
		AND NOT EXISTS (SELECT 1 FROM "trial_claims" t WHERE t."github_user_id" = c."github_user_id")
	ORDER BY u."created_at", u."id"
), claimed AS (
	INSERT INTO "trial_claims" ("github_user_id", "user_id", "claimed_at")
	SELECT e."github_user_id", e."user_id", now() FROM eligible e
	ON CONFLICT DO NOTHING
	RETURNING "user_id"
), granted AS (
	INSERT INTO "hour_grants" ("id", "user_id", "kind", "ms", "reason", "created_at")
	SELECT gen_random_uuid(), "user_id", 'trial', 36000000, NULL, now() FROM claimed
	RETURNING "user_id"
)
UPDATE "users" SET "balance_since" = now() WHERE "id" IN (SELECT "user_id" FROM granted);
