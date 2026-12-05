-- FX-07 (UX-02): online drafts that survive reload, and prepared submission intents that make an uncertain financial
-- save recoverable with its ORIGINAL command.
--
-- bm.form_drafts: the author's own unsent typing for one form at one location and business day. Owner-only (the
-- session's user in the session's selected business), never another person's, never a posted record. Allowlisted
-- fields per form kind, string/boolean values only, 16 KiB at most. Optimistic revisions: a save names the revision it
-- replaces, so two tabs or devices cannot overwrite each other (no last-write-wins). Unsent drafts expire after 24 h;
-- expiry never touches posted records, their 36-hour correction window, receipts or audit history.
--
-- bm.submission_intents: before a financial command is sent, the client records its exact method, path, body and
-- idempotency key here. That is a preparation record, NOT a financial commit and not a receipt. After a lost response
-- or a reload, the author re-sends the SAME command with the SAME key: the canonical writer then either performs it once
-- or replays its stored response (bm.idempotency_records / module receipts, unchanged), rechecking current authority,
-- closed periods and correction limits on the way. A changed body under the same key refuses. While an intent for the
-- same form and location is unresolved, a different new intent refuses, so a second entry cannot be made before the
-- first one's effect is known. An identical intentional transaction made after the first is resolved uses a new key and
-- is a separate effect.
--
-- Authority: every function resolves the session; the business must be the session's selected one with an active
-- membership; a location must belong to it and the person must be its owner/partner or have an active assignment there.
-- When that stops being true, nothing is listed, read or resolved (no protected field is returned after revocation).
-- Grants: EXECUTE to bm_app; tables are executor-owned with FORCE RLS and no direct access. Locking: one row per call;
-- the unique keys serialize concurrent prepares from two tabs onto one intent. Upgrade: additive.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.form_drafts (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  location_id uuid NOT NULL,
  form_kind text NOT NULL,
  scope_key text NOT NULL CHECK (scope_key ~ '^[0-9A-Za-z:_-]{0,40}$'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 16384),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, form_kind, location_id, scope_key),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX form_drafts_expiry_idx ON bm.form_drafts (expires_at);
ALTER TABLE bm.form_drafts OWNER TO bm_queue_executor;
ALTER TABLE bm.form_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.form_drafts FORCE ROW LEVEL SECURITY;
CREATE POLICY form_drafts_executor ON bm.form_drafts TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.form_drafts FROM PUBLIC;

CREATE TABLE bm.submission_intents (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  location_id uuid NOT NULL,
  form_kind text NOT NULL,
  method text NOT NULL CHECK (method IN ('POST','PUT','PATCH','DELETE')),
  path text NOT NULL CHECK (length(path) <= 300 AND path ~ '^/api/v1/[A-Za-z0-9/_.-]+$'),
  body jsonb NOT NULL CHECK (octet_length(body::text) <= 65536),
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  -- The original request carried the person's large-amount confirmation; a re-send carries the same confirmation.
  confirm_large boolean NOT NULL DEFAULT false,
  state text NOT NULL DEFAULT 'prepared' CHECK (state IN ('prepared','confirmed','refused','dismissed')),
  last_status integer CHECK (last_status IS NULL OR last_status BETWEEN 0 AND 599),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, user_id, idempotency_key),
  CHECK ((state = 'prepared') = (resolved_at IS NULL)),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX submission_intents_open_idx ON bm.submission_intents (tenant_id, user_id) WHERE state = 'prepared';
ALTER TABLE bm.submission_intents OWNER TO bm_queue_executor;
ALTER TABLE bm.submission_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.submission_intents FORCE ROW LEVEL SECURITY;
CREATE POLICY submission_intents_executor ON bm.submission_intents TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.submission_intents FROM PUBLIC;

