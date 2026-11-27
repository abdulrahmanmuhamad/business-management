-- A frozen copy of each closed month (audit FIN-D, interim; owner decisions 27 Nov 2026,
-- claude/PR209-AUDIT-OWNER-DECISIONS-2026-11-27.md).
--
--   * When a station's month closes (and each time it closes again after a reopening), the worker reads the month
--     exactly as the accountant files show it, in one consistent snapshot, and keeps those numbers as an
--     unchangeable, numbered copy with a SHA-256. Version numbers match "Changes after closing": version 1 is the
--     month as it first closed, version N the month after the (N-1)th reopening closed.
--   * One copy per view: the owner's full view, and one for each different set of areas an accountant with access
--     to the station has. Each accountant gets exactly what their own view showed at close, never more.
--   * A month with missing inputs (POS days not sent or not checked, fuel deliveries with no cost) still closes, as
--     "provisional", with the list of what was missing. Fixing it means reopening; closing again makes a new version.
--   * Nothing is invented for the past: only closes from this migration on get a copy. If a month was reopened
--     before its copy was taken, that version is skipped, not rebuilt.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor, bm_bootstrap_owner;

CREATE TABLE bm.month_copy_start (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  starts_at timestamptz NOT NULL
);
INSERT INTO bm.month_copy_start (starts_at) VALUES (transaction_timestamp());

CREATE TABLE bm.month_copies (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  version integer NOT NULL CHECK (version >= 1),
  reopening_id uuid,
  profile text NOT NULL CHECK (char_length(profile) BETWEEN 1 AND 200),
  areas text[] NOT NULL,
  show_pay_rates boolean NOT NULL,
  closed_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'building' CHECK (status IN ('building', 'frozen')),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 0),
  lease_token uuid,
  lease_until timestamptz,
  frozen_at timestamptz,
  files jsonb,
  sha256 text CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
  provisional boolean,
  missing jsonb,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, month, version, profile),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, reopening_id) REFERENCES bm.month_reopenings(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((version = 1) = (reopening_id IS NULL)),
  CHECK (status = 'building' OR (frozen_at IS NOT NULL AND files IS NOT NULL AND sha256 IS NOT NULL AND provisional IS NOT NULL
                                 AND missing IS NOT NULL AND lease_token IS NULL AND lease_until IS NULL))
);
CREATE INDEX month_copies_lookup ON bm.month_copies (tenant_id, location_id, month, version);

-- A frozen copy can never change or be removed.
CREATE FUNCTION bm.month_copies_frozen() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF OLD.status = 'frozen' THEN RAISE EXCEPTION 'a frozen month copy cannot change' USING ERRCODE = 'BM409'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER month_copies_frozen BEFORE UPDATE OR DELETE ON bm.month_copies FOR EACH ROW EXECUTE FUNCTION bm.month_copies_frozen();
ALTER FUNCTION bm.month_copies_frozen() OWNER TO bm_queue_executor;

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['month_copy_start', 'month_copies'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
  GRANT SELECT, UPDATE ON bm.month_copy_start TO bm_queue_executor;
  GRANT SELECT, INSERT, UPDATE, DELETE ON bm.month_copies TO bm_queue_executor;
  -- bm.accountant_locations (owned by bm_bootstrap_owner) gives a copy being built its one station.
  CREATE POLICY copy_location_reader ON bm.month_copies FOR SELECT TO bm_bootstrap_owner USING (status = 'building');
  GRANT SELECT ON bm.month_copies TO bm_bootstrap_owner;
END $tables$;

-- The name of a view: its sorted areas, plus "+rates" when pay rates are shown (only meaningful with pay).
CREATE FUNCTION bm.month_copy_key(requested_areas text[], rates boolean) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT string_agg(DISTINCT a, ',' ORDER BY a) FROM unnest(requested_areas) a), '')
         || CASE WHEN rates AND 'pay' = ANY(requested_areas) THEN '+rates' ELSE '' END
$$;
ALTER FUNCTION bm.month_copy_key(text[], boolean) OWNER TO bm_queue_executor;

