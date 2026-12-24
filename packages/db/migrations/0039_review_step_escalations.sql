ALTER TABLE "escalations" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "escalations" ADD COLUMN "node" text;--> statement-breakpoint
ALTER TABLE "escalations" ADD CONSTRAINT "escalations_task_or_node" CHECK ("escalations"."task_id" is not null or "escalations"."node" is not null);