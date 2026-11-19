-- Accountant access (owner, 19 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md).
--
--   * The owner invites an accountant by email. The accountant looks at and downloads the business numbers; he
--     never adds, changes or cancels anything.
--   * The accountant is NOT a tenant membership. About 115 checks in earlier migrations treat "not an employee" as
--     manager-like, so a new membership role would slip through them. bm.accountant_access is a separate record
--     (like support access): every existing page and function keeps refusing him, and he reads only through
--     functions written for him.
--   * Where he can look: LLCs (with their locations, including ones added later) and/or single locations.
--   * What he can open: sales, fuel, payouts, receipts, employee pay (totals; rates only with show_pay_rates),
--     cash & bank, lottery & EBT. Optional last day of access. Every view and download is logged for the owner.
--   * The invitation reuses the existing email invitation and /enroll sign-up: intended_role 'accountant'.
--     Accepting it activates the accountant record instead of creating a membership.
--   * Only the protected primary owner manages accountants.
-- Append-only: earlier migrations are untouched; existing functions are patched at exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;

CREATE TABLE bm.accountant_access (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  invitation_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'removed', 'lapsed')),
  areas text[] NOT NULL CHECK (areas <@ ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt']::text[]),
  show_pay_rates boolean NOT NULL DEFAULT false,
  ends_on date,
  invited_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  activated_at timestamptz,
  removed_at timestamptz,
  updated_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, invitation_id),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES bm.user_enrollment_invitations(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'active') = (activated_at IS NOT NULL AND removed_at IS NULL) OR status IN ('removed', 'lapsed')),
  CHECK ((status = 'removed') = (removed_at IS NOT NULL))
);
-- One live accountant record per person per business.
CREATE UNIQUE INDEX accountant_access_one_live ON bm.accountant_access (tenant_id, user_id) WHERE status IN ('invited', 'active');
CREATE INDEX accountant_access_user ON bm.accountant_access (user_id) WHERE status = 'active';

