-- Live register connection (owner, 6 Dec 2026): a store's register (point of sale) sends its sales to the app as they
-- happen, through a small connector program on a computer at the store.
--
--   * Generic by design (the app will be sold to other businesses): a connection names a register *system* from the
--     app's catalog (apps/web/lib/register-catalog.ts), how the store computer collects its files (FTP or a folder),
--     and the details the owner typed in Settings -> Register connection. Passwords arrive encrypted by the app
--     (secrets_enc) and are never returned to a browser; only the store computer receives them.
--   * Pairing: the owner asks for a one-time code (valid 30 minutes). The store computer exchanges it for its own
--     device key. Only hashes of the code and of the key are kept. Removing the device stops it at once.
--   * The store computer only reads the register's files; it never deletes or changes anything on the register.
--     The app reads each file (apps/web/lib/register-documents.ts) and keeps only the sale: time, register, cashier
--     number, kind, items, fuel, department, tender types and amounts. Card numbers, names and the file itself are
--     never kept.
--   * Every file and every sale is received once: sending the same file again changes nothing.
--   * The day view (sales, tenders, fuel, departments, cashiers, latest sales) belongs to the business date of the
--     location (time zone and business day cutoff), like the rest of the app.
--   * Owners, partners and managers who run the store's Daily operations see and change the connection and the
--     sales; employees do not.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.register_connections (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  system text NOT NULL CHECK (system ~ '^[a-z][a-z0-9_]{1,39}$'),
  collector text NOT NULL CHECK (collector ~ '^[a-z][a-z0-9_]{1,19}$'),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  state text NOT NULL DEFAULT 'on' CHECK (state IN ('on', 'paused', 'off')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 8192),
  secrets_enc text CHECK (secrets_enc IS NULL OR char_length(secrets_enc) BETWEEN 20 AND 8000),
  secret_names text[] NOT NULL DEFAULT '{}' CHECK (cardinality(secret_names) <= 10),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.register_pairing_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  withdrawn_at timestamptz,
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.register_connections(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX register_pairing_codes_open ON bm.register_pairing_codes (tenant_id, connection_id) WHERE used_at IS NULL AND withdrawn_at IS NULL;

CREATE TABLE bm.register_devices (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  agent_version text NOT NULL CHECK (agent_version ~ '^[0-9A-Za-z.+-]{1,30}$'),
  platform text NOT NULL CHECK (length(platform) BETWEEN 1 AND 60),
  paired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  paired_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_status jsonb CHECK (last_status IS NULL OR (jsonb_typeof(last_status) = 'object' AND octet_length(last_status::text) <= 2048)),
  last_error text CHECK (last_error IS NULL OR char_length(last_error) BETWEEN 1 AND 300),
  revoked_at timestamptz,
  revoked_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.register_connections(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX register_devices_by_connection ON bm.register_devices (tenant_id, connection_id, paired_at DESC);

-- What happened, newest first on the page (connection made, device paired or removed, problems and recoveries).
CREATE TABLE bm.register_activity (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  device_id uuid,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('created', 'changed', 'paused', 'resumed', 'turned_off', 'code', 'paired', 'removed', 'problem', 'recovered', 'unreadable')),
  detail text CHECK (detail IS NULL OR char_length(detail) BETWEEN 1 AND 300),
  by_user uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.register_connections(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX register_activity_latest ON bm.register_activity (tenant_id, connection_id, at DESC);

-- Each file received once (by its name and content); the sales it held.
CREATE TABLE bm.register_documents (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  doc_key text NOT NULL CHECK (char_length(doc_key) BETWEEN 1 AND 300),
  content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
  device_id uuid NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  transactions integer NOT NULL CHECK (transactions BETWEEN 0 AND 5000),
  problem text CHECK (problem IS NULL OR char_length(problem) BETWEEN 1 AND 200),
  PRIMARY KEY (tenant_id, connection_id, doc_key, content_hash),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.register_connections(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, device_id) REFERENCES bm.register_devices(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.register_transactions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  source_key text NOT NULL CHECK (char_length(source_key) BETWEEN 1 AND 200),
  occurred_at timestamptz NOT NULL,
  business_date date NOT NULL,
  kind text NOT NULL CHECK (kind IN ('sale', 'refund', 'void', 'no_sale', 'pay_in', 'pay_out', 'safe_drop', 'other')),
  register_id text CHECK (register_id IS NULL OR char_length(register_id) BETWEEN 1 AND 20),
  cashier_id text CHECK (cashier_id IS NULL OR char_length(cashier_id) BETWEEN 1 AND 40),
  total_minor bigint NOT NULL CHECK (total_minor BETWEEN -100000000000 AND 100000000000),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor BETWEEN -100000000000 AND 100000000000),
  lines jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) <= 300 AND octet_length(lines::text) <= 65536),
  tenders jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(tenders) = 'array' AND jsonb_array_length(tenders) <= 30 AND octet_length(tenders::text) <= 8192),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, connection_id, source_key),
  FOREIGN KEY (tenant_id, location_id, connection_id) REFERENCES bm.register_connections(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX register_transactions_by_day ON bm.register_transactions (tenant_id, location_id, business_date, occurred_at DESC);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['register_connections', 'register_pairing_codes', 'register_devices', 'register_activity', 'register_documents', 'register_transactions'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.register_connections, bm.register_pairing_codes, bm.register_devices TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.register_activity, bm.register_documents, bm.register_transactions TO bm_queue_executor;

-- Who is asking: owners, partners and managers who run the store's Daily operations (bm.pos_ctx's "manage").
CREATE FUNCTION bm.register_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, tz text, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.pos_ctx(session_id, loc);
  IF NOT FOUND OR NOT c.manage THEN
    RAISE EXCEPTION 'Register connection unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'register_access';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.actor_id, c.tz, c.today;
END $function$;

-- The connections of a location with their devices, recent activity and today's count.
CREATE FUNCTION bm.register_page_json(t uuid, loc uuid, d date)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object(
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc),
    'today', d,
    'connections', COALESCE((SELECT jsonb_agg(jsonb_build_object(
      'id', c.id, 'system', c.system, 'collector', c.collector, 'label', c.label, 'state', c.state,
      'settings', c.settings, 'secret_names', to_jsonb(c.secret_names), 'version', c.version,
      'created_at', c.created_at, 'updated_at', c.updated_at,
      'pairing_code_expires_at', (SELECT max(p.expires_at) FROM bm.register_pairing_codes p
        WHERE p.tenant_id = t AND p.connection_id = c.id AND p.used_at IS NULL AND p.withdrawn_at IS NULL AND p.expires_at > clock_timestamp()),
      'devices', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'id', v.id, 'name', v.name, 'agent_version', v.agent_version, 'platform', v.platform, 'paired_at', v.paired_at,
          'last_seen_at', v.last_seen_at, 'online', v.revoked_at IS NULL AND v.last_seen_at > clock_timestamp() - interval '3 minutes',
          'last_status', v.last_status, 'last_error', v.last_error, 'removed_at', v.revoked_at) ORDER BY v.revoked_at IS NOT NULL, v.paired_at DESC)
        FROM bm.register_devices v WHERE v.tenant_id = t AND v.connection_id = c.id), '[]'::jsonb),
      'activity', COALESCE((SELECT jsonb_agg(jsonb_build_object('at', a.at, 'kind', a.kind, 'detail', a.detail,
          'by', CASE WHEN a.by_user IS NULL THEN NULL ELSE bm.pos_user_name(a.by_user) END) ORDER BY a.at DESC)
        FROM (SELECT * FROM bm.register_activity a WHERE a.tenant_id = t AND a.connection_id = c.id ORDER BY a.at DESC LIMIT 15) a), '[]'::jsonb),
      'today_count', (SELECT count(*) FROM bm.register_transactions x WHERE x.tenant_id = t AND x.connection_id = c.id AND x.business_date = d),
      'last_received_at', (SELECT max(x.received_at) FROM bm.register_transactions x WHERE x.tenant_id = t AND x.connection_id = c.id)
    ) ORDER BY c.state = 'off', c.created_at) FROM bm.register_connections c WHERE c.tenant_id = t AND c.location_id = loc), '[]'::jsonb))
