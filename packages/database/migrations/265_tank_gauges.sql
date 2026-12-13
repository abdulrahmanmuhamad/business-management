-- Tank gauge connection (owner, 12 Dec 2026): each gas station's automatic tank gauge (Veeder-Root TLS family, or any
-- gauge that answers the same computer-format commands) sends its tank levels, deliveries and alarms to the app.
--
--   * One connection per location, chosen in Settings -> Tank gauge, in one of four ways:
--       network  a store computer on the station network reads the gauge over TCP;
--       serial   a store computer plugged into the gauge's serial port reads it;
--       tunnel   our server reads the gauge through a secure tunnel (WireGuard) to the station's router; no computer
--                at the station. Each tunnel connection gets its own address in the server's tunnel network;
--       cloud    the gauge maker's cloud (Veeder-Root Device Management API). The details can be saved now; it reads
--                once the API is added.
--   * Store computers pair with a one-time code and keep only a device key, exactly like the register connection
--     (migration 243). Only hashes of codes and keys are stored. Passwords (the gauge's security code, API keys) arrive
--     encrypted by the app and never leave the server except to the paired store computer (or the worker, for tunnels).
--   * Only read-only reports are sent to a gauge (inventory, deliveries, tank alarms). Nothing here can change it.
--   * The app keeps every reading (history), each delivery the gauge detected once, and each alarm from first seen to
--     cleared. Serious alarms send a notice to the owner, partners and the managers who run the station.
--   * Nothing here writes the fuel table: the Fuel page shows live levels and the gauge's deliveries next to the ones
--     staff entered.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.tank_gauge_connections (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  gauge text NOT NULL CHECK (gauge ~ '^[a-z][a-z0-9_]{1,39}$'),
  model text NOT NULL CHECK (model ~ '^[a-z0-9][a-z0-9_]{0,39}$'),
  method text NOT NULL CHECK (method IN ('network', 'serial', 'tunnel', 'cloud')),
  label text NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 60),
  state text NOT NULL DEFAULT 'on' CHECK (state IN ('on', 'paused', 'off')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(settings) = 'object' AND octet_length(settings::text) <= 8192),
  secrets_enc text CHECK (secrets_enc IS NULL OR char_length(secrets_enc) BETWEEN 20 AND 8000),
  secret_names text[] NOT NULL DEFAULT '{}' CHECK (cardinality(secret_names) <= 10),
  -- tunnel: the address our server reaches the station's router at (unique across the whole server).
  tunnel_address inet CHECK (tunnel_address IS NULL OR (family(tunnel_address) = 4 AND masklen(tunnel_address) = 32)),
  read_requested_at timestamptz,
  last_attempt_at timestamptz,
  last_read_at timestamptz,
  last_problem text CHECK (last_problem IS NULL OR char_length(last_problem) BETWEEN 1 AND 300),
  lease_token uuid,
  lease_until timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((method = 'tunnel') = (tunnel_address IS NOT NULL) OR state = 'off')
);
CREATE UNIQUE INDEX tank_gauge_one_per_location ON bm.tank_gauge_connections (tenant_id, location_id) WHERE state <> 'off';
CREATE UNIQUE INDEX tank_gauge_tunnel_address ON bm.tank_gauge_connections (tunnel_address) WHERE tunnel_address IS NOT NULL;
CREATE INDEX tank_gauge_server_due ON bm.tank_gauge_connections (last_attempt_at) WHERE method = 'tunnel' AND state = 'on';

