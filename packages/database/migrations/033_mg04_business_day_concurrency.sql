-- MG-04 Foundation follow-up: converge equivalent concurrent business-day materialization.
-- Migration 032 and all earlier migrations are immutable history. This migration changes
-- only the two internal business-day helpers and preserves D-20 fail-closed behavior.

CREATE OR REPLACE FUNCTION bm.operations_business_day_for_date(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  existing_day record;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  RETURN QUERY
  SELECT day.tenant_id, day.id, day.location_id, day.business_date,
         day.starts_at, day.ends_at, day.timezone_snapshot,
         day.business_day_cutoff_snapshot, day.currency_snapshot,
         day.currency_precision_snapshot, day.location_configuration_version,
         day.snapshot_version
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = requested_business_date;
  IF FOUND THEN RETURN; END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || requested_business_date::text
  );
  resolved_start := bm.operations_resolve_local(
    requested_business_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    requested_business_date + 1, location_row.business_day_cutoff, location_row.timezone
  );

  IF persist_snapshot THEN
    IF EXISTS (
         SELECT 1 FROM bm.business_days AS adjacent
          WHERE adjacent.tenant_id = resolved_tenant_id
            AND adjacent.location_id = requested_location_id
            AND (
              (adjacent.business_date = requested_business_date - 1 AND
               adjacent.ends_at <> resolved_start) OR
              (adjacent.business_date = requested_business_date + 1 AND
               adjacent.starts_at <> resolved_end) OR
              (adjacent.business_date <> requested_business_date AND
               tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
               tstzrange(resolved_start, resolved_end, '[)'))
            )
       ) THEN
      RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
        USING ERRCODE = 'BM422';
    END IF;

    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, requested_business_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT DO NOTHING;

    SELECT day.* INTO existing_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = requested_business_date;
    IF NOT FOUND OR existing_day.id IS DISTINCT FROM resolved_id OR
       existing_day.starts_at IS DISTINCT FROM resolved_start OR
       existing_day.ends_at IS DISTINCT FROM resolved_end OR
       existing_day.timezone_snapshot IS DISTINCT FROM location_row.timezone OR
       existing_day.business_day_cutoff_snapshot IS DISTINCT FROM location_row.business_day_cutoff OR
       existing_day.currency_snapshot IS DISTINCT FROM location_row.currency OR
       existing_day.currency_precision_snapshot IS DISTINCT FROM location_row.currency_precision OR
       existing_day.location_configuration_version IS DISTINCT FROM location_row.version THEN
      RAISE EXCEPTION 'concurrent business calendar configuration conflict'
        USING ERRCODE = 'BM422';
    END IF;

    RETURN QUERY
    SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
           existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
           existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
           existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
           existing_day.location_configuration_version, existing_day.snapshot_version;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := requested_business_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

