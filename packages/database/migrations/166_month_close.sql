-- Closing months (owner, 19 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md).
--
--   * A month closes by itself 36 hours after its last business day ends, in the station's time zone (with its
--     business-day cutoff). October 2026 at a midnight-cutoff station closes 2 November 2026 at 12:00 PM. The
--     employees' 36-hour correction window for the last day ends at the same moment.
--   * Nothing is stored for the close: it is calculated, so nothing has to run on time.
--   * After close nobody can add, change or cancel anything dated in that month at that station. The only way to fix
--     it is to reopen it: the primary owner, with a reason and a fresh passkey sign-in, per station and month,
--     optionally letting managers fix too. Employees stay locked out. It closes again when the owner presses Close
--     or by itself 24 hours after reopening.
--   * One lock point: a trigger on every dated business table (payouts and safe drops, cash movements, EBT, fuel,
--     lottery, POS reports, PNC receipts, hours). Each change made while reopened is logged with before/after, who
--     and why, and the station's accountants get an in-app notice and an email (constant text, no figures).
--   * Closing starts with a month per business (bm.month_close_settings). Existing businesses start with November
--     2026 (first close 2 December 2026, 12:00 PM). A business without a setting is not closed until the owner starts it.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor, bm_bootstrap_owner;

CREATE TABLE bm.month_close_settings (
  tenant_id uuid PRIMARY KEY REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  starts_with date NOT NULL CHECK (starts_with = date_trunc('month', starts_with)::date),
  started_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  started_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE bm.month_reopenings (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 500 AND reason !~ '[[:cntrl:]]'),
  managers_may_fix boolean NOT NULL DEFAULT false,
  opened_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  opened_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  ends_at timestamptz NOT NULL,
  closed_at timestamptz,
  closed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at = opened_at + interval '24 hours'),
  CHECK (closed_at IS NULL OR closed_at >= opened_at)
);
CREATE INDEX month_reopenings_lookup ON bm.month_reopenings (tenant_id, location_id, month, opened_at DESC);

