-- Ensure empty payout snapshots reference a materialized business-day row.
-- Migration 045 remains immutable; this guard closes its set-returning helper gap.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.ensure_payout_snapshot_business_day()
RETURNS trigger
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM bm.business_days AS day
     WHERE day.tenant_id = NEW.tenant_id
       AND day.location_id = NEW.location_id
       AND day.id = NEW.business_day_id
       AND day.business_date = NEW.business_date
  ) THEN
    PERFORM * FROM bm.operations_business_day_for_date(
      NEW.tenant_id, NEW.location_id, NEW.business_date, true
    );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM bm.business_days AS day
     WHERE day.tenant_id = NEW.tenant_id
       AND day.location_id = NEW.location_id
       AND day.id = NEW.business_day_id
       AND day.business_date = NEW.business_date
  ) THEN
    RAISE EXCEPTION 'payout snapshot business day unavailable' USING ERRCODE = 'BM503';
  END IF;
  RETURN NEW;
END
$$;

ALTER FUNCTION bm.ensure_payout_snapshot_business_day() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.ensure_payout_snapshot_business_day() FROM PUBLIC, bm_app, bm_worker;

CREATE TRIGGER payout_read_snapshots_business_day_guard
BEFORE INSERT ON bm.payout_read_snapshots
FOR EACH ROW EXECUTE FUNCTION bm.ensure_payout_snapshot_business_day();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

DO $privilege_assertion$
BEGIN
  IF has_schema_privilege('bm_queue_executor', 'bm', 'CREATE') THEN
    RAISE EXCEPTION 'bm_queue_executor must not retain CREATE on schema bm';
  END IF;
END
$privilege_assertion$;
