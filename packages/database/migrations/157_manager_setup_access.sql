-- Managers set up their stores like the owner (owner, 18 Nov 2026).
--
--   * Operational setup: a manager edits the entry rules (shift-only entry and grace, large-amount limit, entry
--     photo rule) at the stores they manage while Daily operations is on for them. Until now only owners and
--     partners could.
--   * PNC safe setup (Site Name, serial, cashier names) is editable by owners, partners and managers of the store.
--   * Cash reconciliation tells a manager they may set or change the starting balance (the server already let
--     managers do it; the page did not know).
--   * Every setup box shows who changed it last and when: bm.setup_last_changes reads the audit trail the
--     setting commands already write.
--   * Invite people: an eighth Manage access switch, off until the owner turns it on, per manager and store.
--     With it on, a manager invites an employee or a manager to that store. Accepting the invitation creates the
--     business membership and the work record at that store with the normal employee or manager access. The
--     owner's invitation list shows who invited each person.
-- Append-only: earlier migrations are untouched; existing functions are patched at exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE INDEX audit_events_location_recent ON bm.audit_events (tenant_id, location_id, recorded_at DESC);

-- Is this person an active manager at this store with the given area on?
CREATE FUNCTION bm.manager_runs_store(t uuid, member uuid, loc uuid, area text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments a
      JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
     WHERE a.tenant_id = t AND a.employee_membership_id = member AND a.location_id = loc
       AND a.status = 'active' AND a.location_role = 'manager' AND m.role = 'manager' AND m.status = 'active'
       AND a.active_from <= CURRENT_DATE AND (a.active_until IS NULL OR a.active_until >= CURRENT_DATE))
    AND NOT EXISTS (SELECT 1 FROM bm.manager_access_off o
                     WHERE o.tenant_id = t AND o.location_id = loc AND o.membership_id = member AND o.area = manager_runs_store.area)
$$;

-- Entry rules for managers.
DO $rules$
DECLARE original text; definition text; target text; anchor text; replacement text;
BEGIN
  FOREACH target IN ARRAY ARRAY['set_location_shift_access', 'set_location_amount_limit', 'set_entry_photo_rule'] LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = target));
    anchor := 'context.membership_role NOT IN (''primary_owner'',''partner'') OR context.support_grant_id IS NOT NULL THEN';
    replacement := 'context.support_grant_id IS NOT NULL OR NOT (context.membership_role IN (''primary_owner'',''partner'')
       OR bm.manager_runs_store(context.tenant_id, context.membership_id, requested_location_id, ''operations'')) THEN';
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', target;
    END IF;
    definition := replace(original, anchor, replacement);
    EXECUTE definition;
  END LOOP;
  FOREACH target IN ARRAY ARRAY['get_location_shift_access', 'get_location_amount_limit', 'get_entry_photo_rule'] LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = target));
    anchor := '''can_edit'', context.membership_role IN (''primary_owner'',''partner'') AND context.support_grant_id IS NULL';
    replacement := '''can_edit'', (context.membership_role IN (''primary_owner'',''partner'')
       OR bm.manager_runs_store(context.tenant_id, context.membership_id, requested_location_id, ''operations'')) AND context.support_grant_id IS NULL';
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', target;
    END IF;
    definition := replace(original, anchor, replacement);
    EXECUTE definition;
  END LOOP;
END $rules$;

-- PNC safe setup and the cash starting balance for managers.
DO $pnc$
DECLARE original text; definition text; target text; anchor text; replacement text;
BEGIN
  FOR target, anchor, replacement IN VALUES
    ('pnc_setup_save', '  IF NOT ctx.owner THEN RAISE EXCEPTION ''PNC unavailable''', '  IF NOT ctx.manage THEN RAISE EXCEPTION ''PNC unavailable'''),
    ('pnc_setup_read', '''owner'', ctx.owner,', '''owner'', ctx.manage,'),
    ('cash_read', '''owner'', lvl = 2,', '''owner'', lvl = 2, ''manage'', lvl = 2 OR (lvl > 0 AND s.role = ''manager''),')
  LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = target));
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', target;
    END IF;
    definition := replace(original, anchor, replacement);
    EXECUTE definition;
  END LOOP;