CREATE TABLE bm.closed_month_changes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  month date NOT NULL,
  business_date date NOT NULL,
  reopening_id uuid,
  area text NOT NULL CHECK (area IN ('sales','fuel','payouts','pay','cash','lottery_ebt')),
  record_type text NOT NULL,
  record_id uuid,
  operation text NOT NULL CHECK (operation IN ('INSERT','UPDATE','DELETE')),
  actor_id uuid,
  before jsonb,
  after jsonb,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, reopening_id) REFERENCES bm.month_reopenings(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX closed_month_changes_month ON bm.closed_month_changes (tenant_id, location_id, month, changed_at DESC);

-- One email per accountant per reopening (constant text; the details are behind sign-in).
CREATE TABLE bm.accountant_mail_queue (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  access_id uuid NOT NULL,
  reopening_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  attempts integer NOT NULL DEFAULT 0,
  lease_token uuid,
  lease_until timestamptz,
  settled_at timestamptz,
  outcome text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, access_id, reopening_id),
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, reopening_id) REFERENCES bm.month_reopenings(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX accountant_mail_queue_due ON bm.accountant_mail_queue (available_at) WHERE settled_at IS NULL;

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['month_close_settings', 'month_reopenings', 'closed_month_changes', 'accountant_mail_queue'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
  -- Accountant functions (owned by bm_bootstrap_owner) read the change log for the accountant's home page.
  CREATE POLICY accountant_reader ON bm.closed_month_changes FOR SELECT TO bm_bootstrap_owner USING (true);
  CREATE POLICY accountant_reader ON bm.month_reopenings FOR SELECT TO bm_bootstrap_owner USING (true);
  GRANT SELECT ON bm.closed_month_changes, bm.month_reopenings TO bm_bootstrap_owner;
END $tables$;

-- Existing businesses start closing with November 2026 (run as the executor, which can see every business's stations).
CREATE FUNCTION bm.month_close_backfill_166() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO bm.month_close_settings (tenant_id, starts_with) SELECT DISTINCT l.tenant_id, DATE '2026-11-01' FROM bm.locations l
  ON CONFLICT (tenant_id) DO NOTHING
$$;
ALTER FUNCTION bm.month_close_backfill_166() OWNER TO bm_queue_executor;
SELECT bm.month_close_backfill_166();
DROP FUNCTION bm.month_close_backfill_166();

-- When a station's month closes: the moment its last business day ends, plus 36 hours.
CREATE FUNCTION bm.month_closes_at(t uuid, loc uuid, requested_month date) RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  -- 36 hours on the station's clock (a daylight-saving change in between does not move it): October closes 2 November at noon.
  SELECT bm.operations_resolve_local(x.local::date, x.local::time, l.timezone)
    FROM bm.locations l,
         LATERAL (SELECT (date_trunc('month', requested_month) + interval '1 month')::timestamp + l.business_day_cutoff + interval '36 hours' AS local) x
   WHERE l.tenant_id = t AND l.id = loc
$$;

-- Whether a station's month is closed right now (false before the business's closing start).
CREATE FUNCTION bm.month_is_closed(t uuid, loc uuid, requested_month date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT date_trunc('month', requested_month)::date >= s.starts_with FROM bm.month_close_settings s WHERE s.tenant_id = t), false)
     AND statement_timestamp() >= bm.month_closes_at(t, loc, requested_month)
$$;

-- The reopening that is open now for a station's month, if any.
CREATE FUNCTION bm.month_open_reopening(t uuid, loc uuid, requested_month date) RETURNS bm.month_reopenings
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT r.* FROM bm.month_reopenings r
   WHERE r.tenant_id = t AND r.location_id = loc AND r.month = date_trunc('month', requested_month)::date
     AND r.closed_at IS NULL AND statement_timestamp() < r.ends_at
   ORDER BY r.opened_at DESC LIMIT 1
$$;

-- The lock. TG_ARGV: [0] date source ('col:<column>' or 'day:<business_day_id column>'), [1] location column(s)
-- (comma separated), [2] actor columns in priority order (comma separated), [3] area.
CREATE FUNCTION bm.month_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  rows_ jsonb[]; r jsonb; old_row jsonb; new_row jsonb; d date; loc_text text; loc uuid; actor uuid; c text;
  reopening bm.month_reopenings; actor_role text; area text := TG_ARGV[3]; acct record; checked text[] := '{}'; key text;
BEGIN
  old_row := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD) END;
  new_row := CASE WHEN TG_OP IN ('INSERT', 'UPDATE') THEN to_jsonb(NEW) END;
  rows_ := array_remove(ARRAY[new_row, old_row], NULL);
  FOREACH r IN ARRAY rows_ LOOP
    IF split_part(TG_ARGV[0], ':', 1) = 'day' THEN
      SELECT b.business_date INTO d FROM bm.business_days b
       WHERE b.tenant_id = (r->>'tenant_id')::uuid AND b.id = (r->>split_part(TG_ARGV[0], ':', 2))::uuid;
    ELSE
      d := (r->>split_part(TG_ARGV[0], ':', 2))::date;
    END IF;
    CONTINUE WHEN d IS NULL;
    FOREACH loc_text IN ARRAY string_to_array(TG_ARGV[1], ',') LOOP
      loc := (r->>loc_text)::uuid;
      CONTINUE WHEN loc IS NULL;
      key := loc::text || '/' || date_trunc('month', d)::date::text;
      CONTINUE WHEN key = ANY(checked);
      checked := checked || key;
      CONTINUE WHEN NOT bm.month_is_closed((r->>'tenant_id')::uuid, loc, d);
      -- The worker finishing a job it started (reading a photo, for example) is not a person's change.
      IF current_setting('role', true) = 'bm_worker' THEN CONTINUE; END IF;
      reopening := bm.month_open_reopening((r->>'tenant_id')::uuid, loc, d);
      -- Who is making the change: the first listed actor column that this change sets, else the first one filled.
      actor := NULL;
      FOREACH c IN ARRAY string_to_array(TG_ARGV[2], ',') LOOP
        IF new_row IS NOT NULL AND new_row->>c IS NOT NULL AND (old_row IS NULL OR old_row->>c IS DISTINCT FROM new_row->>c) THEN
          actor := (new_row->>c)::uuid; EXIT;
        END IF;
      END LOOP;
      IF actor IS NULL THEN
        FOREACH c IN ARRAY string_to_array(TG_ARGV[2], ',') LOOP
          IF COALESCE(new_row, old_row)->>c IS NOT NULL THEN actor := (COALESCE(new_row, old_row)->>c)::uuid; EXIT; END IF;
        END LOOP;
      END IF;
      SELECT m.role INTO actor_role FROM bm.tenant_memberships m
       WHERE m.tenant_id = (r->>'tenant_id')::uuid AND m.user_id = actor AND m.status = 'active';
      IF reopening.id IS NULL OR NOT (actor_role IN ('primary_owner', 'partner')
         OR (reopening.managers_may_fix AND actor_role = 'manager')) THEN
        RAISE EXCEPTION 'This month is closed.' USING ERRCODE = 'BM423', CONSTRAINT = 'month_closed',
          DETAIL = 'Only the owner can reopen it (Reports, Months).';
      END IF;
      IF area IS NULL OR area = 'operations' THEN
        area := CASE WHEN (SELECT o.kind FROM bm.operation_records o WHERE o.tenant_id = (r->>'tenant_id')::uuid
                            AND o.id = (r->>'operation_record_id')::uuid) = 'safe_drop' THEN 'cash' ELSE 'payouts' END;
      END IF;
      INSERT INTO bm.closed_month_changes (tenant_id, location_id, month, business_date, reopening_id, area, record_type, record_id,
                                           operation, actor_id, before, after)
      VALUES ((r->>'tenant_id')::uuid, loc, date_trunc('month', d)::date, d, reopening.id, area, TG_TABLE_NAME,
              COALESCE((r->>'operation_record_id')::uuid, (r->>'time_log_id')::uuid, (r->>'unscheduled_work_id')::uuid, (r->>'id')::uuid),
              TG_OP, actor, old_row, new_row);
      -- Tell the station's accountants: one email per reopening, the in-app list shows each change.
      FOR acct IN SELECT a.id, a.tenant_id FROM bm.accountant_access a
                   WHERE a.tenant_id = (r->>'tenant_id')::uuid AND a.status = 'active'
                     AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
                     AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.id) x WHERE x.location_id = loc) LOOP
        INSERT INTO bm.accountant_mail_queue (tenant_id, access_id, reopening_id) VALUES (acct.tenant_id, acct.id, reopening.id)
        ON CONFLICT (tenant_id, access_id, reopening_id) DO NOTHING;
      END LOOP;
    END LOOP;
  END LOOP;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END $$;