CREATE TABLE bm.tank_gauge_pairing_codes (
  code_hash text PRIMARY KEY CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  withdrawn_at timestamptz,
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX tank_gauge_pairing_codes_open ON bm.tank_gauge_pairing_codes (tenant_id, connection_id) WHERE used_at IS NULL AND withdrawn_at IS NULL;

CREATE TABLE bm.tank_gauge_devices (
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
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX tank_gauge_devices_by_connection ON bm.tank_gauge_devices (tenant_id, connection_id, paired_at DESC);

CREATE TABLE bm.tank_gauge_activity (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  device_id uuid,
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  kind text NOT NULL CHECK (kind IN ('created', 'changed', 'paused', 'resumed', 'turned_off', 'code', 'paired', 'removed', 'problem', 'recovered',
    'first_reading', 'tanks', 'read_now')),
  detail text CHECK (detail IS NULL OR char_length(detail) BETWEEN 1 AND 300),
  by_user uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX tank_gauge_activity_latest ON bm.tank_gauge_activity (tenant_id, connection_id, at DESC);

-- The tanks the gauge reports, which grade each holds (set by the owner) and the latest reading.
CREATE TABLE bm.tank_gauge_tanks (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  tank smallint NOT NULL CHECK (tank BETWEEN 1 AND 99),
  product_code text NOT NULL CHECK (char_length(product_code) = 1),
  product text CHECK (product IS NULL OR product IN ('regular', 'mid', 'premium', 'diesel')),
  label text CHECK (label IS NULL OR length(btrim(label)) BETWEEN 1 AND 40),
  read_at timestamptz,
  volume numeric(12, 3), tc_volume numeric(12, 3), ullage numeric(12, 3), height numeric(9, 3), water numeric(9, 3),
  temperature numeric(7, 3), water_volume numeric(12, 3),
  delivery_in_progress boolean NOT NULL DEFAULT false, leak_test_in_progress boolean NOT NULL DEFAULT false, invalid_height boolean NOT NULL DEFAULT false,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, connection_id, tank),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, id) ON DELETE RESTRICT
);

-- Every reading kept (one row per tank per read).
CREATE TABLE bm.tank_gauge_readings (
  tenant_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  tank smallint NOT NULL CHECK (tank BETWEEN 1 AND 99),
  read_at timestamptz NOT NULL,
  console_local timestamp,
  volume numeric(12, 3), tc_volume numeric(12, 3), ullage numeric(12, 3), height numeric(9, 3), water numeric(9, 3),
  temperature numeric(7, 3), water_volume numeric(12, 3),
  PRIMARY KEY (tenant_id, connection_id, tank, read_at),
  FOREIGN KEY (tenant_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, id) ON DELETE RESTRICT
);

-- Each delivery the gauge detected, once (by tank and start time).
CREATE TABLE bm.tank_gauge_deliveries (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  location_id uuid NOT NULL,
  tank smallint NOT NULL CHECK (tank BETWEEN 1 AND 99),
  product text CHECK (product IS NULL OR product IN ('regular', 'mid', 'premium', 'diesel')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz NOT NULL,
  business_date date NOT NULL,
  start_volume numeric(12, 3), end_volume numeric(12, 3), start_tc_volume numeric(12, 3), end_tc_volume numeric(12, 3),
  start_water numeric(9, 3), end_water numeric(9, 3), start_temperature numeric(7, 3), end_temperature numeric(7, 3),
  start_height numeric(9, 3), end_height numeric(9, 3),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, connection_id, tank, started_at),
  FOREIGN KEY (tenant_id, location_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX tank_gauge_deliveries_by_day ON bm.tank_gauge_deliveries (tenant_id, location_id, business_date);

-- Each alarm from first seen to cleared.
CREATE TABLE bm.tank_gauge_alarms (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  connection_id uuid NOT NULL,
  location_id uuid NOT NULL,
  tank smallint NOT NULL CHECK (tank BETWEEN 0 AND 99),
  code smallint NOT NULL CHECK (code BETWEEN 0 AND 999),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  serious boolean NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_seen_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cleared_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, connection_id) REFERENCES bm.tank_gauge_connections(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX tank_gauge_alarms_open ON bm.tank_gauge_alarms (tenant_id, connection_id, tank, code) WHERE cleared_at IS NULL;
CREATE INDEX tank_gauge_alarms_latest ON bm.tank_gauge_alarms (tenant_id, location_id, first_seen_at DESC);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['tank_gauge_connections', 'tank_gauge_pairing_codes', 'tank_gauge_devices', 'tank_gauge_activity', 'tank_gauge_tanks',
    'tank_gauge_readings', 'tank_gauge_deliveries', 'tank_gauge_alarms'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.tank_gauge_connections, bm.tank_gauge_pairing_codes, bm.tank_gauge_devices, bm.tank_gauge_tanks, bm.tank_gauge_alarms TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.tank_gauge_activity, bm.tank_gauge_readings, bm.tank_gauge_deliveries TO bm_queue_executor;

-- Who is asking: owners, partners and managers who may change Fuel at the location.
CREATE FUNCTION bm.tank_gauge_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, tz text, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  BEGIN
    SELECT * INTO c FROM bm.fuel_ledger_ctx(session_id, loc, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access';
  END;
  IF NOT c.manage THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  RETURN QUERY SELECT c.tenant_id, c.actor_id, (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc), c.today;
END $function$;

CREATE FUNCTION bm.tank_gauge_connection_json(t uuid, x bm.tank_gauge_connections)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object(
    'id', x.id, 'gauge', x.gauge, 'model', x.model, 'method', x.method, 'label', x.label, 'state', x.state,
    'settings', x.settings, 'secret_names', to_jsonb(x.secret_names), 'version', x.version,
    'tunnel_address', host(x.tunnel_address), 'read_requested_at', x.read_requested_at,
    'last_attempt_at', x.last_attempt_at, 'last_read_at', x.last_read_at, 'last_problem', x.last_problem,
    'created_at', x.created_at, 'updated_at', x.updated_at,
    'pairing_code_expires_at', (SELECT max(p.expires_at) FROM bm.tank_gauge_pairing_codes p
      WHERE p.tenant_id = t AND p.connection_id = x.id AND p.used_at IS NULL AND p.withdrawn_at IS NULL AND p.expires_at > clock_timestamp()),
    'devices', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', v.id, 'name', v.name, 'agent_version', v.agent_version, 'platform', v.platform, 'paired_at', v.paired_at,
        'last_seen_at', v.last_seen_at, 'online', v.revoked_at IS NULL AND v.last_seen_at > clock_timestamp() - interval '3 minutes',
        'last_status', v.last_status, 'last_error', v.last_error, 'removed_at', v.revoked_at) ORDER BY v.revoked_at IS NOT NULL, v.paired_at DESC)
      FROM bm.tank_gauge_devices v WHERE v.tenant_id = t AND v.connection_id = x.id), '[]'::jsonb),
    'tanks', COALESCE((SELECT jsonb_agg(jsonb_build_object('tank', k.tank, 'product_code', k.product_code, 'product', k.product, 'label', k.label,
        'read_at', k.read_at, 'volume', k.volume, 'ullage', k.ullage, 'height', k.height, 'water', k.water, 'temperature', k.temperature) ORDER BY k.tank)
      FROM bm.tank_gauge_tanks k WHERE k.tenant_id = t AND k.connection_id = x.id), '[]'::jsonb),
    'activity', COALESCE((SELECT jsonb_agg(jsonb_build_object('at', a.at, 'kind', a.kind, 'detail', a.detail,
        'by', CASE WHEN a.by_user IS NULL THEN NULL ELSE bm.pos_user_name(a.by_user) END) ORDER BY a.at DESC)
      FROM (SELECT * FROM bm.tank_gauge_activity a WHERE a.tenant_id = t AND a.connection_id = x.id ORDER BY a.at DESC LIMIT 15) a), '[]'::jsonb))
$function$;

CREATE FUNCTION bm.tank_gauge_page_json(t uuid, loc uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object(
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc),
    'connections', COALESCE((SELECT jsonb_agg(bm.tank_gauge_connection_json(t, x) ORDER BY x.state = 'off', x.created_at DESC)
      FROM bm.tank_gauge_connections x WHERE x.tenant_id = t AND x.location_id = loc), '[]'::jsonb))
$function$;

CREATE FUNCTION bm.tank_gauge_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

-- The next free tunnel address (10.88.1.1 upward; 10.88.0.x is the server's own side).
CREATE FUNCTION bm.tank_gauge_next_tunnel_address() RETURNS inet
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a inet;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('tank-gauge-tunnel-addresses', 265));
  SELECT ('10.88.0.0'::inet + n) INTO a FROM generate_series(257, 65278) n
   WHERE n % 256 NOT IN (0, 255)
     AND NOT EXISTS (SELECT 1 FROM bm.tank_gauge_connections x WHERE x.tunnel_address = ('10.88.0.0'::inet + n))
   ORDER BY n LIMIT 1;
  IF a IS NULL THEN RAISE EXCEPTION 'No tunnel address left' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_tunnel_full'; END IF;
  RETURN set_masklen(a, 32);
END $function$;

CREATE FUNCTION bm.tank_gauge_create(session_id uuid, loc uuid, gauge_id text, model_id text, how text, name text, conf jsonb, enc text, names text[])
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; conn uuid;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc FOR UPDATE;
  IF EXISTS (SELECT 1 FROM bm.tank_gauge_connections x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.state <> 'off') THEN
    RAISE EXCEPTION 'This location already has a tank gauge connection' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_limit';
  END IF;
  INSERT INTO bm.tank_gauge_connections (tenant_id, location_id, gauge, model, method, label, settings, secrets_enc, secret_names, tunnel_address, created_by, updated_by)
  VALUES (c.tenant_id, loc, gauge_id, model_id, how, btrim(name), COALESCE(conf, '{}'::jsonb), enc, COALESCE(names, '{}'),
    CASE WHEN how = 'tunnel' THEN bm.tank_gauge_next_tunnel_address() END, c.actor_id, c.actor_id)
  RETURNING id INTO conn;
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'created', c.actor_id);
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc) || jsonb_build_object('created_id', conn);
END $function$;

