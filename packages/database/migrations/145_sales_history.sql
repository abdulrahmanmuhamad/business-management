-- Past sales for the landing page's sales chart (owner, 15 Nov 2026).
--  * The owner (or a partner) uploads a CSV of sales from before the system was used: one row per location per day (or
--    per month), with inside sales $, gas sales $ and gallons per grade. Empty cells stay empty (not zero).
--  * Uploaded rows only feed the sales chart. They never change over / short, fuel inventory or reports. Where the
--    system has its own number for a day, the system's number wins (the app merges them).
--  * A later upload for the same location and day replaces the earlier one in the chart; an upload can be undone.
--  * Owners, partners and managers read the history of their locations; only owners and partners upload or undo.
-- Append-only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.sales_history_uploads (
  tenant_id uuid NOT NULL, id uuid NOT NULL, filename text NOT NULL CHECK (length(filename) BETWEEN 1 AND 200),
  row_count integer NOT NULL CHECK (row_count BETWEEN 1 AND 20000),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'undone')),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  undone_by uuid REFERENCES bm_auth.users(id), undone_at timestamptz,
  PRIMARY KEY (tenant_id, id)
);

CREATE TABLE bm.sales_history (
  tenant_id uuid NOT NULL, upload_id uuid NOT NULL, location_id uuid NOT NULL,
  period text NOT NULL CHECK (period IN ('day', 'month')), period_start date NOT NULL,
  inside_cents bigint CHECK (inside_cents BETWEEN 0 AND 100000000000),
  gas_cents bigint CHECK (gas_cents BETWEEN 0 AND 100000000000),
  gal_regular integer CHECK (gal_regular BETWEEN 0 AND 100000000),
  gal_mid integer CHECK (gal_mid BETWEEN 0 AND 100000000),
  gal_premium integer CHECK (gal_premium BETWEEN 0 AND 100000000),
  gal_diesel integer CHECK (gal_diesel BETWEEN 0 AND 100000000),
  CHECK (period = 'day' OR extract(day FROM period_start) = 1),
  PRIMARY KEY (tenant_id, upload_id, location_id, period, period_start),
  FOREIGN KEY (tenant_id, upload_id) REFERENCES bm.sales_history_uploads(tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX sales_history_location ON bm.sales_history (tenant_id, location_id, period_start);

DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_history_uploads', 'sales_history'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
  END LOOP;
END $rls$;
GRANT SELECT, INSERT, UPDATE ON bm.sales_history_uploads TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.sales_history TO bm_queue_executor;

-- Who is asking, for one location: the tenant, the person and whether they own the business.
CREATE FUNCTION bm.sh_ctx(session_id uuid, loc uuid, owner_only boolean)
RETURNS TABLE (tenant_id uuid, actor_id uuid, owner boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.ebt_context(session_id, NULL, loc, 'view', false, NULL, false, false);
  IF ctx.support_grant_id IS NOT NULL OR ctx.membership_id IS NULL
     OR ctx.membership_role NOT IN ('primary_owner', 'partner', 'manager')
     OR (owner_only AND ctx.membership_role NOT IN ('primary_owner', 'partner')) THEN
    RAISE EXCEPTION 'Sales history unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'sales_history_owner';
  END IF;
  PERFORM set_config('app.tenant_id', ctx.tenant_id::text, true);
  RETURN QUERY SELECT ctx.tenant_id, ctx.actor_id, ctx.membership_role IN ('primary_owner', 'partner');
END $function$;

-- Save an upload. rows: [{location_id, period: day|month, date, inside_cents, gas_cents, gal_regular, gal_mid,
-- gal_premium, gal_diesel}] (already checked by the app; checked again here).
CREATE FUNCTION bm.sales_history_upload(session_id uuid, filename text, rows jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; loc uuid; upload uuid := gen_random_uuid(); n integer; t uuid; actor uuid;
BEGIN
  IF jsonb_typeof(rows) IS DISTINCT FROM 'array' OR jsonb_array_length(rows) NOT BETWEEN 1 AND 20000
     OR filename IS NULL OR length(btrim(filename)) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'Sales history rows are not valid' USING ERRCODE = 'BM422', CONSTRAINT = 'sales_history_rows';
  END IF;
  FOR loc IN SELECT DISTINCT (r->>'location_id')::uuid FROM jsonb_array_elements(rows) r LOOP
    SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, true);
    IF t IS NOT NULL AND t <> ctx.tenant_id THEN RAISE EXCEPTION 'Sales history unavailable' USING ERRCODE = 'BM404'; END IF;
    t := ctx.tenant_id; actor := ctx.actor_id;
  END LOOP;
  INSERT INTO bm.sales_history_uploads (tenant_id, id, filename, row_count, created_by)
  VALUES (t, upload, btrim(filename), jsonb_array_length(rows), actor);
  BEGIN
    INSERT INTO bm.sales_history (tenant_id, upload_id, location_id, period, period_start, inside_cents, gas_cents,
      gal_regular, gal_mid, gal_premium, gal_diesel)
    SELECT t, upload, (r->>'location_id')::uuid, r->>'period',
      CASE WHEN r->>'period' = 'month' THEN date_trunc('month', (r->>'date')::date)::date ELSE (r->>'date')::date END,
      (r->>'inside_cents')::bigint, (r->>'gas_cents')::bigint, (r->>'gal_regular')::integer, (r->>'gal_mid')::integer,
      (r->>'gal_premium')::integer, (r->>'gal_diesel')::integer
      FROM jsonb_array_elements(rows) r;
  EXCEPTION WHEN unique_violation OR check_violation OR invalid_text_representation OR datetime_field_overflow
    OR numeric_value_out_of_range OR not_null_violation OR invalid_datetime_format THEN
    RAISE EXCEPTION 'Sales history rows are not valid' USING ERRCODE = 'BM422', CONSTRAINT = 'sales_history_rows';
  END;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('id', upload, 'rows', n);
END $function$;

-- The uploads of this business (owners and partners), newest first.
CREATE FUNCTION bm.sales_history_uploads_list(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, true);
  RETURN jsonb_build_object('uploads', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', u.id, 'filename', u.filename,
      'rows', u.row_count, 'by', p.name, 'at', bm.operations_utc_text(u.created_at),
      'from', (SELECT min(h.period_start) FROM bm.sales_history h WHERE h.tenant_id = u.tenant_id AND h.upload_id = u.id),
      'through', (SELECT max(h.period_start) FROM bm.sales_history h WHERE h.tenant_id = u.tenant_id AND h.upload_id = u.id))
      ORDER BY u.created_at DESC)
    FROM bm.sales_history_uploads u JOIN bm_auth.users p ON p.id = u.created_by
   WHERE u.tenant_id = ctx.tenant_id AND u.status = 'active'), '[]'::jsonb));
