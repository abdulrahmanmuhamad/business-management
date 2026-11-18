-- A manager has everything the owner has at their stores, unless the owner switches something off (owner, 17 Nov 2026).
--
-- Until now a manager only had the narrow grants someone created by hand (and a role change revoked them), so
-- managers on staging saw empty pages and access the owner gave seemed to vanish. Now:
--   * An active manager at an active store holds, at that store, every module the owner holds (all actions, all
--     fields), except Platform support. Grants are created automatically whenever a manager record becomes active
--     and when someone becomes a manager, and once now for every current manager.
--   * The owner switches whole areas off per manager and store (bm.manager_access_off): Daily operations,
--     Schedules & hours, Pay & payroll, Reports & profit, Team & access, Store settings, and Cash & transfers
--     (the existing cash switch). Switching an area off revokes those grants at that store, including any the owner
--     created by hand and any business-wide grant of the same module; switching it on restores them.
--   * Bank accounts, owner and bank transfers, "Who owes whom", cash start setup and undo are open to managers
--     for their own stores (the matrix shows only the owner and their stores). Changing another manager's cash
--     switch stays with owners and partners.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.manager_access_off (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  area text NOT NULL CHECK (area IN ('operations', 'schedules', 'pay', 'reports', 'team', 'settings')),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id, area),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.manager_access_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.manager_access_off FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.manager_access_off TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.manager_access_off FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, DELETE ON bm.manager_access_off TO bm_queue_executor;

-- Which modules each area covers. 'about' (store details) is always on.
CREATE FUNCTION bm.manager_area_of(feature text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN feature IN ('operations', 'evidence', 'sales_categories') THEN 'operations'
    WHEN feature = 'schedules' THEN 'schedules'
    WHEN feature IN ('payroll', 'employee_rates', 'advances') THEN 'pay'
    WHEN feature IN ('financial_reports', 'profitability', 'margins', 'tax_review_flags') THEN 'reports'
    WHEN feature IN ('memberships', 'location_assignments', 'permissions') THEN 'team'
    WHEN feature IN ('integration_settings', 'retention', 'bank_card_data') THEN 'settings'
    ELSE NULL END
$$;

-- Brings one person's manager grants in line with their active manager stores and the owner's switches.
CREATE FUNCTION bm.manager_access_sync(t uuid, member uuid, with_template boolean DEFAULT false) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  owner_membership uuid; place record; feature_name text; wanted_actions text[]; wanted_fields text[]; pay_off boolean;
  all_features text[] := ARRAY['about','profitability','margins','payroll','employee_rates','bank_card_data',
    'financial_reports','tax_review_flags','integration_settings','memberships','location_assignments',
    'permissions','evidence','schedules','operations','advances','retention','sales_categories'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = member
                   AND m.role = 'manager' AND m.status = 'active') THEN
    RETURN;
  END IF;
  SELECT o.id INTO owner_membership FROM bm.tenant_memberships o
   WHERE o.tenant_id = t AND o.role = 'primary_owner' AND o.protected_primary AND o.status = 'active'
   ORDER BY o.id LIMIT 1;
  IF owner_membership IS NULL THEN RETURN; END IF;
  FOR place IN
    SELECT DISTINCT a.location_id FROM bm.employee_location_assignments a
     WHERE a.tenant_id = t AND a.employee_membership_id = member AND a.status = 'active' AND a.location_role = 'manager'
  LOOP
    -- Pay lives in the payroll fields of Operations: with Pay switched off, Operations is added with operational fields only.
    pay_off := EXISTS (SELECT 1 FROM bm.manager_access_off off WHERE off.tenant_id = t AND off.membership_id = member
                         AND off.location_id = place.location_id AND off.area = 'pay');
    FOREACH feature_name IN ARRAY all_features LOOP
      IF EXISTS (SELECT 1 FROM bm.manager_access_off off
                  WHERE off.tenant_id = t AND off.membership_id = member AND off.location_id = place.location_id
                    AND off.area = bm.manager_area_of(feature_name)) THEN
        -- Switched off: nothing is added. Existing access was removed when the owner switched it off.
        CONTINUE;
      END IF;
      -- A new manager record already gets store details and staff assignments from the location template
      -- (access.ts roleTemplate); add them here only when the owner switches an area back on or for existing managers.
      IF feature_name IN ('about', 'location_assignments') AND NOT with_template THEN CONTINUE; END IF;
      -- Store details and staff assignments use the manager location template; everything else is handed down by the
      -- owner at this store, the same shape Authorized Manager Setup uses, so the existing access rules accept it.
      wanted_actions := CASE
        WHEN feature_name = 'about' THEN ARRAY['view']
        WHEN feature_name = 'location_assignments' THEN ARRAY['view','manage_assignments']
        WHEN feature_name = 'sales_categories' THEN ARRAY['view','create','edit','manage_settings']
        ELSE ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments'] END;
      wanted_fields := CASE WHEN feature_name = 'operations' AND pay_off THEN ARRAY['operations.*'] ELSE ARRAY['*'] END;
      IF NOT EXISTS (SELECT 1 FROM bm.permission_grants g
                      WHERE g.tenant_id = t AND g.membership_id = member AND g.location_id = place.location_id
                        AND g.feature = feature_name AND g.revoked_at IS NULL AND g.actions @> wanted_actions
                        AND g.fields @> wanted_fields AND (g.ends_at IS NULL OR g.ends_at > clock_timestamp())) THEN
        INSERT INTO bm.permission_grants
          (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate,
           granted_by_membership_id, grant_source)
        VALUES (t, gen_random_uuid(), member, place.location_id, feature_name, wanted_actions, wanted_fields,
                feature_name <> 'about', owner_membership,
                CASE WHEN feature_name IN ('about', 'location_assignments') THEN 'role_template' ELSE 'owner_delegation' END);
      END IF;
    END LOOP;
  END LOOP;
END
$$;

-- Runs whenever a manager record is created or changes, and after a role change to Manager (migration 153).
CREATE FUNCTION bm.manager_access_after_assignment() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.location_role = 'manager' AND NEW.status = 'active' THEN
    PERFORM bm.manager_access_sync(NEW.tenant_id, NEW.employee_membership_id);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER employee_location_manager_full_access
  AFTER INSERT OR UPDATE OF status, location_role, active_from, active_until ON bm.employee_location_assignments
  FOR EACH ROW EXECUTE FUNCTION bm.manager_access_after_assignment();

-- Owner view: which areas are on for one manager at one store.
CREATE FUNCTION bm.manager_access_read(session_id uuid, loc uuid, member uuid) RETURNS jsonb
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
                  ELSE NOT EXISTS (SELECT 1 FROM bm.manager_access_off o
                                    WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member AND o.area = a.area) END)
             ORDER BY ord)
      FROM (VALUES ('operations', 1), ('schedules', 2), ('pay', 3), ('cash', 4), ('reports', 5), ('team', 6), ('settings', 7)) AS a(area, ord)));