-- Change the details or the way of connecting, pause, resume or turn off. A null enc keeps the saved passwords.
CREATE FUNCTION bm.tank_gauge_save(session_id uuid, loc uuid, conn uuid, expected integer, model_id text, how text, name text, conf jsonb,
  enc text, names text[], new_state text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.tank_gauge_connections%ROWTYPE; changed boolean; address inet;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  IF x.version <> expected THEN RAISE EXCEPTION 'Changed by someone else' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_version'; END IF;
  IF new_state NOT IN ('on', 'paused', 'off') THEN RAISE EXCEPTION 'Unknown state' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_state'; END IF;
  IF x.state = 'off' AND new_state <> 'off' AND EXISTS (SELECT 1 FROM bm.tank_gauge_connections y
      WHERE y.tenant_id = c.tenant_id AND y.location_id = loc AND y.state <> 'off' AND y.id <> conn) THEN
    RAISE EXCEPTION 'This location already has a tank gauge connection' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_limit';
  END IF;
  -- A tunnel keeps its address while it is a tunnel; leaving the tunnel (or turning off) gives the address back.
  address := CASE WHEN how = 'tunnel' AND new_state <> 'off' THEN COALESCE(x.tunnel_address, bm.tank_gauge_next_tunnel_address()) END;
  changed := btrim(name) <> x.label OR model_id <> x.model OR how <> x.method OR conf <> x.settings OR enc IS NOT NULL OR COALESCE(names, '{}') <> x.secret_names;
  UPDATE bm.tank_gauge_connections r SET label = btrim(name), model = model_id, method = how, settings = conf,
         secrets_enc = CASE WHEN cardinality(COALESCE(names, '{}')) = 0 THEN NULL ELSE COALESCE(enc, r.secrets_enc) END,
         secret_names = COALESCE(names, '{}'), state = new_state, tunnel_address = address,
         -- A new way of connecting starts fresh: "waiting for the first reading" until it reads (readings already kept stay).
         last_read_at = CASE WHEN how <> x.method THEN NULL ELSE r.last_read_at END,
         last_attempt_at = CASE WHEN how <> x.method THEN NULL ELSE r.last_attempt_at END,
         last_problem = CASE WHEN how <> x.method THEN NULL ELSE r.last_problem END,
         lease_token = CASE WHEN how <> x.method OR new_state <> 'on' THEN NULL ELSE r.lease_token END,
         lease_until = CASE WHEN how <> x.method OR new_state <> 'on' THEN NULL ELSE r.lease_until END,
         version = r.version + 1, updated_by = c.actor_id, updated_at = clock_timestamp()
   WHERE r.tenant_id = c.tenant_id AND r.id = conn;
  IF changed THEN INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'changed', c.actor_id); END IF;
  IF new_state <> x.state THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user)
    VALUES (c.tenant_id, conn, CASE new_state WHEN 'paused' THEN 'paused' WHEN 'off' THEN 'turned_off' ELSE 'resumed' END, c.actor_id);
  END IF;
  -- Store computers belong to the network and serial ways only: turning off, or moving to the tunnel or the cloud,
  -- removes them and withdraws their codes.
  IF new_state = 'off' OR how NOT IN ('network', 'serial') THEN
    UPDATE bm.tank_gauge_devices v SET revoked_at = clock_timestamp(), revoked_by = c.actor_id
     WHERE v.tenant_id = c.tenant_id AND v.connection_id = conn AND v.revoked_at IS NULL;
    UPDATE bm.tank_gauge_pairing_codes p SET withdrawn_at = clock_timestamp()
     WHERE p.tenant_id = c.tenant_id AND p.connection_id = conn AND p.used_at IS NULL AND p.withdrawn_at IS NULL;
  END IF;
  IF new_state = 'off' THEN
    UPDATE bm.tank_gauge_alarms a SET cleared_at = clock_timestamp() WHERE a.tenant_id = c.tenant_id AND a.connection_id = conn AND a.cleared_at IS NULL;
  END IF;
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

-- Which grade each tank holds. mapping: [{tank, product (regular|mid|premium|diesel|null), label (text|null)}].
CREATE FUNCTION bm.tank_gauge_tanks_save(session_id uuid, loc uuid, conn uuid, mapping jsonb)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; item jsonb; n integer; seen smallint[] := ARRAY[]::smallint[]; k smallint;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  PERFORM 1 FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn AND r.state <> 'off' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  IF jsonb_typeof(mapping) <> 'array' OR jsonb_array_length(mapping) > 99 THEN
    RAISE EXCEPTION 'Invalid tanks' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_tanks';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(mapping) LOOP
    IF jsonb_typeof(item) <> 'object' OR item - ARRAY['tank', 'product', 'label'] <> '{}'::jsonb OR jsonb_typeof(item->'tank') <> 'number'
       OR NOT (item->>'product' IS NULL OR item->>'product' IN ('regular', 'mid', 'premium', 'diesel'))
       OR NOT (item->>'label' IS NULL OR length(btrim(item->>'label')) BETWEEN 1 AND 40) THEN
      RAISE EXCEPTION 'Invalid tanks' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_tanks';
    END IF;
    k := (item->>'tank')::smallint;
    IF k = ANY(seen) THEN RAISE EXCEPTION 'A tank is listed twice' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_tanks'; END IF;
    seen := seen || k;
    UPDATE bm.tank_gauge_tanks t SET product = item->>'product', label = NULLIF(btrim(item->>'label'), '')
     WHERE t.tenant_id = c.tenant_id AND t.connection_id = conn AND t.tank = k;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 0 THEN RAISE EXCEPTION 'The gauge has not reported that tank' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_tanks'; END IF;
  END LOOP;
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'tanks', c.actor_id);
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