END $function$;

CREATE FUNCTION bm.sales_history_undo(session_id uuid, loc uuid, upload uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, true);
  UPDATE bm.sales_history_uploads SET status = 'undone', undone_by = ctx.actor_id, undone_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = upload AND status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'Upload not found' USING ERRCODE = 'BM404'; END IF;
  RETURN jsonb_build_object('status', 'undone');
END $function$;

-- One location's past sales for a period: the newest active upload wins for each day / month.
CREATE FUNCTION bm.sales_history_read(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 4000 THEN
    RAISE EXCEPTION 'invalid sales history period' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, false);
  RETURN jsonb_build_object('rows', COALESCE((SELECT jsonb_agg(jsonb_build_object('period', x.period, 'date', x.period_start,
      'inside_cents', x.inside_cents, 'gas_cents', x.gas_cents, 'gal_regular', x.gal_regular, 'gal_mid', x.gal_mid,
      'gal_premium', x.gal_premium, 'gal_diesel', x.gal_diesel) ORDER BY x.period_start, x.period)
    FROM (SELECT DISTINCT ON (h.period, h.period_start) h.*
            FROM bm.sales_history h JOIN bm.sales_history_uploads u ON u.tenant_id = h.tenant_id AND u.id = h.upload_id
           WHERE h.tenant_id = ctx.tenant_id AND h.location_id = loc AND u.status = 'active'
             AND h.period_start BETWEEN date_trunc('month', from_date)::date AND through_date
           ORDER BY h.period, h.period_start, u.created_at DESC) x), '[]'::jsonb));
END $function$;

-- The landing page header for one location: its name, kind and today's business day (owners, partners, managers).
CREATE FUNCTION bm.landing_location_info(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; l record; d date;
BEGIN
  SELECT * INTO ctx FROM bm.sh_ctx(session_id, loc, false);
  SELECT x.name, x.location_type AS type, x.timezone INTO l FROM bm.locations x WHERE x.tenant_id = ctx.tenant_id AND x.id = loc;
  SELECT day.business_date INTO d FROM bm.operations_business_day_for_instant(ctx.tenant_id, loc, clock_timestamp(), false) day;
  RETURN jsonb_build_object('location_id', loc, 'name', l.name, 'type', l.type, 'timezone', l.timezone, 'today', d, 'owner', ctx.owner);
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  EXECUTE 'ALTER FUNCTION bm.sh_ctx(uuid,uuid,boolean) OWNER TO bm_queue_executor';
  EXECUTE 'REVOKE ALL ON FUNCTION bm.sh_ctx(uuid,uuid,boolean) FROM PUBLIC, bm_app, bm_worker';
  FOREACH f IN ARRAY ARRAY['bm.sales_history_upload(uuid,text,jsonb)', 'bm.sales_history_uploads_list(uuid,uuid)',
    'bm.sales_history_undo(uuid,uuid,uuid)', 'bm.sales_history_read(uuid,uuid,date,date)',
    'bm.landing_location_info(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
