ALTER TABLE "runs" ADD COLUMN "toolchain_ref" text;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "downloads_opened_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "sandboxes" ADD COLUMN "downloads_closed_at" timestamp with time zone;