-- "Read now": the store computer (at its next heartbeat) or the server reads the gauge right away.
CREATE FUNCTION bm.tank_gauge_read_now(session_id uuid, loc uuid, conn uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  UPDATE bm.tank_gauge_connections r SET read_requested_at = clock_timestamp()
   WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn AND r.state = 'on';
  IF NOT FOUND THEN RAISE EXCEPTION 'The connection is not on' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_off'; END IF;
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'read_now', c.actor_id);
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

CREATE FUNCTION bm.tank_gauge_pairing_code(session_id uuid, loc uuid, conn uuid, hash text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.tank_gauge_connections%ROWTYPE; until timestamptz := clock_timestamp() + interval '30 minutes';
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  IF x.state = 'off' OR x.method NOT IN ('network', 'serial') THEN
    RAISE EXCEPTION 'This way of connecting has no store computer' USING ERRCODE = 'BM409', CONSTRAINT = 'tank_gauge_off';
  END IF;
  UPDATE bm.tank_gauge_pairing_codes p SET withdrawn_at = clock_timestamp()
   WHERE p.tenant_id = c.tenant_id AND p.connection_id = conn AND p.used_at IS NULL AND p.withdrawn_at IS NULL;
  INSERT INTO bm.tank_gauge_pairing_codes (code_hash, tenant_id, connection_id, created_by, expires_at) VALUES (hash, c.tenant_id, conn, c.actor_id, until);
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, kind, by_user) VALUES (c.tenant_id, conn, 'code', c.actor_id);
  RETURN jsonb_build_object('expires_at', until);
END $function$;

CREATE FUNCTION bm.tank_gauge_remove_device(session_id uuid, loc uuid, conn uuid, device uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; n text;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  UPDATE bm.tank_gauge_devices v SET revoked_at = clock_timestamp(), revoked_by = c.actor_id
    FROM bm.tank_gauge_connections r
   WHERE v.tenant_id = c.tenant_id AND v.id = device AND v.connection_id = conn AND v.revoked_at IS NULL
     AND r.tenant_id = v.tenant_id AND r.id = v.connection_id AND r.location_id = loc
  RETURNING v.name INTO n;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind, detail, by_user) VALUES (c.tenant_id, conn, device, 'removed', n, c.actor_id);
  RETURN bm.tank_gauge_page_json(c.tenant_id, loc);
END $function$;