END
$$;

-- Owner switch: turn one area on or off for one manager at one store.
CREATE FUNCTION bm.manager_access_set(session_id uuid, loc uuid, member uuid, which text, turn_on boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  PERFORM bm.manager_access_read(session_id, loc, member);
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF which IS NULL OR which NOT IN ('operations', 'schedules', 'pay', 'cash', 'reports', 'team', 'settings') OR turn_on IS NULL THEN
    RAISE EXCEPTION 'Unknown area' USING ERRCODE = 'BM422', CONSTRAINT = 'manager_access_area';
  END IF;
  IF which = 'cash' THEN
    IF turn_on THEN
      DELETE FROM bm.cash_recon_manager_off o WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member;
    ELSE
      INSERT INTO bm.cash_recon_manager_off (tenant_id, location_id, membership_id, set_by)
      VALUES (s.tenant_id, loc, member, s.actor_id) ON CONFLICT DO NOTHING;
    END IF;
  ELSIF turn_on THEN
    DELETE FROM bm.manager_access_off o
     WHERE o.tenant_id = s.tenant_id AND o.location_id = loc AND o.membership_id = member AND o.area = which;
  ELSE
    INSERT INTO bm.manager_access_off (tenant_id, location_id, membership_id, area, set_by)
    VALUES (s.tenant_id, loc, member, which, s.actor_id) ON CONFLICT DO NOTHING;
    -- Switching off removes that area at this store from every source, including access granted by hand and
    -- business-wide grants of the same modules (the manager keeps them at their other stores through the sync).
    UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
     WHERE g.tenant_id = s.tenant_id AND g.membership_id = member AND g.revoked_at IS NULL
       AND (g.location_id = loc OR g.location_id IS NULL) AND bm.manager_area_of(g.feature) = which;
    IF which = 'pay' THEN
      UPDATE bm.permission_grants g SET revoked_at = transaction_timestamp(), version = g.version + 1
       WHERE g.tenant_id = s.tenant_id AND g.membership_id = member AND g.revoked_at IS NULL AND g.feature = 'operations'
         AND (g.location_id = loc OR g.location_id IS NULL) AND g.fields && ARRAY['*', 'payroll', 'payroll.*'];
    END IF;
  END IF;
  PERFORM bm.manager_access_sync(s.tenant_id, member, true);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.tenant_id, gen_random_uuid(), loc, s.actor_id, 'user', 'manager_access.' || CASE WHEN turn_on THEN 'on' ELSE 'off' END,
          'access', member, 1, jsonb_build_object('area', which));
  RETURN bm.manager_access_read(session_id, loc, member);