-- The views a station's month is kept for: the owner's full view and each accountant's view of that station.
CREATE FUNCTION bm.month_copy_profiles(t uuid, loc uuid) RETURNS TABLE(profile text, areas text[], show_pay_rates boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT DISTINCT bm.month_copy_key(p.areas, p.rates),
         (SELECT array_agg(DISTINCT a ORDER BY a) FROM unnest(p.areas) a), p.rates AND 'pay' = ANY(p.areas)
    FROM (SELECT ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'] AS areas, true AS rates
          UNION ALL
          SELECT a.areas, a.show_pay_rates FROM bm.accountant_access a
           WHERE a.tenant_id = t AND a.status = 'active'
             AND EXISTS (SELECT 1 FROM bm.accountant_locations(t, a.id) x WHERE x.location_id = loc)) p
$$;
ALTER FUNCTION bm.month_copy_profiles(uuid, uuid) OWNER TO bm_queue_executor;

-- What was missing when the month closed (empty when nothing was).
CREATE FUNCTION bm.month_copy_missing(t uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'pos_days', (SELECT jsonb_agg(d.business_date ORDER BY d.business_date) FROM bm.acct_days(t, ARRAY[loc], m, (m + interval '1 month - 1 day')::date) d
                  WHERE d.status IN ('missing', 'waiting')),
    'fuel_costs', (SELECT NULLIF(count(*), 0) FROM bm.acct_deliveries(t, ARRAY[loc], m, (m + interval '1 month - 1 day')::date) x WHERE x.cost = 'missing')))
$$;
ALTER FUNCTION bm.month_copy_missing(uuid, uuid, date) OWNER TO bm_queue_executor;

-- The worker's next copy to take, leased for 10 minutes; NULL when none is due.
CREATE FUNCTION bm.month_copy_claim() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r record; token uuid := gen_random_uuid(); claimed uuid; since timestamptz;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT s.starts_at INTO since FROM bm.month_copy_start s;
  FOR r IN
    WITH months AS (
      SELECT s.tenant_id, l.id AS location_id, g::date AS month, s.started_at
        FROM bm.month_close_settings s JOIN bm.locations l ON l.tenant_id = s.tenant_id
        CROSS JOIN LATERAL generate_series(s.starts_with, date_trunc('month', statement_timestamp())::date, interval '1 month') g
    ), state AS (
      SELECT m.*, bm.month_closes_at(m.tenant_id, m.location_id, m.month) AS closes_at,
             (SELECT count(*) FROM bm.month_reopenings x WHERE x.tenant_id = m.tenant_id AND x.location_id = m.location_id AND x.month = m.month) AS reopened,
             (SELECT x FROM bm.month_reopenings x WHERE x.tenant_id = m.tenant_id AND x.location_id = m.location_id AND x.month = m.month
               ORDER BY x.opened_at DESC, x.id DESC LIMIT 1) AS last
        FROM months m
    ), due AS (
      SELECT s.tenant_id, s.location_id, s.month, s.reopened::integer + 1 AS version, (s.last).id AS reopening_id,
             CASE WHEN s.reopened = 0 THEN s.closes_at ELSE COALESCE((s.last).closed_at, (s.last).ends_at) END AS closed_at
        FROM state s
       WHERE s.closes_at <= statement_timestamp()
         AND (s.reopened = 0 OR (s.last).closed_at IS NOT NULL OR (s.last).ends_at <= statement_timestamp())
    )
    SELECT d.*, p.profile, p.areas, p.show_pay_rates FROM due d
     CROSS JOIN LATERAL bm.month_copy_profiles(d.tenant_id, d.location_id) p
     WHERE d.closed_at >= since AND d.closed_at >= (SELECT s.started_at FROM bm.month_close_settings s WHERE s.tenant_id = d.tenant_id)
       AND NOT EXISTS (SELECT 1 FROM bm.month_copies k
                        WHERE k.tenant_id = d.tenant_id AND k.location_id = d.location_id AND k.month = d.month AND k.version = d.version
                          AND k.profile = p.profile AND (k.status = 'frozen' OR k.lease_until > clock_timestamp() OR k.attempts >= 5))
     ORDER BY d.closed_at, d.location_id, d.month, p.profile
     LIMIT 20
  LOOP
    INSERT INTO bm.month_copies AS k (tenant_id, location_id, month, version, reopening_id, profile, areas, show_pay_rates, closed_at, lease_token, lease_until)
    VALUES (r.tenant_id, r.location_id, r.month, r.version, r.reopening_id, r.profile, r.areas, r.show_pay_rates, r.closed_at,
            token, clock_timestamp() + interval '10 minutes')
    ON CONFLICT (tenant_id, location_id, month, version, profile) DO UPDATE
       SET lease_token = EXCLUDED.lease_token, lease_until = EXCLUDED.lease_until, attempts = k.attempts + 1
     WHERE k.status = 'building' AND k.lease_until <= clock_timestamp() AND k.attempts < 5
    RETURNING k.id INTO claimed;
    IF claimed IS NOT NULL THEN
      RETURN jsonb_build_object('id', claimed, 'token', token, 'location_id', r.location_id, 'month', r.month,
        'through', (r.month + interval '1 month - 1 day')::date, 'version', r.version, 'areas', to_jsonb(r.areas));
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
ALTER FUNCTION bm.month_copy_claim() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_claim() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copy_claim() TO bm_worker;