DO $triggers$
DECLARE spec text[];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ARRAY['operation_record_revisions', 'day:business_day_id', 'location_id', 'actor_user_id', 'operations'],
    ARRAY['cash_movements', 'col:occurred_on', 'from_location,to_location', 'undone_by,created_by', 'cash'],
    ARRAY['ebt_entries', 'col:business_date', 'location_id', 'updated_by,created_by', 'lottery_ebt'],
    ARRAY['fuel_ledger_days', 'col:business_date', 'location_id', 'updated_by', 'fuel'],
    ARRAY['fuel_ledger_deliveries', 'col:business_date', 'location_id', 'updated_by,created_by', 'fuel'],
    ARRAY['fuel_ledger_edits', 'col:business_date', 'location_id', 'edited_by', 'fuel'],
    ARRAY['lottery_closings', 'col:business_date', 'location_id', 'updated_by,entered_by', 'lottery_ebt'],
    ARRAY['lottery_days', 'col:business_date', 'location_id', 'updated_by,created_by', 'lottery_ebt'],
    ARRAY['pos_docs', 'col:business_date', 'location_id', 'fixed_by,reviewed_by,submitted_by', 'sales'],
    ARRAY['pnc_receipts', 'col:receipt_date', 'location_id', 'submitted_by', 'sales'],
    ARRAY['time_log_revisions', 'day:business_day_id', 'location_id', 'actor_user_id', 'pay'],
    ARRAY['unscheduled_work_revisions', 'day:business_day_id', 'location_id', 'reviewed_by,actor_user_id', 'pay']
  ] LOOP
    EXECUTE format('CREATE TRIGGER month_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.%I FOR EACH ROW EXECUTE FUNCTION bm.month_guard(%L, %L, %L, %L)',
                   spec[1], spec[2], spec[3], spec[4], spec[5]);
  END LOOP;
