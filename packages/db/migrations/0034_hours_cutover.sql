-- Daily working hours cut-over. Runs counting at deploy count from the deploy moment: their
-- time so far moves into compute_used_ms (not into usage_days), and the stretch restarts now.
UPDATE "runs"
SET "compute_used_ms" = "compute_used_ms" + GREATEST(0, floor(extract(epoch from (now() - "compute_counting_since")) * 1000))::bigint,
    "compute_counting_since" = now()
WHERE "compute_counting_since" IS NOT NULL;
--> statement-breakpoint
-- Runs refunded in the old ledger keep showing as refunded.
UPDATE "runs" r
SET "hours_refunded_at" = l."created_at"
FROM "usage_ledger" l
WHERE l."run_id" = r."id" AND l."entry" = 'refund' AND r."hours_refunded_at" IS NULL;