CREATE FUNCTION bm.tank_gauge_secrets_enc(session_id uuid, loc uuid, conn uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; enc text;
BEGIN
  SELECT * INTO c FROM bm.tank_gauge_ctx(session_id, loc);
  SELECT r.secrets_enc INTO enc FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.id = conn;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_access'; END IF;
  RETURN enc;
END $function$;

-- --- Saving a reading (store computer or server) ---------------------------------------------------------------------

-- reading: {read_local, tanks: [{tank, product_code, delivery_in_progress, leak_test_in_progress, invalid_height, volume,
--   tc_volume, ullage, height, water, temperature, water_volume}], deliveries: [{tank, started_local, ended_local,
--   start_volume, ... end_height}], alarms: [{tank, code, name, serious}] | null}. problem: what could not be read, or null.
CREATE FUNCTION bm.tank_gauge_store(t uuid, conn uuid, device uuid, reading jsonb, problem text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.tank_gauge_connections%ROWTYPE; l bm.locations%ROWTYPE; item jsonb; now_ts timestamptz := date_trunc('second', clock_timestamp());
  first boolean; tanks integer := 0; added integer := 0; raised integer := 0; n integer; local_at timestamp; alarm uuid; reported jsonb;
  num constant text[] := ARRAY['volume', 'tc_volume', 'ullage', 'height', 'water', 'temperature', 'water_volume'];
BEGIN
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = t AND r.id = conn FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Tank gauge unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_device'; END IF;
  SELECT * INTO l FROM bm.locations WHERE tenant_id = x.tenant_id AND id = x.location_id;
  IF reading IS NULL OR jsonb_typeof(reading) <> 'object' OR jsonb_typeof(COALESCE(reading->'tanks', '[]'::jsonb)) <> 'array'
     OR jsonb_array_length(COALESCE(reading->'tanks', '[]'::jsonb)) > 99 OR jsonb_array_length(COALESCE(reading->'deliveries', '[]'::jsonb)) > 2000
     OR (reading->'alarms' IS NOT NULL AND jsonb_typeof(reading->'alarms') NOT IN ('array', 'null')) THEN
    RAISE EXCEPTION 'Invalid reading' USING ERRCODE = 'BM422', CONSTRAINT = 'tank_gauge_reading';
  END IF;
  first := x.last_read_at IS NULL;
  FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(reading->'tanks', '[]'::jsonb)) LOOP
    INSERT INTO bm.tank_gauge_tanks AS k (tenant_id, connection_id, tank, product_code, read_at, volume, tc_volume, ullage, height, water, temperature,
      water_volume, delivery_in_progress, leak_test_in_progress, invalid_height)
    VALUES (t, conn, (item->>'tank')::smallint, left(COALESCE(item->>'product_code', '?'), 1), now_ts, (item->>'volume')::numeric, (item->>'tc_volume')::numeric,
      (item->>'ullage')::numeric, (item->>'height')::numeric, (item->>'water')::numeric, (item->>'temperature')::numeric, (item->>'water_volume')::numeric,
      COALESCE((item->>'delivery_in_progress')::boolean, false), COALESCE((item->>'leak_test_in_progress')::boolean, false), COALESCE((item->>'invalid_height')::boolean, false))
    ON CONFLICT (tenant_id, connection_id, tank) DO UPDATE SET product_code = EXCLUDED.product_code, read_at = EXCLUDED.read_at, volume = EXCLUDED.volume,
      tc_volume = EXCLUDED.tc_volume, ullage = EXCLUDED.ullage, height = EXCLUDED.height, water = EXCLUDED.water, temperature = EXCLUDED.temperature,
      water_volume = EXCLUDED.water_volume, delivery_in_progress = EXCLUDED.delivery_in_progress, leak_test_in_progress = EXCLUDED.leak_test_in_progress,
      invalid_height = EXCLUDED.invalid_height;
    INSERT INTO bm.tank_gauge_readings (tenant_id, connection_id, tank, read_at, console_local, volume, tc_volume, ullage, height, water, temperature, water_volume)
    VALUES (t, conn, (item->>'tank')::smallint, now_ts, NULLIF(reading->>'read_local', '')::timestamp, (item->>'volume')::numeric, (item->>'tc_volume')::numeric,
      (item->>'ullage')::numeric, (item->>'height')::numeric, (item->>'water')::numeric, (item->>'temperature')::numeric, (item->>'water_volume')::numeric)
    ON CONFLICT DO NOTHING;
    tanks := tanks + 1;
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(COALESCE(reading->'deliveries', '[]'::jsonb)) LOOP
    local_at := (item->>'started_local')::timestamp;
    INSERT INTO bm.tank_gauge_deliveries (tenant_id, connection_id, location_id, tank, product, started_at, ended_at, business_date,
      start_volume, end_volume, start_tc_volume, end_tc_volume, start_water, end_water, start_temperature, end_temperature, start_height, end_height)
    VALUES (t, conn, x.location_id, (item->>'tank')::smallint,
      (SELECT k.product FROM bm.tank_gauge_tanks k WHERE k.tenant_id = t AND k.connection_id = conn AND k.tank = (item->>'tank')::smallint),
      local_at AT TIME ZONE l.timezone, (item->>'ended_local')::timestamp AT TIME ZONE l.timezone,
      (local_at - (l.business_day_cutoff - time '00:00'))::date,
      (item->>'start_volume')::numeric, (item->>'end_volume')::numeric, (item->>'start_tc_volume')::numeric, (item->>'end_tc_volume')::numeric,
      (item->>'start_water')::numeric, (item->>'end_water')::numeric, (item->>'start_temperature')::numeric, (item->>'end_temperature')::numeric,
      (item->>'start_height')::numeric, (item->>'end_height')::numeric)
    ON CONFLICT (tenant_id, connection_id, tank, started_at) DO NOTHING;
    GET DIAGNOSTICS n = ROW_COUNT; added := added + n;
  END LOOP;
  reported := reading->'alarms';
  IF reported IS NOT NULL AND jsonb_typeof(reported) = 'array' THEN
    FOR item IN SELECT value FROM jsonb_array_elements(reported) LOOP
      UPDATE bm.tank_gauge_alarms a SET last_seen_at = now_ts
       WHERE a.tenant_id = t AND a.connection_id = conn AND a.tank = (item->>'tank')::smallint AND a.code = (item->>'code')::smallint AND a.cleared_at IS NULL;
      GET DIAGNOSTICS n = ROW_COUNT;
      IF n = 0 THEN
        INSERT INTO bm.tank_gauge_alarms (tenant_id, connection_id, location_id, tank, code, name, serious, first_seen_at, last_seen_at)
        VALUES (t, conn, x.location_id, (item->>'tank')::smallint, (item->>'code')::smallint, left(btrim(item->>'name'), 80),
          COALESCE((item->>'serious')::boolean, true), now_ts, now_ts)
        RETURNING id INTO alarm;
        IF COALESCE((item->>'serious')::boolean, true) AND x.state = 'on' THEN
          PERFORM bm.notification_fanout(t, x.location_id, 'tank-alarm:' || alarm::text, NULL, 'tank_gauge_alarm', 'tank_gauge_alarm', alarm,
            jsonb_build_object('kind', 'system'));
          raised := raised + 1;
        END IF;
      END IF;
    END LOOP;
    UPDATE bm.tank_gauge_alarms a SET cleared_at = now_ts
     WHERE a.tenant_id = t AND a.connection_id = conn AND a.cleared_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(reported) r WHERE (r.value->>'tank')::smallint = a.tank AND (r.value->>'code')::smallint = a.code);
  END IF;
  UPDATE bm.tank_gauge_connections r SET last_attempt_at = now_ts,
         last_read_at = CASE WHEN tanks > 0 THEN now_ts ELSE r.last_read_at END,
         last_problem = NULLIF(left(btrim(COALESCE(problem, '')), 300), ''),
         read_requested_at = NULL, lease_token = NULL, lease_until = NULL
   WHERE r.tenant_id = t AND r.id = conn;
  IF first AND tanks > 0 THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (t, conn, device, 'first_reading', format('%s tank(s)', tanks));
  END IF;
  IF NULLIF(btrim(COALESCE(problem, '')), '') IS NOT NULL AND x.last_problem IS DISTINCT FROM left(btrim(problem), 300) THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (t, conn, device, 'problem', left(btrim(problem), 300));
  ELSIF NULLIF(btrim(COALESCE(problem, '')), '') IS NULL AND x.last_problem IS NOT NULL THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind) VALUES (t, conn, device, 'recovered');
  END IF;
  RETURN jsonb_build_object('state', x.state, 'tanks', tanks, 'deliveries_added', added, 'alarms_raised', raised);
END $function$;

-- --- The store computer (no session: its device key, hashed by the app) ----------------------------------------------

CREATE FUNCTION bm.tank_gauge_pair(code text, token text, device_name text, version text, os text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p bm.tank_gauge_pairing_codes%ROWTYPE; x bm.tank_gauge_connections%ROWTYPE; dev uuid;
BEGIN
  SELECT * INTO p FROM bm.tank_gauge_pairing_codes WHERE code_hash = code FOR UPDATE;
  IF NOT FOUND OR p.used_at IS NOT NULL OR p.withdrawn_at IS NOT NULL OR p.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'Pairing code not accepted' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_pairing';
  END IF;
  PERFORM set_config('app.tenant_id', p.tenant_id::text, true);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = p.tenant_id AND r.id = p.connection_id FOR UPDATE;
  IF x.state = 'off' OR x.method NOT IN ('network', 'serial') THEN
    RAISE EXCEPTION 'Pairing code not accepted' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_pairing';
  END IF;
  UPDATE bm.tank_gauge_pairing_codes SET used_at = clock_timestamp() WHERE code_hash = code;
  INSERT INTO bm.tank_gauge_devices (tenant_id, connection_id, token_hash, name, agent_version, platform, paired_by)
  VALUES (p.tenant_id, p.connection_id, token, left(btrim(device_name), 80), version, left(os, 60), p.created_by)
  RETURNING id INTO dev;
  INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (p.tenant_id, p.connection_id, dev, 'paired', left(btrim(device_name), 80));
  RETURN jsonb_build_object('device_id', dev, 'connection_id', x.id, 'gauge', x.gauge,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = x.tenant_id AND l.id = x.location_id));