END $triggers$;

-- A session of the business's primary owner that signed in with a passkey in the last 10 minutes.
CREATE FUNCTION bm.month_owner_context(requested_session_id uuid, need_passkey boolean)
RETURNS TABLE(actor_id uuid, tenant_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT c.actor_id, c.tenant_id FROM bm.accountant_owner_context(requested_session_id) c
   WHERE NOT need_passkey OR EXISTS (SELECT 1 FROM bm_auth.sessions s WHERE s.id = requested_session_id AND s.auth_method = 'passkey'
                                       AND s.authenticated_at > statement_timestamp() - interval '10 minutes')
$$;

-- Reports → Months: every station's months from the closing start (or the last 6) up to this month.
CREATE FUNCTION bm.months_overview(requested_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; starts date; first_month date; this_month date; result jsonb;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT s.starts_with INTO starts FROM bm.month_close_settings s WHERE s.tenant_id = c.tenant_id;
  this_month := date_trunc('month', statement_timestamp() AT TIME ZONE 'America/New_York')::date;
  first_month := GREATEST(COALESCE(starts, this_month), (this_month - interval '11 months')::date);
  SELECT jsonb_build_object(
    'starts_with', starts,
    'locations', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone) ORDER BY l.name, l.id), '[]')
                    FROM bm.locations l WHERE l.tenant_id = c.tenant_id),
    'months', (SELECT COALESCE(jsonb_agg(jsonb_build_object('month', m.month, 'cells', (
        SELECT jsonb_agg(jsonb_build_object(
          'location_id', l.id,
          'closes_at', bm.month_closes_at(c.tenant_id, l.id, m.month),
          'closed', bm.month_is_closed(c.tenant_id, l.id, m.month),
          'reopening', (SELECT jsonb_build_object('id', r.id, 'ends_at', r.ends_at, 'reason', r.reason, 'managers_may_fix', r.managers_may_fix,
                                                  'changes', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = r.tenant_id AND x.reopening_id = r.id))
                          FROM bm.month_open_reopening(c.tenant_id, l.id, m.month) r WHERE r.id IS NOT NULL),
          'changes_after_close', (SELECT count(*) FROM bm.closed_month_changes x WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.month = m.month)
        ) ORDER BY l.name, l.id) FROM bm.locations l WHERE l.tenant_id = c.tenant_id)) ORDER BY m.month DESC), '[]')
      FROM (SELECT g::date AS month FROM generate_series(first_month, this_month, interval '1 month') g) m)
  ) INTO result;
  RETURN result;
END $$;

