ALTER TABLE bm.outbox_deliveries DROP CONSTRAINT outbox_deliveries_status_check;
ALTER TABLE bm.outbox_deliveries
  ADD COLUMN max_attempts integer NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
  ADD COLUMN failed_at timestamptz,
  ADD COLUMN quarantined_at timestamptz;

-- Old 'failed' meant unsupported events. Preserve evidence and quarantine.
-- Migrations run as owner. Hold the DDL lock while temporarily allowing the
-- owner to correct every tenant, restoring FORCE RLS before the atomic commit.
DO $migration$
BEGIN
  -- DDL checks see all rows; data changes must also cover all tenant rows.
  ALTER TABLE bm.outbox_deliveries NO FORCE ROW LEVEL SECURITY;
  UPDATE bm.outbox_deliveries
     SET status = 'quarantined', quarantined_at = transaction_timestamp(),
         failed_at = transaction_timestamp(), locked_at = NULL
   WHERE status = 'failed';
  ALTER TABLE bm.outbox_deliveries FORCE ROW LEVEL SECURITY;
END
$migration$;

ALTER TABLE bm.outbox_deliveries ADD CONSTRAINT outbox_deliveries_status_check
  CHECK (status IN ('pending', 'processing', 'processed', 'retryable', 'quarantined'));

CREATE INDEX outbox_deliveries_available
  ON bm.outbox_deliveries (tenant_id, consumer, available_at, event_id)
  WHERE status IN ('pending', 'retryable');
