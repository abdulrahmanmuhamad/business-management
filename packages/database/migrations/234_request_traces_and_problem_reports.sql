-- FX-02 / OP-04 (UX-07, SA-04): one request context per API attempt and a technical problem report that resolves to it.
--
-- bm.request_traces: one row per kept attempt (every mutation; failed, aborted, conflict, rate-limited or slow reads).
--   Technical metadata only: the attempt reference (x-bm-request-id), method, route template with identifiers replaced,
--   status, duration, release and a SHA-256 of the idempotency key. No tenant data, query string, body, cookie, OTP,
--   file path, rate or amount. The attempt reference is per network attempt; the financial command keeps its own
--   stable key across attempts (the hash links attempts of one command).
-- bm.problem_reports: "Report a problem" from a signed-in person: attempt reference(s), route template, version and a
--   short description. Tenant/location scope is recorded only from the server-resolved session context, never from
--   the client. No financial payload or screenshot is attached.
--
-- Grants: bm_app may only call bm.request_trace_record and bm.problem_report_create. Reading is only through
-- bm.request_trace_lookup / bm.problem_reports_recent, which require an active platform administrator with a fresh
-- OTP/passkey session (same rule as bm.dashboard_technical). Business data stays behind support grants (unchanged).
-- Retention: traces older than 30 days are removed by the insert function, at most 50 rows per call, using the
-- recorded_at index; problem reports are kept (they are the support record).
-- Locking: inserts only; no row locks on business tables. Upgrade: additive; no existing object changes.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.request_traces (
  request_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  method text NOT NULL CHECK (method IN ('GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS')),
  route text NOT NULL CHECK (length(route) BETWEEN 1 AND 300 AND route LIKE '/api/%' AND route !~ '[?#]'),
  status integer NOT NULL CHECK (status BETWEEN 0 AND 599),
  duration_ms integer NOT NULL CHECK (duration_ms >= 0),
  outcome text NOT NULL CHECK (outcome IN ('completed','aborted')),
  release text CHECK (release IS NULL OR release ~ '^[0-9a-f]{40}$'),
  idempotency_key_sha256 text CHECK (idempotency_key_sha256 IS NULL OR idempotency_key_sha256 ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (request_id, recorded_at)
);
CREATE INDEX request_traces_recorded_idx ON bm.request_traces (recorded_at);
CREATE INDEX request_traces_key_idx ON bm.request_traces (idempotency_key_sha256) WHERE idempotency_key_sha256 IS NOT NULL;
ALTER TABLE bm.request_traces OWNER TO bm_queue_executor;
ALTER TABLE bm.request_traces ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.request_traces FORCE ROW LEVEL SECURITY;
CREATE POLICY request_traces_executor ON bm.request_traces TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.request_traces FROM PUBLIC;

CREATE TABLE bm.problem_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reporter_user_id uuid NOT NULL,
  tenant_id uuid,
  location_id uuid,
  request_ids uuid[] NOT NULL DEFAULT '{}' CHECK (cardinality(request_ids) <= 5),
  idempotency_key_sha256 text CHECK (idempotency_key_sha256 IS NULL OR idempotency_key_sha256 ~ '^[0-9a-f]{64}$'),
  route text CHECK (route IS NULL OR (length(route) <= 300 AND route ~ '^/[A-Za-z0-9/_:.-]*$')),
  observed_status integer CHECK (observed_status IS NULL OR observed_status BETWEEN 0 AND 599),
  app_version text CHECK (app_version IS NULL OR app_version ~ '^[0-9a-f]{7,40}$|^unknown$'),
  description text NOT NULL CHECK (length(btrim(description)) BETWEEN 3 AND 500)
);
CREATE INDEX problem_reports_created_idx ON bm.problem_reports (created_at DESC);
ALTER TABLE bm.problem_reports OWNER TO bm_queue_executor;
ALTER TABLE bm.problem_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.problem_reports FORCE ROW LEVEL SECURITY;
CREATE POLICY problem_reports_executor ON bm.problem_reports TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.problem_reports FROM PUBLIC;