END $pnc$;

-- Who changed each setup box last, and when. Owners, partners and the store's managers.
CREATE FUNCTION bm.setup_last_changes(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; result jsonb := '{}'::jsonb; box record; latest record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF NOT (s.role IN ('primary_owner', 'partner') OR (s.role = 'manager' AND EXISTS (
        SELECT 1 FROM bm.employee_location_assignments a WHERE a.tenant_id = s.tenant_id AND a.employee_membership_id = s.membership_id
           AND a.location_id = loc AND a.status = 'active' AND a.location_role = 'manager')))
     OR NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = s.tenant_id AND l.id = loc) THEN
    RAISE EXCEPTION 'Setup unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'setup_changes';
  END IF;
  FOR box IN SELECT * FROM (VALUES
      ('entry_rules', ARRAY['settings.shift_access.changed', 'settings.amount_limit.changed', 'settings.entry_photo_rule.changed']),
      ('shift_pattern', ARRAY['schedule.calendar_pattern.saved', 'schedule.calendar_day_need.changed']),
      ('cash_settings', ARRAY['settings.cash_settings.changed']),
      ('modules', ARRAY['ebt.settings%', 'lottery.settings%', 'fuel.configuration%']),
      ('sales_categories', ARRAY['sales_category.%']),
      ('pnc_setup', ARRAY['pnc.setup.saved']),
      ('location_settings', ARRAY['location.settings'])) AS b(name, actions)
  LOOP
    SELECT e.recorded_at, u.name, m.role INTO latest
      FROM bm.audit_events e
      LEFT JOIN bm_auth.users u ON u.id = e.actor_id
      LEFT JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.user_id = e.actor_id
     WHERE e.tenant_id = s.tenant_id AND e.location_id = loc AND e.actor_kind = 'user' AND e.action LIKE ANY (box.actions)
     ORDER BY e.recorded_at DESC LIMIT 1;
    IF FOUND THEN
      result := result || jsonb_build_object(box.name, jsonb_build_object('by', COALESCE(latest.name, 'Someone'),
        'role', COALESCE(latest.role, 'former'), 'at', latest.recorded_at));
    END IF;
  END LOOP;
  RETURN jsonb_build_object('mine', s.role, 'changes', result);
END
$$;

