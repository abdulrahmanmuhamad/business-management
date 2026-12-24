-- Partners for some stores (owner, 24 Dec 2026).
--
-- The owner chooses, for each partner, All stores (as until now) or Only these stores. A partner for some stores:
--   * sees his stores, their people and totals for those stores only;
--   * does at his stores what a partner does, with the area switches store by store;
--   * can add managers and employees at his stores, and open a new store, which becomes one of his. The owner and the
--     partners with all stores see every store, so they see a new one at once;
--   * sees a transfer with a store that is not his as "Another store".
--
-- How it is kept: he is stored as a manager of his stores, marked store_partner. Every rule in the app
-- already limits a manager to the stores in his assignments, so a rule this migration does not mention hides the other
-- stores from him instead of showing them. The rules that said "owner or partner only" are opened to him below, one by
-- one, at his own stores. Only the owner can change him.
-- Nobody's access changes with this migration: there are no such partners until the owner makes one.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.tenant_memberships ADD COLUMN store_partner boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT tenant_memberships_store_partner CHECK (NOT store_partner OR role = 'manager');
-- The stores chosen in an invitation. some_stores is kept on the invitation itself, so a missing row here can never
-- turn into "all stores".
ALTER TABLE bm.user_enrollment_invitations ADD COLUMN some_stores boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT user_enrollment_invitations_some_stores CHECK (NOT some_stores OR intended_role = 'partner');
CREATE TABLE bm.partner_invite_stores (
  tenant_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  location_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, invitation_id, location_id),
  FOREIGN KEY (tenant_id, invitation_id) REFERENCES bm.user_enrollment_invitations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
DO $tables$
DECLARE n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['partner_invite_stores'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', n);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', n);
    EXECUTE format('CREATE POLICY %I ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', n || '_executor', n);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', n);
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON bm.%I TO bm_queue_executor', n);
  END LOOP;
END $tables$;