-- The fields each form may keep. A kind not listed here cannot be stored.
CREATE FUNCTION bm.form_draft_fields(kind text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE kind
    WHEN 'operations.safe-drop' THEN ARRAY['category','amount','occurred_at','notes']
    WHEN 'operations.payout' THEN ARRAY['purpose','method','amount','occurred_at','notes','vendor_id','other_name','invoice_number','check_number','pay_subject_id','pay_period_date']
    ELSE NULL END
$function$;

-- Session → (tenant, user, membership, role) for the session's selected business, or BM404.
CREATE FUNCTION bm.draft_actor(sid uuid) RETURNS TABLE (tenant_id uuid, user_id uuid, membership_id uuid, role text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  RETURN QUERY SELECT s.selected_tenant_id, s.user_id, m.id, m.role::text
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = sid AND s.selected_support_grant_id IS NULL AND s.selected_tenant_id IS NOT NULL
     AND s.authenticated_at <= clock_timestamp() AND clock_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
END $function$;

-- Whether this person may work at this location now (owner/partner, or an active assignment there).
CREATE FUNCTION bm.draft_location_allowed(t uuid, membership uuid, member_role text, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc)
     AND (member_role IN ('primary_owner','partner') OR EXISTS (
       SELECT 1 FROM bm.employee_location_assignments a JOIN bm.locations l ON l.tenant_id = a.tenant_id AND l.id = a.location_id
        WHERE a.tenant_id = t AND a.employee_membership_id = membership AND a.location_id = loc AND a.status = 'active'
          AND a.active_from <= (clock_timestamp() AT TIME ZONE l.timezone)::date
          AND (a.active_until IS NULL OR a.active_until >= (clock_timestamp() AT TIME ZONE l.timezone)::date)))
$function$;

CREATE FUNCTION bm.form_draft_save(sid uuid, loc uuid, kind text, scope text, p_data jsonb, expected_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; allowed text[] := bm.form_draft_fields(kind); bad text; row bm.form_drafts;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  IF allowed IS NULL THEN RAISE EXCEPTION 'Unknown form' USING ERRCODE = 'BM422'; END IF;
  IF NOT bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  IF p_data IS NULL OR jsonb_typeof(p_data) <> 'object' THEN RAISE EXCEPTION 'Draft' USING ERRCODE = 'BM422'; END IF;
  SELECT key INTO bad FROM jsonb_each(p_data) WHERE NOT (key = ANY (allowed)) OR jsonb_typeof(value) NOT IN ('string','boolean')
     OR (jsonb_typeof(value) = 'string' AND length(value #>> '{}') > 2000) LIMIT 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'Draft field' USING ERRCODE = 'BM422'; END IF;
  DELETE FROM bm.form_drafts WHERE expires_at < clock_timestamp() AND tenant_id = a.tenant_id AND user_id = a.user_id;
  IF expected_revision IS NULL OR expected_revision = 0 THEN
    INSERT INTO bm.form_drafts (tenant_id, user_id, location_id, form_kind, scope_key, data, expires_at)
    VALUES (a.tenant_id, a.user_id, loc, kind, COALESCE(scope, ''), p_data, clock_timestamp() + interval '24 hours')
    ON CONFLICT (tenant_id, user_id, form_kind, location_id, scope_key) DO NOTHING
    RETURNING * INTO row;
    IF row.id IS NULL THEN RAISE EXCEPTION 'Draft changed elsewhere' USING ERRCODE = 'BM409'; END IF;
  ELSE
    UPDATE bm.form_drafts SET data = p_data, revision = revision + 1, updated_at = clock_timestamp(), expires_at = clock_timestamp() + interval '24 hours'
     WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND form_kind = kind AND location_id = loc AND scope_key = COALESCE(scope, '')
       AND revision = expected_revision
    RETURNING * INTO row;
    IF row.id IS NULL THEN RAISE EXCEPTION 'Draft changed elsewhere' USING ERRCODE = 'BM409'; END IF;
  END IF;
  RETURN jsonb_build_object('id', row.id, 'revision', row.revision, 'saved_at', row.updated_at, 'expires_at', row.expires_at);
END $function$;

CREATE FUNCTION bm.form_draft_read(sid uuid, loc uuid, kind text, scope text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; row bm.form_drafts;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  IF bm.form_draft_fields(kind) IS NULL THEN RAISE EXCEPTION 'Unknown form' USING ERRCODE = 'BM422'; END IF;
  IF NOT bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO row FROM bm.form_drafts WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND form_kind = kind AND location_id = loc
     AND scope_key = COALESCE(scope, '') AND expires_at > clock_timestamp();
  IF row.id IS NULL THEN RETURN jsonb_build_object('draft', NULL); END IF;
  RETURN jsonb_build_object('draft', jsonb_build_object('id', row.id, 'revision', row.revision, 'data', row.data, 'saved_at', row.updated_at, 'expires_at', row.expires_at));
END $function$;

-- Discarding a draft removes only unsent typing; it never touches a posted record or an intent.
CREATE FUNCTION bm.form_draft_discard(sid uuid, loc uuid, kind text, scope text, expected_revision integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; removed integer;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  DELETE FROM bm.form_drafts WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND form_kind = kind AND location_id = loc
     AND scope_key = COALESCE(scope, '') AND (expected_revision IS NULL OR revision = expected_revision);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN jsonb_build_object('discarded', removed > 0);
END $function$;

CREATE FUNCTION bm.submission_intent_prepare(sid uuid, loc uuid, kind text, p_method text, p_path text, p_body jsonb, p_key text, p_confirm_large boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; digest text := encode(sha256(convert_to(p_body::text, 'UTF8')), 'hex'); existing bm.submission_intents; row bm.submission_intents;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  IF bm.form_draft_fields(kind) IS NULL THEN RAISE EXCEPTION 'Unknown form' USING ERRCODE = 'BM422'; END IF;
  IF NOT bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  -- The same key again (a retry from this or another tab): the same intent, but only with the same body.
  SELECT * INTO existing FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND idempotency_key = p_key FOR UPDATE;
  IF existing.id IS NOT NULL THEN
    IF existing.body_sha256 <> digest OR existing.method <> p_method OR existing.path <> p_path OR existing.location_id <> loc OR existing.form_kind <> kind THEN
      RAISE EXCEPTION 'Changed submission under the same key' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_changed';
    END IF;
    RETURN jsonb_build_object('id', existing.id, 'state', existing.state, 'created_at', existing.created_at);
  END IF;
  -- A different new entry waits until the earlier one's effect is known.
  IF EXISTS (SELECT 1 FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND location_id = loc
                AND form_kind = kind AND state = 'prepared') THEN
    RAISE EXCEPTION 'An earlier save is not resolved' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_outstanding';
  END IF;
  INSERT INTO bm.submission_intents (tenant_id, user_id, location_id, form_kind, method, path, body, body_sha256, idempotency_key, confirm_large)
  VALUES (a.tenant_id, a.user_id, loc, kind, p_method, p_path, p_body, digest, p_key, COALESCE(p_confirm_large, false))
  ON CONFLICT (tenant_id, user_id, idempotency_key) DO NOTHING
  RETURNING * INTO row;
  IF row.id IS NULL THEN
    -- Two tabs prepared the same key at the same moment: converge on the one that won.
    SELECT * INTO row FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND idempotency_key = p_key;
    IF row.body_sha256 <> digest THEN RAISE EXCEPTION 'Changed submission under the same key' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_changed'; END IF;
  END IF;
  RETURN jsonb_build_object('id', row.id, 'state', row.state, 'created_at', row.created_at);
END $function$;

-- Record what the original command's answer was. Only an unresolved intent changes; resolved ones stay as they are.
CREATE FUNCTION bm.submission_intent_resolve(sid uuid, intent uuid, outcome text, status integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; row bm.submission_intents;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  IF outcome NOT IN ('confirmed','refused','dismissed') THEN RAISE EXCEPTION 'Outcome' USING ERRCODE = 'BM422'; END IF;
  UPDATE bm.submission_intents SET state = outcome, last_status = status, resolved_at = clock_timestamp()
   WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND id = intent AND state = 'prepared'
  RETURNING * INTO row;
  IF row.id IS NULL THEN
    SELECT * INTO row FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND id = intent;
    IF row.id IS NULL THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  END IF;
  RETURN jsonb_build_object('id', row.id, 'state', row.state);
END $function$;

-- The author's unresolved intents in the selected business, only where they may still work. The original command is
-- returned so it can be re-sent exactly; nothing is returned once authority is gone.
CREATE FUNCTION bm.submission_intents_open(sid uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; items jsonb;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', i.id, 'location_id', i.location_id, 'location_name', l.name, 'form_kind', i.form_kind,
           'method', i.method, 'path', i.path, 'body', i.body, 'idempotency_key', i.idempotency_key, 'confirm_large', i.confirm_large, 'created_at', i.created_at) ORDER BY i.created_at), '[]'::jsonb)
    INTO items
    FROM (SELECT * FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND state = 'prepared' ORDER BY created_at LIMIT 20) i
    JOIN bm.locations l ON l.tenant_id = i.tenant_id AND l.id = i.location_id
   WHERE bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, i.location_id);
  RETURN jsonb_build_object('items', items);
END $function$;

DO $acl$ DECLARE f record; BEGIN
  FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'bm' AND p.proname IN ('form_draft_fields','draft_actor','draft_location_allowed','form_draft_save','form_draft_read','form_draft_discard',
     'submission_intent_prepare','submission_intent_resolve','submission_intents_open') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f.signature);
  END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.form_draft_save(uuid, uuid, text, text, jsonb, integer), bm.form_draft_read(uuid, uuid, text, text),
  bm.form_draft_discard(uuid, uuid, text, text, integer), bm.submission_intent_prepare(uuid, uuid, text, text, text, jsonb, text, boolean),
  bm.submission_intent_resolve(uuid, uuid, text, integer), bm.submission_intents_open(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
