ALTER TABLE "sandboxes" ADD COLUMN "agent_token_hash" "bytea";--> statement-breakpoint
ALTER TABLE "sandboxes" ADD CONSTRAINT "sandboxes_agent_token_hash_unique" UNIQUE("agent_token_hash");