CREATE TABLE bm.accountant_scope (
  tenant_id uuid NOT NULL,
  access_id uuid NOT NULL,
  legal_entity_id uuid,
  location_id uuid,
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES bm.legal_entities(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((legal_entity_id IS NULL) <> (location_id IS NULL))
);
CREATE UNIQUE INDEX accountant_scope_entity ON bm.accountant_scope (tenant_id, access_id, legal_entity_id) WHERE legal_entity_id IS NOT NULL;
CREATE UNIQUE INDEX accountant_scope_location ON bm.accountant_scope (tenant_id, access_id, location_id) WHERE location_id IS NOT NULL;

CREATE TABLE bm.accountant_activity (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  access_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('view', 'download')),
  subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 200 AND subject !~ '[[:cntrl:]]'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX accountant_activity_recent ON bm.accountant_activity (tenant_id, access_id, recorded_at DESC);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['accountant_access', 'accountant_scope', 'accountant_activity'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY accountant_owner_access ON bm.%I TO bm_bootstrap_owner USING (true) WITH CHECK (true)', t);
    EXECUTE format('CREATE POLICY accountant_reader_access ON bm.%I FOR SELECT TO bm_queue_executor USING (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_queue_executor', t);
  END LOOP;
  GRANT SELECT, INSERT, UPDATE ON bm.accountant_access TO bm_bootstrap_owner;
  GRANT SELECT, INSERT, DELETE ON bm.accountant_scope TO bm_bootstrap_owner;
  GRANT SELECT, INSERT ON bm.accountant_activity TO bm_bootstrap_owner;
END $tables$;

-- Invitations: a new intended role, and an accepted accountant invitation points at the accountant record.
ALTER TABLE bm.user_enrollment_invitations ADD COLUMN accountant_access_id uuid;
ALTER TABLE bm.user_enrollment_invitations DROP CONSTRAINT user_enrollment_invitations_intended_role_check;
ALTER TABLE bm.user_enrollment_invitations ADD CONSTRAINT user_enrollment_invitations_intended_role_check
  CHECK (intended_role IN ('employee', 'manager', 'partner', 'accountant'));
ALTER TABLE bm.user_enrollment_invitations DROP CONSTRAINT user_enrollment_invitations_check3;
ALTER TABLE bm.user_enrollment_invitations ADD CONSTRAINT user_enrollment_invitations_check3 CHECK (
  CASE WHEN redeemed_at IS NULL THEN membership_id IS NULL AND accountant_access_id IS NULL
       WHEN intended_role = 'accountant' THEN membership_id IS NULL AND accountant_access_id IS NOT NULL
       ELSE membership_id IS NOT NULL AND accountant_access_id IS NULL END);
ALTER TABLE bm.user_enrollment_invitations ADD CONSTRAINT user_enrollment_invitations_accountant_fk
  FOREIGN KEY (tenant_id, accountant_access_id) REFERENCES bm.accountant_access(tenant_id, id) ON DELETE RESTRICT;
-- An accountant invitation is never tied to one store.
ALTER TABLE bm.user_enrollment_invitations ADD CONSTRAINT user_enrollment_invitations_accountant_no_store
  CHECK (intended_role <> 'accountant' OR location_id IS NULL);

-- The session's primary owner, for managing accountants.
CREATE FUNCTION bm.accountant_owner_context(requested_session_id uuid)
RETURNS TABLE(actor_id uuid, tenant_id uuid, membership_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.user_id, s.selected_tenant_id, m.id
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id
     AND m.status = 'active' AND m.role = 'primary_owner' AND m.protected_primary
   WHERE current_setting('role', true) = 'bm_app'
     AND pg_has_role(session_user, 'bm_app', 'MEMBER')
     AND NOT pg_has_role(session_user, 'bm_worker', 'MEMBER')
     AND NOT pg_has_role(session_user, 'bm_queue_executor', 'MEMBER')
     AND s.id = requested_session_id AND s.selected_support_grant_id IS NULL
     AND s.auth_method IN ('email_otp', 'passkey')
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at
$$;

-- "Today" for an accountant's last day: the business's earliest-created location's time zone.
CREATE FUNCTION bm.accountant_today(t uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT (statement_timestamp() AT TIME ZONE COALESCE(
    (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = t ORDER BY l.created_at, l.id LIMIT 1), 'America/New_York'))::date
$$;

-- The locations an accountant may look at: every location of a ticked LLC (as it is today) plus ticked locations.
CREATE FUNCTION bm.accountant_locations(t uuid, access uuid)
RETURNS TABLE(location_id uuid, location_name text, legal_entity_id uuid, legal_entity_name text, timezone text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT l.id, l.name, e.id, e.name, l.timezone
    FROM bm.locations l JOIN bm.legal_entities e ON e.tenant_id = l.tenant_id AND e.id = l.legal_entity_id
   WHERE l.tenant_id = t AND EXISTS (
     SELECT 1 FROM bm.accountant_scope s WHERE s.tenant_id = t AND s.access_id = access
        AND (s.location_id = l.id OR s.legal_entity_id = l.legal_entity_id))
   ORDER BY e.name, l.name, l.id
$$;

-- The signed-in accountant's access, or nothing. Used by the app to send him to /accountant and by every
-- accountant read function. A person who also has a membership in the business is never treated as its accountant.
CREATE FUNCTION bm.accountant_session(requested_session_id uuid)
RETURNS TABLE(actor_id uuid, tenant_id uuid, access_id uuid, areas text[], show_pay_rates boolean, ends_on date)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT s.user_id, a.tenant_id, a.id, a.areas, a.show_pay_rates, a.ends_on
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.accountant_access a ON a.user_id = s.user_id AND a.status = 'active'
   WHERE current_setting('role', true) = 'bm_app'
     AND pg_has_role(session_user, 'bm_app', 'MEMBER')
     AND NOT pg_has_role(session_user, 'bm_worker', 'MEMBER')
     AND NOT pg_has_role(session_user, 'bm_queue_executor', 'MEMBER')
     AND s.id = requested_session_id AND s.selected_support_grant_id IS NULL
     AND s.auth_method IN ('email_otp', 'passkey')
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at
     AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
     AND NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = a.tenant_id AND m.user_id = s.user_id AND m.status = 'active')
   ORDER BY a.activated_at, a.id
   LIMIT 1
$$;

-- Checks a requested scope ({"legal_entities":[...], "locations":[...], "areas":[...], "show_pay_rates":bool,
-- "ends_on":"YYYY-MM-DD"|null}) and returns it normalised.
CREATE FUNCTION bm.accountant_scope_checked(t uuid, requested jsonb)
RETURNS TABLE(entities uuid[], locations uuid[], areas text[], show_pay_rates boolean, ends_on date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE e uuid[]; l uuid[]; a text[]; d date;
BEGIN
  IF requested IS NULL OR jsonb_typeof(requested) <> 'object'
     OR jsonb_typeof(COALESCE(requested->'legal_entities', '[]')) <> 'array'
     OR jsonb_typeof(COALESCE(requested->'locations', '[]')) <> 'array'
     OR jsonb_typeof(requested->'areas') <> 'array'
     OR jsonb_typeof(COALESCE(requested->'show_pay_rates', 'false')) <> 'boolean'
     OR NOT (COALESCE(requested->'ends_on', 'null') = 'null' OR jsonb_typeof(requested->'ends_on') = 'string') THEN
    RAISE EXCEPTION 'invalid accountant access' USING ERRCODE = 'BM422', CONSTRAINT = 'accountant_scope_invalid';
  END IF;
  BEGIN
    SELECT COALESCE(array_agg(DISTINCT x::uuid), '{}') INTO e FROM jsonb_array_elements_text(COALESCE(requested->'legal_entities', '[]')) x;
    SELECT COALESCE(array_agg(DISTINCT x::uuid), '{}') INTO l FROM jsonb_array_elements_text(COALESCE(requested->'locations', '[]')) x;
    SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), '{}') INTO a FROM jsonb_array_elements_text(requested->'areas') x;
    d := NULLIF(requested->>'ends_on', '')::date;
  EXCEPTION WHEN invalid_text_representation OR invalid_datetime_format OR datetime_field_overflow THEN
    RAISE EXCEPTION 'invalid accountant access' USING ERRCODE = 'BM422', CONSTRAINT = 'accountant_scope_invalid';
  END;
  IF cardinality(e) + cardinality(l) = 0 OR cardinality(e) + cardinality(l) > 200 OR cardinality(a) = 0
     OR NOT a <@ ARRAY['sales','fuel','payouts','receipts','pay','cash','lottery_ebt']::text[]
     OR ('receipts' = ANY(a) AND NOT 'payouts' = ANY(a))
     OR (SELECT count(*) FROM bm.legal_entities x WHERE x.tenant_id = t AND x.id = ANY(e)) <> cardinality(e)
     OR (SELECT count(*) FROM bm.locations x WHERE x.tenant_id = t AND x.id = ANY(l)) <> cardinality(l) THEN
    RAISE EXCEPTION 'invalid accountant access' USING ERRCODE = 'BM422', CONSTRAINT = 'accountant_scope_invalid';
  END IF;
  RETURN QUERY SELECT e, l, a, COALESCE((requested->>'show_pay_rates')::boolean, false) AND 'pay' = ANY(a), d;
END $$;

CREATE FUNCTION bm.accountant_scope_write(t uuid, access uuid, e uuid[], l uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM bm.accountant_scope WHERE tenant_id = t AND access_id = access;
  INSERT INTO bm.accountant_scope (tenant_id, access_id, legal_entity_id) SELECT t, access, x FROM unnest(e) x;
  INSERT INTO bm.accountant_scope (tenant_id, access_id, location_id) SELECT t, access, x FROM unnest(l) x;
END $$;

-- The owner invites an accountant. The email invitation is the ordinary one (intended_role 'accountant'); its link
-- is sent by the app. A retry with the same idempotency key returns the same invitation and record.
CREATE FUNCTION bm.accountant_invite(requested_session_id uuid, requested_email text, requested_expires_in_hours integer,
  requested_token_hash text, requested_idempotency_key text, requested_scope jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; s record; invitation jsonb; identity_id uuid; access_id uuid; existing uuid;
BEGIN
  SELECT * INTO c FROM bm.accountant_owner_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO s FROM bm.accountant_scope_checked(c.tenant_id, requested_scope);
  -- Marks this transaction's invitation as coming from here (the plain invitation path refuses 'accountant').
  PERFORM set_config('bm.accountant_inviting', requested_idempotency_key, true);
  invitation := bm.create_user_enrollment_invitation(requested_session_id, requested_email, 'accountant',
    requested_expires_in_hours, requested_token_hash, requested_idempotency_key);
  SELECT a.id INTO existing FROM bm.accountant_access a WHERE a.tenant_id = c.tenant_id AND a.invitation_id = (invitation->>'id')::uuid;
  IF FOUND THEN RETURN invitation || jsonb_build_object('accountant_access_id', existing); END IF;
  SELECT u.id INTO identity_id FROM bm_auth.users u WHERE u.email = lower(btrim(requested_email));
  IF EXISTS (SELECT 1 FROM bm.accountant_access a WHERE a.tenant_id = c.tenant_id AND a.user_id = identity_id AND a.status = 'active') THEN
    RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM409', CONSTRAINT = 'accountant_already_active';
  END IF;
  -- An earlier invitation that was never accepted (revoked or expired) no longer holds the person's place.
  UPDATE bm.accountant_access a SET status = 'lapsed', updated_at = transaction_timestamp(), version = version + 1
   WHERE a.tenant_id = c.tenant_id AND a.user_id = identity_id AND a.status = 'invited';
  INSERT INTO bm.accountant_access (tenant_id, user_id, invitation_id, areas, show_pay_rates, ends_on, invited_by)
  VALUES (c.tenant_id, identity_id, (invitation->>'id')::uuid, s.areas, s.show_pay_rates, s.ends_on, c.actor_id)
  RETURNING id INTO access_id;
  PERFORM bm.accountant_scope_write(c.tenant_id, access_id, s.entities, s.locations);
  INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'accountant.invited', 'accountant_access', access_id, 1,
          jsonb_build_object('invitation_id', invitation->>'id', 'areas', s.areas, 'legal_entities', s.entities,
                             'locations', s.locations, 'show_pay_rates', s.show_pay_rates, 'ends_on', s.ends_on));
  RETURN invitation || jsonb_build_object('accountant_access_id', access_id);
END $$;

-- The owner's list of accountants (open invitations and active ones), with what each may see.
CREATE FUNCTION bm.accountant_list(requested_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; items jsonb; entities jsonb; places jsonb;
BEGIN
  SELECT * INTO c FROM bm.accountant_owner_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id', a.id, 'version', a.version, 'status', a.status, 'email', u.email,
      'name', CASE WHEN a.status = 'active' THEN u.name END,
      'areas', to_jsonb(a.areas), 'show_pay_rates', a.show_pay_rates, 'ends_on', a.ends_on,
      'created_at', a.created_at, 'activated_at', a.activated_at,
      'invitation', jsonb_build_object('id', i.id, 'version', i.version, 'expires_at', i.expires_at,
        'state', CASE WHEN i.redeemed_at IS NOT NULL THEN 'redeemed' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                      WHEN statement_timestamp() >= i.expires_at THEN 'expired' ELSE 'pending' END),
      'legal_entities', (SELECT COALESCE(jsonb_agg(sc.legal_entity_id ORDER BY sc.legal_entity_id), '[]') FROM bm.accountant_scope sc
                          WHERE sc.tenant_id = a.tenant_id AND sc.access_id = a.id AND sc.legal_entity_id IS NOT NULL),
      'locations', (SELECT COALESCE(jsonb_agg(sc.location_id ORDER BY sc.location_id), '[]') FROM bm.accountant_scope sc
                     WHERE sc.tenant_id = a.tenant_id AND sc.access_id = a.id AND sc.location_id IS NOT NULL),
      'sees', (SELECT COALESCE(jsonb_agg(x.location_name ORDER BY x.legal_entity_name, x.location_name), '[]')
                 FROM bm.accountant_locations(a.tenant_id, a.id) x),
      'expired', a.ends_on IS NOT NULL AND a.ends_on < bm.accountant_today(a.tenant_id)
    ) ORDER BY a.created_at DESC, a.id), '[]') INTO items
    FROM bm.accountant_access a
    JOIN bm_auth.users u ON u.id = a.user_id
    JOIN bm.user_enrollment_invitations i ON i.tenant_id = a.tenant_id AND i.id = a.invitation_id
   WHERE a.tenant_id = c.tenant_id AND (a.status = 'active' OR (a.status = 'invited' AND i.revoked_at IS NULL));
  -- The picker: every LLC with its locations.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', e.id, 'name', e.name, 'locations',
      (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name) ORDER BY l.name, l.id), '[]')
         FROM bm.locations l WHERE l.tenant_id = e.tenant_id AND l.legal_entity_id = e.id)) ORDER BY e.name, e.id), '[]') INTO entities
    FROM bm.legal_entities e WHERE e.tenant_id = c.tenant_id;
  RETURN jsonb_build_object('items', items, 'legal_entities', entities);