END
$$;

-- Cash, banks and "Who owes whom" for managers at their own stores (cash_level still applies the cash switch).
DO $patch$
DECLARE original text; definition text; target text; checks text[][]; i int;
BEGIN
  FOREACH target IN ARRAY ARRAY['bank_accounts_read', 'bank_account_save', 'cash_transfer', 'cash_transfers_read',
                                 'cash_owed_read', 'cash_undo', 'cash_setup'] LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = target));
    definition := original;
    checks := CASE target
      WHEN 'bank_accounts_read' THEN ARRAY[ARRAY['s.role NOT IN (''primary_owner'', ''partner'') OR', 's.role NOT IN (''primary_owner'', ''partner'', ''manager'') OR']]
      WHEN 'bank_account_save' THEN ARRAY[ARRAY['s.role NOT IN (''primary_owner'', ''partner'') OR', 's.role NOT IN (''primary_owner'', ''partner'', ''manager'') OR']]
      WHEN 'cash_transfer' THEN ARRAY[ARRAY['v_owner := s.role IN (''primary_owner'', ''partner'');', 'v_owner := s.role IN (''primary_owner'', ''partner'', ''manager'');']]
      WHEN 'cash_transfers_read' THEN ARRAY[ARRAY['v_owner := s.role IN (''primary_owner'', ''partner'');', 'v_owner := s.role IN (''primary_owner'', ''partner'', ''manager'');']]
      WHEN 'cash_setup' THEN ARRAY[ARRAY['bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) <> 2', 'bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0']]
      WHEN 'cash_undo' THEN ARRAY[ARRAY['  IF s.role NOT IN (''primary_owner'', ''partner'') THEN',
        '  IF s.role NOT IN (''primary_owner'', ''partner'', ''manager'')
     OR (s.role = ''manager'' AND ((m.from_location IS NOT NULL AND bm.cash_level(s.tenant_id, s.membership_id, s.role, m.from_location) = 0)
       OR (m.to_location IS NOT NULL AND bm.cash_level(s.tenant_id, s.membership_id, s.role, m.to_location) = 0))) THEN']]
      WHEN 'cash_owed_read' THEN ARRAY[
        ARRAY['IF s.role NOT IN (''primary_owner'', ''partner'') THEN RAISE', 'IF s.role NOT IN (''primary_owner'', ''partner'', ''manager'') THEN RAISE'],
        ARRAY['WHERE l.tenant_id = s.tenant_id AND bm.location_active_at(s.tenant_id, l.id, statement_timestamp())',
              'WHERE l.tenant_id = s.tenant_id AND bm.location_active_at(s.tenant_id, l.id, statement_timestamp())
             AND (s.role IN (''primary_owner'', ''partner'') OR bm.cash_level(s.tenant_id, s.membership_id, s.role, l.id) > 0)'],
        ARRAY['FROM net n WHERE n.cents > 0;',
              'FROM net n WHERE n.cents > 0
     AND (s.role IN (''primary_owner'', ''partner'')
       OR ((n.debtor = ''owner'' OR bm.cash_level(s.tenant_id, s.membership_id, s.role, n.debtor::uuid) > 0)
       AND (n.creditor = ''owner'' OR bm.cash_level(s.tenant_id, s.membership_id, s.role, n.creditor::uuid) > 0)));']]
    END;
    FOR i IN 1 .. array_length(checks, 1) LOOP
      IF (length(definition) - length(replace(definition, checks[i][1], ''))) / length(checks[i][1]) <> 1 THEN
        RAISE EXCEPTION 'Unexpected % definition (anchor %)', target, i;
      END IF;
      definition := replace(definition, checks[i][1], checks[i][2]);
    END LOOP;
    EXECUTE definition;
  END LOOP;
  IF (SELECT count(*) FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'cash_owed_read') <> 1 THEN
    RAISE EXCEPTION 'cash_owed_read overloads';
  END IF;
END $patch$;

-- People page for managers: the people at their stores (Team & access on), never owners or partners.
CREATE FUNCTION bm.manager_team_sees(t uuid, manager uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments mine
      JOIN bm.employee_location_assignments theirs
        ON theirs.tenant_id = mine.tenant_id AND theirs.location_id = mine.location_id AND theirs.status = 'active'
      JOIN bm.tenant_memberships person ON person.tenant_id = theirs.tenant_id AND person.id = theirs.employee_membership_id
     WHERE mine.tenant_id = t AND mine.employee_membership_id = manager AND mine.status = 'active' AND mine.location_role = 'manager'
       AND theirs.employee_membership_id = member AND person.role IN ('employee', 'manager')
       AND NOT EXISTS (SELECT 1 FROM bm.manager_access_off off WHERE off.tenant_id = t AND off.membership_id = manager
                         AND off.location_id = mine.location_id AND off.area = 'team'))
$$;

DO $people$
DECLARE original text; definition text; checks text[][]; i int;
BEGIN
  original := pg_get_functiondef('bm.discover_administration_options(uuid,text,text,uuid,integer)'::regprocedure);
  definition := original;
  checks := ARRAY[
    ARRAY['     context.membership_role NOT IN (''primary_owner'',''partner'') THEN RETURN NULL; END IF;',
          '     context.membership_role NOT IN (''primary_owner'',''partner'',''manager'') OR
     (context.membership_role = ''manager'' AND requested_kind NOT IN (''membership'',''assignment'',''permission_grant'')) THEN RETURN NULL; END IF;'],
    ARRAY['       WHERE membership.tenant_id=context.selected_tenant_id
',    '       WHERE membership.tenant_id=context.selected_tenant_id
         AND (context.membership_role <> ''manager'' OR bm.manager_team_sees(context.selected_tenant_id, context.membership_id, membership.id))
'],
    ARRAY['       WHERE assignment.tenant_id=context.selected_tenant_id
',    '       WHERE assignment.tenant_id=context.selected_tenant_id
         AND (context.membership_role <> ''manager'' OR bm.manager_team_sees(context.selected_tenant_id, context.membership_id, assignment.employee_membership_id))
'],
    ARRAY['       WHERE grant_row.tenant_id=context.selected_tenant_id
',    '       WHERE grant_row.tenant_id=context.selected_tenant_id
         AND (context.membership_role <> ''manager'' OR bm.manager_team_sees(context.selected_tenant_id, context.membership_id, grant_row.membership_id))
']];
  FOR i IN 1 .. array_length(checks, 1) LOOP
    IF (length(definition) - length(replace(definition, checks[i][1], ''))) / length(checks[i][1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected discover_administration_options definition (anchor %)', i;
    END IF;
    definition := replace(definition, checks[i][1], checks[i][2]);
  END LOOP;
  EXECUTE definition;
END $people$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.manager_access_sync(uuid,uuid,boolean)', 'bm.manager_access_read(uuid,uuid,uuid)', 'bm.manager_team_sees(uuid,uuid,uuid)',
                           'bm.manager_access_set(uuid,uuid,uuid,text,boolean)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  REVOKE ALL ON FUNCTION bm.manager_area_of(text) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.manager_area_of(text) TO bm_app, bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.manager_access_after_assignment() FROM PUBLIC, bm_worker;
END $own$;

-- Every current manager gets their stores' access now.
DO $backfill$
DECLARE person record;
BEGIN
  FOR person IN SELECT m.tenant_id, m.id FROM bm.tenant_memberships m WHERE m.role = 'manager' AND m.status = 'active' LOOP
    PERFORM bm.manager_access_sync(person.tenant_id, person.id, true);
  END LOOP;
END $backfill$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
