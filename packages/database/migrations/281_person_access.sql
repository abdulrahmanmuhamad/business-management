-- One place to choose what each person can use (owner, 22 Dec 2026): People & access.
--
-- The owner picks a person and a store, switches areas on or off, and for Daily operations, Schedules and Reports can
-- choose the exact actions. Until now only managers had area switches; employees and partners had raw permission rows.
--
--   * bm.person_access_limits keeps what the owner took away. No row means the normal access of the role: managers and
--     partners everything, employees See, Add, Fix and Cancel in Daily operations. A partner's rows are for the whole
--     business (location_id is null); everyone else's are for one store.
--   * Permission rows follow the limits. bm.manager_access_sync, which fills in a manager's access, respects them too.
--   * Several rules only asked "is this a partner?" and never looked at permissions: Pay, Cash, POS reports and the
--     store's entry rules. A switch there would have looked off and blocked nothing. They now ask bm.area_allows.
--   * A partner with limits cannot add partners or managers, or hand out anything they do not have, so nobody can get
--     around their own limits.
--   * Changing the role or suspending someone clears their limits: they start again with the role's normal access.
-- Nobody's access changes with this migration: there are no limits until the owner sets one.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.person_access_limits (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  membership_id uuid NOT NULL,
  location_id uuid,
  area text NOT NULL CHECK (area IN ('operations', 'schedules', 'pay', 'cash', 'reports', 'team', 'settings')),
  actions text[] NOT NULL CHECK (array_position(actions, NULL) IS NULL AND
    actions <@ ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[]),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT person_access_limits_one_per_area UNIQUE NULLS NOT DISTINCT (tenant_id, membership_id, location_id, area),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.person_access_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.person_access_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY person_access_limits_executor ON bm.person_access_limits TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.person_access_limits FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, DELETE ON bm.person_access_limits TO bm_queue_executor;