END $function$;

CREATE FUNCTION bm.tank_gauge_device(token text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.tank_gauge_devices%ROWTYPE; x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  SELECT * INTO v FROM bm.tank_gauge_devices WHERE token_hash = token;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.tank_gauge_devices SET last_seen_at = clock_timestamp() WHERE tenant_id = v.tenant_id AND id = v.id;
  RETURN jsonb_build_object('device_id', v.id, 'connection_id', x.id, 'gauge', x.gauge, 'model', x.model, 'method', x.method, 'state', x.state,
    'settings', x.settings, 'secrets_enc', x.secrets_enc, 'read_now', x.read_requested_at IS NOT NULL,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = x.tenant_id AND l.id = x.location_id));
END $function$;

CREATE FUNCTION bm.tank_gauge_heartbeat(token text, version text, status jsonb, problem text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.tank_gauge_devices%ROWTYPE; x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  SELECT * INTO v FROM bm.tank_gauge_devices WHERE token_hash = token FOR UPDATE;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.tank_gauge_devices SET last_seen_at = clock_timestamp(), agent_version = version, last_status = status, last_error = problem
   WHERE tenant_id = v.tenant_id AND id = v.id;
  IF problem IS NOT NULL AND v.last_error IS DISTINCT FROM problem THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind, detail) VALUES (v.tenant_id, v.connection_id, v.id, 'problem', problem);
  ELSIF problem IS NULL AND v.last_error IS NOT NULL THEN
    INSERT INTO bm.tank_gauge_activity (tenant_id, connection_id, device_id, kind) VALUES (v.tenant_id, v.connection_id, v.id, 'recovered');
  END IF;
  RETURN jsonb_build_object('state', x.state, 'read_now', x.read_requested_at IS NOT NULL);
END $function$;

-- A reading from the store computer. Paused or switched-off connections accept nothing.
CREATE FUNCTION bm.tank_gauge_receive(token text, reading jsonb, problem text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v bm.tank_gauge_devices%ROWTYPE; x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  SELECT * INTO v FROM bm.tank_gauge_devices WHERE token_hash = token;
  IF NOT FOUND OR v.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Device not recognized' USING ERRCODE = 'BM404', CONSTRAINT = 'tank_gauge_device';
  END IF;
  PERFORM set_config('app.tenant_id', v.tenant_id::text, true);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = v.tenant_id AND r.id = v.connection_id;
  UPDATE bm.tank_gauge_devices SET last_seen_at = clock_timestamp() WHERE tenant_id = v.tenant_id AND id = v.id;
  IF x.state <> 'on' OR x.method NOT IN ('network', 'serial') THEN
    RETURN jsonb_build_object('state', x.state, 'tanks', 0, 'deliveries_added', 0, 'alarms_raised', 0);
  END IF;
  RETURN bm.tank_gauge_store(v.tenant_id, v.connection_id, v.id, reading, problem);
END $function$;

-- --- The server (worker): gauges reached through a secure tunnel ----------------------------------------------------

-- Claim one tunnel connection that is due (its read interval passed, or "Read now" was pressed).
CREATE FUNCTION bm.tank_gauge_server_claim(lease_seconds integer)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.tank_gauge_connections%ROWTYPE; token uuid := gen_random_uuid();
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  IF lease_seconds IS NULL OR lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'Invalid lease' USING ERRCODE = '22023'; END IF;
  SELECT * INTO x FROM bm.tank_gauge_connections r
   WHERE r.method = 'tunnel' AND r.state = 'on' AND r.tunnel_address IS NOT NULL
     AND (r.lease_until IS NULL OR r.lease_until < clock_timestamp())
     AND (r.read_requested_at IS NOT NULL OR r.last_attempt_at IS NULL
       OR r.last_attempt_at + make_interval(secs => LEAST(GREATEST(COALESCE((r.settings->>'poll_seconds')::integer, 300), 60), 3600)) <= clock_timestamp())
   ORDER BY r.read_requested_at NULLS LAST, r.last_attempt_at NULLS FIRST LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'idle'); END IF;
  UPDATE bm.tank_gauge_connections r SET lease_token = token, lease_until = clock_timestamp() + lease_seconds * interval '1 second'
   WHERE r.tenant_id = x.tenant_id AND r.id = x.id;
  RETURN jsonb_build_object('status', 'claimed', 'tenant_id', x.tenant_id, 'connection_id', x.id, 'token', token, 'gauge', x.gauge, 'model', x.model,
    'address', host(x.tunnel_address), 'settings', x.settings, 'secrets_enc', x.secrets_enc);
END $function$;

CREATE FUNCTION bm.tank_gauge_server_settle(t uuid, conn uuid, token uuid, reading jsonb, problem text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = t AND r.id = conn AND r.lease_token = token FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'stale'); END IF;
  PERFORM set_config('app.tenant_id', t::text, true);
  IF x.state <> 'on' OR x.method <> 'tunnel' THEN
    UPDATE bm.tank_gauge_connections r SET lease_token = NULL, lease_until = NULL WHERE r.tenant_id = t AND r.id = conn;
    RETURN jsonb_build_object('status', 'stale');
  END IF;
  RETURN jsonb_build_object('status', 'settled') || bm.tank_gauge_store(t, conn, NULL, COALESCE(reading, '{}'::jsonb), problem);
END $function$;

-- --- The Fuel page (anyone who sees Fuel at the location) ------------------------------------------------------------