CREATE FUNCTION bm.request_trace_record(p_request_id uuid, p_method text, p_route text, p_status integer, p_duration_ms integer,
  p_outcome text, p_release text, p_key_sha256 text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  INSERT INTO bm.request_traces (request_id, method, route, status, duration_ms, outcome, release, idempotency_key_sha256)
  VALUES (p_request_id, p_method, p_route, p_status, p_duration_ms, p_outcome, p_release, p_key_sha256);
  DELETE FROM bm.request_traces t USING (
    SELECT request_id, recorded_at FROM bm.request_traces WHERE recorded_at < clock_timestamp() - interval '30 days'
     ORDER BY recorded_at LIMIT 50) old
   WHERE t.request_id = old.request_id AND t.recorded_at = old.recorded_at;
END $function$;

-- The caller must be an active platform administrator with a fresh first-factor session (bm.dashboard_technical rule).
CREATE FUNCTION bm.platform_operator_check(sid uuid) RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid;
BEGIN
  SELECT u.id INTO who FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm_auth.platform_administrators a ON a.user_id = u.id AND a.status = 'active'
   WHERE s.id = sid AND s.expires_at > clock_timestamp() AND s.auth_method IN ('email_otp','passkey') AND s.authenticated_at <= clock_timestamp();
  IF who IS NULL THEN RAISE EXCEPTION 'Technical status unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN who;
END $function$;

-- Attempts by reference, or every attempt of one command by its idempotency-key hash. Technical metadata only.
CREATE FUNCTION bm.request_trace_lookup(sid uuid, p_request_id uuid, p_key_sha256 text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE rows jsonb;
BEGIN
  PERFORM bm.platform_operator_check(sid);
  IF p_request_id IS NULL AND (p_key_sha256 IS NULL OR p_key_sha256 !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'A reference is required' USING ERRCODE = '22023';
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('request_id', t.request_id, 'recorded_at', t.recorded_at, 'method', t.method,
           'route', t.route, 'status', t.status, 'duration_ms', t.duration_ms, 'outcome', t.outcome, 'release', t.release,
           'idempotency_key_sha256', t.idempotency_key_sha256) ORDER BY t.recorded_at), '[]'::jsonb)
    INTO rows
    FROM (SELECT * FROM bm.request_traces
           WHERE (p_request_id IS NOT NULL AND request_id = p_request_id)
              OR (p_key_sha256 IS NOT NULL AND idempotency_key_sha256 = p_key_sha256)
           ORDER BY recorded_at DESC LIMIT 50) t;
  RETURN jsonb_build_object('items', rows);
END $function$;

-- A signed-in person reports a problem. Scope comes from the session's server-resolved selection only.
CREATE FUNCTION bm.problem_report_create(sid uuid, p_location_id uuid, p_request_ids uuid[], p_key_sha256 text, p_route text,
  p_observed_status integer, p_app_version text, p_description text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; tenant uuid; loc uuid; created uuid; recent integer;
BEGIN
  SELECT s.user_id, s.selected_tenant_id INTO who, tenant FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
   WHERE s.id = sid AND s.expires_at > clock_timestamp();
  IF who IS NULL THEN RAISE EXCEPTION 'Sign in again' USING ERRCODE = 'BM401'; END IF;
  -- A location is recorded only when the person is a current member of that tenant and the location belongs to it.
  IF tenant IS NOT NULL AND p_location_id IS NOT NULL THEN
    SELECT l.id INTO loc FROM bm.locations l JOIN bm.tenant_memberships m ON m.tenant_id = l.tenant_id AND m.user_id = who AND m.status = 'active'
     WHERE l.tenant_id = tenant AND l.id = p_location_id;
  END IF;
  IF tenant IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = tenant AND m.user_id = who AND m.status = 'active') THEN
    tenant := NULL; loc := NULL;
  END IF;
  SELECT count(*) INTO recent FROM bm.problem_reports WHERE reporter_user_id = who AND created_at > clock_timestamp() - interval '1 hour';
  IF recent >= 10 THEN RAISE EXCEPTION 'Too many reports' USING ERRCODE = 'BM429'; END IF;
  INSERT INTO bm.problem_reports (reporter_user_id, tenant_id, location_id, request_ids, idempotency_key_sha256, route, observed_status, app_version, description)
  VALUES (who, tenant, loc, COALESCE(p_request_ids, '{}'), p_key_sha256, p_route, p_observed_status, p_app_version, btrim(p_description))
  RETURNING id INTO created;
  RETURN jsonb_build_object('id', created);
END $function$;

-- Recent reports for the technical page: identifiers, technical fields and the person's own words; no business data.
CREATE FUNCTION bm.problem_reports_recent(sid uuid, page_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE rows jsonb;
BEGIN
  PERFORM bm.platform_operator_check(sid);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', r.id, 'created_at', r.created_at, 'tenant_id', r.tenant_id, 'location_id', r.location_id,
           'request_ids', to_jsonb(r.request_ids), 'idempotency_key_sha256', r.idempotency_key_sha256, 'route', r.route,
           'observed_status', r.observed_status, 'app_version', r.app_version, 'description', r.description) ORDER BY r.created_at DESC), '[]'::jsonb)
    INTO rows
    FROM (SELECT * FROM bm.problem_reports ORDER BY created_at DESC LIMIT LEAST(GREATEST(COALESCE(page_limit, 20), 1), 50)) r;
  RETURN jsonb_build_object('items', rows);
END $function$;

DO $acl$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'bm' AND p.proname IN ('request_trace_record','platform_operator_check','request_trace_lookup','problem_report_create','problem_reports_recent') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.request_trace_record(uuid, text, text, integer, integer, text, text, text),
  bm.request_trace_lookup(uuid, uuid, text), bm.problem_report_create(uuid, uuid, uuid[], text, text, integer, text, text),
  bm.problem_reports_recent(uuid, integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