-- Does a limit allow this action? No limit allows it: the caller has already checked the role or the permission.
CREATE FUNCTION bm.area_allows(t uuid, member uuid, loc uuid, which text, act text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (SELECT 1 FROM bm.person_access_limits x
                      WHERE x.tenant_id = t AND x.membership_id = member AND x.area = which
                        AND (x.location_id IS NULL OR x.location_id = loc) AND NOT act = ANY (x.actions))
$$;
CREATE FUNCTION bm.partner_is_limited(t uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.person_access_limits x JOIN bm.tenant_memberships m ON m.tenant_id = x.tenant_id AND m.id = x.membership_id
                  WHERE x.tenant_id = t AND x.membership_id = member AND m.role = 'partner')
$$;
ALTER FUNCTION bm.area_allows(uuid, uuid, uuid, text, text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.partner_is_limited(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.area_allows(uuid, uuid, uuid, text, text), bm.partner_is_limited(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.area_allows(uuid, uuid, uuid, text, text) TO bm_app, bm_worker, bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.partner_is_limited(uuid, uuid) TO bm_app, bm_bootstrap_owner;

-- The words on the page and the permission actions they stand for.
CREATE FUNCTION bm.access_choice_actions(choice text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE choice WHEN 'see' THEN ARRAY['view'] WHEN 'add' THEN ARRAY['create'] WHEN 'fix' THEN ARRAY['edit']
    WHEN 'cancel' THEN ARRAY['cancel'] WHEN 'approve' THEN ARRAY['approve'] WHEN 'download' THEN ARRAY['export']
    WHEN 'setup' THEN ARRAY['manage_settings','manage_assignments'] ELSE ARRAY[]::text[] END
$$;
CREATE FUNCTION bm.access_choices(member_role text, which text) RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN which = 'operations' AND member_role = 'employee' THEN ARRAY['see','add','fix','cancel']
    WHEN member_role = 'employee' THEN ARRAY[]::text[]
    WHEN which IN ('operations', 'schedules') THEN ARRAY['see','add','fix','cancel','approve','download','setup']
    WHEN which = 'reports' THEN ARRAY['see','download']
    ELSE ARRAY[]::text[] END
$$;

-- Roles and invitations: limits do not follow a person into another role, and a limited partner cannot add the roles
-- that would have more than they do.
CREATE FUNCTION bm.person_access_role_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM bm.person_access_limits x WHERE x.tenant_id = NEW.tenant_id AND x.membership_id = NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_memberships_aaa_clear_access_limits AFTER UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status)
  EXECUTE FUNCTION bm.person_access_role_changed();

CREATE FUNCTION bm.limited_partner_ceiling() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE adder uuid; new_role text; t uuid := NEW.tenant_id;
BEGIN
  IF TG_TABLE_NAME = 'user_enrollment_invitations' THEN
    new_role := NEW.intended_role; adder := NEW.issued_by_membership_id;
  ELSE
    new_role := CASE WHEN TG_TABLE_NAME = 'tenant_memberships' THEN to_jsonb(NEW)->>'role' ELSE to_jsonb(NEW)->>'location_role' END;
    IF (to_jsonb(NEW)->>'status') <> 'active' THEN RETURN NEW; END IF;
    SELECT m.id INTO adder FROM bm.tenant_memberships m
     WHERE m.tenant_id = t AND m.user_id = bm.current_actor_id() AND m.status = 'active';
  END IF;
  IF new_role IN ('partner', 'manager') AND adder IS NOT NULL AND bm.partner_is_limited(t, adder) THEN
    RAISE EXCEPTION 'A partner with limited access cannot add partners or managers' USING ERRCODE = 'BM403', CONSTRAINT = 'limited_partner';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_memberships_limited_partner BEFORE INSERT OR UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW EXECUTE FUNCTION bm.limited_partner_ceiling();
CREATE TRIGGER employee_location_limited_partner BEFORE INSERT OR UPDATE OF location_role, status ON bm.employee_location_assignments
  FOR EACH ROW EXECUTE FUNCTION bm.limited_partner_ceiling();
CREATE TRIGGER user_enrollment_limited_partner BEFORE INSERT ON bm.user_enrollment_invitations
  FOR EACH ROW EXECUTE FUNCTION bm.limited_partner_ceiling();

-- What one person can use, as the page shows it. Owners see everyone; a partner with Team & access sees managers and
-- employees; a manager with Team & access sees employees at their own stores.
CREATE FUNCTION bm.person_access_scope(session_id uuid, member uuid, loc uuid)
RETURNS TABLE(tenant_id uuid, actor_id uuid, actor_membership uuid, actor_role text, member_role text, editable boolean, place uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m record; allowed boolean;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  SELECT x.id, x.role, x.protected_primary, x.status INTO m FROM bm.tenant_memberships x WHERE x.tenant_id = s.tenant_id AND x.id = member;
  allowed := FOUND AND m.status = 'active' AND CASE s.role
    WHEN 'primary_owner' THEN true
    WHEN 'partner' THEN bm.area_allows(s.tenant_id, s.membership_id, NULL, 'team', 'view') AND EXISTS (
      SELECT 1 FROM bm.permission_grants g WHERE g.tenant_id = s.tenant_id AND g.membership_id = s.membership_id AND g.location_id IS NULL
         AND g.feature = 'memberships' AND 'manage_assignments' = ANY (g.actions) AND g.revoked_at IS NULL)
    WHEN 'manager' THEN m.role = 'employee' AND loc IS NOT NULL AND bm.manager_runs_store(s.tenant_id, s.membership_id, loc, 'team')
    ELSE false END;
  IF NOT COALESCE(allowed, false) OR (m.role IN ('manager', 'employee') AND NOT EXISTS (
       SELECT 1 FROM bm.employee_location_assignments a WHERE a.tenant_id = s.tenant_id AND a.employee_membership_id = member
          AND a.location_id = loc AND a.status = 'active' AND a.location_role = m.role)) THEN
    RAISE EXCEPTION 'Access unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'person_access';
  END IF;
  RETURN QUERY SELECT s.tenant_id, s.actor_id, s.membership_id, s.role, m.role::text,
    member <> s.membership_id AND NOT m.protected_primary AND m.role <> 'primary_owner' AND (m.role <> 'partner' OR s.role = 'primary_owner'),
    CASE WHEN m.role IN ('manager', 'employee') THEN loc END;
END $$;

CREATE FUNCTION bm.person_access_areas(t uuid, member uuid, member_role text, place uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH area(name, feature, ord) AS (VALUES ('operations', 'operations', 1), ('schedules', 'schedules', 2), ('pay', 'payroll', 3), ('cash', NULL, 4),
      ('reports', 'financial_reports', 5), ('team', CASE WHEN member_role = 'manager' THEN 'location_assignments' ELSE 'memberships' END, 6),
      ('settings', 'integration_settings', 7), ('invite', NULL, 8)),
  held AS (
    SELECT area.*, COALESCE((SELECT array_agg(DISTINCT x) FROM bm.permission_grants g, unnest(g.actions) x
        WHERE g.tenant_id = t AND g.membership_id = member AND g.location_id IS NOT DISTINCT FROM place AND g.feature = area.feature
          AND g.revoked_at IS NULL AND g.starts_at <= statement_timestamp() AND (g.ends_at IS NULL OR g.ends_at > statement_timestamp())), '{}') AS actions
      FROM area),
  state AS (
    SELECT h.name, h.ord, bm.access_choices(member_role, h.name) AS choices,
      CASE WHEN member_role = 'employee' THEN h.name = 'operations' WHEN h.name = 'invite' THEN member_role = 'manager' ELSE true END AS available,
      CASE
        WHEN member_role = 'primary_owner' THEN true
        WHEN member_role = 'employee' THEN h.name = 'operations' AND 'view' = ANY (h.actions)
        WHEN h.name = 'invite' THEN member_role = 'manager' AND EXISTS (SELECT 1 FROM bm.manager_invite_on o
          WHERE o.tenant_id = t AND o.location_id = place AND o.membership_id = member)
        WHEN h.name = 'cash' THEN bm.area_allows(t, member, place, 'cash', 'view') AND NOT EXISTS (SELECT 1 FROM bm.cash_recon_manager_off o
          WHERE o.tenant_id = t AND o.location_id = place AND o.membership_id = member)
        ELSE 'view' = ANY (h.actions) AND bm.area_allows(t, member, place, h.name, 'view') END AS is_on,
      h.actions
      FROM held h)
  SELECT jsonb_agg(jsonb_build_object('area', s.name, 'available', s.available, 'on', s.is_on, 'choices', to_jsonb(s.choices),
      'chosen', COALESCE((SELECT jsonb_agg(c ORDER BY n) FROM unnest(s.choices) WITH ORDINALITY u(c, n)
        WHERE s.is_on AND (member_role = 'primary_owner' OR bm.access_choice_actions(c) && s.actions)), '[]'::jsonb),
      'normal', CASE WHEN s.name = 'invite' OR NOT s.available THEN '[]'::jsonb ELSE to_jsonb(s.choices) END) ORDER BY s.ord)
    FROM state s
$$;

CREATE FUNCTION bm.person_access_read(session_id uuid, member uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; areas jsonb;
BEGIN
  SELECT * INTO c FROM bm.person_access_scope(session_id, member, loc);
  areas := bm.person_access_areas(c.tenant_id, member, c.member_role, c.place);
  RETURN jsonb_build_object('membership_id', member, 'role', c.member_role, 'location_id', c.place, 'can_edit', c.editable,
    'version', md5(c.member_role || areas::text), 'areas', areas);
END $$;

-- Saves every change of one person at one store together, or none of them. changes: [{"area", "on", "chosen": [...]}].
CREATE FUNCTION bm.person_access_set(session_id uuid, member uuid, loc uuid, changes jsonb, expected text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; now_ jsonb; item jsonb; old jsonb; which text; turn_on boolean; picked text[]; choices text[]; raw text[]; owner_membership uuid;
  f record; wanted text[]; seen text[] := '{}'; everything boolean;
BEGIN
  IF NOT bm.session_passkey_recent(session_id) THEN
    RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up';
  END IF;
  SELECT * INTO c FROM bm.person_access_scope(session_id, member, loc);
  IF NOT c.editable THEN RAISE EXCEPTION 'Access cannot be changed' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_fixed'; END IF;
  IF changes IS NULL OR jsonb_typeof(changes) <> 'array' OR jsonb_array_length(changes) NOT BETWEEN 1 AND 8 THEN
    RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422', CONSTRAINT = 'person_access_invalid';
  END IF;
  PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id = c.tenant_id AND m.id = member FOR UPDATE;
  now_ := bm.person_access_read(session_id, member, loc);
  IF now_->>'version' IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Access changed' USING ERRCODE = 'BM409', CONSTRAINT = 'person_access_changed';
  END IF;
  SELECT o.id INTO STRICT owner_membership FROM bm.tenant_memberships o
   WHERE o.tenant_id = c.tenant_id AND o.role = 'primary_owner' AND o.protected_primary AND o.status = 'active' ORDER BY o.id LIMIT 1;

  FOR item IN SELECT value FROM jsonb_array_elements(changes) LOOP
    IF jsonb_typeof(item) <> 'object' OR jsonb_typeof(item->'on') IS DISTINCT FROM 'boolean' OR jsonb_typeof(item->'chosen') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422', CONSTRAINT = 'person_access_invalid';
    END IF;
    which := item->>'area'; turn_on := (item->>'on')::boolean;
    SELECT value INTO old FROM jsonb_array_elements(now_->'areas') WHERE value->>'area' = which;
    IF old IS NULL OR which = ANY (seen) OR NOT (old->>'available')::boolean THEN
      RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422', CONSTRAINT = 'person_access_invalid';
    END IF;
    seen := seen || which;
    choices := bm.access_choices(c.member_role, which);
    picked := ARRAY(SELECT DISTINCT jsonb_array_elements_text(item->'chosen'));
    IF NOT picked <@ choices OR (turn_on AND cardinality(choices) > 0 AND NOT 'see' = ANY (picked)) OR (NOT turn_on AND cardinality(picked) > 0) THEN
      RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422', CONSTRAINT = 'person_access_invalid';
    END IF;
    raw := ARRAY(SELECT DISTINCT a FROM unnest(picked) p, unnest(bm.access_choice_actions(p)) a);
    everything := turn_on AND choices <@ picked;

    -- Nobody hands out more than they have.
    IF turn_on AND c.actor_role = 'partner' AND EXISTS (
         SELECT 1 FROM unnest(CASE WHEN cardinality(raw) = 0 THEN ARRAY['view'] ELSE raw END) a
          WHERE NOT bm.area_allows(c.tenant_id, c.actor_membership, NULL, CASE WHEN which = 'invite' THEN 'team' ELSE which END, a)) THEN
      RAISE EXCEPTION 'More than you have' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_ceiling';
    ELSIF turn_on AND c.actor_role = 'manager' AND EXISTS (
         SELECT 1 FROM unnest(picked) p WHERE NOT (old->'chosen') ? p AND NOT COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id,
             c.actor_membership, c.actor_role, NULL, loc, (bm.access_choice_actions(p))[1], ARRAY['operations.*'], true, statement_timestamp())->>'allowed')::boolean, false)) THEN
      RAISE EXCEPTION 'More than you have' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_ceiling';
    END IF;

    IF which <> 'invite' THEN
      DELETE FROM bm.person_access_limits x WHERE x.tenant_id = c.tenant_id AND x.membership_id = member
         AND x.location_id IS NOT DISTINCT FROM c.place AND x.area = which;
      IF NOT everything AND (c.member_role <> 'manager' OR turn_on) THEN
        INSERT INTO bm.person_access_limits (tenant_id, membership_id, location_id, area, actions, set_by)
        VALUES (c.tenant_id, member, c.place, which, raw, c.actor_id);
      END IF;
    END IF;

    IF c.member_role = 'manager' THEN
      -- The store switches managers already had, and their sync, which now also follows the limits.
      IF which NOT IN ('invite', 'cash') THEN
        UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
         WHERE g.tenant_id = c.tenant_id AND g.membership_id = member AND g.revoked_at IS NULL
           AND (g.location_id = loc OR g.location_id IS NULL) AND bm.manager_area_of(g.feature) = which;
      END IF;
      PERFORM bm.manager_access_set_unchecked(session_id, loc, member, which, turn_on);
    ELSIF which <> 'cash' THEN
      UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
       WHERE g.tenant_id = c.tenant_id AND g.membership_id = member AND g.revoked_at IS NULL
         AND (c.member_role = 'partner' OR g.location_id = loc)
         AND (bm.manager_area_of(g.feature) = which OR (which = 'settings' AND g.feature = 'about') OR (which = 'team' AND g.feature = 'support_grants'));
      FOR f IN SELECT DISTINCT ON (g.feature) g.feature, g.actions FROM bm.permission_grants g
                WHERE g.tenant_id = c.tenant_id AND g.membership_id = owner_membership AND g.location_id IS NULL AND g.revoked_at IS NULL
                  AND (bm.manager_area_of(g.feature) = which OR (which = 'settings' AND g.feature = 'about') OR (which = 'team' AND g.feature = 'support_grants'))
                  AND (c.member_role = 'partner' OR g.feature = 'operations')
                ORDER BY g.feature, cardinality(g.actions) DESC LOOP
        wanted := CASE
          WHEN f.feature = 'about' AND NOT turn_on THEN ARRAY['view']
          WHEN NOT turn_on THEN '{}'
          WHEN c.member_role = 'partner' AND everything THEN f.actions
          ELSE ARRAY(SELECT a FROM unnest(f.actions) a WHERE a = ANY (raw)) END;
        CONTINUE WHEN cardinality(wanted) = 0;
        INSERT INTO bm.permission_grants (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate, granted_by_membership_id, grant_source)
        VALUES (c.tenant_id, gen_random_uuid(), member, c.place, f.feature, wanted,
                CASE WHEN c.member_role = 'partner' THEN ARRAY['*'] ELSE ARRAY['operations.*'] END, c.member_role = 'partner', owner_membership, 'owner_delegation');
      END LOOP;
    END IF;

    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (c.tenant_id, gen_random_uuid(), c.place, c.actor_id, 'user', 'person_access.changed', 'access', member, 1,
            jsonb_build_object('area', which, 'before', jsonb_build_object('on', old->'on', 'chosen', old->'chosen'),
                               'after', jsonb_build_object('on', turn_on, 'chosen', to_jsonb(ARRAY(SELECT x FROM unnest(choices) x WHERE x = ANY (picked))))));
  END LOOP;

  IF c.member_role = 'partner' AND bm.partner_is_limited(c.tenant_id, member) THEN
    -- Invitations this partner already sent for roles they may no longer add.
    UPDATE bm.user_enrollment_invitations i SET revoked_at = transaction_timestamp(), version = i.version + 1, updated_at = transaction_timestamp()
     WHERE i.tenant_id = c.tenant_id AND i.issued_by_membership_id = member AND i.intended_role IN ('partner', 'manager')
       AND i.redeemed_at IS NULL AND i.revoked_at IS NULL;
  END IF;
  RETURN bm.person_access_read(session_id, member, loc);
END $$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.person_access_role_changed()', 'bm.limited_partner_ceiling()', 'bm.person_access_scope(uuid,uuid,uuid)',
      'bm.person_access_areas(uuid,uuid,text,uuid)', 'bm.person_access_read(uuid,uuid,uuid)', 'bm.person_access_set(uuid,uuid,uuid,jsonb,text)',
      'bm.access_choice_actions(text)', 'bm.access_choices(text,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', f);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.person_access_read(uuid,uuid,uuid), bm.person_access_set(uuid,uuid,uuid,jsonb,text) TO bm_app;

-- Rules that only looked at the role, or only at the whole area. Each replacement must match exactly once per listed count.
DO $patch$
DECLARE p record; fn oid; body text; n integer;
  cash_line text := 'SELECT * INTO s FROM bm.cash_session(session_id);';
  cash_check text := cash_line || E'\n  IF s.role = ''partner'' AND NOT bm.area_allows(s.tenant_id, s.membership_id, NULL, ''cash'', ''view'') THEN\n    RAISE EXCEPTION ''Cash unavailable'' USING ERRCODE = ''BM404'', CONSTRAINT = ''cash_access'';\n  END IF;';
  team_check text := cash_line || E'\n  IF s.role = ''partner'' AND NOT bm.area_allows(s.tenant_id, s.membership_id, NULL, ''team'', ''view'') THEN\n    RAISE EXCEPTION ''Manager access unavailable'' USING ERRCODE = ''BM404'', CONSTRAINT = ''manager_access'';\n  END IF;';
  pos_line text := 'SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);';
  owner_pair text := 'context.membership_role IN (''primary_owner'',''partner'')';
  owner_pair_new text := '(context.membership_role = ''primary_owner'' OR context.membership_role = ''partner'' AND bm.area_allows(context.tenant_id, context.membership_id, requested_location_id, ''operations'', ''manage_settings''))';
  store_rule text := 'bm.manager_runs_store(context.tenant_id, context.membership_id, requested_location_id, ''operations'')';
  store_rule_new text := '(' || store_rule || ' AND bm.area_allows(context.tenant_id, context.membership_id, requested_location_id, ''operations'', ''manage_settings''))';
  pay_pair text := 'c.membership_role NOT IN (''primary_owner'', ''partner'') THEN';
BEGIN
  FOR p IN SELECT * FROM (VALUES
    -- Pay
    ('payroll_has_authority', 'IF context_membership_role IN (''primary_owner'',''partner'') THEN RETURN true; END IF;',
      'IF context_membership_role IN (''primary_owner'',''partner'') THEN RETURN context_membership_role = ''primary_owner'' OR bm.area_allows(context_tenant_id, context_membership_id, NULL, ''pay'', ''view''); END IF;', 1),
    ('payroll_lock_authority', 'IF context_membership_role NOT IN (''primary_owner'',''partner'') THEN',
      E'IF context_membership_role = ''partner'' AND NOT bm.area_allows(context_tenant_id, context_membership_id, NULL, ''pay'', ''view'') THEN RETURN false; END IF;\n  IF context_membership_role NOT IN (''primary_owner'',''partner'') THEN', 1),
    ('pay_advances', pay_pair, 'c.membership_role NOT IN (''primary_owner'', ''partner'') OR NOT bm.area_allows(c.tenant_id, c.membership_id, NULL, ''pay'', ''view'') THEN', 1),
    ('pay_advance_repay', pay_pair, 'c.membership_role NOT IN (''primary_owner'', ''partner'') OR NOT bm.area_allows(c.tenant_id, c.membership_id, NULL, ''pay'', ''view'') THEN', 1),
    ('pay_advance_decide/5', pay_pair, 'c.membership_role NOT IN (''primary_owner'', ''partner'') OR NOT bm.area_allows(c.tenant_id, c.membership_id, NULL, ''pay'', ''view'') THEN', 1),
    ('photo_sensitivity_allows', 'creator = actor OR m.role IN (''primary_owner'', ''partner'')',
      'creator = actor OR m.role = ''primary_owner'' OR (m.role = ''partner'' AND bm.area_allows(t, m.id, NULL, ''pay'', ''view''))', 1),
    ('notification_visible_before_licenses', 'RETURN FOUND AND (advance_row.subject_membership_id=m.id OR m.role IN(''primary_owner'',''partner'')',
      'RETURN FOUND AND (advance_row.subject_membership_id=m.id OR m.role=''primary_owner'' OR (m.role=''partner'' AND bm.area_allows(n.tenant_id,m.id,NULL,''pay'',''view''))', 1),
    -- Cash
    ('cash_level', 'IF member_role IN (''primary_owner'', ''partner'') THEN RETURN 2; END IF;',
      'IF member_role IN (''primary_owner'', ''partner'') THEN RETURN CASE WHEN member_role = ''primary_owner'' OR bm.area_allows(t, membership, NULL, ''cash'', ''view'') THEN 2 ELSE 0 END; END IF;', 1),
    ('cash_transfer_unchecked', cash_line, cash_check, 1), ('cash_transfers_read', cash_line, cash_check, 1), ('cash_undo', cash_line, cash_check, 1),
    ('cash_owed_read', cash_line, cash_check, 1), ('bank_accounts_read', cash_line, cash_check, 1), ('bank_account_save_unchecked', cash_line, cash_check, 1),
    ('cash_manager_access_unchecked', cash_line, cash_check, 1),
    -- Team
    ('manager_access_read', cash_line, team_check, 1),
    -- POS reports
    ('pos_ctx', 'RETURN QUERY SELECT c.t, c.a, c.m, c.r::text,',
      E'IF NOT bm.area_allows(c.t, c.m, loc, ''operations'', ''view'') THEN\n    RAISE EXCEPTION ''POS unavailable'' USING ERRCODE = ''BM404'', CONSTRAINT = ''pos_access'';\n  END IF;\n  RETURN QUERY SELECT c.t, c.a, c.m, c.r::text,', 1),
    -- Entry rules and PNC posting
    ('get_location_shift_access', owner_pair, owner_pair_new, 1), ('get_location_shift_access', store_rule, store_rule_new, 1),
    ('set_location_shift_access', owner_pair, owner_pair_new, 1), ('set_location_shift_access', store_rule, store_rule_new, 1),
    ('get_location_amount_limit', owner_pair, owner_pair_new, 1), ('get_location_amount_limit', store_rule, store_rule_new, 1),
    ('set_location_amount_limit_unchecked', owner_pair, owner_pair_new, 1), ('set_location_amount_limit_unchecked', store_rule, store_rule_new, 1),
    ('get_entry_photo_rule', owner_pair, owner_pair_new, 1), ('get_entry_photo_rule', store_rule, store_rule_new, 1),
    ('set_entry_photo_rule', owner_pair, owner_pair_new, 1), ('set_entry_photo_rule', store_rule, store_rule_new, 1),
    ('get_pnc_auto_post', owner_pair, owner_pair_new, 1),
    ('set_pnc_auto_post', 'context.membership_role NOT IN (''primary_owner'',''partner'')', 'NOT ' || owner_pair_new, 1),
    ('hours_settings_save', 'c.membership_role IN (''primary_owner'', ''partner'') OR',
      '(c.membership_role = ''primary_owner'' OR c.membership_role = ''partner'' AND bm.area_allows(c.tenant_id, c.membership_id, NULL, ''schedules'', ''manage_settings'')) OR', 1),
    -- A manager's access fills in only what the limits leave.
    ('manager_access_sync', 'wanted_fields := CASE WHEN feature_name',
      E'wanted_actions := ARRAY(SELECT a FROM unnest(wanted_actions) a WHERE bm.area_allows(t, member, place.location_id, bm.manager_area_of(feature_name), a));\n      CONTINUE WHEN cardinality(wanted_actions) = 0;\n      wanted_fields := CASE WHEN feature_name', 1)
  ) AS v(name, find, put, times) LOOP
    SELECT x.oid INTO STRICT fn FROM pg_proc x WHERE x.pronamespace = 'bm'::regnamespace AND x.proname = split_part(p.name, '/', 1)
       AND (split_part(p.name, '/', 2) = '' OR x.pronargs = split_part(p.name, '/', 2)::integer);
    body := pg_get_functiondef(fn);
    n := (length(body) - length(replace(body, p.find, ''))) / length(p.find);
    IF n <> p.times THEN RAISE EXCEPTION 'Unexpected % definition (% matches)', p.name, n; END IF;
    EXECUTE replace(body, p.find, p.put);
  END LOOP;

  -- Writing POS reports needs the matching action, not only being able to open them.
  FOR p IN SELECT * FROM (VALUES ('pos_doc_submit', 'create'), ('pos_doc_fix', 'edit'), ('pos_doc_review', 'edit'), ('pos_doc_decide', 'approve'),
      ('pos_setup_save', 'manage_settings'), ('pos_fuel_names_save', 'manage_settings')) AS v(name, act) LOOP
    SELECT x.oid INTO STRICT fn FROM pg_proc x WHERE x.pronamespace = 'bm'::regnamespace AND x.proname = p.name;
    body := pg_get_functiondef(fn);
    IF (length(body) - length(replace(body, pos_line, ''))) / length(pos_line) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition', p.name; END IF;
    EXECUTE replace(body, pos_line, pos_line || format(E'\n  IF NOT bm.area_allows(ctx.tenant_id, ctx.membership_id, loc, ''operations'', %L) THEN\n    RAISE EXCEPTION ''POS unavailable'' USING ERRCODE = ''BM404'', CONSTRAINT = ''pos_access'';\n  END IF;', p.act));
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'person_access_limits', ARRAY['tenant_id','id','membership_id','location_id','area','actions','set_by','set_at']::text[], 'tenant', NULL, ARRAY[]::text[],
    'What the owner limited for each person, by store and area.');
GRANT SELECT ON bm.person_access_limits TO bm_bootstrap_owner;
CREATE POLICY customer_export_reader ON bm.person_access_limits FOR SELECT TO bm_bootstrap_owner
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid);