-- Live levels, the gauge's deliveries of the last 14 business days next to what staff entered, and open alarms.
CREATE FUNCTION bm.tank_gauge_live(session_id uuid, loc uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; x bm.tank_gauge_connections%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.fuel_ledger_ctx(session_id, loc, false);
  SELECT * INTO x FROM bm.tank_gauge_connections r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.state <> 'off';
  IF NOT FOUND THEN RETURN jsonb_build_object('connected', false, 'can_manage', c.manage); END IF;
  RETURN jsonb_build_object('connected', true, 'can_manage', c.manage, 'state', x.state, 'method', x.method, 'label', x.label,
    'last_read_at', x.last_read_at, 'last_problem', x.last_problem,
    'tanks', COALESCE((SELECT jsonb_agg(jsonb_build_object('tank', k.tank, 'product', k.product, 'label', k.label, 'read_at', k.read_at,
        'volume', k.volume, 'tc_volume', k.tc_volume, 'ullage', k.ullage, 'height', k.height, 'water', k.water, 'temperature', k.temperature,
        'delivery_in_progress', k.delivery_in_progress) ORDER BY k.tank)
      FROM bm.tank_gauge_tanks k WHERE k.tenant_id = c.tenant_id AND k.connection_id = x.id), '[]'::jsonb),
    'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', d.id, 'tank', d.tank, 'product', COALESCE(d.product, k.product),
        'started_at', d.started_at, 'ended_at', d.ended_at, 'business_date', d.business_date,
        'gallons', CASE WHEN d.end_volume IS NOT NULL AND d.start_volume IS NOT NULL THEN d.end_volume - d.start_volume END,
        'entered', (SELECT sum(f.net) FROM bm.fuel_ledger_deliveries f WHERE f.tenant_id = c.tenant_id AND f.location_id = loc AND f.status = 'active'
          AND f.business_date = d.business_date AND f.product = COALESCE(d.product, k.product))) ORDER BY d.started_at DESC)
      FROM bm.tank_gauge_deliveries d LEFT JOIN bm.tank_gauge_tanks k ON k.tenant_id = d.tenant_id AND k.connection_id = d.connection_id AND k.tank = d.tank
      WHERE d.tenant_id = c.tenant_id AND d.connection_id = x.id AND d.business_date >= c.today - 14), '[]'::jsonb),
    'alarms', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'tank', a.tank, 'product', k.product, 'code', a.code, 'name', a.name,
        'serious', a.serious, 'first_seen_at', a.first_seen_at) ORDER BY a.serious DESC, a.first_seen_at DESC)
      FROM bm.tank_gauge_alarms a LEFT JOIN bm.tank_gauge_tanks k ON k.tenant_id = a.tenant_id AND k.connection_id = a.connection_id AND k.tank = a.tank
      WHERE a.tenant_id = c.tenant_id AND a.connection_id = x.id AND a.cleared_at IS NULL), '[]'::jsonb));
END $function$;

-- --- Notices: a serious tank alarm --------------------------------------------------------------------------------

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK(kind IN(
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure','schedule_change','import',
  'owner_confirmation','report_replaced','pos_report_due','pos_report_missing','cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing','pos_rescan','license_expiry','tank_gauge_alarm'));

-- Owners, partners and the managers who run the station's operations.
CREATE FUNCTION bm.tank_gauge_alarm_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = n.tenant_id AND m.id = n.recipient_id AND m.status = 'active'
      AND (m.role IN ('primary_owner', 'partner') OR (m.role = 'manager' AND bm.manager_runs_store(n.tenant_id, m.id, n.location_id, 'operations'))))
    AND EXISTS (SELECT 1 FROM bm.tank_gauge_alarms a WHERE a.tenant_id = n.tenant_id AND a.id = n.target_id AND a.location_id = n.location_id)
$$;
ALTER FUNCTION bm.notification_allowed(bm.notification_inbox) RENAME TO notification_allowed_before_tank_gauges;
CREATE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_gauge_alarm' THEN RETURN bm.notification_allowed_before_tank_gauges(n); END IF;
  RETURN bm.tank_gauge_alarm_allowed(n);