-- Invite people: per manager and store, off until the owner turns it on.
CREATE TABLE bm.manager_invite_on (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.manager_invite_on ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.manager_invite_on FORCE ROW LEVEL SECURITY;
CREATE POLICY manager_invite_on_executor ON bm.manager_invite_on TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.manager_invite_on FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON bm.manager_invite_on TO bm_queue_executor;

ALTER TABLE bm.user_enrollment_invitations ADD COLUMN location_id uuid;
ALTER TABLE bm.user_enrollment_invitations ADD CONSTRAINT user_enrollment_invitations_location_fk
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT;

CREATE OR REPLACE FUNCTION bm.manager_access_read(session_id uuid, loc uuid, member uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role NOT IN ('primary_owner', 'partner') OR NOT EXISTS (
       SELECT 1 FROM bm.employee_location_assignments a JOIN bm.tenant_memberships m
         ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
        WHERE a.tenant_id = s.tenant_id AND a.employee_membership_id = member AND a.location_id = loc
          AND a.status = 'active' AND a.location_role = 'manager' AND m.role = 'manager' AND m.status = 'active') THEN
    RAISE EXCEPTION 'Manager access unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'manager_access';
  END IF;
  RETURN jsonb_build_object('areas', (
    SELECT jsonb_agg(jsonb_build_object('area', area, 'on',
             CASE WHEN area = 'cash' THEN NOT EXISTS (SELECT 1 FROM bm.cash_recon_manager_off o
                                                       WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member)
                  WHEN area = 'invite' THEN EXISTS (SELECT 1 FROM bm.manager_invite_on o
                                                     WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member)
                  ELSE NOT EXISTS (SELECT 1 FROM bm.manager_access_off o
                                    WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member AND o.area = a.area) END)
             ORDER BY ord)
      FROM (VALUES ('operations', 1), ('schedules', 2), ('pay', 3), ('cash', 4), ('reports', 5), ('team', 6), ('settings', 7), ('invite', 8)) AS a(area, ord)));
END
$$;

-- The owner's switch also takes 'invite'.
DO $set$
DECLARE original text; definition text; checks text[][]; i int;
BEGIN
  original := pg_get_functiondef('bm.manager_access_set(uuid,uuid,uuid,text,boolean)'::regprocedure);
  definition := original;
  checks := ARRAY[
    ARRAY['which NOT IN (''operations'', ''schedules'', ''pay'', ''cash'', ''reports'', ''team'', ''settings'')',
          'which NOT IN (''operations'', ''schedules'', ''pay'', ''cash'', ''reports'', ''team'', ''settings'', ''invite'')'],
    ARRAY['  IF which = ''cash'' THEN',
          '  IF which = ''invite'' THEN
    IF turn_on THEN
      INSERT INTO bm.manager_invite_on (tenant_id, location_id, membership_id, set_by)
      VALUES (s.tenant_id, loc, member, s.actor_id) ON CONFLICT DO NOTHING;
    ELSE
      DELETE FROM bm.manager_invite_on o WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member;
    END IF;
  ELSIF which = ''cash'' THEN']];
  FOR i IN 1 .. array_length(checks, 1) LOOP
    IF (length(definition) - length(replace(definition, checks[i][1], ''))) / length(checks[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected manager_access_set definition (anchor %)', i;
    END IF;
    definition := replace(definition, checks[i][1], checks[i][2]);
  END LOOP;
  EXECUTE definition;
END $set$;

-- A manager's session: who they are and the stores where they may invite.
CREATE FUNCTION bm.manager_invite_stores(t uuid, member uuid) RETURNS TABLE(location_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT l.id, l.name FROM bm.manager_invite_on o
    JOIN bm.locations l ON l.tenant_id = o.tenant_id AND l.id = o.location_id
   WHERE o.tenant_id = t AND o.membership_id = member AND bm.manager_runs_store(t, member, o.location_id, 'team')
   ORDER BY l.name, l.id
$$;

CREATE FUNCTION bm.manager_invites_read(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role <> 'manager' THEN RAISE EXCEPTION 'Invites unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'manager_invite'; END IF;
  RETURN jsonb_build_object(
    'stores', COALESCE((SELECT jsonb_agg(jsonb_build_object('location_id', x.location_id, 'name', x.name))
                          FROM bm.manager_invite_stores(s.tenant_id, s.membership_id) x), '[]'::jsonb),
    'items', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'id', i.id, 'version', i.version, 'recipient_label', regexp_replace(i.recipient_email, '^(.).+(@.+)$', '\1***\2'),
        'intended_role', i.intended_role, 'location', l.name, 'created_at', i.created_at, 'expires_at', i.expires_at,
        'state', CASE WHEN i.redeemed_at IS NOT NULL THEN 'redeemed' WHEN i.revoked_at IS NOT NULL THEN 'revoked'
                      WHEN statement_timestamp() >= i.expires_at THEN 'expired' ELSE 'pending' END) ORDER BY i.created_at DESC, i.id DESC)
      FROM (SELECT * FROM bm.user_enrollment_invitations x WHERE x.tenant_id = s.tenant_id AND x.issued_by_membership_id = s.membership_id
             ORDER BY x.created_at DESC, x.id DESC LIMIT 50) i
      LEFT JOIN bm.locations l ON l.tenant_id = i.tenant_id AND l.id = i.location_id), '[]'::jsonb));
END
$$;

CREATE FUNCTION bm.manager_invite_create(session_id uuid, requested_email text, requested_role text, loc uuid,
  requested_hours integer, requested_token_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; v_email text := lower(btrim(requested_email)); prior bm.user_enrollment_invitations%ROWTYPE; invitation_id uuid := gen_random_uuid();
  identity_id uuid; expires timestamptz;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role <> 'manager' OR NOT EXISTS (SELECT 1 FROM bm.manager_invite_stores(s.tenant_id, s.membership_id) x WHERE x.location_id = loc) THEN
    RAISE EXCEPTION 'Invites unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'manager_invite';
  END IF;
  IF requested_email IS NULL OR octet_length(requested_email) > 254 OR requested_email ~ '[[:cntrl:]]' OR
     v_email !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$' OR
     requested_role IS NULL OR requested_role NOT IN ('employee', 'manager') OR
     requested_hours IS NULL OR requested_hours < 1 OR requested_hours > 168 OR requested_token_hash IS NULL OR requested_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid enrollment invitation request' USING ERRCODE = 'BM422';
  END IF;
  -- The link secret is derived from the request and its idempotency key, so a retried request finds its invitation.
  PERFORM pg_advisory_xact_lock(hashtextextended('manager-invite:' || requested_token_hash, 52052));
  SELECT * INTO prior FROM bm.user_enrollment_invitations i WHERE i.token_hash = requested_token_hash;
  IF FOUND THEN
    IF prior.tenant_id <> s.tenant_id OR prior.issued_by_membership_id <> s.membership_id OR prior.recipient_email <> v_email
       OR prior.intended_role <> requested_role OR prior.location_id IS DISTINCT FROM loc THEN
      RAISE EXCEPTION 'enrollment invitation idempotency conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'user_enrollment_idempotency_conflict';
    END IF;
    RETURN jsonb_build_object('id', prior.id, 'version', 1, 'expires_at', prior.expires_at);
  END IF;
  expires := statement_timestamp() + make_interval(hours => requested_hours);
  SELECT u.id INTO identity_id FROM bm_auth.users u WHERE u.email = v_email;
  IF NOT FOUND THEN
    identity_id := gen_random_uuid();
    INSERT INTO bm_auth.users (id, name, email, email_verified, status, created_at, updated_at)
    VALUES (identity_id, 'Pending invited user', v_email, false, 'active', transaction_timestamp(), transaction_timestamp());
  END IF;
  IF EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = s.tenant_id AND m.user_id = identity_id) THEN
    RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE = 'BM409', CONSTRAINT = 'user_enrollment_existing_membership';
  END IF;
  INSERT INTO bm.user_enrollment_invitations (tenant_id, id, recipient_email, intended_role, token_hash, issued_by_membership_id, expires_at, location_id)
  VALUES (s.tenant_id, invitation_id, v_email, requested_role, requested_token_hash, s.membership_id, expires, loc);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.tenant_id, gen_random_uuid(), loc, s.actor_id, 'user', 'enrollment.invitation.created', 'enrollment_invitation', invitation_id, 1,
          jsonb_build_object('invitation_id', invitation_id, 'location_id', loc));
  RETURN jsonb_build_object('id', invitation_id, 'version', 1, 'expires_at', expires);
END
$$;

-- Called while an invitation is accepted: the new person's work record at the invited store, with the normal access.
CREATE FUNCTION bm.enrollment_place_new_member(t uuid, member uuid, loc uuid, member_role text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF loc IS NULL OR member_role NOT IN ('employee', 'manager') THEN RETURN; END IF;
  INSERT INTO bm.employee_location_assignments (tenant_id, id, employee_membership_id, location_id, status, active_from, location_role)
  SELECT t, gen_random_uuid(), member, l.id, 'active', (statement_timestamp() AT TIME ZONE l.timezone)::date, member_role
    FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  PERFORM bm.grant_location_role_preset(t, member, loc, member_role);
END
$$;

CREATE FUNCTION bm.manager_invite_revoke(session_id uuid, invitation uuid, expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; row_value bm.user_enrollment_invitations%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  SELECT * INTO row_value FROM bm.user_enrollment_invitations i
   WHERE i.tenant_id = s.tenant_id AND i.id = invitation AND i.issued_by_membership_id = s.membership_id FOR UPDATE;
  IF s.role <> 'manager' OR NOT FOUND THEN RAISE EXCEPTION 'Invites unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'manager_invite'; END IF;
  IF row_value.version <> expected OR row_value.redeemed_at IS NOT NULL OR row_value.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'Invite changed' USING ERRCODE = 'BM409', CONSTRAINT = 'manager_invite_changed';
  END IF;
  UPDATE bm.user_enrollment_invitations SET revoked_at = transaction_timestamp(), version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = s.tenant_id AND id = invitation;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.tenant_id, gen_random_uuid(), row_value.location_id, s.actor_id, 'user', 'enrollment.invitation.revoked', 'enrollment_invitation',
          invitation, row_value.version + 1, jsonb_build_object('invitation_id', invitation));
  RETURN bm.manager_invites_read(session_id);
END
$$;

-- Accepting an invitation that names a store also creates the work record there with the normal access.
DO $redeem$
DECLARE original text; definition text;
  anchor text := '   WHERE tenant_id=invitation.tenant_id AND id=invitation.id;
';
  replacement text := '   WHERE tenant_id=invitation.tenant_id AND id=invitation.id;
  IF invitation.location_id IS NOT NULL THEN
    PERFORM bm.enrollment_place_new_member(invitation.tenant_id, resolved_membership_id, invitation.location_id, invitation.intended_role);
  END IF;
';
BEGIN
  original := pg_get_functiondef('bm.redeem_user_enrollment_invitation(uuid,text,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected redeem_user_enrollment_invitation definition';
  END IF;
  definition := replace(original, anchor, replacement);
  EXECUTE definition;
END $redeem$;

-- The owner's invitation list says who invited each person and to which store.
DO $list$
DECLARE original text; definition text;
  anchor text := '''version'',invitation.version,';
  replacement text := '''version'',invitation.version,''invited_by'',(SELECT u.name FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id
      WHERE m.tenant_id = invitation.tenant_id AND m.id = invitation.issued_by_membership_id),
    ''invited_by_role'',(SELECT m.role FROM bm.tenant_memberships m WHERE m.tenant_id = invitation.tenant_id AND m.id = invitation.issued_by_membership_id),
    ''location'',(SELECT l.name FROM bm.locations l WHERE l.tenant_id = invitation.tenant_id AND l.id = invitation.location_id),';
BEGIN
  original := pg_get_functiondef('bm.list_user_enrollment_invitations(uuid,integer)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected list_user_enrollment_invitations definition';
  END IF;
  definition := replace(original, anchor, replacement);
  EXECUTE definition;
END $list$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.setup_last_changes(uuid,uuid)', 'bm.manager_invites_read(uuid)',
                           'bm.manager_invite_create(uuid,text,text,uuid,integer,text)', 'bm.manager_invite_revoke(uuid,uuid,integer)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.manager_runs_store(uuid,uuid,uuid,text)', 'bm.manager_invite_stores(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app, bm_queue_executor', f);
  END LOOP;
  ALTER FUNCTION bm.enrollment_place_new_member(uuid,uuid,uuid,text) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.enrollment_place_new_member(uuid,uuid,uuid,text) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.enrollment_place_new_member(uuid,uuid,uuid,text) TO bm_bootstrap_owner;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