END $$;

-- The owner changes where an accountant may look and what he may open.
CREATE FUNCTION bm.accountant_update(requested_session_id uuid, requested_access_id uuid, requested_version integer, requested_scope jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; s record; row_ record;
BEGIN
  SELECT * INTO c FROM bm.accountant_owner_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO s FROM bm.accountant_scope_checked(c.tenant_id, requested_scope);
  SELECT * INTO row_ FROM bm.accountant_access a WHERE a.tenant_id = c.tenant_id AND a.id = requested_access_id
     AND a.status IN ('invited', 'active') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM404'; END IF;
  IF row_.version <> requested_version THEN
    RAISE EXCEPTION 'accountant access changed' USING ERRCODE = 'BM409', CONSTRAINT = 'accountant_version_conflict';
  END IF;
  UPDATE bm.accountant_access SET areas = s.areas, show_pay_rates = s.show_pay_rates, ends_on = s.ends_on,
         updated_by = c.actor_id, updated_at = transaction_timestamp(), version = version + 1
   WHERE tenant_id = c.tenant_id AND id = requested_access_id;
  PERFORM bm.accountant_scope_write(c.tenant_id, requested_access_id, s.entities, s.locations);
  INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'accountant.access_changed', 'accountant_access', requested_access_id, row_.version + 1,
          jsonb_build_object('areas', s.areas, 'legal_entities', s.entities, 'locations', s.locations,
                             'show_pay_rates', s.show_pay_rates, 'ends_on', s.ends_on));
  RETURN jsonb_build_object('id', requested_access_id, 'version', row_.version + 1);