CREATE OR REPLACE FUNCTION bm.operations_business_day_for_instant(
  resolved_tenant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  persist_snapshot boolean
)
RETURNS TABLE (
  tenant_id uuid, id uuid, location_id uuid, business_date date,
  starts_at timestamptz, ends_at timestamptz, timezone_snapshot text,
  business_day_cutoff_snapshot time, currency_snapshot text,
  currency_precision_snapshot smallint, location_configuration_version integer,
  snapshot_version integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  location_row record;
  existing_day record;
  containing_count integer;
  local_date date;
  resolved_date date;
  resolved_id uuid;
  resolved_start timestamptz;
  resolved_end timestamptz;
BEGIN
  SELECT count(*)::integer
    INTO containing_count
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.starts_at <= requested_occurred_at
     AND requested_occurred_at < day.ends_at;
  IF containing_count > 1 THEN
    RAISE EXCEPTION 'persisted business calendar intervals overlap'
      USING ERRCODE = 'BM422';
  END IF;
  IF containing_count = 1 THEN
    RETURN QUERY
    SELECT day.tenant_id, day.id, day.location_id, day.business_date,
           day.starts_at, day.ends_at, day.timezone_snapshot,
           day.business_day_cutoff_snapshot, day.currency_snapshot,
           day.currency_precision_snapshot, day.location_configuration_version,
           day.snapshot_version
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.starts_at <= requested_occurred_at
       AND requested_occurred_at < day.ends_at;
    RETURN;
  END IF;

  SELECT location.timezone, location.business_day_cutoff, location.currency,
         location.currency_precision, location.version
    INTO location_row
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'location business calendar unavailable' USING ERRCODE = 'BM503';
  END IF;

  local_date := (requested_occurred_at AT TIME ZONE location_row.timezone)::date;
  resolved_date := local_date;
  resolved_start := bm.operations_resolve_local(
    resolved_date, location_row.business_day_cutoff, location_row.timezone
  );
  resolved_end := bm.operations_resolve_local(
    resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
  );
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    resolved_date := local_date - 1;
    resolved_start := bm.operations_resolve_local(
      resolved_date, location_row.business_day_cutoff, location_row.timezone
    );
    resolved_end := bm.operations_resolve_local(
      resolved_date + 1, location_row.business_day_cutoff, location_row.timezone
    );
  END IF;
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    RAISE EXCEPTION 'occurrence is not contained by the current business calendar'
      USING ERRCODE = 'BM422';
  END IF;

  resolved_id := bm.operations_deterministic_uuid(
    'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || resolved_date::text
  );

  SELECT day.* INTO existing_day
    FROM bm.business_days AS day
   WHERE day.tenant_id = resolved_tenant_id
     AND day.location_id = requested_location_id
     AND day.business_date = resolved_date;
  IF FOUND THEN
    IF existing_day.id IS NOT DISTINCT FROM resolved_id AND
       existing_day.starts_at IS NOT DISTINCT FROM resolved_start AND
       existing_day.ends_at IS NOT DISTINCT FROM resolved_end AND
       existing_day.timezone_snapshot IS NOT DISTINCT FROM location_row.timezone AND
       existing_day.business_day_cutoff_snapshot IS NOT DISTINCT FROM location_row.business_day_cutoff AND
       existing_day.currency_snapshot IS NOT DISTINCT FROM location_row.currency AND
       existing_day.currency_precision_snapshot IS NOT DISTINCT FROM location_row.currency_precision AND
       existing_day.location_configuration_version IS NOT DISTINCT FROM location_row.version AND
       existing_day.starts_at <= requested_occurred_at AND
       requested_occurred_at < existing_day.ends_at THEN
      RETURN QUERY
      SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
             existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
             existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
             existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
             existing_day.location_configuration_version, existing_day.snapshot_version;
      RETURN;
    END IF;
    RAISE EXCEPTION 'business calendar label conflicts with its persisted interval'
      USING ERRCODE = 'BM422';
  END IF;

  IF EXISTS (
       SELECT 1 FROM bm.business_days AS adjacent
        WHERE adjacent.tenant_id = resolved_tenant_id
          AND adjacent.location_id = requested_location_id
          AND (
            (adjacent.business_date = resolved_date - 1 AND
             adjacent.ends_at <> resolved_start) OR
            (adjacent.business_date = resolved_date + 1 AND
             adjacent.starts_at <> resolved_end) OR
            (adjacent.business_date <> resolved_date AND
             tstzrange(adjacent.starts_at, adjacent.ends_at, '[)') &&
             tstzrange(resolved_start, resolved_end, '[)'))
          )
     ) THEN
    RAISE EXCEPTION 'business calendar configuration conflicts with persisted history'
      USING ERRCODE = 'BM422';
  END IF;

  IF persist_snapshot THEN
    INSERT INTO bm.business_days
      (tenant_id, id, location_id, business_date, starts_at, ends_at,
       timezone_snapshot, business_day_cutoff_snapshot, currency_snapshot,
       currency_precision_snapshot, location_configuration_version)
    VALUES
      (resolved_tenant_id, resolved_id, requested_location_id, resolved_date,
       resolved_start, resolved_end, location_row.timezone,
       location_row.business_day_cutoff, location_row.currency,
       location_row.currency_precision, location_row.version)
    ON CONFLICT DO NOTHING;

    SELECT day.* INTO existing_day
      FROM bm.business_days AS day
     WHERE day.tenant_id = resolved_tenant_id
       AND day.location_id = requested_location_id
       AND day.business_date = resolved_date;
    IF NOT FOUND OR existing_day.id IS DISTINCT FROM resolved_id OR
       existing_day.starts_at IS DISTINCT FROM resolved_start OR
       existing_day.ends_at IS DISTINCT FROM resolved_end OR
       existing_day.timezone_snapshot IS DISTINCT FROM location_row.timezone OR
       existing_day.business_day_cutoff_snapshot IS DISTINCT FROM location_row.business_day_cutoff OR
       existing_day.currency_snapshot IS DISTINCT FROM location_row.currency OR
       existing_day.currency_precision_snapshot IS DISTINCT FROM location_row.currency_precision OR
       existing_day.location_configuration_version IS DISTINCT FROM location_row.version OR
       NOT (existing_day.starts_at <= requested_occurred_at AND
            requested_occurred_at < existing_day.ends_at) THEN
      RAISE EXCEPTION 'concurrent business calendar configuration conflict'
        USING ERRCODE = 'BM422';
    END IF;

    RETURN QUERY
    SELECT existing_day.tenant_id, existing_day.id, existing_day.location_id,
           existing_day.business_date, existing_day.starts_at, existing_day.ends_at,
           existing_day.timezone_snapshot, existing_day.business_day_cutoff_snapshot,
           existing_day.currency_snapshot, existing_day.currency_precision_snapshot,
           existing_day.location_configuration_version, existing_day.snapshot_version;
    RETURN;
  END IF;

  tenant_id := resolved_tenant_id;
  id := resolved_id;
  location_id := requested_location_id;
  business_date := resolved_date;
  starts_at := resolved_start;
  ends_at := resolved_end;
  timezone_snapshot := location_row.timezone;
  business_day_cutoff_snapshot := location_row.business_day_cutoff;
  currency_snapshot := location_row.currency;
  currency_precision_snapshot := location_row.currency_precision;
  location_configuration_version := location_row.version;
  snapshot_version := 1;
  RETURN NEXT;
END
$$;

ALTER FUNCTION bm.operations_business_day_for_date(uuid, uuid, date, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.operations_business_day_for_instant(uuid, uuid, timestamptz, boolean)
  OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.operations_business_day_for_date(uuid, uuid, date, boolean)
  FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.operations_business_day_for_instant(uuid, uuid, timestamptz, boolean)
  FROM PUBLIC, bm_app, bm_worker;