-- Is this person a partner for some stores?
CREATE FUNCTION bm.is_store_partner(t uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = member AND m.store_partner)
$$;
-- Is this one of his stores today, with this area on? (area null: any)
CREATE FUNCTION bm.store_partner_at(t uuid, member uuid, loc uuid, area text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT loc IS NOT NULL AND bm.is_store_partner(t, member) AND bm.manager_runs_store(t, member, loc, area)
     AND (area IS NULL OR bm.area_allows(t, member, loc, area, 'view'))
$$;
CREATE FUNCTION bm.store_partner_user_at(t uuid, actor uuid, loc uuid, area text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.user_id = actor AND m.status = 'active'
                    AND bm.store_partner_at(t, m.id, loc, area))
$$;
-- A partner for some stores never sees rows of a store that is not his (for lists that managers see for their team).
CREATE FUNCTION bm.store_partner_hides(t uuid, member uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT loc IS NOT NULL AND bm.is_store_partner(t, member) AND NOT bm.manager_runs_store(t, member, loc, NULL)
$$;
-- The whole set of actions behind an area with nothing taken away.
CREATE FUNCTION bm.store_partner_every_action() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[]
$$;
-- What he may do in one area at one store: every action, or fewer when the owner took some away.
CREATE FUNCTION bm.store_partner_actions(t uuid, member uuid, loc uuid, which text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM bm.manager_access_off o WHERE o.tenant_id = t AND o.membership_id = member AND o.location_id = loc AND o.area = which)
      OR (which = 'cash' AND EXISTS (SELECT 1 FROM bm.cash_recon_manager_off o WHERE o.tenant_id = t AND o.membership_id = member AND o.location_id = loc))
      THEN ARRAY[]::text[]
    ELSE COALESCE((SELECT x.actions FROM bm.person_access_limits x
                    WHERE x.tenant_id = t AND x.membership_id = member AND x.location_id = loc AND x.area = which), bm.store_partner_every_action()) END
$$;
-- What he may do in one area at every one of his stores: a store he gains starts with that, never with more.
CREATE FUNCTION bm.store_partner_common(t uuid, member uuid, which text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT ARRAY(SELECT a FROM unnest(bm.store_partner_every_action()) a
    WHERE NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments s
      WHERE s.tenant_id = t AND s.employee_membership_id = member AND s.status = 'active' AND s.location_role = 'manager'
        AND NOT a = ANY (bm.store_partner_actions(t, member, s.location_id, which))))
$$;

-- Puts him at one store. limits: {"pay": [], "operations": ["view"]} for the areas with something taken away.
CREATE FUNCTION bm.store_partner_place(t uuid, member uuid, loc uuid, limits jsonb, invites boolean, placed_by uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE item record; allowed text[];
BEGIN
  UPDATE bm.employee_location_assignments a SET location_role = 'manager', active_until = NULL,
         active_from = LEAST(a.active_from, (statement_timestamp() AT TIME ZONE l.timezone)::date), version = a.version + 1, updated_at = transaction_timestamp()
    FROM bm.locations l
   WHERE l.tenant_id = a.tenant_id AND l.id = a.location_id AND a.tenant_id = t AND a.employee_membership_id = member AND a.location_id = loc AND a.status = 'active';
  IF NOT FOUND THEN
    -- Taken away and given back on the same day: the same record goes on.
    UPDATE bm.employee_location_assignments a SET status = 'active', location_role = 'manager', active_until = NULL, version = a.version + 1, updated_at = transaction_timestamp()
      FROM bm.locations l
     WHERE l.tenant_id = a.tenant_id AND l.id = a.location_id AND a.tenant_id = t AND a.employee_membership_id = member AND a.location_id = loc
       AND a.active_from = (statement_timestamp() AT TIME ZONE l.timezone)::date;
  END IF;
  IF NOT FOUND THEN
    INSERT INTO bm.employee_location_assignments (tenant_id, id, employee_membership_id, location_id, status, active_from, location_role)
    SELECT t, gen_random_uuid(), member, l.id, 'active', (statement_timestamp() AT TIME ZONE l.timezone)::date, 'manager'
      FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
    IF NOT FOUND THEN RAISE EXCEPTION 'Store unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'partner_store_missing'; END IF;
  END IF;
  -- Nothing left over from an earlier time at this store decides what he can do now.
  UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
   WHERE g.tenant_id = t AND g.membership_id = member AND g.location_id = loc AND g.revoked_at IS NULL;
  DELETE FROM bm.person_access_limits x WHERE x.tenant_id = t AND x.membership_id = member AND x.location_id = loc;
  DELETE FROM bm.manager_access_off o WHERE o.tenant_id = t AND o.membership_id = member AND o.location_id = loc;
  DELETE FROM bm.cash_recon_manager_off o WHERE o.tenant_id = t AND o.membership_id = member AND o.location_id = loc;
  DELETE FROM bm.manager_invite_on o WHERE o.tenant_id = t AND o.membership_id = member AND o.location_id = loc;
  FOR item IN SELECT key AS area, value AS actions FROM jsonb_each(COALESCE(limits, '{}'::jsonb)) LOOP
    allowed := ARRAY(SELECT jsonb_array_elements_text(item.actions));
    IF NOT 'view' = ANY (allowed) THEN
      IF item.area = 'cash' THEN
        INSERT INTO bm.cash_recon_manager_off (tenant_id, location_id, membership_id, set_by) VALUES (t, loc, member, placed_by);
      ELSE
        INSERT INTO bm.manager_access_off (tenant_id, location_id, membership_id, area, set_by) VALUES (t, loc, member, item.area, placed_by);
      END IF;
    ELSIF NOT bm.store_partner_every_action() <@ allowed THEN
      INSERT INTO bm.person_access_limits (tenant_id, membership_id, location_id, area, actions, set_by) VALUES (t, member, loc, item.area, allowed, placed_by);
    END IF;
  END LOOP;
  IF invites THEN
    INSERT INTO bm.manager_invite_on (tenant_id, location_id, membership_id, set_by) VALUES (t, loc, member, placed_by);
  END IF;
  PERFORM bm.manager_access_sync(t, member, true);
END $$;

-- What a partner with every store may do in one area: without what the owner switched off, and without anything the owner
-- has that was taken from the partner's own permissions by hand.
CREATE FUNCTION bm.partner_actions(t uuid, member uuid, owner_membership uuid, which text, main_feature text) RETURNS text[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH held AS (SELECT g.membership_id, x FROM bm.permission_grants g, unnest(g.actions) x WHERE g.tenant_id = t AND g.membership_id IN (member, owner_membership)
      AND g.location_id IS NULL AND g.feature = main_feature AND g.revoked_at IS NULL AND g.starts_at <= statement_timestamp() AND (g.ends_at IS NULL OR g.ends_at > statement_timestamp()))
  SELECT ARRAY(SELECT a FROM unnest(bm.store_partner_every_action()) a WHERE bm.area_allows(t, member, NULL, which, a)
    AND NOT (EXISTS (SELECT 1 FROM held WHERE held.membership_id = owner_membership AND held.x = a) AND NOT EXISTS (SELECT 1 FROM held WHERE held.membership_id = member AND held.x = a)))
$$;
CREATE FUNCTION bm.partner_stores_state(t uuid, member uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('membership_id', m.id, 'role', CASE WHEN bm.is_store_partner(t, m.id) THEN 'partner' ELSE m.role::text END,
      'all_stores', m.role IN ('primary_owner', 'partner'), 'location_ids', s.ids, 'version', md5(m.version || m.role::text || m.status || bm.is_store_partner(t, m.id) || s.ids::text))
    FROM bm.tenant_memberships m
    CROSS JOIN LATERAL (SELECT COALESCE(jsonb_agg(DISTINCT a.location_id), '[]'::jsonb) AS ids FROM bm.employee_location_assignments a
      WHERE a.tenant_id = t AND a.employee_membership_id = m.id AND a.status = 'active') s
   WHERE m.tenant_id = t AND m.id = member
$$;
CREATE FUNCTION bm.partner_stores_owner(session_id uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = s.tenant_id AND m.id = s.membership_id
                    AND m.role = 'primary_owner' AND m.protected_primary AND m.status = 'active') THEN
    RAISE EXCEPTION 'Only the owner' USING ERRCODE = 'BM403', CONSTRAINT = 'store_partner_owner_only';
  END IF;
  RETURN QUERY SELECT s.tenant_id, s.actor_id, s.membership_id;
END $$;
CREATE FUNCTION bm.partner_stores_read(session_id uuid, member uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; state jsonb;
BEGIN
  SELECT * INTO o FROM bm.partner_stores_owner(session_id);
  state := bm.partner_stores_state(o.tenant_id, member);
  IF state IS NULL THEN RAISE EXCEPTION 'Person unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'person_access'; END IF;
  RETURN state;
END $$;

-- The owner makes someone a partner for all stores or for the chosen ones, or changes which ones.
CREATE FUNCTION bm.partner_stores_set(session_id uuid, member uuid, everywhere boolean, locs uuid[], expected text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; m record; before_ jsonb; limits jsonb; wanted uuid[]; had boolean; invites boolean; gone uuid; place uuid; result jsonb; item record;
BEGIN
  IF NOT bm.session_passkey_recent(session_id) THEN
    RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up';
  END IF;
  SELECT * INTO o FROM bm.partner_stores_owner(session_id);
  wanted := ARRAY(SELECT DISTINCT x FROM unnest(locs) x WHERE x IS NOT NULL ORDER BY x);
  IF everywhere IS NULL OR cardinality(wanted) > 200 OR (everywhere AND cardinality(wanted) > 0) THEN
    RAISE EXCEPTION 'Invalid stores' USING ERRCODE = 'BM422', CONSTRAINT = 'partner_stores_invalid';
  END IF;
  IF NOT everywhere AND cardinality(wanted) = 0 THEN
    RAISE EXCEPTION 'Choose a store' USING ERRCODE = 'BM422', CONSTRAINT = 'partner_stores_none';
  END IF;
  IF (SELECT count(*) FROM bm.locations l WHERE l.tenant_id = o.tenant_id AND l.id = ANY (wanted)) <> cardinality(wanted) THEN
    RAISE EXCEPTION 'Store unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'partner_store_missing';
  END IF;
  -- The same lock as every other access change (access.ts).
  PERFORM pg_advisory_xact_lock(hashtextextended(o.tenant_id::text, 0));
  SELECT x.id, x.role::text AS role, x.status, x.protected_primary INTO m FROM bm.tenant_memberships x WHERE x.tenant_id = o.tenant_id AND x.id = member FOR UPDATE;
  IF NOT FOUND OR m.status <> 'active' THEN RAISE EXCEPTION 'Person unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'person_access'; END IF;
  IF m.protected_primary OR m.role = 'primary_owner' OR member = o.membership_id THEN
    RAISE EXCEPTION 'Fixed' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_fixed';
  END IF;
  before_ := bm.partner_stores_state(o.tenant_id, member);
  IF before_->>'version' IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Changed' USING ERRCODE = 'BM409', CONSTRAINT = 'person_access_changed';
  END IF;
  had := bm.is_store_partner(o.tenant_id, member);
  -- A partner keeps what the owner took away. Anyone else starts as a partner does: with everything on.
  IF had THEN
    SELECT jsonb_object_agg(a, to_jsonb(bm.store_partner_common(o.tenant_id, member, a))) INTO limits
      FROM unnest(ARRAY['operations','schedules','pay','cash','reports','team','settings']) a
     WHERE NOT bm.store_partner_every_action() <@ bm.store_partner_common(o.tenant_id, member, a);
    invites := NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments s WHERE s.tenant_id = o.tenant_id AND s.employee_membership_id = member AND s.status = 'active'
      AND NOT EXISTS (SELECT 1 FROM bm.manager_invite_on i WHERE i.tenant_id = s.tenant_id AND i.membership_id = member AND i.location_id = s.location_id));
  ELSE
    IF m.role = 'partner' THEN
      SELECT jsonb_object_agg(q.area, to_jsonb(q.allowed)) INTO limits
        FROM (SELECT v.area, bm.partner_actions(o.tenant_id, member, o.membership_id, v.area, v.feature) AS allowed
                FROM (VALUES ('operations', 'operations'), ('schedules', 'schedules'), ('pay', 'payroll'), ('cash', NULL), ('reports', 'financial_reports'),
                             ('team', 'memberships'), ('settings', 'integration_settings')) AS v(area, feature)) q
       WHERE NOT bm.store_partner_every_action() <@ q.allowed;
    END IF;
    invites := true;
  END IF;

  IF everywhere THEN
    IF m.role <> 'partner' THEN
      -- The role change ends his store assignments and permissions (bm.reconcile_membership_authority).
      UPDATE bm.tenant_memberships x SET role = 'partner', store_partner = false, version = x.version + 1, updated_at = transaction_timestamp()
       WHERE x.tenant_id = o.tenant_id AND x.id = member;
      PERFORM bm.partner_access_seed(o.tenant_id, member, o.membership_id);
      FOR item IN SELECT key AS area, value AS actions FROM jsonb_each(COALESCE(limits, '{}'::jsonb)) LOOP
        INSERT INTO bm.person_access_limits (tenant_id, membership_id, location_id, area, actions, set_by)
        VALUES (o.tenant_id, member, NULL, item.area, ARRAY(SELECT jsonb_array_elements_text(item.actions)), o.actor_id);
        UPDATE bm.permission_grants g SET actions = ARRAY(SELECT a FROM unnest(g.actions) a WHERE item.actions ? a), version = g.version + 1
         WHERE g.tenant_id = o.tenant_id AND g.membership_id = member AND g.location_id IS NULL AND g.revoked_at IS NULL
           AND bm.manager_area_of(g.feature) = item.area AND EXISTS (SELECT 1 FROM unnest(g.actions) a WHERE item.actions ? a);
        UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
         WHERE g.tenant_id = o.tenant_id AND g.membership_id = member AND g.location_id IS NULL AND g.revoked_at IS NULL
           AND bm.manager_area_of(g.feature) = item.area AND NOT EXISTS (SELECT 1 FROM unnest(g.actions) a WHERE item.actions ? a);
      END LOOP;
    END IF;
  ELSE
    IF NOT had THEN
      UPDATE bm.tenant_memberships x SET role = 'manager', store_partner = true, version = x.version + 1, updated_at = transaction_timestamp()
       WHERE x.tenant_id = o.tenant_id AND x.id = member;
    END IF;
    FOR gone IN SELECT a.location_id FROM bm.employee_location_assignments a
                 WHERE a.tenant_id = o.tenant_id AND a.employee_membership_id = member AND a.status = 'active' AND NOT a.location_id = ANY (wanted) LOOP
      UPDATE bm.employee_location_assignments a SET status = 'inactive', version = a.version + 1, updated_at = transaction_timestamp()
       WHERE a.tenant_id = o.tenant_id AND a.employee_membership_id = member AND a.location_id = gone AND a.status = 'active';
      UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
       WHERE g.tenant_id = o.tenant_id AND g.membership_id = member AND g.location_id = gone AND g.revoked_at IS NULL;
      DELETE FROM bm.manager_invite_on i WHERE i.tenant_id = o.tenant_id AND i.membership_id = member AND i.location_id = gone;
    END LOOP;
    UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
     WHERE g.tenant_id = o.tenant_id AND g.membership_id = member AND g.location_id IS NULL AND g.revoked_at IS NULL;
    FOREACH place IN ARRAY wanted LOOP
      -- A store he already had keeps its switches.
      CONTINUE WHEN had AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(before_->'location_ids') b WHERE b = place::text);
      PERFORM bm.store_partner_place(o.tenant_id, member, place, limits, invites, o.actor_id);
    END LOOP;
    -- Invitations he sent as a partner for every store.
    UPDATE bm.user_enrollment_invitations i SET revoked_at = transaction_timestamp(), version = i.version + 1, updated_at = transaction_timestamp()
     WHERE i.tenant_id = o.tenant_id AND i.issued_by_membership_id = member AND i.location_id IS NULL AND i.redeemed_at IS NULL AND i.revoked_at IS NULL;
  END IF;
  result := bm.partner_stores_state(o.tenant_id, member);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (o.tenant_id, gen_random_uuid(), NULL, o.actor_id, 'user', 'partner_stores.changed', 'access', member, 1,
          jsonb_build_object('before', before_ - 'version', 'after', result - 'version'));
  RETURN result;
END $$;

-- An invitation for a partner with only some stores. The stores are ready when he accepts.
CREATE FUNCTION bm.create_store_partner_invitation(session_id uuid, email text, hours integer, token_hash text, command_key text, locs uuid[]) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; wanted uuid[]; result jsonb; invitation uuid; earlier uuid[];
BEGIN
  SELECT * INTO o FROM bm.partner_stores_owner(session_id);
  wanted := ARRAY(SELECT DISTINCT x FROM unnest(locs) x WHERE x IS NOT NULL ORDER BY x);
  IF cardinality(wanted) = 0 OR cardinality(wanted) > 200 THEN
    RAISE EXCEPTION 'Choose a store' USING ERRCODE = 'BM422', CONSTRAINT = 'partner_stores_none';
  END IF;
  IF (SELECT count(*) FROM bm.locations l WHERE l.tenant_id = o.tenant_id AND l.id = ANY (wanted)) <> cardinality(wanted) THEN
    RAISE EXCEPTION 'Store unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'partner_store_missing';
  END IF;
  result := bm.create_user_enrollment_invitation(session_id, email, 'partner', hours, token_hash, command_key);
  invitation := (result->>'id')::uuid;
  SELECT array_agg(p.location_id ORDER BY p.location_id) INTO earlier FROM bm.partner_invite_stores p WHERE p.tenant_id = o.tenant_id AND p.invitation_id = invitation;
  IF earlier IS NULL THEN
    UPDATE bm.user_enrollment_invitations i SET some_stores = true WHERE i.tenant_id = o.tenant_id AND i.id = invitation AND i.version = 1
       AND i.redeemed_at IS NULL AND i.revoked_at IS NULL AND i.created_at = transaction_timestamp();
    IF NOT FOUND THEN RAISE EXCEPTION 'conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'user_enrollment_idempotency_conflict'; END IF;
    INSERT INTO bm.partner_invite_stores (tenant_id, invitation_id, location_id) SELECT o.tenant_id, invitation, x FROM unnest(wanted) x;
  ELSIF earlier <> wanted THEN
    RAISE EXCEPTION 'conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'user_enrollment_idempotency_conflict';
  END IF;
  RETURN result;
END $$;
CREATE FUNCTION bm.partner_invite_store_names(t uuid, invitation uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT string_agg(l.name, ', ' ORDER BY l.name) FROM bm.partner_invite_stores p JOIN bm.locations l ON l.tenant_id = p.tenant_id AND l.id = p.location_id
   WHERE p.tenant_id = t AND p.invitation_id = invitation
$$;
CREATE FUNCTION bm.store_partner_joins(t uuid, member uuid, invitation uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE place uuid; sender uuid;
BEGIN
  SELECT m.user_id INTO sender FROM bm.user_enrollment_invitations i JOIN bm.tenant_memberships m ON m.tenant_id = i.tenant_id AND m.id = i.issued_by_membership_id
   WHERE i.tenant_id = t AND i.id = invitation;
  UPDATE bm.tenant_memberships m SET store_partner = true WHERE m.tenant_id = t AND m.id = member AND m.role = 'manager';
  FOR place IN SELECT p.location_id FROM bm.partner_invite_stores p WHERE p.tenant_id = t AND p.invitation_id = invitation LOOP
    PERFORM bm.store_partner_place(t, member, place, NULL, true, sender);
  END LOOP;
END $$;

-- The owner makes him an ordinary manager or employee, through the usual role change (access.ts).
CREATE FUNCTION bm.store_partner_end(member uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE t uuid := bm.current_tenant_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.user_id = bm.current_actor_id() AND m.status = 'active' AND m.role = 'primary_owner') THEN
    RAISE EXCEPTION 'Only the owner' USING ERRCODE = 'BM403', CONSTRAINT = 'store_partner_owner_only';
  END IF;
  UPDATE bm.tenant_memberships m SET store_partner = false WHERE m.tenant_id = t AND m.id = member AND m.store_partner;
  RETURN FOUND;
END $$;

-- Only the owner changes a partner. To the older rules he looks like a manager, so this is checked where it is saved.
CREATE FUNCTION bm.store_partner_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r jsonb := to_jsonb(COALESCE(NEW, OLD)); subject uuid; actor uuid := bm.current_actor_id();
BEGIN
  subject := (CASE TG_TABLE_NAME WHEN 'tenant_memberships' THEN r->>'id' WHEN 'permission_grants' THEN r->>'membership_id' ELSE r->>'employee_membership_id' END)::uuid;
  IF actor IS NOT NULL AND (bm.is_store_partner((r->>'tenant_id')::uuid, subject) OR COALESCE((r->>'store_partner')::boolean, false)) AND NOT EXISTS (
       SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = (r->>'tenant_id')::uuid AND m.user_id = actor AND m.status = 'active' AND m.role = 'primary_owner') THEN
    RAISE EXCEPTION 'Only the owner can change a partner' USING ERRCODE = 'BM403', CONSTRAINT = 'store_partner_owner_only';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER tenant_memberships_store_partner BEFORE UPDATE OF role, status, store_partner ON bm.tenant_memberships FOR EACH ROW EXECUTE FUNCTION bm.store_partner_guard();
CREATE TRIGGER employee_location_store_partner BEFORE INSERT OR UPDATE OR DELETE ON bm.employee_location_assignments FOR EACH ROW EXECUTE FUNCTION bm.store_partner_guard();
CREATE TRIGGER permission_grants_store_partner BEFORE INSERT OR UPDATE OR DELETE ON bm.permission_grants FOR EACH ROW EXECUTE FUNCTION bm.store_partner_guard();

-- Who may open a store: the owner, and a partner for some stores, who gets it as one of his.
CREATE FUNCTION bm.store_opener_context(requested_session_id uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, store_partner boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF FOUND AND c.support_grant_id IS NULL AND c.membership_role = 'manager' AND bm.is_store_partner(c.tenant_id, c.membership_id) THEN
    RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, true;
    RETURN;
  END IF;
  RETURN QUERY SELECT x.tenant_id, x.actor_id, x.membership_id, false FROM bm.v1_owner_context(requested_session_id) x;
END $$;
-- The companies his stores belong to; a new store of his goes under one of them.
CREATE FUNCTION bm.store_partner_company(t uuid, member uuid, company uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = t AND l.legal_entity_id = company AND bm.manager_runs_store(t, member, l.id, NULL))
$$;
CREATE FUNCTION bm.store_partner_opened(t uuid, member uuid, loc uuid, actor uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE limits jsonb; invites boolean;
BEGIN
  SELECT jsonb_object_agg(a, to_jsonb(bm.store_partner_common(t, member, a))) INTO limits
    FROM unnest(ARRAY['operations','schedules','pay','cash','reports','team','settings']) a
   WHERE NOT bm.store_partner_every_action() <@ bm.store_partner_common(t, member, a);
  invites := NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments s WHERE s.tenant_id = t AND s.employee_membership_id = member AND s.status = 'active'
    AND NOT EXISTS (SELECT 1 FROM bm.manager_invite_on i WHERE i.tenant_id = t AND i.membership_id = member AND i.location_id = s.location_id));
  PERFORM bm.store_partner_place(t, member, loc, limits, invites, actor);
END $$;

-- Advances: the owner, partners with Pay, and a partner for some stores at his stores.
CREATE FUNCTION bm.advance_open_to(t uuid, member uuid, member_role text, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN member_role IN ('primary_owner', 'partner') THEN bm.area_allows(t, member, NULL, 'pay', 'view') ELSE bm.store_partner_at(t, member, loc, 'pay') END
$$;

-- Money: which stores the person reading may see. Set by bm.cash_session, which every cash read goes through.
CREATE FUNCTION bm.cash_hides(t uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT loc IS NOT NULL AND bm.store_partner_hides(t, NULLIF(current_setting('bm.cash_viewer', true), '')::uuid, loc)
$$;
CREATE FUNCTION bm.cash_person_name(t uuid, who uuid, masked boolean) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN NOT masked OR EXISTS (
      SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.user_id = who AND (m.role IN ('primary_owner', 'partner')
        OR EXISTS (SELECT 1 FROM bm.employee_location_assignments a WHERE a.tenant_id = t AND a.employee_membership_id = m.id AND a.status = 'active' AND NOT bm.cash_hides(t, a.location_id))))
    THEN bm.cash_user_name(who) ELSE 'Another store' END
$$;
-- What someone wrote on a transfer, unless it names the store he does not have.
CREATE FUNCTION bm.cash_text(m bm.cash_movements, words text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id IN (m.from_location, m.to_location)
      AND bm.cash_hides(l.tenant_id, l.id) AND strpos(lower(words), lower(btrim(l.name))) > 0) THEN NULL ELSE words END
$$;
CREATE OR REPLACE FUNCTION bm.cash_movement_json(m bm.cash_movements, side text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'kind', m.kind, 'side', side, 'cents', m.cents,
    'at', bm.operations_utc_text(m.occurred_at), 'on', m.occurred_on, 'saved_at', bm.operations_utc_text(m.created_at),
    'by', CASE WHEN m.auto THEN 'Automatic' ELSE bm.cash_person_name(m.tenant_id, m.created_by, h.f OR h.o) END, 'auto', m.auto, 'full', m.full_amount,
    'note', bm.cash_text(m, m.note), 'photo', CASE WHEN h.f THEN NULL ELSE m.evidence_id END, 'pnc_date', m.pnc_date,
    'before', CASE WHEN side = 'out' THEN CASE WHEN m.from_type IN ('ones', 'weekend') AND NOT h.f THEN m.from_before END
                   ELSE CASE WHEN m.to_type IN ('ones', 'weekend') AND NOT h.o THEN m.to_before END END,
    'after', CASE WHEN side = 'out' THEN CASE WHEN m.from_type IN ('ones', 'weekend') AND NOT h.f THEN m.from_before - m.cents END
                  ELSE CASE WHEN m.to_type IN ('ones', 'weekend') AND NOT h.o THEN m.to_before + m.cents END END,
    'from', CASE WHEN h.f THEN jsonb_build_object('location_id', NULL, 'location', 'Another store', 'type', m.from_type, 'type_name', 'Another store', 'bank_id', NULL)
      ELSE jsonb_build_object('location_id', m.from_location,
      'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.from_location),
      'type', m.from_type, 'type_name', bm.cash_end_name(m.tenant_id, m.from_type, m.from_bank), 'bank_id', m.from_bank) END,
    'to', CASE WHEN m.to_type IS NULL THEN NULL
      WHEN h.o THEN jsonb_build_object('location_id', NULL, 'location', 'Another store', 'type', m.to_type, 'type_name', 'Another store', 'bank_id', NULL)
      ELSE jsonb_build_object('location_id', m.to_location,
      'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.to_location),
      'type', m.to_type, 'type_name', bm.cash_end_name(m.tenant_id, m.to_type, m.to_bank), 'bank_id', m.to_bank) END,
    'state', m.state, 'undone_by', CASE WHEN m.undone_by IS NULL THEN NULL ELSE bm.cash_person_name(m.tenant_id, m.undone_by, h.f OR h.o) END,
    'undone_at', CASE WHEN m.undone_at IS NULL THEN NULL ELSE bm.operations_utc_text(m.undone_at) END, 'undo_reason', bm.cash_text(m, m.undo_reason))
    || CASE WHEN h.f OR h.o THEN jsonb_build_object('other_store', true) ELSE '{}'::jsonb END
    FROM (SELECT bm.cash_hides(m.tenant_id, m.from_location) AS f, bm.cash_hides(m.tenant_id, m.to_location) AS o) h
$$;

-- The rules that change, one exact place at a time: function, times found, what it says now, what it says after.
DO $patch$
DECLARE s record; body text; n integer;
  staff constant text := $a$ctx.membership_role NOT IN('primary_owner','partner')$a$;
  staff_ constant text := $a$NOT (ctx.membership_role IN('primary_owner','partner') OR bm.store_partner_at(ctx.tenant_id,ctx.membership_id,loc,'operations'))$a$;
BEGIN
  FOR s IN SELECT * FROM (VALUES
    -- Corrections after the deadline.
    ('bm.ebt_mutate(uuid,uuid,uuid,text,uuid,jsonb,text)', 4, staff, staff_),
    ('bm.lottery_mutate(uuid,uuid,uuid,text,uuid,jsonb,text)', 4, staff, staff_),
    ('bm.fuel_mutate(uuid,uuid,uuid,text,uuid,jsonb,text)', 3, staff, staff_),
    ('bm.ebt_can_mutate(uuid,uuid,uuid,uuid,text)', 1, $a$ctx.membership_role IN('primary_owner','partner')$a$, $a$ctx.membership_role IN('primary_owner','partner') OR bm.store_partner_at(ctx.tenant_id,ctx.membership_id,c.location_id,'operations')$a$),
    ('bm.lottery_can_mutate(uuid,uuid,uuid,uuid,text)', 1, $a$ctx.membership_role IN('primary_owner','partner')$a$, $a$ctx.membership_role IN('primary_owner','partner') OR bm.store_partner_at(ctx.tenant_id,ctx.membership_id,c.location_id,'operations')$a$),
    ('bm.fuel_personal_can_mutate(uuid,uuid,uuid,text)', 1, $a$ctx.membership_role IN('primary_owner','partner')$a$, $a$ctx.membership_role IN('primary_owner','partner') OR bm.store_partner_at(ctx.tenant_id,ctx.membership_id,c.location_id,'operations')$a$),
    ('bm.lot_ctx(uuid,uuid,uuid,boolean)', 1, $a$ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner'), d$a$, $a$ctx.support_grant_id IS NULL AND (ctx.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(ctx.tenant_id, ctx.membership_id, loc, 'operations')), d$a$),
    ('bm.pnc_days_ctx(uuid,uuid,uuid,boolean)', 1, $a$ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner'),$a$, $a$ctx.support_grant_id IS NULL AND (ctx.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(ctx.tenant_id, ctx.membership_id, loc, 'operations')),$a$),
    -- A closed month the owner reopened.
    ('bm.month_guard()', 1, $a$actor_role IN ('primary_owner', 'partner')$a$, $a$actor_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at((r->>'tenant_id')::uuid, actor, loc, 'operations')$a$),
    ('bm.month_fix_state(uuid,uuid,date,uuid)', 1, $a$actor_role IN ('primary_owner', 'partner')$a$, $a$actor_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at(t, actor, loc, 'operations')$a$),
    ('bm.pnc_day_month_guard(uuid,uuid,date,uuid,uuid,jsonb,jsonb)', 1, $a$COALESCE(actor_role, '') IN ('primary_owner', 'partner')$a$, $a$COALESCE(actor_role, '') IN ('primary_owner', 'partner') OR bm.store_partner_user_at(t, actor, loc, 'operations')$a$),
    ('bm.pay_guard_check()', 1, $a$actor_role IN ('primary_owner', 'partner')$a$, $a$actor_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at(NEW.tenant_id, NEW.actor_id, NEW.location_id, 'pay')$a$),
    -- Fuel, the store's settings and its schedule.
    ('bm.fuel_ledger_change_start(uuid,uuid,jsonb)', 1, $a$ctx.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (ctx.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at(ctx.tenant_id, ctx.actor_id, loc, 'operations'))$a$),
    ('bm.fuel_photo_review_decide(uuid,uuid,uuid,text)', 1, $a$ctx.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (ctx.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at(ctx.tenant_id, ctx.actor_id, loc, 'operations'))$a$),
    ('bm.fuel_photo_review_list(uuid,uuid)', 1, $a$ctx.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (ctx.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_user_at(ctx.tenant_id, ctx.actor_id, loc, 'operations'))$a$),
    ('bm.get_pnc_auto_post(uuid,uuid)', 1, $a$'can_edit', (context.membership_role = 'primary_owner'$a$, $a$'can_edit', (context.membership_role = 'primary_owner' OR bm.store_partner_at(context.tenant_id, context.membership_id, requested_location_id, 'operations') AND bm.area_allows(context.tenant_id, context.membership_id, requested_location_id, 'operations', 'manage_settings')$a$),
    ('bm.set_pnc_auto_post(uuid,uuid,boolean,integer)', 1, $a$NOT (context.membership_role = 'primary_owner'$a$, $a$NOT (context.membership_role = 'primary_owner' OR bm.store_partner_at(context.tenant_id, context.membership_id, requested_location_id, 'operations') AND bm.area_allows(context.tenant_id, context.membership_id, requested_location_id, 'operations', 'manage_settings')$a$),
    ('bm.list_shifts_outside_calendar(uuid,uuid)', 1, $a$context.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (context.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(context.tenant_id, context.membership_id, requested_location_id, 'schedules'))$a$),
    ('bm.remove_shifts_outside_calendar(uuid,uuid,uuid[],text)', 1, $a$context.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (context.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(context.tenant_id, context.membership_id, requested_location_id, 'schedules') AND bm.area_allows(context.tenant_id, context.membership_id, requested_location_id, 'schedules', 'cancel'))$a$),
    ('bm.end_duplicate_location_record(uuid,uuid,uuid,integer,text)', 1, $a$context.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (context.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(context.tenant_id, context.membership_id, requested_location_id, 'team'))$a$),
    ('bm.own_time_needs_clock(uuid,uuid)', 1, $a$m.role NOT IN ('primary_owner', 'partner')$a$, $a$m.role NOT IN ('primary_owner', 'partner') AND NOT bm.is_store_partner(t, m.id)$a$),
    -- Setup checklist: he sees the pay steps, and he is not "the people who work here".
    ('bm.location_setup_readiness(uuid,uuid[])', 1, $a$IF owner_view THEN$a$, $a$IF owner_view OR bm.store_partner_at(a.tenant_id, a.membership_id, loc.id, 'pay') THEN$a$),
    ('bm.location_setup_readiness(uuid,uuid[])', 2, $a$WHERE x.tenant_id = a.tenant_id AND x.location_id = loc.id AND x.status = 'active'$a$, $a$WHERE x.tenant_id = a.tenant_id AND x.location_id = loc.id AND x.status = 'active' AND NOT bm.is_store_partner(x.tenant_id, x.employee_membership_id)$a$),
    -- Documents: at his stores he sees what owners see. The Company folder stays as it is for managers.
    ('bm.doc_ctx(uuid,uuid)', 1, $a$IF c.role IN ('primary_owner', 'partner') THEN r := 'owner';$a$, $a$IF c.role IN ('primary_owner', 'partner') OR bm.store_partner_at(c.t, c.m, loc, NULL) THEN r := 'owner';$a$),
    ('bm.license_record_allowed(uuid,uuid,uuid)', 1, $a$CASE WHEN m.role IN('primary_owner','partner') THEN$a$, $a$CASE WHEN m.role IN('primary_owner','partner') OR bm.store_partner_at(t,m.id,l.location_id,NULL) THEN$a$),
    -- Pay and advances.
    ('bm.pay_scope(uuid)', 1, $a$RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, owner,$a$, $a$owner := c.membership_role IN ('primary_owner', 'partner') OR bm.store_partner_at(c.tenant_id, c.membership_id, l.id, 'pay');
    RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, owner,$a$),
    ('bm.pay_advances(uuid)', 1, $a$c.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (c.membership_role IN ('primary_owner', 'partner') OR bm.is_store_partner(c.tenant_id, c.membership_id))$a$),
    ('bm.pay_advances(uuid)', 3, $a$WHERE a.tenant_id = c.tenant_id AND a.state$a$, $a$WHERE a.tenant_id = c.tenant_id AND bm.advance_open_to(c.tenant_id, c.membership_id, c.membership_role::text, a.location_id) AND a.state$a$),
    ('bm.pay_advance_decide(uuid,uuid,boolean,text,integer)', 1, $a$c.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (c.membership_role IN ('primary_owner', 'partner') OR bm.is_store_partner(c.tenant_id, c.membership_id))$a$),
    ('bm.pay_advance_decide(uuid,uuid,boolean,text,integer)', 1, $a$IF NOT FOUND THEN RAISE EXCEPTION 'advance not found'$a$, $a$IF NOT FOUND OR NOT bm.advance_open_to(c.tenant_id, c.membership_id, c.membership_role::text, adv.location_id) THEN RAISE EXCEPTION 'advance not found'$a$),
    ('bm.pay_advance_repay(uuid,uuid,bigint,date,text,text,text)', 1, $a$c.membership_role NOT IN ('primary_owner', 'partner')$a$, $a$NOT (c.membership_role IN ('primary_owner', 'partner') OR bm.is_store_partner(c.tenant_id, c.membership_id))$a$),
    ('bm.pay_advance_repay(uuid,uuid,bigint,date,text,text,text)', 1, $a$IF NOT FOUND THEN RAISE EXCEPTION 'advance not found'$a$, $a$IF NOT FOUND OR NOT bm.advance_open_to(c.tenant_id, c.membership_id, c.membership_role::text, adv.location_id) THEN RAISE EXCEPTION 'advance not found'$a$),
    ('bm.list_authorized_advances(uuid,uuid,uuid,integer)', 1, $a$(context.membership_role IN ('primary_owner','partner') OR$a$, $a$(bm.advance_open_to(context.tenant_id,context.membership_id,context.membership_role::text,a.location_id) OR$a$),
    ('bm.get_authorized_advance(uuid,uuid,uuid)', 1, $a$(context.membership_role IN ('primary_owner','partner') OR$a$, $a$(bm.advance_open_to(context.tenant_id,context.membership_id,context.membership_role::text,advance_row.location_id) OR$a$),
    ('bm.notification_visible_before_licenses(bm.notification_inbox)', 1, $a$OR m.role='primary_owner' OR (m.role='partner' AND bm.area_allows(n.tenant_id,m.id,NULL,'pay','view'))$a$, $a$OR bm.advance_open_to(n.tenant_id,m.id,m.role::text,n.location_id)$a$),
    -- People: he manages the managers and employees of his stores. Only the owner changes him.
    ('bm.person_access_scope(uuid,uuid,uuid)', 1, $a$WHEN 'manager' THEN m.role = 'employee' AND$a$, $a$WHEN 'manager' THEN (m.role = 'employee' OR m.role = 'manager' AND bm.is_store_partner(s.tenant_id, s.membership_id)) AND$a$),
    ('bm.person_access_scope(uuid,uuid,uuid)', 1, $a$AND (m.role <> 'partner' OR s.role = 'primary_owner'),$a$, $a$AND (s.role = 'primary_owner' OR m.role <> 'partner' AND NOT bm.is_store_partner(s.tenant_id, member)),$a$),
    ('bm.person_access_set(uuid,uuid,uuid,jsonb,text)', 1, $a$ELSIF turn_on AND c.actor_role = 'manager' AND EXISTS ($a$, $a$ELSIF turn_on AND bm.is_store_partner(c.tenant_id, c.actor_membership) AND EXISTS (
         SELECT 1 FROM unnest(CASE WHEN cardinality(raw) = 0 THEN ARRAY['view'] ELSE raw END) a
          WHERE NOT a = ANY (bm.store_partner_actions(c.tenant_id, c.actor_membership, loc, CASE WHEN which = 'invite' THEN 'team' ELSE which END))) THEN
      RAISE EXCEPTION 'More than you have' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_ceiling';
    ELSIF turn_on AND c.actor_role = 'manager' AND NOT bm.is_store_partner(c.tenant_id, c.actor_membership) AND EXISTS ($a$),
    ('bm.person_access_set(uuid,uuid,uuid,jsonb,text)', 1, $a$IF c.member_role = 'partner' AND bm.partner_is_limited(c.tenant_id, member) THEN$a$, $a$IF bm.partner_is_limited(c.tenant_id, member) THEN$a$),
    ('bm.partner_is_limited(uuid,uuid)', 1, $a$AND m.role = 'partner')$a$, $a$AND m.role = 'partner')
      OR bm.is_store_partner(t, member) AND EXISTS (
        SELECT 1 FROM bm.employee_location_assignments s, unnest(ARRAY['operations','schedules','pay','cash','reports','team','settings']) a
         WHERE s.tenant_id = t AND s.employee_membership_id = member AND s.status = 'active' AND NOT bm.store_partner_every_action() <@ bm.store_partner_actions(t, member, s.location_id, a))$a$),
    ('bm.manager_access_read(uuid,uuid,uuid)', 1, $a$IF s.role NOT IN ('primary_owner', 'partner') OR NOT EXISTS ($a$, $a$IF NOT (s.role IN ('primary_owner', 'partner') OR bm.store_partner_at(s.tenant_id, s.membership_id, loc, 'team')) OR NOT EXISTS ($a$),
    ('bm.manager_access_set_unchecked(uuid,uuid,uuid,text,boolean)', 1, $a$  IF which = 'invite' THEN$a$, $a$  IF s.role <> 'primary_owner' AND bm.is_store_partner(s.tenant_id, member) THEN
    RAISE EXCEPTION 'Only the owner can change a partner' USING ERRCODE = 'BM403', CONSTRAINT = 'store_partner_owner_only';
  END IF;
  IF turn_on AND bm.is_store_partner(s.tenant_id, s.membership_id)
     AND NOT 'view' = ANY (bm.store_partner_actions(s.tenant_id, s.membership_id, loc, CASE WHEN which = 'invite' THEN 'team' ELSE which END)) THEN
    RAISE EXCEPTION 'More than you have' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_ceiling';
  END IF;
  IF which = 'invite' THEN$a$),
    ('bm.discover_administration_options(uuid,text,text,uuid,integer)', 1, $a$membership.version, membership.protected_primary$a$, $a$membership.version, membership.protected_primary, bm.is_store_partner(membership.tenant_id, membership.id) AS store_partner$a$),
    ('bm.discover_administration_options(uuid,text,text,uuid,integer)', 1, $a$bm.manager_team_sees(context.selected_tenant_id, context.membership_id, assignment.employee_membership_id))$a$, $a$bm.manager_team_sees(context.selected_tenant_id, context.membership_id, assignment.employee_membership_id) AND NOT bm.store_partner_hides(context.selected_tenant_id, context.membership_id, assignment.location_id))$a$),
    ('bm.discover_administration_options(uuid,text,text,uuid,integer)', 1, $a$bm.manager_team_sees(context.selected_tenant_id, context.membership_id, grant_row.membership_id))$a$, $a$bm.manager_team_sees(context.selected_tenant_id, context.membership_id, grant_row.membership_id) AND NOT bm.store_partner_hides(context.selected_tenant_id, context.membership_id, grant_row.location_id))$a$),
    -- Cash.
    ('bm.cash_session(uuid)', 1, $a$PERFORM set_config('app.tenant_id', c.t::text, true);$a$, $a$PERFORM set_config('app.tenant_id', c.t::text, true);
  PERFORM set_config('bm.cash_viewer', CASE WHEN bm.is_store_partner(c.t, c.m) THEN c.m::text ELSE '' END, true);$a$),
    ('bm.cash_level(uuid,uuid,text,uuid)', 1, $a$  RETURN 1;$a$, $a$  RETURN CASE WHEN bm.is_store_partner(t, membership) THEN 2 ELSE 1 END;$a$),
    ('bm.cash_read(uuid,uuid)', 1, $a$m.status = 'active' AND m.role = 'manager') q;$a$, $a$m.status = 'active' AND m.role = 'manager' AND NOT bm.is_store_partner(m.tenant_id, m.id)) q;$a$),
    ('bm.cash_manager_access_unchecked(uuid,uuid,uuid,boolean)', 1, $a$AND m.role = 'manager') THEN$a$, $a$AND m.role = 'manager' AND NOT bm.is_store_partner(m.tenant_id, m.id)) THEN$a$),
    ('bm.cash_transfers_read(uuid,date,date,boolean)', 1, $a$AND (m.from_location IS NULL OR m.from_location = ANY (ids)) AND (m.to_location IS NULL OR m.to_location = ANY (ids))$a$, $a$AND ((m.from_location IS NULL OR m.from_location = ANY (ids)) AND (m.to_location IS NULL OR m.to_location = ANY (ids))
               OR bm.is_store_partner(s.tenant_id, s.membership_id) AND (m.from_location = ANY (ids) OR m.to_location = ANY (ids)))$a$),
    -- Opening a store.
    ('bm.create_location_v1(uuid,uuid,text,text,text,time without time zone,text,time without time zone,text,date,text)', 1, $a$SELECT * INTO context FROM bm.v1_owner_context(requested_session_id);$a$, $a$SELECT * INTO context FROM bm.store_opener_context(requested_session_id);$a$),
    ('bm.create_location_v1(uuid,uuid,text,text,text,time without time zone,text,time without time zone,text,date,text)', 1, $a$entity.id = requested_legal_entity_id
  ) THEN$a$, $a$entity.id = requested_legal_entity_id
  ) OR context.store_partner AND NOT bm.store_partner_company(context.tenant_id, context.membership_id, requested_legal_entity_id) THEN$a$),
    ('bm.create_location_v1(uuid,uuid,text,text,text,time without time zone,text,time without time zone,text,date,text)', 1, $a$  response := jsonb_build_object($a$, $a$  IF context.store_partner THEN
    PERFORM bm.store_partner_opened(context.tenant_id, context.membership_id, resolved_location_id, context.actor_id);
  END IF;
  response := jsonb_build_object($a$),
    ('bm.list_legal_entities_v1(uuid)', 1, $a$SELECT * INTO context FROM bm.v1_owner_context(requested_session_id);$a$, $a$SELECT * INTO context FROM bm.store_opener_context(requested_session_id);$a$),
    ('bm.list_legal_entities_v1(uuid)', 1, $a$WHERE entity.tenant_id = context.tenant_id;$a$, $a$WHERE entity.tenant_id = context.tenant_id
     AND (NOT context.store_partner OR bm.store_partner_company(context.tenant_id, context.membership_id, entity.id));$a$),
    -- Accepting an invitation with stores.
    ('bm.redeem_user_enrollment_invitation(uuid,text,text)', 1, $a$session_row.user_id,invitation.intended_role,'active'$a$, $a$session_row.user_id,CASE WHEN invitation.some_stores THEN 'manager' ELSE invitation.intended_role END,'active'$a$),
    ('bm.redeem_user_enrollment_invitation(uuid,text,text)', 1, $a$IF invitation.intended_role='partner' THEN$a$, $a$IF invitation.some_stores THEN
    PERFORM bm.store_partner_joins(invitation.tenant_id, resolved_membership_id, invitation.id);
  ELSIF invitation.intended_role='partner' THEN$a$),
    ('bm.list_user_enrollment_invitations(uuid,integer)', 1, $a$'location',(SELECT l.name FROM bm.locations l WHERE l.tenant_id = invitation.tenant_id AND l.id = invitation.location_id)$a$, $a$'some_stores',invitation.some_stores,'location',CASE WHEN invitation.some_stores THEN bm.partner_invite_store_names(invitation.tenant_id, invitation.id) ELSE (SELECT l.name FROM bm.locations l WHERE l.tenant_id = invitation.tenant_id AND l.id = invitation.location_id) END$a$)
  ) AS v(fn, times, now_, after_) LOOP
    body := pg_get_functiondef(s.fn::regprocedure);
    n := (length(body) - length(replace(body, s.now_, ''))) / length(s.now_);
    IF n <> s.times THEN RAISE EXCEPTION '% found % times, expected %: %', s.fn, n, s.times, s.now_; END IF;
    EXECUTE replace(body, s.now_, s.after_);
  END LOOP;
END $patch$;

DO $owners$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname IN ('is_store_partner', 'store_partner_at',
      'store_partner_user_at', 'store_partner_hides', 'store_partner_every_action', 'store_partner_actions', 'store_partner_common', 'store_partner_place',
      'partner_actions', 'partner_stores_state', 'partner_stores_owner', 'partner_stores_read', 'partner_stores_set', 'create_store_partner_invitation', 'partner_invite_store_names', 'store_partner_joins',
      'store_partner_end', 'store_partner_guard', 'store_opener_context', 'store_partner_company', 'store_partner_opened', 'advance_open_to', 'cash_hides', 'cash_person_name', 'cash_text') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $owners$;
GRANT EXECUTE ON FUNCTION bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text) TO bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.store_partner_joins(uuid,uuid,uuid), bm.partner_invite_store_names(uuid,uuid) TO bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.is_store_partner(uuid,uuid), bm.partner_stores_read(uuid,uuid), bm.partner_stores_set(uuid,uuid,boolean,uuid[],text),
  bm.create_store_partner_invitation(uuid,text,integer,text,text,uuid[]), bm.store_partner_end(uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

UPDATE bm.customer_export_registry SET columns = columns || 'some_stores'::text WHERE schema_name = 'bm' AND table_name = 'user_enrollment_invitations';
UPDATE bm.customer_export_registry SET columns = columns || 'store_partner'::text WHERE schema_name = 'bm' AND table_name = 'tenant_memberships';
INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'partner_invite_stores', ARRAY['tenant_id','invitation_id','location_id']::text[], 'tenant', NULL, ARRAY[]::text[], 'The stores chosen in a partner invitation.');
GRANT SELECT ON bm.partner_invite_stores TO bm_bootstrap_owner;
CREATE POLICY customer_export_reader ON bm.partner_invite_stores FOR SELECT TO bm_bootstrap_owner
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid);