END $$;

-- The owner removes an accountant (or withdraws an invitation that was not accepted yet).
CREATE FUNCTION bm.accountant_remove(requested_session_id uuid, requested_access_id uuid, requested_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; row_ record;
BEGIN
  SELECT * INTO c FROM bm.accountant_owner_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO row_ FROM bm.accountant_access a WHERE a.tenant_id = c.tenant_id AND a.id = requested_access_id
     AND a.status IN ('invited', 'active') FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM404'; END IF;
  IF row_.version <> requested_version THEN
    RAISE EXCEPTION 'accountant access changed' USING ERRCODE = 'BM409', CONSTRAINT = 'accountant_version_conflict';
  END IF;
  UPDATE bm.accountant_access SET status = 'removed', removed_at = transaction_timestamp(), updated_by = c.actor_id,
         updated_at = transaction_timestamp(), version = version + 1
   WHERE tenant_id = c.tenant_id AND id = requested_access_id;
  -- Withdraw the invitation too, so its link stops working.
  UPDATE bm.user_enrollment_invitations SET revoked_at = transaction_timestamp(), version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = c.tenant_id AND id = row_.invitation_id AND redeemed_at IS NULL AND revoked_at IS NULL;
  INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'accountant.removed', 'accountant_access', requested_access_id, row_.version + 1, '{}'::jsonb);
  RETURN jsonb_build_object('id', requested_access_id, 'version', row_.version + 1);
