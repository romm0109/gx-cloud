UPDATE "runs" SET "provider" = 'claude' WHERE "provider" = 'anthropic';--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "provider" SET DEFAULT 'claude';--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_provider_check" CHECK ("runs"."provider" in ('claude', 'codex'));--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "sign_in_user_code" text;--> statement-breakpoint
ALTER TABLE "runs" RENAME COLUMN "arbiter_model" TO "strong_model";--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "light_model" text;--> statement-breakpoint
UPDATE "runs" SET "light_model" = 'claude-sonnet-5-5';--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "light_model" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "default_provider" text DEFAULT 'claude' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_default_provider_check" CHECK ("users"."default_provider" in ('claude', 'codex'));--> statement-breakpoint
ALTER TABLE "users" RENAME COLUMN "arbiter_model" TO "claude_strong_model";--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "claude_strong_model" SET DEFAULT 'claude-opus-5-5';--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "claude_light_model" text DEFAULT 'claude-sonnet-5-5' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "codex_strong_model" text DEFAULT 'gpt-6.2-sol' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "codex_light_model" text DEFAULT 'gpt-6-luna' NOT NULL;