-- The owner starts closing months for a business that has no closing start yet (from this month on).
CREATE FUNCTION bm.month_close_start(requested_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; starts date := date_trunc('month', statement_timestamp() AT TIME ZONE 'America/New_York')::date;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  INSERT INTO bm.month_close_settings (tenant_id, starts_with, started_by) VALUES (c.tenant_id, starts, c.actor_id)
  ON CONFLICT (tenant_id) DO NOTHING;
  RETURN jsonb_build_object('starts_with', (SELECT s.starts_with FROM bm.month_close_settings s WHERE s.tenant_id = c.tenant_id));
END $$;

-- The owner reopens a closed month at one station (or every station where it is closed).
CREATE FUNCTION bm.month_reopen(requested_session_id uuid, requested_location_id uuid, requested_month date, requested_reason text,
  requested_managers_may_fix boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; l record; opened jsonb := '[]'; m date := date_trunc('month', requested_month)::date; new_id uuid;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.month_owner_context(requested_session_id, true)) THEN
    RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'month_reopen_passkey';
  END IF;
  IF requested_reason IS NULL OR char_length(btrim(requested_reason)) NOT BETWEEN 3 AND 500 OR requested_reason ~ '[[:cntrl:]]'
     OR requested_managers_may_fix IS NULL OR requested_month IS NULL
     OR (requested_location_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bm.locations x WHERE x.tenant_id = c.tenant_id AND x.id = requested_location_id)) THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  FOR l IN SELECT x.id FROM bm.locations x WHERE x.tenant_id = c.tenant_id AND (requested_location_id IS NULL OR x.id = requested_location_id)
           ORDER BY x.name, x.id LOOP
    CONTINUE WHEN NOT bm.month_is_closed(c.tenant_id, l.id, m) OR (bm.month_open_reopening(c.tenant_id, l.id, m)).id IS NOT NULL;
    INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, managers_may_fix, opened_by, ends_at)
    VALUES (c.tenant_id, l.id, m, btrim(requested_reason), requested_managers_may_fix, c.actor_id, transaction_timestamp() + interval '24 hours')
    RETURNING id INTO new_id;
    INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'month.reopened', 'month_reopening', new_id, 1,
            jsonb_build_object('location_id', l.id, 'month', m, 'reason', btrim(requested_reason), 'managers_may_fix', requested_managers_may_fix));
    opened := opened || jsonb_build_object('id', new_id, 'location_id', l.id);
  END LOOP;
  IF jsonb_array_length(opened) = 0 THEN
    RAISE EXCEPTION 'nothing to reopen' USING ERRCODE = 'BM409', CONSTRAINT = 'month_not_closed';
  END IF;
  RETURN jsonb_build_object('reopened', opened);
END $$;

-- The owner closes a reopened month again.
CREATE FUNCTION bm.month_close_again(requested_session_id uuid, requested_reopening_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; r bm.month_reopenings;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  UPDATE bm.month_reopenings x SET closed_at = transaction_timestamp(), closed_by = c.actor_id
   WHERE x.tenant_id = c.tenant_id AND x.id = requested_reopening_id AND x.closed_at IS NULL AND statement_timestamp() < x.ends_at
  RETURNING * INTO r;
  IF r.id IS NULL THEN RETURN jsonb_build_object('state', 'already_closed'); END IF;
  INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'month.closed_again', 'month_reopening', r.id, 2,
          jsonb_build_object('location_id', r.location_id, 'month', r.month));
  RETURN jsonb_build_object('state', 'closed');
END $$;

-- Changes made after closing, newest first (owner: one station's month; accountant home: his locations).
CREATE FUNCTION bm.month_changes_read(requested_session_id uuid, requested_location_id uuid, requested_month date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  RETURN jsonb_build_object('items', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', x.id, 'record_type', x.record_type, 'operation', x.operation, 'business_date', x.business_date, 'changed_at', x.changed_at,
      'who', (SELECT u.name FROM bm_auth.users u WHERE u.id = x.actor_id), 'why', r.reason) ORDER BY x.changed_at DESC), '[]')
    FROM bm.closed_month_changes x LEFT JOIN bm.month_reopenings r ON r.tenant_id = x.tenant_id AND r.id = x.reopening_id
   WHERE x.tenant_id = c.tenant_id AND x.location_id = requested_location_id AND x.month = date_trunc('month', requested_month)::date));
