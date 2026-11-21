-- QuickBooks Online (owner, 21 Nov 2026; claude/ACCOUNTANT-PACKAGE-QUICKBOOKS-DECISIONS-2026-11-21.md; canvas boards
-- "Owner · Settings → QuickBooks", "Accountant · QuickBooks · connected (option A)", "… files (option B)").
--
--   * Each location is its own QuickBooks company. The owner saves the business's Intuit app keys once
--     (bm.qb_apps; the secret arrives encrypted by the app and is never returned in clear).
--   * The accountant connects each location he may see to its QuickBooks company (OAuth; tokens arrive encrypted),
--     matches our lines to his accounts once per location (bm.qb_locations.accounts), and picks one sales entry
--     per day or one per month. These are his own QuickBooks settings: he still never changes a business record.
--   * A month is sent as journal entries once it is over (its last day + 36 hours). A closed month goes by itself
--     (the worker) when "Send automatically" is on. After a reopen, "Send the change" updates, adds or deletes
--     only the entries that changed (bm.qb_entries keeps each entry's QuickBooks id and a hash of what was sent).
--   * A location that is not connected gets a journal-entry .csv to import (bm.qb_exports keeps what each file held,
--     so "The change only" can reverse old entries and add the new ones).
--   * What goes in follows his switches: sales (POS day reports), fuel (commission, delivery invoices), payouts,
--     lottery (lottery_ebt) and till over/short (cash). Commission stations never show gas sales $ (decision 19 Nov).
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;

CREATE TABLE bm.qb_apps (
  tenant_id uuid PRIMARY KEY REFERENCES bm.tenants(id) ON DELETE CASCADE,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  client_id text NOT NULL CHECK (char_length(client_id) BETWEEN 8 AND 200 AND client_id ~ '^[A-Za-z0-9._-]+$'),
  client_secret_enc text NOT NULL CHECK (char_length(client_secret_enc) BETWEEN 20 AND 2000),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE bm.qb_locations (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  entry_per text NOT NULL DEFAULT 'day' CHECK (entry_per IN ('day', 'month')),
  auto_send boolean NOT NULL DEFAULT true,
  send_from date CHECK (send_from = date_trunc('month', send_from)::date),
  accounts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(accounts) = 'object'),
  updated_by uuid REFERENCES bm_auth.users(id),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE bm.qb_connections (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  access_id uuid NOT NULL,
  environment text NOT NULL CHECK (environment IN ('sandbox', 'production')),
  realm_id text NOT NULL CHECK (realm_id ~ '^[0-9]{1,30}$'),
  company_name text CHECK (char_length(company_name) <= 300),
  access_enc text,
  refresh_enc text,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reconnect', 'disconnected')),
  connected_by uuid NOT NULL REFERENCES bm_auth.users(id),
  connected_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ended_at timestamptz,
  ended_by uuid REFERENCES bm_auth.users(id),
  ended_reason text CHECK (char_length(ended_reason) <= 300),
  last_error text CHECK (char_length(last_error) <= 500),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  CHECK (status = 'disconnected' OR (access_enc IS NOT NULL AND refresh_enc IS NOT NULL))
);
CREATE UNIQUE INDEX qb_connections_one_per_location ON bm.qb_connections (tenant_id, location_id) WHERE status <> 'disconnected';

CREATE TABLE bm.qb_oauth_states (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  tenant_id uuid NOT NULL,
  access_id uuid NOT NULL,
  location_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES bm_auth.users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  used_at timestamptz,
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE bm.qb_sends (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  location_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  kind text NOT NULL CHECK (kind IN ('month', 'change')),
  status text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed')),
  by_user uuid REFERENCES bm_auth.users(id),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  error text CHECK (char_length(error) <= 500),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.qb_connections(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_sends_recent ON bm.qb_sends (tenant_id, location_id, month, started_at DESC);

CREATE TABLE bm.qb_entries (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  doc_key text NOT NULL CHECK (doc_key ~ '^[a-z]+:[A-Za-z0-9:-]{1,80}$'),
  month date NOT NULL,
  qb_id text NOT NULL CHECK (qb_id ~ '^[0-9]{1,30}$'),
  sync_token text NOT NULL CHECK (sync_token ~ '^[0-9]{1,10}$'),
  hash text NOT NULL CHECK (hash ~ '^[0-9a-f]{64}$'),
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, connection_id, doc_key),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.qb_connections(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_entries_month ON bm.qb_entries (tenant_id, connection_id, month);

CREATE TABLE bm.qb_exports (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  access_id uuid NOT NULL,
  location_id uuid NOT NULL,
  month date NOT NULL CHECK (month = date_trunc('month', month)::date),
  kind text NOT NULL CHECK (kind IN ('month', 'change')),
  entries jsonb NOT NULL CHECK (jsonb_typeof(entries) = 'object'),
  downloaded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX qb_exports_latest ON bm.qb_exports (tenant_id, location_id, month, downloaded_at DESC);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['qb_apps', 'qb_locations', 'qb_connections', 'qb_oauth_states', 'qb_sends', 'qb_entries', 'qb_exports'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
END $tables$;

-- Sending to QuickBooks is noted in the owner's "What he looked at" list.
DO $check$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'bm.accountant_activity'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%download%' LOOP
    EXECUTE format('ALTER TABLE bm.accountant_activity DROP CONSTRAINT %I', c);
  END LOOP;
END $check$;
ALTER TABLE bm.accountant_activity ADD CONSTRAINT accountant_activity_action_values CHECK (action IN ('view', 'download', 'send'));

-- Internal helpers -------------------------------------------------------------------------------------------------

-- Everything QuickBooks needs for one location and period, limited to the accountant's switches.
CREATE FUNCTION bm.qb_source(t uuid, areas text[], loc uuid, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE l record; locs uuid[] := ARRAY[loc]; out jsonb; d date; lines jsonb; lot jsonb := '[]'::jsonb;
BEGIN
  PERFORM bm.acct_period(f, th);
  SELECT x.id, x.name, x.timezone INTO l FROM bm.locations x WHERE x.tenant_id = t AND x.id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END IF;
  out := jsonb_build_object('location_id', l.id, 'location', l.name, 'from', f, 'through', th, 'areas', to_jsonb(areas));

  IF 'sales' = ANY(areas) THEN
    out := out || jsonb_build_object('days', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', x.business_date, 'model', x.model,
        'status', x.status, 'merch', x.merch, 'fuel', CASE WHEN x.model = 'commission' THEN NULL ELSE x.fuel END, 'taxes', x.taxes)
        ORDER BY x.business_date), '[]'::jsonb) FROM bm.acct_days(t, locs, f, th) x));
  END IF;
  IF 'fuel' = ANY(areas) THEN
    out := out || jsonb_build_object(
      'commission', (SELECT COALESCE(jsonb_agg(jsonb_build_object('product', x.product, 'rate_e4', x.rate_e4, 'gallons', x.gallons,
          'cents', x.cents, 'last_day', x.last_day) ORDER BY x.product, x.first_day), '[]'::jsonb) FROM bm.acct_commission(t, locs, f, th) x),
      'deliveries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', x.record_id, 'date', x.business_date, 'cost', x.cost,
          'supplier', x.supplier, 'invoice_number', x.invoice_number, 'total_cents', x.total_cents, 'fuel_cents', x.fuel_cents,
          'tax_cents', x.tax_cents) ORDER BY x.business_date, x.record_id), '[]'::jsonb) FROM bm.acct_deliveries(t, locs, f, th) x));
  END IF;
  IF 'payouts' = ANY(areas) THEN
    out := out || jsonb_build_object(
      'payouts', (SELECT COALESCE(jsonb_agg(jsonb_build_object('record_id', x.record_id, 'date', x.business_date, 'purpose', x.purpose,
          'method', x.method, 'cents', x.cents, 'vendor_id', x.vendor_id, 'vendor_name', x.vendor_name, 'other_name', x.other_name,
          'invoice_number', x.invoice_number, 'check_number', x.check_number, 'payee', x.payee, 'note', x.note)
          ORDER BY x.business_date, x.saved_at, x.record_id), '[]'::jsonb) FROM bm.acct_payouts(t, locs, f, th) x),
      'vendors', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', v.id, 'name', v.name) ORDER BY lower(v.name), v.id), '[]'::jsonb)
          FROM bm.permanent_vendors v WHERE v.tenant_id = t
           AND EXISTS (SELECT 1 FROM bm.permanent_vendor_locations pl WHERE pl.tenant_id = t AND pl.vendor_id = v.id AND pl.location_id = loc)));
  END IF;
  IF 'lottery_ebt' = ANY(areas) THEN
    FOR d IN SELECT y.business_date FROM bm.lottery_days y WHERE y.tenant_id = t AND y.location_id = loc AND y.business_date BETWEEN f AND th
              ORDER BY y.business_date LOOP
      lines := bm.lot_lines(t, loc, d);
      lot := lot || jsonb_build_array(jsonb_build_object('date', d, 'lotto', (lines#>>'{lotto,actual}')::bigint,
        'scratch', (lines#>>'{scratch,actual}')::bigint, 'paid', (lines#>>'{payout,actual}')::bigint));
    END LOOP;
    out := out || jsonb_build_object('lottery', lot);
  END IF;
  IF 'cash' = ANY(areas) THEN
    out := out || jsonb_build_object('tills', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', q.business_date, 'cents', q.cents) ORDER BY q.business_date), '[]'::jsonb)
      FROM (SELECT x.business_date, sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint)::bigint cents FROM bm.pos_docs x
             WHERE x.tenant_id = t AND x.location_id = loc AND x.kind = 'till' AND x.is_current AND x.review IN ('saved', 'fixed')
               AND x.business_date BETWEEN f AND th GROUP BY 1
            HAVING COALESCE(sum((COALESCE(x.fixed_values, x.read_values)->>'short_over')::bigint), 0) <> 0) q));
  END IF;
  RETURN out;
END $$;

-- The signed-in accountant and one location he may see.
CREATE FUNCTION bm.qb_acct(session_id uuid, loc uuid)
RETURNS TABLE(tenant_id uuid, access_id uuid, areas text[], actor_id uuid, location_name text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n text;
BEGIN
  SELECT * INTO c FROM bm.accountant_session(session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  IF NOT (c.areas && ARRAY['sales', 'fuel', 'payouts']) THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  IF loc IS NOT NULL THEN
    SELECT a.location_name INTO n FROM bm.accountant_locations(c.tenant_id, c.access_id) a WHERE a.location_id = loc;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END IF;
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.access_id, c.areas, c.actor_id, n;
END $$;

-- A month's state at a location: over (its last day + 36 hours has passed) and closed (locked).
CREATE FUNCTION bm.qb_month(t uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('month', m, 'over', statement_timestamp() >= bm.month_closes_at(t, loc, m),
    'closed', bm.month_is_closed(t, loc, m), 'closes_at', bm.month_closes_at(t, loc, m))
$$;

-- Changes to a closed month made after a moment, in the areas he may see (for "changed after sending / your download").
CREATE FUNCTION bm.qb_changes_after(t uuid, areas text[], loc uuid, m date, since_at timestamptz) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('date', x.business_date, 'effect', bm.acct_change_effect(x), 'changed_at', x.changed_at)
      ORDER BY x.changed_at), '[]'::jsonb)
    FROM bm.closed_month_changes x
   WHERE x.tenant_id = t AND x.location_id = loc AND x.month = m AND since_at IS NOT NULL AND x.changed_at > since_at
     AND (x.area = ANY(areas) OR (x.area = 'lottery' AND 'lottery_ebt' = ANY(areas)) OR (x.area = 'ebt' AND 'lottery_ebt' = ANY(areas)))
$$;

-- One location's QuickBooks state for the accountant's page and the owner's page.
CREATE FUNCTION bm.qb_location_json(t uuid, areas text[], loc uuid, loc_name text, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', loc, 'name', loc_name,
    'settings', (SELECT jsonb_build_object('entry_per', s.entry_per, 'auto_send', s.auto_send, 'send_from', s.send_from, 'accounts', s.accounts,
                   'updated_at', s.updated_at) FROM bm.qb_locations s WHERE s.tenant_id = t AND s.location_id = loc),
    'connection', (SELECT jsonb_build_object('id', c.id, 'status', c.status, 'company_name', c.company_name, 'environment', c.environment,
                   'connected_at', c.connected_at, 'connected_by', bm.acct_short_name(c.connected_by), 'last_error', c.last_error)
                     FROM bm.qb_connections c WHERE c.tenant_id = t AND c.location_id = loc AND c.status <> 'disconnected'),
    'month', bm.qb_month(t, loc, m),
    'sends', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', z.id, 'month', z.month, 'kind', z.kind, 'status', z.status, 'started_at', z.started_at,
                'finished_at', z.finished_at, 'counts', z.counts, 'error', z.error, 'automatic', z.by_user IS NULL,
                'changed_after', CASE WHEN z.status = 'sent' THEN bm.qb_changes_after(t, areas, loc, z.month, z.finished_at) END)
                ORDER BY z.month DESC), '[]'::jsonb)
                FROM (SELECT DISTINCT ON (s.month) s.* FROM bm.qb_sends s
                        JOIN bm.qb_connections c ON c.tenant_id = s.tenant_id AND c.id = s.connection_id AND c.status <> 'disconnected'
                       WHERE s.tenant_id = t AND s.location_id = loc ORDER BY s.month DESC, s.started_at DESC LIMIT 12) z),
    'export', (SELECT jsonb_build_object('downloaded_at', e.downloaded_at, 'kind', e.kind,
                 'changed_after', bm.qb_changes_after(t, areas, loc, m, e.downloaded_at))
                 FROM bm.qb_exports e WHERE e.tenant_id = t AND e.location_id = loc AND e.month = m ORDER BY e.downloaded_at DESC LIMIT 1))
