ALTER TABLE "run_repos" ADD COLUMN "demo_file_changed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "demo" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "demo_gif_token" text;--> statement-breakpoint
CREATE UNIQUE INDEX "runs_demo_gif_token_unique" ON "runs" USING btree ("demo_gif_token");