END $$;

-- The worker claims and settles accountant emails.
CREATE FUNCTION bm.accountant_mail_claim() RETURNS TABLE(id uuid, tenant_id uuid, email text, token uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q record; t uuid := gen_random_uuid();
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT m.* INTO q FROM bm.accountant_mail_queue m
   WHERE m.settled_at IS NULL AND m.available_at <= clock_timestamp() AND (m.lease_until IS NULL OR m.lease_until < clock_timestamp())
   ORDER BY m.available_at FOR UPDATE SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE bm.accountant_mail_queue m SET lease_token = t, lease_until = clock_timestamp() + interval '2 minutes', attempts = m.attempts + 1
   WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
  RETURN QUERY SELECT q.id, q.tenant_id, u.email, t FROM bm.accountant_access a JOIN bm_auth.users u ON u.id = a.user_id
    WHERE a.tenant_id = q.tenant_id AND a.id = q.access_id;
END $$;

CREATE FUNCTION bm.accountant_mail_settle(requested_id uuid, requested_token uuid, requested_outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  UPDATE bm.accountant_mail_queue m SET
    settled_at = CASE WHEN requested_outcome = 'retryable' AND m.attempts < 5 THEN NULL ELSE clock_timestamp() END,
    available_at = clock_timestamp() + make_interval(mins => 5 * m.attempts),
    outcome = requested_outcome, lease_token = NULL, lease_until = NULL
   WHERE m.id = requested_id AND m.lease_token = requested_token AND m.settled_at IS NULL;
  RETURN FOUND;
END $$;

-- The accountant's home page: recent changes to closed months at his locations.
CREATE FUNCTION bm.accountant_changes(requested_session_id uuid, requested_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.accountant_session(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  RETURN jsonb_build_object('items', (SELECT COALESCE(jsonb_agg(item ORDER BY at DESC), '[]') FROM (
    SELECT x.changed_at at, jsonb_build_object('id', x.id, 'location', l.location_name, 'month', x.month, 'business_date', x.business_date,
             'record_type', x.record_type, 'operation', x.operation, 'changed_at', x.changed_at,
             'who', (SELECT u.name FROM bm_auth.users u WHERE u.id = x.actor_id), 'why', r.reason) item
      FROM bm.closed_month_changes x
      JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = x.location_id
      LEFT JOIN bm.month_reopenings r ON r.tenant_id = x.tenant_id AND r.id = x.reopening_id
     WHERE x.tenant_id = c.tenant_id AND x.area = ANY(c.areas)
     ORDER BY x.changed_at DESC LIMIT LEAST(GREATEST(COALESCE(requested_limit, 20), 1), 100)) z));
END $$;

DO $own$
DECLARE f text;
BEGIN
  GRANT EXECUTE ON FUNCTION bm.accountant_owner_context(uuid) TO bm_queue_executor;
  FOREACH f IN ARRAY ARRAY['bm.month_closes_at(uuid,uuid,date)', 'bm.month_is_closed(uuid,uuid,date)', 'bm.month_open_reopening(uuid,uuid,date)',
                           'bm.month_guard()', 'bm.month_owner_context(uuid,boolean)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.months_overview(uuid)', 'bm.month_close_start(uuid)', 'bm.month_reopen(uuid,uuid,date,text,boolean)',
                           'bm.month_close_again(uuid,uuid)', 'bm.month_changes_read(uuid,uuid,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.accountant_mail_claim()', 'bm.accountant_mail_settle(uuid,uuid,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
  ALTER FUNCTION bm.accountant_changes(uuid,integer) OWNER TO bm_bootstrap_owner;
  REVOKE ALL ON FUNCTION bm.accountant_changes(uuid,integer) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.accountant_changes(uuid,integer) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor, bm_bootstrap_owner;