END $$;
ALTER FUNCTION bm.notification_visible(bm.notification_inbox) RENAME TO notification_visible_before_tank_gauges;
CREATE FUNCTION bm.notification_visible(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_gauge_alarm' THEN RETURN bm.notification_visible_before_tank_gauges(n); END IF;
  RETURN bm.tank_gauge_alarm_allowed(n);
END $$;
ALTER FUNCTION bm.notification_done(bm.notification_inbox) RENAME TO notification_done_before_tank_gauges;
CREATE FUNCTION bm.notification_done(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind <> 'tank_gauge_alarm' THEN RETURN bm.notification_done_before_tank_gauges(n); END IF;
  RETURN EXISTS (SELECT 1 FROM bm.tank_gauge_alarms a WHERE a.tenant_id = n.tenant_id AND a.id = n.target_id AND a.cleared_at IS NOT NULL);
END $$;
ALTER FUNCTION bm.notification_action_kinds() RENAME TO notification_action_kinds_before_tank_gauges;
CREATE FUNCTION bm.notification_action_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT bm.notification_action_kinds_before_tank_gauges() || ARRAY['tank_gauge_alarm']
$$;
ALTER FUNCTION bm.notification_project(bm.notification_inbox) RENAME TO notification_project_before_tank_gauges;
CREATE FUNCTION bm.notification_project(n bm.notification_inbox) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE a bm.tank_gauge_alarms%ROWTYPE; loc_name text; product text; tank_name text;
BEGIN
  IF n.kind <> 'tank_gauge_alarm' THEN RETURN bm.notification_project_before_tank_gauges(n); END IF;
  SELECT * INTO a FROM bm.tank_gauge_alarms WHERE tenant_id = n.tenant_id AND id = n.target_id;
  SELECT x.name INTO loc_name FROM bm.locations x WHERE x.tenant_id = n.tenant_id AND x.id = n.location_id;
  SELECT CASE k.product WHEN 'regular' THEN 'Regular' WHEN 'mid' THEN 'Mid-grade' WHEN 'premium' THEN 'Premium' WHEN 'diesel' THEN 'Diesel' END,
         COALESCE(k.label, 'Tank ' || a.tank::text)
    INTO product, tank_name
    FROM bm.tank_gauge_tanks k WHERE k.tenant_id = a.tenant_id AND k.connection_id = a.connection_id AND k.tank = a.tank;
  tank_name := COALESCE(tank_name, CASE WHEN a.tank = 0 THEN 'System' ELSE 'Tank ' || a.tank::text END);
  RETURN jsonb_build_object('id', n.id, 'created_at', bm.operations_utc_text(n.created_at), 'kind', n.kind, 'title', 'Tank gauge alarm', 'read', n.read,
    'target_id', n.target_id, 'station', loc_name, 'who', 'Tank gauge',
    'summary_line', concat_ws(' · ', loc_name, tank_name || COALESCE(' (' || product || ')', ''), a.name),
    'details', jsonb_build_array(jsonb_build_object('label', 'Tank', 'value', tank_name || COALESCE(' (' || product || ')', '')),
      jsonb_build_object('label', 'Alarm', 'value', a.name),
      jsonb_build_object('label', 'Since', 'value', to_char(a.first_seen_at AT TIME ZONE (SELECT x.timezone FROM bm.locations x
        WHERE x.tenant_id = n.tenant_id AND x.id = n.location_id), 'Mon DD HH12:MI AM'))));
END $$;
ALTER FUNCTION bm.notification_detail(uuid, uuid, boolean) RENAME TO notification_detail_before_tank_gauges;
CREATE FUNCTION bm.notification_detail(sid uuid, notification uuid, read_state boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n bm.notification_inbox%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.notification_context(sid);
  SELECT * INTO n FROM bm.notification_inbox WHERE tenant_id = c.tenant_id AND recipient_id = c.membership_id AND id = notification FOR UPDATE;
  IF NOT FOUND OR NOT bm.notification_visible(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE = 'BM404'; END IF;
  IF n.kind <> 'tank_gauge_alarm' THEN RETURN bm.notification_detail_before_tank_gauges(sid, notification, read_state); END IF;
  IF read_state IS NOT NULL THEN
    UPDATE bm.notification_inbox SET read = read_state, read_at = CASE WHEN read_state THEN clock_timestamp() END WHERE tenant_id = n.tenant_id AND id = n.id;
    n.read := read_state;
  END IF;
  RETURN bm.notification_project(n) || jsonb_build_object('done', bm.notification_done(n), 'action', true,
    'href', '/operations?location=' || n.location_id::text || '&module=fuel');
END $$;

DO $own$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'bm' AND (p.proname LIKE 'tank_gauge_%' OR p.proname IN ('notification_allowed', 'notification_visible', 'notification_done',
      'notification_project', 'notification_detail', 'notification_action_kinds')) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f.signature);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.tank_gauge_read(uuid, uuid), bm.tank_gauge_create(uuid, uuid, text, text, text, text, jsonb, text, text[]),
  bm.tank_gauge_save(uuid, uuid, uuid, integer, text, text, text, jsonb, text, text[], text), bm.tank_gauge_tanks_save(uuid, uuid, uuid, jsonb),
  bm.tank_gauge_read_now(uuid, uuid, uuid), bm.tank_gauge_pairing_code(uuid, uuid, uuid, text), bm.tank_gauge_remove_device(uuid, uuid, uuid, uuid),
  bm.tank_gauge_secrets_enc(uuid, uuid, uuid), bm.tank_gauge_pair(text, text, text, text, text), bm.tank_gauge_device(text),
  bm.tank_gauge_heartbeat(text, text, jsonb, text), bm.tank_gauge_receive(text, jsonb, text), bm.tank_gauge_live(uuid, uuid),
  bm.notification_detail(uuid, uuid, boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.tank_gauge_server_claim(integer), bm.tank_gauge_server_settle(uuid, uuid, uuid, jsonb, text) TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

-- Customer portability: every new table is classified. Codes, keys, encrypted passwords and worker leases are excluded.
INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'tank_gauge_connections', ARRAY['tenant_id','id','location_id','gauge','model','method','label','state','settings','secrets_enc','secret_names','tunnel_address',
    'read_requested_at','last_attempt_at','last_read_at','last_problem','lease_token','lease_until','version','created_by','created_at','updated_by','updated_at']::text[],
    'tenant', NULL, ARRAY['secrets_enc','lease_token','lease_until']::text[], 'Tank gauge connection settings and status; encrypted passwords and worker leases excluded.'),
  ('bm', 'tank_gauge_pairing_codes', ARRAY['code_hash','tenant_id','connection_id','created_by','created_at','expires_at','used_at','withdrawn_at']::text[],
    'tenant', NULL, ARRAY['code_hash']::text[], 'Pairing code history without the code hashes.'),
  ('bm', 'tank_gauge_devices', ARRAY['tenant_id','id','connection_id','token_hash','name','agent_version','platform','paired_at','paired_by','last_seen_at','last_status',
    'last_error','revoked_at','revoked_by']::text[], 'tenant', NULL, ARRAY['token_hash']::text[], 'Store computers that read the tank gauge, without their key hashes.'),
  ('bm', 'tank_gauge_activity', ARRAY['tenant_id','id','connection_id','device_id','at','kind','detail','by_user']::text[], 'tenant', NULL, ARRAY[]::text[],
    'Tank gauge connection history.'),
  ('bm', 'tank_gauge_tanks', ARRAY['tenant_id','connection_id','tank','product_code','product','label','read_at','volume','tc_volume','ullage','height','water',
    'temperature','water_volume','delivery_in_progress','leak_test_in_progress','invalid_height','first_seen_at']::text[], 'tenant', NULL, ARRAY[]::text[],
    'Tanks, their grades and their latest reading.'),
  ('bm', 'tank_gauge_readings', ARRAY['tenant_id','connection_id','tank','read_at','console_local','volume','tc_volume','ullage','height','water','temperature',
    'water_volume']::text[], 'tenant', NULL, ARRAY[]::text[], 'Every tank reading.'),
  ('bm', 'tank_gauge_deliveries', ARRAY['tenant_id','id','connection_id','location_id','tank','product','started_at','ended_at','business_date','start_volume',
    'end_volume','start_tc_volume','end_tc_volume','start_water','end_water','start_temperature','end_temperature','start_height','end_height','received_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Deliveries the tank gauge detected.'),
  ('bm', 'tank_gauge_alarms', ARRAY['tenant_id','id','connection_id','location_id','tank','code','name','serious','first_seen_at','last_seen_at','cleared_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Tank gauge alarms from first seen to cleared.');
DO $tank_export$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['tank_gauge_connections', 'tank_gauge_pairing_codes', 'tank_gauge_devices', 'tank_gauge_activity', 'tank_gauge_tanks',
    'tank_gauge_readings', 'tank_gauge_deliveries', 'tank_gauge_alarms'] LOOP
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', table_name);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)', table_name);
  END LOOP;
END $tank_export$;