$function$;

CREATE FUNCTION bm.register_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  RETURN bm.register_page_json(c.tenant_id, loc, c.today);
END $function$;

CREATE FUNCTION bm.register_create(session_id uuid, loc uuid, sys text, coll text, name text, conf jsonb, enc text, names text[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; conn uuid;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc FOR UPDATE;
  IF (SELECT count(*) FROM bm.register_connections x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.state <> 'off') >= 3 THEN
    RAISE EXCEPTION 'A location has at most three register connections' USING ERRCODE = 'BM409', CONSTRAINT = 'register_limit';
  END IF;
  INSERT INTO bm.register_connections (tenant_id, location_id, system, collector, label, settings, secrets_enc, secret_names, created_by, updated_by)
  VALUES (c.tenant_id, loc, sys, coll, btrim(name), COALESCE(conf, '{}'::jsonb), enc, COALESCE(names, '{}'), c.actor_id, c.actor_id)
  RETURNING id INTO conn;
  INSERT INTO bm.register_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'created', c.actor_id);
  RETURN bm.register_page_json(c.tenant_id, loc, c.today) || jsonb_build_object('created_id', conn);
END $function$;

-- Change the details. A null enc keeps the saved passwords; names lists which passwords are saved after the change.
CREATE FUNCTION bm.register_save(session_id uuid, loc uuid, conn uuid, expected integer, name text, coll text, conf jsonb,
  enc text, names text[], new_state text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.register_connections%ROWTYPE; changed boolean;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Register connection unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'register_access'; END IF;
  IF x.version <> expected THEN RAISE EXCEPTION 'Changed by someone else' USING ERRCODE = 'BM409', CONSTRAINT = 'register_version'; END IF;
  IF new_state NOT IN ('on', 'paused', 'off') THEN RAISE EXCEPTION 'Unknown state' USING ERRCODE = 'BM422', CONSTRAINT = 'register_state'; END IF;
  IF x.state = 'off' AND new_state <> 'off' AND (SELECT count(*) FROM bm.register_connections y
      WHERE y.tenant_id = c.tenant_id AND y.location_id = loc AND y.state <> 'off') >= 3 THEN
    RAISE EXCEPTION 'A location has at most three register connections' USING ERRCODE = 'BM409', CONSTRAINT = 'register_limit';
  END IF;
  changed := btrim(name) <> x.label OR coll <> x.collector OR conf <> x.settings OR enc IS NOT NULL OR COALESCE(names, '{}') <> x.secret_names;
  UPDATE bm.register_connections r SET label = btrim(name), collector = coll, settings = conf,
         secrets_enc = CASE WHEN cardinality(COALESCE(names, '{}')) = 0 THEN NULL ELSE COALESCE(enc, r.secrets_enc) END,
         secret_names = COALESCE(names, '{}'), state = new_state, version = r.version + 1, updated_by = c.actor_id, updated_at = clock_timestamp()
   WHERE r.tenant_id = c.tenant_id AND r.id = conn;
  IF changed THEN INSERT INTO bm.register_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'changed', c.actor_id); END IF;
  IF new_state <> x.state THEN
    INSERT INTO bm.register_activity (tenant_id, connection_id, kind, by_user)
    VALUES (c.tenant_id, conn, CASE new_state WHEN 'paused' THEN 'paused' WHEN 'off' THEN 'turned_off' ELSE 'resumed' END, c.actor_id);
  END IF;
  IF new_state = 'off' THEN
    -- Turning a connection off removes its devices and withdraws its codes.
    UPDATE bm.register_devices v SET revoked_at = clock_timestamp(), revoked_by = c.actor_id
     WHERE v.tenant_id = c.tenant_id AND v.connection_id = conn AND v.revoked_at IS NULL;
    UPDATE bm.register_pairing_codes p SET withdrawn_at = clock_timestamp()
     WHERE p.tenant_id = c.tenant_id AND p.connection_id = conn AND p.used_at IS NULL AND p.withdrawn_at IS NULL;
  END IF;
  RETURN bm.register_page_json(c.tenant_id, loc, c.today);
END $function$;

-- A new one-time pairing code (the app made it and keeps only its hash). Earlier unused codes stop working.
CREATE FUNCTION bm.register_pairing_code(session_id uuid, loc uuid, conn uuid, hash text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.register_connections%ROWTYPE; until timestamptz := clock_timestamp() + interval '30 minutes';
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Register connection unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'register_access'; END IF;
  IF x.state = 'off' THEN RAISE EXCEPTION 'The connection is off' USING ERRCODE = 'BM409', CONSTRAINT = 'register_off'; END IF;
  UPDATE bm.register_pairing_codes p SET withdrawn_at = clock_timestamp()
   WHERE p.tenant_id = c.tenant_id AND p.connection_id = conn AND p.used_at IS NULL AND p.withdrawn_at IS NULL;
  INSERT INTO bm.register_pairing_codes (code_hash, tenant_id, connection_id, created_by, expires_at) VALUES (hash, c.tenant_id, conn, c.actor_id, until);
  INSERT INTO bm.register_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'code', c.actor_id);
  RETURN jsonb_build_object('expires_at', until);
END $function$;

CREATE FUNCTION bm.register_remove_device(session_id uuid, loc uuid, conn uuid, device uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; n text;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  UPDATE bm.register_devices v SET revoked_at = clock_timestamp(), revoked_by = c.actor_id
    FROM bm.register_connections r
   WHERE v.tenant_id = c.tenant_id AND v.id = device AND v.connection_id = conn AND v.revoked_at IS NULL
     AND r.tenant_id = v.tenant_id AND r.id = v.connection_id AND r.location_id = loc
  RETURNING v.name INTO n;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'register_access'; END IF;
  INSERT INTO bm.register_activity (tenant_id, connection_id, device_id, kind, detail, by_user) VALUES (c.tenant_id, conn, device, 'removed', n, c.actor_id);
  RETURN bm.register_page_json(c.tenant_id, loc, c.today);
END $function$;

-- The saved passwords (still encrypted), so the app can keep them when only some are changed. Never sent to a browser.
CREATE FUNCTION bm.register_secrets_enc(session_id uuid, loc uuid, conn uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; enc text;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  SELECT r.secrets_enc INTO enc FROM bm.register_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn;
  IF NOT FOUND THEN RAISE EXCEPTION 'Register connection unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'register_access'; END IF;
  RETURN enc;
END $function$;

-- --- The store computer (no session: its device key, hashed by the app) ----------------------------------------------

-- Exchange a pairing code for a device key. Unknown, used, withdrawn or expired codes all answer the same way.
CREATE FUNCTION bm.register_pair(code text, token text, device_name text, version text, os text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p bm.register_pairing_codes%ROWTYPE; x bm.register_connections%ROWTYPE; dev uuid;
BEGIN
  SELECT * INTO p FROM bm.register_pairing_codes WHERE code_hash = code FOR UPDATE;
  IF NOT FOUND OR p.used_at IS NOT NULL OR p.withdrawn_at IS NOT NULL OR p.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Pairing code not accepted' USING ERRCODE = 'BM404', CONSTRAINT = 'register_pairing';
  END IF;
  PERFORM set_config('app.tenant_id', p.tenant_id::text, true);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = p.tenant_id AND r.id = p.connection_id FOR UPDATE;
  IF x.state = 'off' THEN RAISE EXCEPTION 'Pairing code not accepted' USING ERRCODE = 'BM404', CONSTRAINT = 'register_pairing'; END IF;
  UPDATE bm.register_pairing_codes SET used_at = clock_timestamp() WHERE code_hash = code;
  INSERT INTO bm.register_devices (tenant_id, connection_id, token_hash, name, agent_version, platform, paired_by)
  VALUES (p.tenant_id, p.connection_id, token, left(btrim(device_name), 80), version, left(os, 60), p.created_by)
  RETURNING id INTO dev;
  INSERT INTO bm.register_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (p.tenant_id, p.connection_id, dev, 'paired', left(btrim(device_name), 80));
  RETURN jsonb_build_object('device_id', dev, 'connection_id', x.id, 'system', x.system,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = x.tenant_id AND l.id = x.location_id));
END $function$;

-- The device's connection (with the encrypted passwords) for a device key; it counts as "seen".
CREATE FUNCTION bm.register_device(token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.register_devices%ROWTYPE; x bm.register_connections%ROWTYPE;
BEGIN
  SELECT * INTO v FROM bm.register_devices WHERE token_hash = token;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'register_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.register_devices SET last_seen_at = clock_timestamp() WHERE tenant_id = v.tenant_id AND id = v.id;
  RETURN jsonb_build_object('device_id', v.id, 'connection_id', x.id, 'system', x.system, 'collector', x.collector, 'state', x.state,
    'settings', x.settings, 'secrets_enc', x.secrets_enc,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = x.tenant_id AND l.id = x.location_id));
END $function$;

CREATE FUNCTION bm.register_heartbeat(token text, version text, status jsonb, problem text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.register_devices%ROWTYPE; x bm.register_connections%ROWTYPE;
BEGIN
  SELECT * INTO v FROM bm.register_devices WHERE token_hash = token FOR UPDATE;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'register_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.register_devices SET last_seen_at = clock_timestamp(), agent_version = version, last_status = status, last_error = problem
   WHERE tenant_id = v.tenant_id AND id = v.id;
  IF problem IS NOT NULL AND v.last_error IS DISTINCT FROM problem THEN
    INSERT INTO bm.register_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (v.tenant_id, v.connection_id, v.id, 'problem', problem);
  ELSIF problem IS NULL AND v.last_error IS NOT NULL THEN
    INSERT INTO bm.register_activity (tenant_id, connection_id, device_id, kind) VALUES (v.tenant_id, v.connection_id, v.id, 'recovered');
  END IF;
  RETURN jsonb_build_object('state', x.state);
END $function$;

-- Files the app has read. docs: [{key, hash, problem, transactions: [{source_key, occurred_local, kind, register_id,
-- cashier_id, total_minor, tax_minor, lines, tenders}]}]. A paused or switched-off connection accepts nothing, so the
-- store computer keeps the files and sends them later.
CREATE FUNCTION bm.register_receive(token text, docs jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.register_devices%ROWTYPE; x bm.register_connections%ROWTYPE; l bm.locations%ROWTYPE;
  doc jsonb; tx jsonb; accepted jsonb := '[]'::jsonb; added integer := 0; dup integer := 0; n integer; local_at timestamp; got integer;
BEGIN
  SELECT * INTO v FROM bm.register_devices WHERE token_hash = token;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'register_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.register_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.register_devices SET last_seen_at = clock_timestamp() WHERE tenant_id = v.tenant_id AND id = v.id;
  IF x.state <> 'on' THEN RETURN jsonb_build_object('state', x.state, 'accepted', '[]'::jsonb, 'added', 0, 'duplicates', 0); END IF;
  IF jsonb_typeof(docs) <> 'array' OR jsonb_array_length(docs) > 50 THEN
    RAISE EXCEPTION 'Too many files' USING ERRCODE = 'BM422', CONSTRAINT = 'register_documents';
  END IF;
  SELECT * INTO l FROM bm.locations WHERE tenant_id = x.tenant_id AND id = x.location_id;
  FOR doc IN SELECT value FROM jsonb_array_elements(docs) LOOP
    IF EXISTS (SELECT 1 FROM bm.register_documents d WHERE d.tenant_id = x.tenant_id AND d.connection_id = x.id
                AND d.doc_key = doc->>'key' AND d.content_hash = doc->>'hash') THEN
      dup := dup + 1; accepted := accepted || to_jsonb(doc->>'key'); CONTINUE;
    END IF;
    got := 0;
    FOR tx IN SELECT value FROM jsonb_array_elements(COALESCE(doc->'transactions', '[]'::jsonb)) LOOP
      local_at := (tx->>'occurred_local')::timestamp;
      INSERT INTO bm.register_transactions (tenant_id, location_id, connection_id, source_key, occurred_at, business_date, kind,
        register_id, cashier_id, total_minor, tax_minor, lines, tenders)
      VALUES (x.tenant_id, x.location_id, x.id, tx->>'source_key', local_at AT TIME ZONE l.timezone,
        (local_at - (l.business_day_cutoff - time '00:00'))::date, tx->>'kind', NULLIF(tx->>'register_id', ''), NULLIF(tx->>'cashier_id', ''),
        (tx->>'total_minor')::bigint, COALESCE((tx->>'tax_minor')::bigint, 0), COALESCE(tx->'lines', '[]'::jsonb), COALESCE(tx->'tenders', '[]'::jsonb))
      ON CONFLICT (tenant_id, connection_id, source_key) DO NOTHING;
      GET DIAGNOSTICS n = ROW_COUNT;
      added := added + n; got := got + 1;
    END LOOP;
    INSERT INTO bm.register_documents (tenant_id, connection_id, doc_key, content_hash, device_id, transactions, problem)
    VALUES (x.tenant_id, x.id, doc->>'key', doc->>'hash', v.id, got, NULLIF(doc->>'problem', ''));
    IF NULLIF(doc->>'problem', '') IS NOT NULL THEN
      INSERT INTO bm.register_activity (tenant_id, connection_id, device_id, kind, detail)
      VALUES (x.tenant_id, x.id, v.id, 'unreadable', left(format('%s: %s', doc->>'key', doc->>'problem'), 300));
    END IF;
    accepted := accepted || to_jsonb(doc->>'key');
  END LOOP;
  RETURN jsonb_build_object('state', x.state, 'accepted', accepted, 'added', added, 'duplicates', dup);
END $function$;

-- --- The day's sales ----------------------------------------------------------------------------------------------

-- d null: the location's business day today.
CREATE FUNCTION bm.register_day(session_id uuid, loc uuid, requested date)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; result jsonb; d date;
BEGIN
  SELECT * INTO c FROM bm.register_ctx(session_id, loc);
  d := COALESCE(requested, c.today);
  IF d > c.today OR d < c.today - 400 THEN
    RAISE EXCEPTION 'Date out of range' USING ERRCODE = 'BM422', CONSTRAINT = 'register_date';
  END IF;
  WITH tx AS (
    SELECT * FROM bm.register_transactions x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.business_date = d
  ), line AS (
    -- Refunded lines count against the day.
    SELECT tx.kind, l.value AS v, CASE WHEN tx.kind = 'refund' THEN -1 ELSE 1 END AS sign FROM tx, jsonb_array_elements(tx.lines) l
     WHERE tx.kind IN ('sale', 'refund') AND COALESCE((l.value->>'voided')::boolean, false) = false
  ), tender AS (
    SELECT tx.kind, t.value AS v FROM tx, jsonb_array_elements(tx.tenders) t WHERE tx.kind IN ('sale', 'refund')
  )
  SELECT jsonb_build_object(
    'date', d, 'today', c.today, 'timezone', c.tz,
    'connected', EXISTS (SELECT 1 FROM bm.register_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.state <> 'off'),
    'devices_online', (SELECT count(*) FROM bm.register_devices v JOIN bm.register_connections r ON r.tenant_id = v.tenant_id AND r.id = v.connection_id
        WHERE v.tenant_id = c.tenant_id AND r.location_id = loc AND r.state <> 'off' AND v.revoked_at IS NULL AND v.last_seen_at > clock_timestamp() - interval '3 minutes'),
    'last_received_at', (SELECT max(x.received_at) FROM bm.register_transactions x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc),
    'totals', (SELECT jsonb_build_object(
        'sales', count(*) FILTER (WHERE kind = 'sale'),
        'refunds', count(*) FILTER (WHERE kind = 'refund'),
        'voids', count(*) FILTER (WHERE kind = 'void'),
        'no_sales', count(*) FILTER (WHERE kind = 'no_sale'),
        'net_minor', COALESCE(sum(total_minor) FILTER (WHERE kind IN ('sale', 'refund')), 0),
        'tax_minor', COALESCE(sum(tax_minor) FILTER (WHERE kind IN ('sale', 'refund')), 0),
        'refunds_minor', COALESCE(sum(total_minor) FILTER (WHERE kind = 'refund'), 0),
        'pay_out_minor', COALESCE(sum(total_minor) FILTER (WHERE kind = 'pay_out'), 0),
        'pay_in_minor', COALESCE(sum(total_minor) FILTER (WHERE kind = 'pay_in'), 0),
        'safe_drop_minor', COALESCE(sum(total_minor) FILTER (WHERE kind = 'safe_drop'), 0)) FROM tx),
    'tenders', COALESCE((SELECT jsonb_agg(jsonb_build_object('type', type, 'amount_minor', amount) ORDER BY amount DESC) FROM (
        SELECT v->>'type' AS type, sum(CASE WHEN kind = 'refund' THEN -abs((v->>'amount_minor')::bigint)
          WHEN COALESCE((v->>'change')::boolean, false) THEN -(v->>'amount_minor')::bigint ELSE (v->>'amount_minor')::bigint END) AS amount
          FROM tender GROUP BY 1) s), '[]'::jsonb),
    'fuel', COALESCE((SELECT jsonb_agg(jsonb_build_object('grade', grade, 'volume', volume::text, 'amount_minor', amount) ORDER BY grade) FROM (
        SELECT COALESCE(NULLIF(v->>'grade', ''), NULLIF(v->>'description', ''), 'Fuel') AS grade,
               sum(sign * COALESCE((v->>'qty')::numeric, 0)) AS volume, sum(sign * (v->>'amount_minor')::bigint) AS amount
          FROM line WHERE v->>'type' = 'fuel' GROUP BY 1) s), '[]'::jsonb),
    'departments', COALESCE((SELECT jsonb_agg(jsonb_build_object('department', department, 'count', items, 'amount_minor', amount) ORDER BY amount DESC) FROM (
        SELECT COALESCE(NULLIF(v->>'department', ''), 'Other') AS department, sum(sign * COALESCE((v->>'qty')::numeric, 1)) AS items, sum(sign * (v->>'amount_minor')::bigint) AS amount
          FROM line WHERE v->>'type' IN ('item', 'department') GROUP BY 1 ORDER BY 3 DESC LIMIT 30) s), '[]'::jsonb),
    'cashiers', COALESCE((SELECT jsonb_agg(jsonb_build_object('cashier_id', cashier, 'sales', sales, 'net_minor', net, 'refunds', refunds,
          'voids', voids, 'no_sales', no_sales) ORDER BY net DESC) FROM (
        SELECT COALESCE(cashier_id, '?') AS cashier, count(*) FILTER (WHERE kind = 'sale') AS sales,
               COALESCE(sum(total_minor) FILTER (WHERE kind IN ('sale', 'refund')), 0) AS net,
               count(*) FILTER (WHERE kind = 'refund') AS refunds, count(*) FILTER (WHERE kind = 'void') AS voids,
               count(*) FILTER (WHERE kind = 'no_sale') AS no_sales
          FROM tx GROUP BY 1) s), '[]'::jsonb),
    'hours', COALESCE((SELECT jsonb_agg(jsonb_build_object('hour', h, 'sales', n, 'net_minor', net) ORDER BY h) FROM (
        SELECT extract(hour FROM occurred_at AT TIME ZONE c.tz)::int AS h, count(*) FILTER (WHERE kind = 'sale') AS n,
               COALESCE(sum(total_minor) FILTER (WHERE kind IN ('sale', 'refund')), 0) AS net
          FROM tx GROUP BY 1) s), '[]'::jsonb),
    'latest', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', id, 'at', occurred_at, 'kind', kind, 'register_id', register_id,
          'cashier_id', cashier_id, 'total_minor', total_minor, 'lines', lines, 'tenders', tenders) ORDER BY occurred_at DESC) FROM (
        SELECT * FROM tx ORDER BY occurred_at DESC LIMIT 50) s), '[]'::jsonb))
  INTO result;
  RETURN result;
END $function$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.register_ctx(uuid,uuid)', 'bm.register_page_json(uuid,uuid,date)', 'bm.register_read(uuid,uuid)',
    'bm.register_create(uuid,uuid,text,text,text,jsonb,text,text[])',
    'bm.register_save(uuid,uuid,uuid,integer,text,text,jsonb,text,text[],text)',
    'bm.register_pairing_code(uuid,uuid,uuid,text)', 'bm.register_remove_device(uuid,uuid,uuid,uuid)', 'bm.register_secrets_enc(uuid,uuid,uuid)',
    'bm.register_pair(text,text,text,text,text)', 'bm.register_device(text)', 'bm.register_heartbeat(text,text,jsonb,text)',
    'bm.register_receive(text,jsonb)', 'bm.register_day(uuid,uuid,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.register_read(uuid,uuid)', 'bm.register_create(uuid,uuid,text,text,text,jsonb,text,text[])',
    'bm.register_save(uuid,uuid,uuid,integer,text,text,jsonb,text,text[],text)',
    'bm.register_pairing_code(uuid,uuid,uuid,text)', 'bm.register_remove_device(uuid,uuid,uuid,uuid)', 'bm.register_secrets_enc(uuid,uuid,uuid)',
    'bm.register_pair(text,text,text,text,text)', 'bm.register_device(text)', 'bm.register_heartbeat(text,text,jsonb,text)',
    'bm.register_receive(text,jsonb)', 'bm.register_day(uuid,uuid,date)'] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