$$;

-- A short "Name · Vendor payout to X" activity line.
CREATE FUNCTION bm.qb_note(t uuid, access uuid, action text, subject text) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO bm.accountant_activity (tenant_id, access_id, action, subject) VALUES (t, access, action, left(subject, 200))
$$;

-- The accountant ------------------------------------------------------------------------------------------------------

-- The QuickBooks page: whether the owner has set up the Intuit app, and each location he may see.
CREATE FUNCTION bm.accountant_qb(session_id uuid, m date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, NULL);
  IF m IS NULL OR m <> date_trunc('month', m)::date THEN RAISE EXCEPTION 'invalid month' USING ERRCODE = 'BM422'; END IF;
  RETURN jsonb_build_object('month', m, 'areas', to_jsonb(c.areas),
    'app', (SELECT jsonb_build_object('environment', a.environment) FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id),
    'locations', (SELECT COALESCE(jsonb_agg(bm.qb_location_json(c.tenant_id, c.areas, x.location_id, x.location_name, m) ORDER BY x.location_name, x.location_id), '[]'::jsonb)
                    FROM bm.accountant_locations(c.tenant_id, c.access_id) x));
END $$;

-- What goes into QuickBooks for one location and period.
CREATE FUNCTION bm.accountant_qb_source(session_id uuid, loc uuid, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  RETURN bm.qb_source(c.tenant_id, c.areas, loc, f, th) || jsonb_build_object('settings',
    (SELECT jsonb_build_object('entry_per', s.entry_per, 'accounts', s.accounts) FROM bm.qb_locations s WHERE s.tenant_id = c.tenant_id AND s.location_id = loc),
    'month', bm.qb_month(c.tenant_id, loc, date_trunc('month', f)::date));
END $$;

-- His account names, one sales entry per day or per month, and "Send automatically".
CREATE FUNCTION bm.accountant_qb_save(session_id uuid, loc uuid, requested_accounts jsonb, requested_entry_per text, requested_auto boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; k text; v jsonb; clean jsonb := '{}'::jsonb;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF requested_entry_per NOT IN ('day', 'month') OR requested_auto IS NULL OR jsonb_typeof(requested_accounts) <> 'object'
     OR (SELECT count(*) FROM jsonb_object_keys(requested_accounts)) > 400 THEN
    RAISE EXCEPTION 'invalid QuickBooks settings' USING ERRCODE = 'BM422';
  END IF;
  FOR k, v IN SELECT * FROM jsonb_each(requested_accounts) LOOP
    IF k !~ '^[a-z_]{2,40}(:[0-9a-f-]{36})?$' OR jsonb_typeof(v) <> 'object' THEN RAISE EXCEPTION 'invalid QuickBooks settings' USING ERRCODE = 'BM422'; END IF;
    IF jsonb_typeof(v->'name') <> 'string' OR char_length(btrim(v->>'name')) > 200 OR v->>'name' ~ '[[:cntrl:]]'
       OR (v ? 'id' AND v->'id' <> 'null'::jsonb AND (jsonb_typeof(v->'id') <> 'string' OR v->>'id' !~ '^[0-9]{1,30}$')) THEN
      RAISE EXCEPTION 'invalid QuickBooks settings' USING ERRCODE = 'BM422';
    END IF;
    IF btrim(v->>'name') <> '' THEN
      clean := clean || jsonb_build_object(k, jsonb_build_object('name', btrim(v->>'name'), 'id', CASE WHEN v->>'id' ~ '^[0-9]+$' THEN v->>'id' END));
    END IF;
  END LOOP;
  INSERT INTO bm.qb_locations (tenant_id, location_id, entry_per, auto_send, accounts, updated_by, send_from)
  VALUES (c.tenant_id, loc, requested_entry_per, requested_auto, clean, c.actor_id, date_trunc('month', bm.accountant_today(c.tenant_id))::date)
  ON CONFLICT (tenant_id, location_id) DO UPDATE SET entry_per = EXCLUDED.entry_per, auto_send = EXCLUDED.auto_send, accounts = EXCLUDED.accounts,
    updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  RETURN bm.qb_location_json(c.tenant_id, c.areas, loc, c.location_name, date_trunc('month', bm.accountant_today(c.tenant_id))::date);
END $$;

-- The Intuit app keys (the secret still encrypted) for connecting and sending.
CREATE FUNCTION bm.accountant_qb_app(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, NULL);
  RETURN (SELECT jsonb_build_object('environment', a.environment, 'client_id', a.client_id, 'client_secret_enc', a.client_secret_enc)
            FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id);
END $$;

-- "Connect QuickBooks": remembers the sign-in request for 10 minutes.
CREATE FUNCTION bm.accountant_qb_connect_start(session_id uuid, loc uuid, requested_state_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; app record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  SELECT * INTO app FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not set up yet' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_app_missing'; END IF;
  IF requested_state_hash IS NULL OR requested_state_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  DELETE FROM bm.qb_oauth_states s WHERE s.created_at < clock_timestamp() - interval '1 day';
  INSERT INTO bm.qb_oauth_states (state_hash, tenant_id, access_id, location_id, user_id) VALUES (requested_state_hash, c.tenant_id, c.access_id, loc, c.actor_id);
  RETURN jsonb_build_object('environment', app.environment, 'client_id', app.client_id);
END $$;

-- QuickBooks sent him back: the sign-in request must be his, unused and under 10 minutes old.
CREATE FUNCTION bm.accountant_qb_connect_finish(session_id uuid, requested_state_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; s record; app record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, NULL);
  UPDATE bm.qb_oauth_states x SET used_at = clock_timestamp()
   WHERE x.state_hash = requested_state_hash AND x.tenant_id = c.tenant_id AND x.access_id = c.access_id AND x.user_id = c.actor_id
     AND x.used_at IS NULL AND x.created_at > clock_timestamp() - interval '10 minutes'
  RETURNING x.* INTO s;
  IF NOT FOUND THEN RAISE EXCEPTION 'the QuickBooks sign-in expired' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_state'; END IF;
  PERFORM 1 FROM bm.qb_acct(session_id, s.location_id);
  SELECT * INTO app FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not set up yet' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_app_missing'; END IF;
  RETURN jsonb_build_object('location_id', s.location_id, 'environment', app.environment, 'client_id', app.client_id, 'client_secret_enc', app.client_secret_enc);
END $$;

-- Keeps the new connection (replacing any earlier one for the location).
CREATE FUNCTION bm.accountant_qb_connected(session_id uuid, loc uuid, requested_environment text, realm text, company text,
  access_token_enc text, refresh_token_enc text, access_expires timestamptz, refresh_expires timestamptz) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; app record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  SELECT * INTO app FROM bm.qb_apps a WHERE a.tenant_id = c.tenant_id;
  IF NOT FOUND OR app.environment <> requested_environment THEN RAISE EXCEPTION 'QuickBooks keys changed' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_app_changed'; END IF;
  UPDATE bm.qb_connections x SET status = 'disconnected', ended_at = clock_timestamp(), ended_by = c.actor_id, ended_reason = 'Connected again',
         access_enc = NULL, refresh_enc = NULL
   WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.status <> 'disconnected';
  INSERT INTO bm.qb_connections (tenant_id, location_id, access_id, environment, realm_id, company_name, access_enc, refresh_enc,
                                 access_expires_at, refresh_expires_at, connected_by)
  VALUES (c.tenant_id, loc, c.access_id, requested_environment, realm, left(company, 300), access_token_enc, refresh_token_enc,
          access_expires, refresh_expires, c.actor_id);
  INSERT INTO bm.qb_locations (tenant_id, location_id, updated_by, send_from)
  VALUES (c.tenant_id, loc, c.actor_id, date_trunc('month', bm.accountant_today(c.tenant_id))::date)
  ON CONFLICT (tenant_id, location_id) DO UPDATE SET send_from = COALESCE(bm.qb_locations.send_from, EXCLUDED.send_from);
  PERFORM bm.qb_note(c.tenant_id, c.access_id, 'send', 'Connected QuickBooks · ' || c.location_name || COALESCE(' · ' || company, ''));
  RETURN bm.qb_location_json(c.tenant_id, c.areas, loc, c.location_name, date_trunc('month', bm.accountant_today(c.tenant_id))::date);
END $$;

-- The connection's keys for talking to QuickBooks (tokens and secret still encrypted).
CREATE FUNCTION bm.qb_connection_keys(t uuid, conn uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('connection_id', x.id, 'location_id', x.location_id, 'environment', x.environment, 'realm_id', x.realm_id,
    'status', x.status, 'access_enc', x.access_enc, 'refresh_enc', x.refresh_enc, 'access_expires_at', x.access_expires_at,
    'client_id', a.client_id, 'client_secret_enc', a.client_secret_enc)
    FROM bm.qb_connections x JOIN bm.qb_apps a ON a.tenant_id = x.tenant_id AND a.environment = x.environment
   WHERE x.tenant_id = t AND x.id = conn AND x.status <> 'disconnected'
$$;

CREATE FUNCTION bm.accountant_qb_keys(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; conn uuid;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  SELECT x.id INTO conn FROM bm.qb_connections x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.status <> 'disconnected';
  RETURN bm.qb_connection_keys(c.tenant_id, conn);
END $$;

-- New tokens after a refresh, or "reconnect needed" when QuickBooks refused the refresh.
CREATE FUNCTION bm.qb_tokens_saved(t uuid, conn uuid, access_token_enc text, refresh_token_enc text, access_expires timestamptz,
  refresh_expires timestamptz, broken text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF broken IS NOT NULL THEN
    UPDATE bm.qb_connections x SET status = 'reconnect', last_error = left(broken, 500) WHERE x.tenant_id = t AND x.id = conn AND x.status = 'active';
  ELSE
    UPDATE bm.qb_connections x SET access_enc = access_token_enc, refresh_enc = refresh_token_enc, access_expires_at = access_expires,
           refresh_expires_at = COALESCE(refresh_expires, x.refresh_expires_at), last_error = NULL
     WHERE x.tenant_id = t AND x.id = conn AND x.status = 'active';
  END IF;
END $$;

CREATE FUNCTION bm.accountant_qb_tokens(session_id uuid, conn uuid, access_token_enc text, refresh_token_enc text, access_expires timestamptz,
  refresh_expires timestamptz, broken text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; loc uuid;
BEGIN
  SELECT x.location_id INTO loc FROM bm.qb_connections x JOIN bm.accountant_session(session_id) s ON s.tenant_id = x.tenant_id WHERE x.id = conn;
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  PERFORM bm.qb_tokens_saved(c.tenant_id, conn, access_token_enc, refresh_token_enc, access_expires, refresh_expires, broken);
END $$;

-- "Disconnect": returns the refresh token (encrypted) so the app can tell QuickBooks too.
CREATE FUNCTION bm.qb_disconnect(t uuid, loc uuid, actor uuid, reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record;
BEGIN
  UPDATE bm.qb_connections c SET status = 'disconnected', ended_at = clock_timestamp(), ended_by = actor, ended_reason = reason
   WHERE c.tenant_id = t AND c.location_id = loc AND c.status <> 'disconnected'
  RETURNING c.id, c.refresh_enc, c.environment INTO x;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- The tokens are no longer kept once the app has had the chance to revoke them.
  UPDATE bm.qb_connections c SET access_enc = NULL, refresh_enc = NULL WHERE c.tenant_id = t AND c.id = x.id;
  RETURN (SELECT jsonb_build_object('refresh_enc', x.refresh_enc, 'environment', x.environment, 'client_id', a.client_id,
            'client_secret_enc', a.client_secret_enc) FROM bm.qb_apps a WHERE a.tenant_id = t AND a.environment = x.environment);
END $$;

CREATE FUNCTION bm.accountant_qb_disconnect(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; r jsonb;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  r := bm.qb_disconnect(c.tenant_id, loc, c.actor_id, 'Disconnected by the accountant');
  IF r IS NOT NULL THEN PERFORM bm.qb_note(c.tenant_id, c.access_id, 'send', 'Disconnected QuickBooks · ' || c.location_name); END IF;
  RETURN COALESCE(r, '{}'::jsonb);
END $$;

-- Sending: start (one at a time per company and month), the entries sent before, each saved entry, the end.
CREATE FUNCTION bm.qb_send_begin(t uuid, conn uuid, m date, requested_kind text, actor uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record; id uuid;
BEGIN
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  IF statement_timestamp() < bm.month_closes_at(t, x.location_id, m) THEN
    RAISE EXCEPTION 'the month is not over yet' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_open';
  END IF;
  IF (bm.month_open_reopening(t, x.location_id, m)).id IS NOT NULL THEN
    RAISE EXCEPTION 'the month is reopened' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_reopened';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.qb_sends s WHERE s.tenant_id = t AND s.connection_id = conn AND s.month = m AND s.status = 'sending'
              AND s.started_at > clock_timestamp() - interval '15 minutes') THEN
    RAISE EXCEPTION 'already sending' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_busy';
  END IF;
  INSERT INTO bm.qb_sends (tenant_id, connection_id, location_id, month, kind, by_user) VALUES (t, conn, x.location_id, m, requested_kind, actor)
  RETURNING qb_sends.id INTO id;
  RETURN jsonb_build_object('send_id', id, 'entries', (SELECT COALESCE(jsonb_object_agg(e.doc_key, jsonb_build_object('qb_id', e.qb_id,
      'sync_token', e.sync_token, 'hash', e.hash)), '{}'::jsonb) FROM bm.qb_entries e WHERE e.tenant_id = t AND e.connection_id = conn AND e.month = m));
END $$;

CREATE FUNCTION bm.qb_entry_saved(t uuid, conn uuid, m date, key text, requested_qb_id text, sync text, requested_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF requested_qb_id IS NULL THEN
    DELETE FROM bm.qb_entries e WHERE e.tenant_id = t AND e.connection_id = conn AND e.doc_key = key;
  ELSE
    INSERT INTO bm.qb_entries (tenant_id, connection_id, doc_key, month, qb_id, sync_token, hash) VALUES (t, conn, key, m, requested_qb_id, sync, requested_hash)
    ON CONFLICT (tenant_id, connection_id, doc_key) DO UPDATE SET qb_id = EXCLUDED.qb_id, sync_token = EXCLUDED.sync_token, hash = EXCLUDED.hash,
      month = EXCLUDED.month, saved_at = clock_timestamp();
  END IF;
END $$;

CREATE FUNCTION bm.qb_send_end(t uuid, send uuid, ok boolean, requested_counts jsonb, requested_error text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; n text;
BEGIN
  UPDATE bm.qb_sends x SET status = CASE WHEN ok THEN 'sent' ELSE 'failed' END, finished_at = clock_timestamp(),
         counts = COALESCE(requested_counts, '{}'::jsonb), error = left(requested_error, 500)
   WHERE x.tenant_id = t AND x.id = send AND x.status = 'sending' RETURNING x.* INTO s;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.name INTO n FROM bm.locations l WHERE l.tenant_id = t AND l.id = s.location_id;
  PERFORM bm.qb_note(t, c.access_id, 'send', CASE WHEN ok THEN 'Sent to QuickBooks · ' ELSE 'QuickBooks send failed · ' END
           || to_char(s.month, 'FMMonth YYYY') || ' · ' || n || CASE WHEN s.kind = 'change' THEN ' · the change' ELSE '' END
           || CASE WHEN s.by_user IS NULL THEN ' · automatic' ELSE '' END)
    FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = s.connection_id;
END $$;

CREATE FUNCTION bm.accountant_qb_send_begin(session_id uuid, loc uuid, m date, requested_kind text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; conn uuid;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  SELECT x.id INTO conn FROM bm.qb_connections x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.status = 'active';
  IF conn IS NULL THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  RETURN bm.qb_send_begin(c.tenant_id, conn, m, requested_kind, c.actor_id) || jsonb_build_object('connection_id', conn);
END $$;

CREATE FUNCTION bm.accountant_qb_entry_saved(session_id uuid, loc uuid, conn uuid, m date, key text, requested_qb_id text, sync text, requested_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF NOT EXISTS (SELECT 1 FROM bm.qb_connections x WHERE x.tenant_id = c.tenant_id AND x.id = conn AND x.location_id = loc) THEN
    RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404';
  END IF;
  PERFORM bm.qb_entry_saved(c.tenant_id, conn, m, key, requested_qb_id, sync, requested_hash);
END $$;

CREATE FUNCTION bm.accountant_qb_send_end(session_id uuid, loc uuid, send uuid, ok boolean, requested_counts jsonb, requested_error text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF NOT EXISTS (SELECT 1 FROM bm.qb_sends s WHERE s.tenant_id = c.tenant_id AND s.id = send AND s.location_id = loc) THEN
    RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404';
  END IF;
  PERFORM bm.qb_send_end(c.tenant_id, send, ok, requested_counts, requested_error);
END $$;

-- The journal-entry file: what it held (so "The change only" can reverse old entries), noted for the owner.
CREATE FUNCTION bm.accountant_qb_export(session_id uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  RETURN (SELECT jsonb_build_object('entries', e.entries, 'downloaded_at', e.downloaded_at) FROM bm.qb_exports e
           WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.month = m ORDER BY e.downloaded_at DESC LIMIT 1);
END $$;

CREATE FUNCTION bm.accountant_qb_exported(session_id uuid, loc uuid, m date, requested_kind text, requested_entries jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') OR jsonb_typeof(requested_entries) <> 'object'
     OR octet_length(requested_entries::text) > 5000000 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.qb_exports (tenant_id, access_id, location_id, month, kind, entries) VALUES (c.tenant_id, c.access_id, loc, m, requested_kind, requested_entries);
  PERFORM bm.qb_note(c.tenant_id, c.access_id, 'download', 'QuickBooks file · ' || to_char(m, 'FMMonth YYYY') || ' · ' || c.location_name
          || CASE WHEN requested_kind = 'change' THEN ' · the change' ELSE '' END);
END $$;

-- The owner ---------------------------------------------------------------------------------------------------------

CREATE FUNCTION bm.qb_owner(session_id uuid) RETURNS TABLE(actor_id uuid, tenant_id uuid)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record;
BEGIN
  SELECT * INTO o FROM bm.accountant_owner_context(session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'only the owner can do this' USING ERRCODE = 'BM403'; END IF;
  RETURN QUERY SELECT o.actor_id, o.tenant_id;
END $$;

CREATE FUNCTION bm.qb_owner_read(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  RETURN jsonb_build_object(
    'app', (SELECT jsonb_build_object('environment', a.environment, 'client_id_hint', left(a.client_id, 4) || '…' || right(a.client_id, 3),
              'updated_at', a.updated_at, 'updated_by', bm.acct_who(o.tenant_id, a.updated_by)) FROM bm.qb_apps a WHERE a.tenant_id = o.tenant_id),
    'locations', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name,
        'connection', (SELECT jsonb_build_object('status', c.status, 'company_name', c.company_name, 'environment', c.environment,
                         'connected_at', c.connected_at, 'connected_by', bm.acct_short_name(c.connected_by), 'last_error', c.last_error)
                         FROM bm.qb_connections c WHERE c.tenant_id = o.tenant_id AND c.location_id = l.id AND c.status <> 'disconnected'),
        'last_sent', (SELECT jsonb_build_object('month', s.month, 'finished_at', s.finished_at) FROM bm.qb_sends s
                        WHERE s.tenant_id = o.tenant_id AND s.location_id = l.id AND s.status = 'sent' ORDER BY s.finished_at DESC LIMIT 1))
        ORDER BY l.name, l.id), '[]'::jsonb) FROM bm.locations l WHERE l.tenant_id = o.tenant_id));
END $$;

-- Saves the keys. A new secret is optional when only the Client ID stays the same. Switching between test and real
-- companies (or to another app) disconnects every company; the refresh tokens come back so the app can revoke them.
CREATE FUNCTION bm.qb_owner_save(session_id uuid, requested_environment text, requested_client_id text, requested_secret_enc text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; old record; cid text; dropped jsonb := '[]'::jsonb; r jsonb; l uuid;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  SELECT * INTO old FROM bm.qb_apps a WHERE a.tenant_id = o.tenant_id FOR UPDATE;
  -- No Client ID: keep the saved one.
  cid := COALESCE(NULLIF(btrim(requested_client_id), ''), old.client_id);
  IF requested_environment IS NULL OR requested_environment NOT IN ('sandbox', 'production') OR cid IS NULL OR cid !~ '^[A-Za-z0-9._-]{8,200}$' THEN
    RAISE EXCEPTION 'invalid QuickBooks keys' USING ERRCODE = 'BM422', CONSTRAINT = 'qb_keys';
  END IF;
  IF requested_secret_enc IS NULL AND (old.tenant_id IS NULL OR old.client_id <> cid) THEN
    RAISE EXCEPTION 'the Client Secret is needed' USING ERRCODE = 'BM422', CONSTRAINT = 'qb_secret';
  END IF;
  IF old.tenant_id IS NOT NULL AND (old.environment <> requested_environment OR old.client_id <> cid) THEN
    FOR l IN SELECT c.location_id FROM bm.qb_connections c WHERE c.tenant_id = o.tenant_id AND c.status <> 'disconnected' LOOP
      r := bm.qb_disconnect(o.tenant_id, l, o.actor_id, 'The owner changed the QuickBooks keys');
      IF r IS NOT NULL THEN dropped := dropped || jsonb_build_array(r); END IF;
    END LOOP;
  END IF;
  INSERT INTO bm.qb_apps (tenant_id, environment, client_id, client_secret_enc, updated_by)
  VALUES (o.tenant_id, requested_environment, cid, COALESCE(requested_secret_enc, old.client_secret_enc), o.actor_id)
  ON CONFLICT (tenant_id) DO UPDATE SET environment = EXCLUDED.environment, client_id = EXCLUDED.client_id,
    client_secret_enc = EXCLUDED.client_secret_enc, updated_by = EXCLUDED.updated_by, updated_at = clock_timestamp();
  RETURN jsonb_build_object('revoke', dropped, 'page', bm.qb_owner_read(session_id));
END $$;

CREATE FUNCTION bm.qb_owner_disconnect(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  RETURN jsonb_build_object('revoke', bm.qb_disconnect(o.tenant_id, loc, o.actor_id, 'Disconnected by the owner'), 'page', bm.qb_owner_read(session_id));
END $$;

-- The worker: closed months to send by themselves --------------------------------------------------------------------

-- Every connected company with "Send automatically" whose next closed month (from its first month) is not sent yet.
-- The accountant must still have access to the location and at least one of sales, fuel or payouts.
CREATE FUNCTION bm.qb_worker_due() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('tenant_id', z.tenant_id, 'connection_id', z.id, 'location_id', z.location_id, 'month', z.m,
      'areas', to_jsonb(z.areas)) ORDER BY z.connected_at), '[]'::jsonb)
    FROM (SELECT c.tenant_id, c.id, c.location_id, c.connected_at, a.areas,
                 (SELECT min(g.m::date) FROM generate_series(s.send_from, date_trunc('month', statement_timestamp())::date - 1, interval '1 month') g(m)
                   WHERE bm.month_is_closed(c.tenant_id, c.location_id, g.m::date) AND (bm.month_open_reopening(c.tenant_id, c.location_id, g.m::date)).id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM bm.qb_sends x WHERE x.tenant_id = c.tenant_id AND x.connection_id = c.id AND x.month = g.m::date
                                      AND (x.status IN ('sent', 'sending') OR (x.status = 'failed' AND x.by_user IS NULL AND x.started_at > clock_timestamp() - interval '6 hours')))) m
            FROM bm.qb_connections c
            JOIN bm.qb_locations s ON s.tenant_id = c.tenant_id AND s.location_id = c.location_id AND s.auto_send AND s.send_from IS NOT NULL
            JOIN bm.accountant_access a ON a.tenant_id = c.tenant_id AND a.id = c.access_id AND a.status = 'active'
             AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id)) AND a.areas && ARRAY['sales', 'fuel', 'payouts']
           WHERE c.status = 'active'
             AND EXISTS (SELECT 1 FROM bm.accountant_locations(c.tenant_id, c.access_id) x WHERE x.location_id = c.location_id)) z
   WHERE z.m IS NOT NULL
$$;

CREATE FUNCTION bm.qb_worker_month(t uuid, conn uuid, m date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record; a record; begun jsonb;
BEGIN
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO a FROM bm.accountant_access y WHERE y.tenant_id = t AND y.id = x.access_id AND y.status = 'active';
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.accountant_locations(t, x.access_id) z WHERE z.location_id = x.location_id) THEN RETURN NULL; END IF;
  begun := bm.qb_send_begin(t, conn, m, 'month', NULL);
  RETURN begun || jsonb_build_object('keys', bm.qb_connection_keys(t, conn),
    'source', bm.qb_source(t, a.areas, x.location_id, m, (m + interval '1 month' - interval '1 day')::date) || jsonb_build_object('settings',
      (SELECT jsonb_build_object('entry_per', s.entry_per, 'accounts', s.accounts) FROM bm.qb_locations s WHERE s.tenant_id = t AND s.location_id = x.location_id)));
END $$;

-- The activity list belongs to the owner's role, like bm.accountant_record.
ALTER FUNCTION bm.qb_note(uuid,uuid,text,text) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.qb_note(uuid,uuid,text,text) FROM PUBLIC, bm_app, bm_worker;
GRANT EXECUTE ON FUNCTION bm.qb_note(uuid,uuid,text,text) TO bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.accountant_owner_context(uuid) TO bm_queue_executor;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.qb_source(uuid,text[],uuid,date,date)', 'bm.qb_acct(uuid,uuid)', 'bm.qb_month(uuid,uuid,date)',
                           'bm.qb_changes_after(uuid,text[],uuid,date,timestamptz)', 'bm.qb_location_json(uuid,text[],uuid,text,date)',
                           'bm.qb_connection_keys(uuid,uuid)', 'bm.qb_disconnect(uuid,uuid,uuid,text)',
                           'bm.qb_send_begin(uuid,uuid,date,text,uuid)', 'bm.qb_owner(uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.accountant_qb(uuid,date)', 'bm.accountant_qb_source(uuid,uuid,date,date)',
                           'bm.accountant_qb_save(uuid,uuid,jsonb,text,boolean)', 'bm.accountant_qb_app(uuid)',
                           'bm.accountant_qb_connect_start(uuid,uuid,text)', 'bm.accountant_qb_connect_finish(uuid,text)',
                           'bm.accountant_qb_connected(uuid,uuid,text,text,text,text,text,timestamptz,timestamptz)',
                           'bm.accountant_qb_keys(uuid,uuid)', 'bm.accountant_qb_tokens(uuid,uuid,text,text,timestamptz,timestamptz,text)',
                           'bm.accountant_qb_disconnect(uuid,uuid)', 'bm.accountant_qb_send_begin(uuid,uuid,date,text)',
                           'bm.accountant_qb_entry_saved(uuid,uuid,uuid,date,text,text,text,text)',
                           'bm.accountant_qb_send_end(uuid,uuid,uuid,boolean,jsonb,text)', 'bm.accountant_qb_export(uuid,uuid,date)',
                           'bm.accountant_qb_exported(uuid,uuid,date,text,jsonb)',
                           'bm.qb_owner_read(uuid)', 'bm.qb_owner_save(uuid,text,text,text)', 'bm.qb_owner_disconnect(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.qb_worker_due()', 'bm.qb_worker_month(uuid,uuid,date)', 'bm.qb_entry_saved(uuid,uuid,date,text,text,text,text)',
                           'bm.qb_send_end(uuid,uuid,boolean,jsonb,text)', 'bm.qb_tokens_saved(uuid,uuid,text,text,timestamptz,timestamptz,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
