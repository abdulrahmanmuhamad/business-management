-- Business-day start time changes no longer lock a location out (owner, 19 Nov 2026).
--   Crown Belair's start moved from 6:00 to 7:00 AM. Saved days keep their own hours, so from 6:00 AM the next day
--   the current time fell between the last saved day (ended 6:00) and the new calendar (Nov 18 until 7:00), and every
--   Safe Drop, Payout, Fuel, EBT and Lottery request was refused ("business calendar label conflicts with its
--   persisted interval"). Nothing was deleted.
--   Now a new day always starts where the saved day before it ends and ends where the saved day after it starts;
--   only days with no saved neighbour follow the current start time exactly. So the first day after a change is a
--   longer or shorter transition day, and every location heals by itself, with any start-time change, any time.
--   Saved days are never changed. Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.operations_day_interval(
  tenant uuid, loc uuid, label date, cutoff time, tz text
) RETURNS TABLE (starts_at timestamptz, ends_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s timestamptz; e timestamptz;
BEGIN
  SELECT d.ends_at INTO s FROM bm.business_days d
   WHERE d.tenant_id = tenant AND d.location_id = loc AND d.business_date = label - 1;
  IF s IS NULL THEN s := bm.operations_resolve_local(label, cutoff, tz); END IF;
  SELECT d.starts_at INTO e FROM bm.business_days d
   WHERE d.tenant_id = tenant AND d.location_id = loc AND d.business_date = label + 1;
  IF e IS NULL THEN e := bm.operations_resolve_local(label + 1, cutoff, tz); END IF;
  IF NOT s < e THEN
    RAISE EXCEPTION 'business calendar configuration conflicts with persisted history' USING ERRCODE = 'BM422';
  END IF;
  RETURN QUERY SELECT s, e;
END $$;
ALTER FUNCTION bm.operations_day_interval(uuid,uuid,date,time,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.operations_day_interval(uuid,uuid,date,time,text) FROM PUBLIC;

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
  -- Match dependent commands' existing location SHARE / settings UPDATE lock.
  BEGIN
    PERFORM 1 FROM bm.locations locked WHERE locked.tenant_id=resolved_tenant_id AND locked.id=requested_location_id FOR SHARE;
  EXCEPTION WHEN serialization_failure THEN
    RAISE EXCEPTION 'stale business calendar configuration' USING ERRCODE='BM422';
  END;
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
  SELECT iv.starts_at, iv.ends_at INTO resolved_start, resolved_end
    FROM bm.operations_day_interval(resolved_tenant_id, requested_location_id, requested_business_date,
      location_row.business_day_cutoff, location_row.timezone) iv;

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
  -- Match dependent commands' existing location SHARE / settings UPDATE lock.
  BEGIN
    PERFORM 1 FROM bm.locations locked WHERE locked.tenant_id=resolved_tenant_id AND locked.id=requested_location_id FOR SHARE;
  EXCEPTION WHEN serialization_failure THEN
    RAISE EXCEPTION 'stale business calendar configuration' USING ERRCODE='BM422';
  END;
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
    -- 19 Nov 2026: the business-day start changed after this label was saved. The saved day keeps its own hours;
    -- the instant belongs to the neighbouring label (a longer or shorter transition day joins the two).
    IF requested_occurred_at >= existing_day.ends_at THEN
      resolved_date := existing_day.business_date + 1;
    ELSE
      resolved_date := existing_day.business_date - 1;
    END IF;
    IF EXISTS (SELECT 1 FROM bm.business_days AS day
                WHERE day.tenant_id = resolved_tenant_id AND day.location_id = requested_location_id
                  AND day.business_date = resolved_date) THEN
      RAISE EXCEPTION 'business calendar label conflicts with its persisted interval'
        USING ERRCODE = 'BM422';
    END IF;
    resolved_id := bm.operations_deterministic_uuid(
      'business-day', resolved_tenant_id::text || ':' || requested_location_id::text || ':' || resolved_date::text
    );
  END IF;

  SELECT iv.starts_at, iv.ends_at INTO resolved_start, resolved_end
    FROM bm.operations_day_interval(resolved_tenant_id, requested_location_id, resolved_date,
      location_row.business_day_cutoff, location_row.timezone) iv;
  IF NOT (resolved_start <= requested_occurred_at AND requested_occurred_at < resolved_end) THEN
    RAISE EXCEPTION 'occurrence is not contained by the current business calendar'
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


REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