END $$;

-- What the signed-in accountant may see: business name, areas and locations grouped by LLC.
CREATE FUNCTION bm.accountant_me(requested_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.accountant_session(requested_session_id);
  IF NOT FOUND THEN RETURN jsonb_build_object('accountant', false); END IF;
  RETURN jsonb_build_object('accountant', true, 'access_id', c.access_id,
    'business', (SELECT t.name FROM bm.tenants t WHERE t.id = c.tenant_id),
    'areas', to_jsonb(c.areas), 'show_pay_rates', c.show_pay_rates, 'ends_on', c.ends_on,
    'legal_entities', (SELECT COALESCE(jsonb_agg(g.item ORDER BY g.name), '[]') FROM (
        SELECT x.legal_entity_name name, jsonb_build_object('id', x.legal_entity_id, 'name', x.legal_entity_name,
          'locations', jsonb_agg(jsonb_build_object('id', x.location_id, 'name', x.location_name, 'timezone', x.timezone) ORDER BY x.location_name)) item
          FROM bm.accountant_locations(c.tenant_id, c.access_id) x GROUP BY x.legal_entity_id, x.legal_entity_name) g));
END $$;

-- The accountant's pages note each view and download for the owner.
CREATE FUNCTION bm.accountant_record(requested_session_id uuid, requested_action text, requested_subject text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.accountant_session(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  IF requested_action NOT IN ('view', 'download') OR requested_subject IS NULL
     OR char_length(requested_subject) NOT BETWEEN 1 AND 200 OR requested_subject ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  -- One line per page per few minutes is enough; reloading a page does not flood the owner's list.
  IF requested_action = 'view' AND EXISTS (SELECT 1 FROM bm.accountant_activity a WHERE a.tenant_id = c.tenant_id AND a.access_id = c.access_id
       AND a.action = 'view' AND a.subject = requested_subject AND a.recorded_at > clock_timestamp() - interval '10 minutes') THEN
    RETURN;
  END IF;
  INSERT INTO bm.accountant_activity (tenant_id, access_id, action, subject) VALUES (c.tenant_id, c.access_id, requested_action, requested_subject);
END $$;

-- The owner's "What he looked at" list.
CREATE FUNCTION bm.accountant_activity_read(requested_session_id uuid, requested_access_id uuid, requested_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.accountant_owner_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'accountant access is unavailable' USING ERRCODE = 'BM403'; END IF;
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 200 THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  RETURN jsonb_build_object('items', (SELECT COALESCE(jsonb_agg(jsonb_build_object('action', x.action, 'subject', x.subject, 'at', x.recorded_at)
      ORDER BY x.recorded_at DESC), '[]') FROM (SELECT * FROM bm.accountant_activity a WHERE a.tenant_id = c.tenant_id AND a.access_id = requested_access_id
      ORDER BY a.recorded_at DESC LIMIT requested_limit) x));
END $$;

-- Owner invitations: allow 'accountant' only from bm.accountant_invite (which checks the scope and writes the
-- accountant record in the same transaction) and only for the primary owner.
DO $create$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text)'::regprocedure);
  anchor := 'requested_role NOT IN (''employee'',''manager'',''partner'') OR';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected create_user_enrollment_invitation definition';
  END IF;
  EXECUTE replace(original, anchor,
    'requested_role NOT IN (''employee'',''manager'',''partner'',''accountant'') OR
     (requested_role = ''accountant'' AND (current_setting(''bm.accountant_inviting'', true) IS DISTINCT FROM requested_idempotency_key
       OR NOT EXISTS (SELECT 1 FROM bm.accountant_owner_context(requested_session_id)))) OR');
END $create$;

-- Accepting an accountant invitation activates the accountant record; no membership is created.
DO $redeem$
DECLARE original text; definition text; anchor text; declared text;
BEGIN
  original := pg_get_functiondef('bm.redeem_user_enrollment_invitation(uuid,text,text)'::regprocedure);
  declared := 'resolved_membership_id uuid:=gen_random_uuid();';
  anchor := '  SELECT id INTO existing FROM bm.tenant_memberships WHERE tenant_id=invitation.tenant_id AND user_id=session_row.user_id FOR UPDATE;';
  IF (length(original) - length(replace(original, declared, ''))) / length(declared) <> 1
     OR (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected redeem_user_enrollment_invitation definition';
  END IF;
  definition := replace(original, declared, declared || ' resolved_access_id uuid;');
  definition := replace(definition, anchor, $branch$
  IF invitation.intended_role='accountant' THEN
    IF EXISTS (SELECT 1 FROM bm.tenant_memberships WHERE tenant_id=invitation.tenant_id AND user_id=session_row.user_id) THEN
      RETURN jsonb_build_object('state','unavailable'); END IF;
    UPDATE bm.accountant_access SET status='active',user_id=session_row.user_id,activated_at=transaction_timestamp(),
           updated_at=transaction_timestamp(),version=version+1
     WHERE tenant_id=invitation.tenant_id AND invitation_id=invitation.id AND status='invited'
       AND user_id=session_row.user_id
       AND NOT EXISTS (SELECT 1 FROM bm.accountant_access o WHERE o.tenant_id=invitation.tenant_id AND o.user_id=session_row.user_id AND o.status='active')
    RETURNING id INTO resolved_access_id;
    IF resolved_access_id IS NULL THEN RETURN jsonb_build_object('state','unavailable'); END IF;
    UPDATE bm.user_enrollment_invitations SET redeemed_at=transaction_timestamp(),redeemed_by_user_id=session_row.user_id,
      accountant_access_id=resolved_access_id,version=version+1,updated_at=transaction_timestamp()
     WHERE tenant_id=invitation.tenant_id AND id=invitation.id;
    INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
    VALUES(invitation.tenant_id,gen_random_uuid(),session_row.user_id,'user','enrollment.invitation.redeemed','enrollment_invitation',invitation.id,invitation.version+1,jsonb_build_object('invitation_id',invitation.id,'accountant_access_id',resolved_access_id));
    result:=jsonb_build_object('state','redeemed','accountant',true);
    INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
    VALUES(invitation.tenant_id,session_row.user_id,'enrollment.redeem',requested_idempotency_key,request_hash,result);
    RETURN result;
  END IF;
$branch$ || anchor);
  EXECUTE definition;
END $redeem$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.accountant_owner_context(uuid)', 'bm.accountant_today(uuid)', 'bm.accountant_locations(uuid,uuid)',
                           'bm.accountant_session(uuid)', 'bm.accountant_scope_checked(uuid,jsonb)', 'bm.accountant_scope_write(uuid,uuid,uuid[],uuid[])'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_bootstrap_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  -- Later accountant read functions (owned by the operations executor) resolve the session and locations too.
  GRANT EXECUTE ON FUNCTION bm.accountant_session(uuid), bm.accountant_locations(uuid,uuid), bm.accountant_today(uuid) TO bm_queue_executor;
  FOREACH f IN ARRAY ARRAY['bm.accountant_invite(uuid,text,integer,text,text,jsonb)', 'bm.accountant_list(uuid)',
                           'bm.accountant_update(uuid,uuid,integer,jsonb)', 'bm.accountant_remove(uuid,uuid,integer)',
                           'bm.accountant_me(uuid)', 'bm.accountant_record(uuid,text,text)', 'bm.accountant_activity_read(uuid,uuid,integer)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_bootstrap_owner', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