-- Keeps the numbers the worker read. If the month was reopened since the copy was claimed, the copy is dropped
-- (the next close makes the right version).
CREATE FUNCTION bm.month_copy_save(requested_id uuid, requested_token uuid, requested_files jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE k bm.month_copies; now_reopened integer; open_now boolean; gaps jsonb;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO k FROM bm.month_copies c WHERE c.id = requested_id AND c.status = 'building' AND c.lease_token = requested_token FOR UPDATE;
  IF NOT FOUND OR k.lease_until <= clock_timestamp() THEN RETURN jsonb_build_object('status', 'lost'); END IF;
  IF jsonb_typeof(requested_files) <> 'object' OR NOT requested_files ? 'summary' THEN RAISE EXCEPTION 'copy needs the summary' USING ERRCODE = 'BM422'; END IF;
  SELECT count(*), bool_or(x.closed_at IS NULL AND statement_timestamp() < x.ends_at) INTO now_reopened, open_now
    FROM bm.month_reopenings x WHERE x.tenant_id = k.tenant_id AND x.location_id = k.location_id AND x.month = k.month;
  IF now_reopened + 1 <> k.version OR COALESCE(open_now, false) THEN
    DELETE FROM bm.month_copies c WHERE c.tenant_id = k.tenant_id AND c.id = k.id;
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  gaps := bm.month_copy_missing(k.tenant_id, k.location_id, k.month);
  UPDATE bm.month_copies c SET status = 'frozen', files = requested_files,
         sha256 = encode(sha256(convert_to(requested_files::text, 'UTF8')), 'hex'),
         frozen_at = clock_timestamp(), provisional = gaps <> '{}'::jsonb, missing = gaps, lease_token = NULL, lease_until = NULL
   WHERE c.tenant_id = k.tenant_id AND c.id = k.id;
  RETURN jsonb_build_object('status', 'saved', 'version', k.version, 'provisional', gaps <> '{}'::jsonb);
END $$;
ALTER FUNCTION bm.month_copy_save(uuid, uuid, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_save(uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copy_save(uuid, uuid, jsonb) TO bm_worker;

-- The accountant reads accept a copy being built in place of an accountant sign-in: only from the worker role, only
-- with the copy's lease token set in the same transaction, and only with that copy's areas and its one station.
CREATE OR REPLACE FUNCTION bm.acct_ctx(session_id uuid, area text)
RETURNS TABLE(tenant_id uuid, access_id uuid, areas text[], show_pay_rates boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT s.tenant_id, s.access_id, s.areas, s.show_pay_rates INTO c FROM bm.accountant_session(session_id) s;
  IF NOT FOUND THEN
    SELECT k.tenant_id, k.id AS access_id, k.areas, k.show_pay_rates INTO c FROM bm.month_copies k
     WHERE k.id = session_id AND k.status = 'building' AND k.lease_until > clock_timestamp()
       AND current_setting('role', true) = 'bm_worker' AND pg_has_role(session_user, 'bm_worker', 'MEMBER')
       AND NOT pg_has_role(session_user, 'bm_app', 'MEMBER')
       AND k.lease_token::text = current_setting('bm.month_copy_token', true);
  END IF;
  IF NOT FOUND OR (area IS NOT NULL AND NOT area = ANY(c.areas)) THEN
    RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.access_id, c.areas, c.show_pay_rates;
END $$;
ALTER FUNCTION bm.acct_ctx(uuid, text) OWNER TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.accountant_locations(t uuid, access uuid)
RETURNS TABLE(location_id uuid, location_name text, legal_entity_id uuid, legal_entity_name text, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT l.id, l.name, e.id, e.name, l.timezone
    FROM bm.locations l JOIN bm.legal_entities e ON e.tenant_id = l.tenant_id AND e.id = l.legal_entity_id
   WHERE l.tenant_id = t AND (EXISTS (
     SELECT 1 FROM bm.accountant_scope s WHERE s.tenant_id = t AND s.access_id = access
        AND (s.location_id = l.id OR s.legal_entity_id = l.legal_entity_id))
     OR EXISTS (SELECT 1 FROM bm.month_copies k WHERE k.tenant_id = t AND k.id = access AND k.location_id = l.id AND k.status = 'building'))
   ORDER BY e.name, l.name, l.id
$$;
ALTER FUNCTION bm.accountant_locations(uuid, uuid) OWNER TO bm_bootstrap_owner;

GRANT EXECUTE ON FUNCTION bm.accountant_summary(uuid, text, date, date), bm.accountant_sales(uuid, text, date, date),
  bm.accountant_fuel(uuid, text, date, date), bm.accountant_payouts(uuid, text, date, date), bm.accountant_pay(uuid, text, date, date),
  bm.accountant_cash(uuid, text, date, date), bm.accountant_lottery(uuid, text, date, date) TO bm_worker;

-- Whose copy a sign-in may read: the owner reads the full view; an accountant reads the copy of their own view, for a
-- station they can see.
CREATE FUNCTION bm.month_copy_viewer(requested_session_id uuid, loc uuid)
RETURNS TABLE(tenant_id uuid, profile text, accountant boolean, access_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; a record;
BEGIN
  SELECT * INTO o FROM bm.month_owner_context(requested_session_id, false);
  IF FOUND THEN
    RETURN QUERY SELECT o.tenant_id, bm.month_copy_key(ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'], true), false, NULL::uuid;
    RETURN;
  END IF;
  SELECT * INTO a FROM bm.accountant_session(requested_session_id);
  IF FOUND AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.access_id) x WHERE x.location_id = loc) THEN
    RETURN QUERY SELECT a.tenant_id, bm.month_copy_key(a.areas, a.show_pay_rates), true, a.access_id;
    RETURN;
  END IF;
  RAISE EXCEPTION 'month copies are unavailable' USING ERRCODE = 'BM403';
END $$;
ALTER FUNCTION bm.month_copy_viewer(uuid, uuid) OWNER TO bm_queue_executor;

-- The versions kept for a station's month, for the caller's view (without the numbers).
CREATE FUNCTION bm.month_copies_list(requested_session_id uuid, requested_location_id uuid, requested_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v record; m date := date_trunc('month', requested_month)::date;
BEGIN
  SELECT * INTO v FROM bm.month_copy_viewer(requested_session_id, requested_location_id);
  RETURN jsonb_build_object('items', COALESCE((SELECT jsonb_agg(jsonb_build_object('version', k.version, 'closed_at', k.closed_at,
      'frozen_at', k.frozen_at, 'provisional', k.provisional, 'missing', k.missing, 'sha256', k.sha256) ORDER BY k.version)
    FROM bm.month_copies k WHERE k.tenant_id = v.tenant_id AND k.location_id = requested_location_id AND k.month = m
      AND k.profile = v.profile AND k.status = 'frozen'), '[]'::jsonb));
END $$;
ALTER FUNCTION bm.month_copies_list(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copies_list(uuid, uuid, date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copies_list(uuid, uuid, date) TO bm_app;

-- One kept version with its numbers. "intact" re-checks the stored SHA-256.
CREATE FUNCTION bm.month_copy_read(requested_session_id uuid, requested_location_id uuid, requested_month date, requested_version integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v record; k bm.month_copies; m date := date_trunc('month', requested_month)::date;
BEGIN
  SELECT * INTO v FROM bm.month_copy_viewer(requested_session_id, requested_location_id);
  SELECT * INTO k FROM bm.month_copies c WHERE c.tenant_id = v.tenant_id AND c.location_id = requested_location_id AND c.month = m
     AND c.version = requested_version AND c.profile = v.profile AND c.status = 'frozen';
  IF NOT FOUND THEN RAISE EXCEPTION 'no copy of that version' USING ERRCODE = 'BM404'; END IF;
  RETURN jsonb_build_object('version', k.version, 'month', k.month, 'closed_at', k.closed_at, 'frozen_at', k.frozen_at,
    'provisional', k.provisional, 'missing', k.missing, 'sha256', k.sha256, 'areas', to_jsonb(k.areas), 'accountant', v.accountant,
    'intact', encode(sha256(convert_to(k.files::text, 'UTF8')), 'hex') = k.sha256,
    'location', (SELECT jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone) FROM bm.locations l WHERE l.tenant_id = k.tenant_id AND l.id = k.location_id),
    'files', k.files);
END $$;
ALTER FUNCTION bm.month_copy_read(uuid, uuid, date, integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_copy_read(uuid, uuid, date, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.month_copy_read(uuid, uuid, date, integer) TO bm_app;

-- Whether the month's latest kept copy (owner view) was provisional; NULL when none is kept yet.
CREATE FUNCTION bm.month_copy_provisional(t uuid, loc uuid, m date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT k.provisional FROM bm.month_copies k
   WHERE k.tenant_id = t AND k.location_id = loc AND k.month = m AND k.status = 'frozen'
     AND k.profile = bm.month_copy_key(ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'], true)
   ORDER BY k.version DESC LIMIT 1
$$;
ALTER FUNCTION bm.month_copy_provisional(uuid, uuid, date) OWNER TO bm_queue_executor;

-- Months page: each cell says whether its kept copy is provisional; each version says whether a copy was kept.
DO $patch$
DECLARE body text; spec text[]; fn text;
  specs text[] := ARRAY[
    ['bm.months_overview(uuid)',
     '''changes_after_close'', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.month = m.month)',
     '''provisional'', bm.month_copy_provisional(c.tenant_id, l.id, m.month), ''changes_after_close'', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.month = m.month)'],
    ['bm.month_changes_read(uuid,uuid,date)',
     '''reason'', NULL, ''opened_by'', NULL, ''open'', false, ''changes'', 0))',
     '''reason'', NULL, ''opened_by'', NULL, ''open'', false, ''changes'', 0, ''copy'', bm.month_copy_brief(c.tenant_id, requested_location_id, m, 1)))'],
    ['bm.month_changes_read(uuid,uuid,date)',
     '''changes'', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = r.tenant_id AND x.reopening_id = r.id)) ORDER BY r.version)',
     '''changes'', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = r.tenant_id AND x.reopening_id = r.id), ''copy'', bm.month_copy_brief(c.tenant_id, requested_location_id, m, r.version::integer)) ORDER BY r.version)']];
BEGIN
  CREATE FUNCTION bm.month_copy_brief(t uuid, loc uuid, m date, v integer) RETURNS jsonb
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $f$
    SELECT jsonb_build_object('frozen_at', k.frozen_at, 'provisional', k.provisional, 'missing', k.missing) FROM bm.month_copies k
     WHERE k.tenant_id = t AND k.location_id = loc AND k.month = m AND k.version = v AND k.status = 'frozen'
       AND k.profile = bm.month_copy_key(ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt'], true)
  $f$;
  ALTER FUNCTION bm.month_copy_brief(uuid, uuid, date, integer) OWNER TO bm_queue_executor;
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    fn := spec[1];
    body := pg_get_functiondef(fn::regprocedure);
    IF (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition: %', fn, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', fn);
  END LOOP;
END $patch$;

-- Helpers are called only from the functions above (all owned by bm_queue_executor); nobody else may call them.
REVOKE ALL ON FUNCTION bm.month_copies_frozen(), bm.month_copy_key(text[], boolean), bm.month_copy_profiles(uuid, uuid),
  bm.month_copy_missing(uuid, uuid, date), bm.month_copy_viewer(uuid, uuid), bm.month_copy_provisional(uuid, uuid, date),
  bm.month_copy_brief(uuid, uuid, date, integer) FROM PUBLIC;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor, bm_bootstrap_owner;
