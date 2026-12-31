-- Virtual employees, and automatic clock in and out (owner, 31 Dec 2026; approved canvas "Virtual employees").
--
-- Virtual employees
--   * Someone who works at a store but does not use the app: a first and last name, one or more stores, a pay rate for each
--     store. No email and no sign-in. bm.virtual_employees marks the membership; the account behind it can never hold a
--     session (trigger), gets no notices, and is not part of any chat.
--   * The owner, a partner or a partner of the store adds, changes and deletes them. The owner or a partner can allow a
--     manager, store by store, to add, to edit (name and rate), to correct hours and to enter work for their shifts
--     (bm.virtual_manager_rights, everything off until chosen). Deleting always stays with the owner and partners.
--   * Nothing is deleted by itself. Deleting takes the person off every list and removes shifts that have not started; hours,
--     pay and what is still due stay and can still be paid.
-- Automatic clock in and out
--   * bm.auto_clock_changes is a history of switches for a whole store (no person) or for one person at a store. The latest
--     switch made before a shift starts decides that shift, so a running shift is never touched. Virtual employees are always
--     on. Only the owner and partners switch it.
--   * When a published shift of someone on automatic ends, the worker saves its whole scheduled time as a time record, once
--     (bm.auto_clock_logs). Pay, overtime and closed months follow the same rules as every other time record.
--   * A day can be set to "worked as scheduled", other times, or "didn't come". The employee can ask for that; someone who may
--     correct hours decides (bm.auto_clock_asks).
--   * The owner sees last week's automatic hours for each store and marks them checked (bm.auto_clock_week_checks).
-- Entries for a virtual employee
--   * A drop, payout, POS report or PNC receipt entered for a virtual employee keeps both names (bm.entry_people): who it is for,
--     and who entered it. The author, permissions and deadlines of the entry are those of the person who entered it.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Tables -------------------------------------------------------------------------------------------------------------
CREATE TABLE bm.virtual_employees (
  tenant_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  user_id uuid NOT NULL UNIQUE REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  first_name text NOT NULL CHECK (length(btrim(first_name)) BETWEEN 1 AND 60),
  last_name text NOT NULL CHECK (length(btrim(last_name)) BETWEEN 1 AND 60),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deleted_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  deleted_at timestamptz,
  PRIMARY KEY (tenant_id, membership_id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((deleted_at IS NULL) = (deleted_by IS NULL))
);
CREATE TABLE bm.virtual_manager_rights (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  rights text[] NOT NULL CHECK (array_position(rights, NULL) IS NULL AND rights <@ ARRAY['add', 'edit', 'hours', 'shifts']::text[]),
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
CREATE TABLE bm.auto_clock_changes (
  tenant_id uuid NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid,
  enabled boolean NOT NULL,
  changed_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX auto_clock_changes_place ON bm.auto_clock_changes (tenant_id, location_id, id DESC);
CREATE TABLE bm.auto_clock_logs (
  tenant_id uuid NOT NULL,
  source_id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('shift', 'coverage')),
  time_log_id uuid,
  absent boolean NOT NULL DEFAULT false,
  changed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, source_id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (absent OR time_log_id IS NOT NULL)
);
CREATE INDEX auto_clock_logs_log ON bm.auto_clock_logs (tenant_id, time_log_id);
CREATE TABLE bm.auto_clock_asks (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  source_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  what text NOT NULL CHECK (what IN ('times', 'absent')),
  starts_at timestamptz,
  ends_at timestamptz,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'approved', 'declined')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  decided_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((what = 'times') = (starts_at IS NOT NULL AND ends_at IS NOT NULL AND ends_at > starts_at)),
  CHECK ((state = 'waiting') = (decided_by IS NULL)), CHECK ((decided_by IS NULL) = (decided_at IS NULL))
);
CREATE UNIQUE INDEX auto_clock_asks_one_waiting ON bm.auto_clock_asks (tenant_id, source_id) WHERE state = 'waiting';
CREATE TABLE bm.auto_clock_week_checks (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  week_start date NOT NULL CHECK (extract(isodow FROM week_start) = 1),
  checked_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, week_start),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE TABLE bm.entry_people (
  tenant_id uuid NOT NULL,
  record_kind text NOT NULL CHECK (record_kind IN ('operation', 'pos_doc', 'pnc_receipt')),
  record_id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  entered_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, record_kind, record_id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['virtual_employees', 'virtual_manager_rights', 'auto_clock_changes', 'auto_clock_logs', 'auto_clock_asks',
    'auto_clock_week_checks', 'entry_people'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT ON bm.%I TO bm_queue_executor', t);
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', t);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)', t);
  END LOOP;
END $tables$;
GRANT UPDATE ON bm.virtual_employees, bm.virtual_manager_rights, bm.auto_clock_logs, bm.auto_clock_asks TO bm_queue_executor;
GRANT DELETE ON bm.virtual_manager_rights TO bm_queue_executor;

INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'virtual_employees', ARRAY['tenant_id','membership_id','user_id','first_name','last_name','version','created_by','created_at','deleted_by','deleted_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'People who work without using the app.'),
  ('bm', 'virtual_manager_rights', ARRAY['tenant_id','location_id','membership_id','rights','set_by','set_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'What each manager may do with virtual employees.'),
  ('bm', 'auto_clock_changes', ARRAY['tenant_id','id','location_id','employee_location_assignment_id','enabled','changed_by','changed_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'When automatic clock in and out was switched, and by whom.'),
  ('bm', 'auto_clock_logs', ARRAY['tenant_id','source_id','location_id','employee_location_assignment_id','kind','time_log_id','absent','changed_by','reason','version','created_at','updated_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Shifts counted automatically, and days changed afterwards.'),
  ('bm', 'auto_clock_asks', ARRAY['tenant_id','id','location_id','source_id','employee_location_assignment_id','what','starts_at','ends_at','reason','state','created_at','decided_by','decided_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Requests to change a day counted automatically.'),
  ('bm', 'auto_clock_week_checks', ARRAY['tenant_id','location_id','week_start','checked_by','checked_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Weeks of automatic hours the owner checked.'),
  ('bm', 'entry_people', ARRAY['tenant_id','record_kind','record_id','location_id','employee_location_assignment_id','entered_by','created_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Entries made for a virtual employee, and who entered them.');

-- Who is who ----------------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.is_virtual_member(t uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.virtual_employees v WHERE v.tenant_id = t AND v.membership_id = member)
$$;
CREATE FUNCTION bm.is_virtual_record(t uuid, rel uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.employee_location_assignments e JOIN bm.virtual_employees v ON v.tenant_id = e.tenant_id AND v.membership_id = e.employee_membership_id
                  WHERE e.tenant_id = t AND e.id = rel)
$$;

-- The owner; a partner with every store and Team & access; a partner of this store.
CREATE FUNCTION bm.virtual_owner_side(t uuid, member uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT m.status = 'active' AND (m.role = 'primary_owner'
      OR m.role = 'partner' AND bm.area_allows(t, member, NULL, 'team', 'view')
      OR bm.store_partner_at(t, member, loc, 'team')) FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = member), false)
$$;
-- act: add, edit, hours, shifts (a manager needs it switched on); delete, auto, rights, week (owner side only).
CREATE FUNCTION bm.virtual_right(t uuid, member uuid, loc uuid, act text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.virtual_owner_side(t, member, loc) OR EXISTS (
    SELECT 1 FROM bm.virtual_manager_rights r WHERE r.tenant_id = t AND r.location_id = loc AND r.membership_id = member AND act = ANY (r.rights)
       AND bm.manager_runs_store(t, member, loc, NULL))
$$;

-- What can never happen to a virtual employee through any other door: a session, another role, a change of stores.
CREATE FUNCTION bm.virtual_no_session() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bm.virtual_employees v WHERE v.user_id = NEW.user_id) THEN
    RAISE EXCEPTION 'This person has no sign-in' USING ERRCODE = '42501', CONSTRAINT = 'virtual_no_sign_in';
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION bm.virtual_membership_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE member uuid := CASE TG_TABLE_NAME WHEN 'tenant_memberships' THEN (to_jsonb(NEW)->>'id')::uuid ELSE (to_jsonb(NEW)->>'employee_membership_id')::uuid END;
BEGIN
  IF current_setting('bm.virtual_change', true) IS DISTINCT FROM 'on' AND bm.is_virtual_member(NEW.tenant_id, member) THEN
    RAISE EXCEPTION 'Change this person under Virtual employees' USING ERRCODE = 'BM409', CONSTRAINT = 'virtual_only_here';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER tenant_memberships_virtual_guard BEFORE UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION bm.virtual_membership_guard();
CREATE TRIGGER employee_location_virtual_guard BEFORE INSERT OR UPDATE OF status, location_role, active_from, active_until, location_id, employee_membership_id
  ON bm.employee_location_assignments FOR EACH ROW EXECUTE FUNCTION bm.virtual_membership_guard();
CREATE FUNCTION bm.virtual_no_notice() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF bm.is_virtual_member(NEW.tenant_id, NEW.recipient_id) THEN RETURN NULL; END IF;
  RETURN NEW;
END $$;

-- Is this person on automatic for a shift that starts at this moment?
CREATE FUNCTION bm.auto_clock_on(t uuid, loc uuid, rel uuid, starts timestamptz) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.is_virtual_record(t, rel) OR (COALESCE((
      SELECT c.enabled FROM bm.auto_clock_changes c WHERE c.tenant_id = t AND c.location_id = loc AND c.changed_at <= starts
         AND (c.employee_location_assignment_id IS NULL OR c.employee_location_assignment_id = rel) ORDER BY c.id DESC LIMIT 1), false)
    AND EXISTS (SELECT 1 FROM bm.employee_location_assignments e JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
                 WHERE e.tenant_id = t AND e.id = rel AND m.role IN ('employee', 'manager')))
$$;

-- Who asks. A signed-in owner, partner or manager; never support.
CREATE FUNCTION bm.virtual_session(session_id uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, role text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.cash_session(session_id);
  IF c.role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  PERFORM set_config('app.actor_id', c.actor_id::text, true);
  RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, c.role;
END $$;
CREATE FUNCTION bm.virtual_audit(t uuid, loc uuid, actor uuid, what text, kind text, record uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', what, kind, record, 1, COALESCE(details, '{}'::jsonb))
$$;

-- Counting a shift ----------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.auto_clock_count(t uuid, which text, source uuid, loc uuid, rel uuid, s timestamptz, e timestamptz) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE author record; tz text; subject uuid; made jsonb;
BEGIN
  SELECT x.employee_membership_id INTO subject FROM bm.employee_location_assignments x WHERE x.tenant_id = t AND x.id = rel;
  SELECT m.id, m.user_id INTO author FROM bm.tenant_memberships m
   WHERE m.tenant_id = t AND m.status = 'active' AND m.role IN ('primary_owner', 'partner') AND m.id <> subject
   ORDER BY (m.role = 'primary_owner') DESC, m.id LIMIT 1;
  IF author.id IS NULL THEN RAISE EXCEPTION 'No one is available to save this time.' USING ERRCODE = 'BM422'; END IF;
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  made := bm.create_time_log_common(NULL, t, author.user_id, 'user', 'tenant_membership', author.id, NULL, loc, rel,
    CASE WHEN which = 'shift' THEN source END, s, e, (EXTRACT(EPOCH FROM ((s AT TIME ZONE tz) - (s AT TIME ZONE 'UTC'))) / 60)::smallint,
    '[]'::jsonb, 'Counted automatically from the schedule.', NULL, 'autoclock:' || source::text, 'timekeeping.time_log.create',
    CASE WHEN which = 'shift' THEN 'published_assignment' ELSE 'temporary_assignment' END, source);
  INSERT INTO bm.auto_clock_logs (tenant_id, source_id, location_id, employee_location_assignment_id, kind, time_log_id)
  VALUES (t, source, loc, rel, which, (made->>'id')::uuid);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_kind, service_principal, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, 'service', 'auto-clock', 'workforce.auto_clock.counted', 'time_log', (made->>'id')::uuid, 1,
    jsonb_build_object('source_id', source, 'kind', which, 'employee_location_id', rel));
  RETURN (made->>'id')::uuid;
END $$;

-- Every shift (and extra help) of someone on automatic that has ended, up to two weeks back, once.
CREATE FUNCTION bm.auto_clock_due(only_tenant uuid, only_member uuid, v_now timestamptz)
RETURNS TABLE (tenant_id uuid, kind text, source_id uuid, location_id uuid, relation uuid, s timestamptz, e timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH people AS (
    SELECT x.tenant_id, x.id, x.location_id, x.employee_membership_id FROM bm.employee_location_assignments x
      JOIN bm.tenant_memberships m ON m.tenant_id = x.tenant_id AND m.id = x.employee_membership_id AND m.status = 'active'
     WHERE x.status = 'active' AND (only_tenant IS NULL OR x.tenant_id = only_tenant) AND (only_member IS NULL OR x.employee_membership_id = only_member)
       AND (EXISTS (SELECT 1 FROM bm.virtual_employees v WHERE v.tenant_id = x.tenant_id AND v.membership_id = x.employee_membership_id)
         OR EXISTS (SELECT 1 FROM bm.auto_clock_changes c WHERE c.tenant_id = x.tenant_id AND c.location_id = x.location_id AND c.enabled))),
  spans AS (
    SELECT p.tenant_id, 'shift'::text AS kind, a.id AS source_id, p.location_id, p.id AS relation, p.employee_membership_id AS member, a.resolved_start_at AS s, a.resolved_end_at AS e
      FROM people p
      JOIN bm.shift_assignments a ON a.tenant_id = p.tenant_id AND a.location_id = p.location_id AND a.employee_location_assignment_id = p.id AND a.state = 'published'
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.resolved_end_at <= v_now AND a.resolved_end_at > v_now - interval '14 days'
    UNION ALL
    SELECT p.tenant_id, 'coverage', g.id, p.location_id, p.id, p.employee_membership_id, g.starts_at, g.ends_at
      FROM people p
      JOIN bm.temporary_coverage_grants g ON g.tenant_id = p.tenant_id AND g.location_id = p.location_id AND g.employee_location_assignment_id = p.id AND g.status = 'active'
     WHERE g.ends_at <= v_now AND g.ends_at > v_now - interval '14 days' AND 'create' = ANY (g.allowed_actions)
       AND NOT bm.is_guest_work_day_coverage(g.tenant_id, p.id, g.id))
  SELECT x.tenant_id, x.kind, x.source_id, x.location_id, x.relation, x.s, x.e FROM spans x
   WHERE NOT EXISTS (SELECT 1 FROM bm.auto_clock_logs k WHERE k.tenant_id = x.tenant_id AND k.source_id = x.source_id)
     AND NOT EXISTS (SELECT 1 FROM bm.time_logs g WHERE g.tenant_id = x.tenant_id AND g.employee_location_assignment_id = x.relation AND g.schedule_authority_id = x.source_id)
     -- A clock the person started before the switch is still theirs.
     AND NOT EXISTS (SELECT 1 FROM bm.work_clocks w WHERE w.tenant_id = x.tenant_id AND w.source_id = x.source_id AND w.status IN ('open', 'finished'))
     AND bm.auto_clock_on(x.tenant_id, x.location_id, x.relation, x.s)
   ORDER BY x.e, x.source_id LIMIT 200
$$;
CREATE FUNCTION bm.auto_clock_run(as_of timestamptz DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r record; done integer := 0;
BEGIN
  FOR r IN SELECT * FROM bm.auto_clock_due(NULL, NULL, COALESCE(as_of, clock_timestamp())) LOOP
    BEGIN
      PERFORM set_config('app.tenant_id', r.tenant_id::text, true);
      PERFORM pg_advisory_xact_lock(hashtextextended('autoclock:' || r.source_id::text, 291));
      CONTINUE WHEN EXISTS (SELECT 1 FROM bm.auto_clock_logs k WHERE k.tenant_id = r.tenant_id AND k.source_id = r.source_id);
      PERFORM bm.auto_clock_count(r.tenant_id, r.kind, r.source_id, r.location_id, r.relation, r.s, r.e);
      done := done + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'automatic clock failed for a shift: %', SQLERRM;
    END;
  END LOOP;
  RETURN done;
END $$;

-- The people ------------------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.virtual_clean_names(INOUT first_name text, INOUT last_name text)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
BEGIN
  first_name := btrim(COALESCE(first_name, '')); last_name := btrim(COALESCE(last_name, ''));
  IF length(first_name) NOT BETWEEN 1 AND 60 OR length(last_name) NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'Enter the first and last name' USING ERRCODE = 'BM422', CONSTRAINT = 'virtual_name';
  END IF;
END $$;
-- stores: [{"location_id", "hourly_rate"}], each store once.
CREATE FUNCTION bm.virtual_clean_stores(t uuid, stores jsonb) RETURNS TABLE (loc uuid, rate numeric)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF stores IS NULL OR jsonb_typeof(stores) <> 'array' OR jsonb_array_length(stores) NOT BETWEEN 1 AND 100
     OR (SELECT count(DISTINCT x->>'location_id') FROM jsonb_array_elements(stores) x) <> jsonb_array_length(stores) THEN
    RAISE EXCEPTION 'Pick at least one store' USING ERRCODE = 'BM422', CONSTRAINT = 'virtual_stores';
  END IF;
  FOR loc, rate IN SELECT (x->>'location_id')::uuid, round((x->>'hourly_rate')::numeric, 4) FROM jsonb_array_elements(stores) x ORDER BY 1 LOOP
    IF NOT bm.location_active_at(t, loc, statement_timestamp()) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
    IF rate IS NULL OR rate < 0 OR rate >= 100000 THEN RAISE EXCEPTION 'Enter the rate' USING ERRCODE = 'BM422', CONSTRAINT = 'virtual_rate'; END IF;
    RETURN NEXT;
  END LOOP;
END $$;
CREATE FUNCTION bm.virtual_put_rate(t uuid, actor uuid, loc uuid, rel uuid, rate numeric, starts date) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF bm.month_is_closed(t, loc, date_trunc('month', starts)::date) AND bm.month_open_reopening(t, loc, date_trunc('month', starts)::date) IS NULL THEN
    RAISE EXCEPTION 'closed month' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_rate_closed_month', DETAIL = to_char(starts, 'FMMonth YYYY');
  END IF;
  INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)
  VALUES (t, gen_random_uuid(), loc, rel, rate, starts, actor);
  PERFORM bm.virtual_audit(t, loc, actor, 'payroll.rate.set', 'employee_location', rel, jsonb_build_object('hourly_rate', rate, 'effective_from', starts, 'actual_actor_id', actor, 'tenant_id', t));
END $$;
CREATE FUNCTION bm.virtual_create(session_id uuid, first_name text, last_name text, starts_on date, stores jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n record; s record; who uuid := gen_random_uuid(); member uuid := gen_random_uuid(); rel uuid; today date;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.session_passkey_recent(session_id) THEN RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up'; END IF;
  SELECT * INTO n FROM bm.virtual_clean_names(first_name, last_name);
  PERFORM set_config('bm.virtual_change', 'on', true);
  INSERT INTO bm_auth.users (id, name, email, email_verified, status, created_at, updated_at)
  VALUES (who, n.first_name || ' ' || n.last_name, 'virtual-' || who || '@virtual.invalid', false, 'active', clock_timestamp(), clock_timestamp());
  INSERT INTO bm.tenant_memberships (tenant_id, id, user_id, role, status, activated_at) VALUES (c.tenant_id, member, who, 'employee', 'active', clock_timestamp());
  INSERT INTO bm.virtual_employees (tenant_id, membership_id, user_id, first_name, last_name, created_by) VALUES (c.tenant_id, member, who, n.first_name, n.last_name, c.actor_id);
  FOR s IN SELECT * FROM bm.virtual_clean_stores(c.tenant_id, stores) LOOP
    IF NOT bm.virtual_right(c.tenant_id, c.membership_id, s.loc, 'add') THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
    SELECT (statement_timestamp() AT TIME ZONE l.timezone)::date INTO today FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = s.loc;
    IF starts_on IS NULL OR starts_on < today OR starts_on > today + 366 THEN
      RAISE EXCEPTION 'Start today or later' USING ERRCODE = 'BM422', CONSTRAINT = 'virtual_start';
    END IF;
    rel := gen_random_uuid();
    INSERT INTO bm.employee_location_assignments (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from)
    VALUES (c.tenant_id, rel, member, s.loc, 'employee', 'active', starts_on);
    PERFORM bm.virtual_put_rate(c.tenant_id, c.actor_id, s.loc, rel, s.rate, starts_on);
    PERFORM bm.virtual_audit(c.tenant_id, s.loc, c.actor_id, 'people.virtual.added', 'membership', member, jsonb_build_object('starts_on', starts_on));
  END LOOP;
  PERFORM set_config('bm.virtual_change', '', true);
  RETURN jsonb_build_object('id', member, 'version', 1);
END $$;

CREATE FUNCTION bm.virtual_find(session_id uuid, member uuid, expected integer)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, user_id uuid, version integer)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; v bm.virtual_employees%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  SELECT x.* INTO v FROM bm.virtual_employees x WHERE x.tenant_id = c.tenant_id AND x.membership_id = member AND x.deleted_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
  IF expected IS DISTINCT FROM v.version THEN RAISE EXCEPTION 'Changed meanwhile' USING ERRCODE = 'BM409', CONSTRAINT = 'virtual_version'; END IF;
  RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, v.user_id, v.version;
END $$;

-- A shift that is running now must finish first; one that ended is counted before the person leaves the store.
CREATE FUNCTION bm.virtual_leave_store(t uuid, member uuid, loc uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r record; running timestamptz; tz text;
BEGIN
  SELECT min(a.resolved_end_at), min(l.timezone) INTO running, tz FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
    JOIN bm.employee_location_assignments x ON x.tenant_id = a.tenant_id AND x.id = a.employee_location_assignment_id
    JOIN bm.locations l ON l.tenant_id = a.tenant_id AND l.id = a.location_id
   WHERE a.tenant_id = t AND a.location_id = loc AND x.employee_membership_id = member AND a.state = 'published'
     AND a.resolved_start_at <= clock_timestamp() AND a.resolved_end_at > clock_timestamp();
  IF running IS NOT NULL THEN
    RAISE EXCEPTION 'A shift is running' USING ERRCODE = 'BM409', CONSTRAINT = 'virtual_shift_running', DETAIL = to_char(running AT TIME ZONE tz, 'FMHH12:MI AM');
  END IF;
  FOR r IN SELECT d.* FROM bm.auto_clock_due(t, member, clock_timestamp()) d WHERE d.location_id = loc LOOP
    PERFORM bm.auto_clock_count(r.tenant_id, r.kind, r.source_id, r.location_id, r.relation, r.s, r.e);
  END LOOP;
  UPDATE bm.employee_location_assignments x SET status = 'inactive', version = x.version + 1, updated_at = clock_timestamp()
   WHERE x.tenant_id = t AND x.employee_membership_id = member AND x.location_id = loc AND x.status = 'active';
END $$;

-- Name, stores and rates together. A store left out is taken off; a store back in keeps its old record. A new rate starts today.
CREATE FUNCTION bm.virtual_save(session_id uuid, member uuid, expected integer, first_name text, last_name text, stores jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n record; s record; r record; rel uuid; today date; kept uuid[] := ARRAY[]::uuid[]; was numeric; begins date;
BEGIN
  SELECT * INTO c FROM bm.virtual_find(session_id, member, expected);
  SELECT * INTO n FROM bm.virtual_clean_names(first_name, last_name);
  PERFORM set_config('bm.virtual_change', 'on', true);
  -- Who may edit: anyone with the right at a store of theirs. Stores they do not run stay as they are and are not sent.
  IF NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.status = 'active'
                  AND bm.virtual_right(c.tenant_id, c.membership_id, x.location_id, 'edit')) AND NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, NULL) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  UPDATE bm_auth.users u SET name = n.first_name || ' ' || n.last_name, updated_at = clock_timestamp() WHERE u.id = c.user_id;
  FOR s IN SELECT * FROM bm.virtual_clean_stores(c.tenant_id, stores) LOOP
    kept := kept || s.loc;
    SELECT (statement_timestamp() AT TIME ZONE l.timezone)::date INTO today FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = s.loc;
    SELECT x.id, x.status, x.active_from INTO r FROM bm.employee_location_assignments x
     WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.location_id = s.loc ORDER BY (x.status = 'active') DESC, x.active_from DESC, x.id LIMIT 1 FOR UPDATE;
    IF NOT FOUND OR r.status <> 'active' THEN
      IF NOT bm.virtual_right(c.tenant_id, c.membership_id, s.loc, 'add') THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
      IF r.id IS NULL THEN
        rel := gen_random_uuid(); begins := today;
        INSERT INTO bm.employee_location_assignments (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from)
        VALUES (c.tenant_id, rel, member, s.loc, 'employee', 'active', today);
      ELSE
        rel := r.id; begins := GREATEST(today, r.active_from);
        UPDATE bm.employee_location_assignments x SET status = 'active', active_until = NULL, version = x.version + 1, updated_at = clock_timestamp()
         WHERE x.tenant_id = c.tenant_id AND x.id = rel;
      END IF;
      PERFORM bm.virtual_audit(c.tenant_id, s.loc, c.actor_id, 'people.virtual.store_added', 'membership', member, NULL);
    ELSE
      rel := r.id; begins := GREATEST(today, r.active_from);
    END IF;
    was := bm.pay_rate_on(c.tenant_id, rel, begins);
    IF was IS DISTINCT FROM s.rate THEN
      IF NOT bm.virtual_right(c.tenant_id, c.membership_id, s.loc, 'edit') AND NOT bm.virtual_right(c.tenant_id, c.membership_id, s.loc, 'add') THEN
        RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
      END IF;
      IF NOT bm.session_passkey_recent(session_id) THEN RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up'; END IF;
      PERFORM bm.virtual_put_rate(c.tenant_id, c.actor_id, s.loc, rel, s.rate, begins);
    END IF;
  END LOOP;
  FOR r IN SELECT DISTINCT x.location_id FROM bm.employee_location_assignments x
            WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.status = 'active' AND NOT x.location_id = ANY (kept) LOOP
    -- Taking someone off a store is the owner side's, like deleting. A manager's page only sends the stores they run.
    IF bm.virtual_owner_side(c.tenant_id, c.membership_id, r.location_id) THEN
      PERFORM bm.virtual_leave_store(c.tenant_id, member, r.location_id);
      PERFORM bm.virtual_audit(c.tenant_id, r.location_id, c.actor_id, 'people.virtual.store_removed', 'membership', member, NULL);
    ELSIF bm.manager_runs_store(c.tenant_id, c.membership_id, r.location_id, NULL) THEN
      RAISE EXCEPTION 'Owner only' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_owner_only';
    END IF;
  END LOOP;
  UPDATE bm.virtual_employees v SET first_name = n.first_name, last_name = n.last_name, version = v.version + 1
   WHERE v.tenant_id = c.tenant_id AND v.membership_id = member;
  PERFORM bm.virtual_audit(c.tenant_id, NULL, c.actor_id, 'people.virtual.changed', 'membership', member, jsonb_build_object('stores', to_jsonb(kept)));
  PERFORM set_config('bm.virtual_change', '', true);
  RETURN jsonb_build_object('id', member, 'version', expected + 1);
END $$;

CREATE FUNCTION bm.virtual_delete(session_id uuid, member uuid, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; r record;
BEGIN
  SELECT * INTO c FROM bm.virtual_find(session_id, member, expected);
  IF EXISTS (SELECT 1 FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.status = 'active'
              AND NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, x.location_id))
     OR NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member
              AND bm.virtual_owner_side(c.tenant_id, c.membership_id, x.location_id)) THEN
    RAISE EXCEPTION 'Owner only' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_owner_only';
  END IF;
  PERFORM set_config('bm.virtual_change', 'on', true);
  FOR r IN SELECT DISTINCT x.location_id FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.status = 'active' LOOP
    PERFORM bm.virtual_leave_store(c.tenant_id, member, r.location_id);
  END LOOP;
  -- Suspended, not revoked: what is still due can be paid later.
  UPDATE bm.tenant_memberships m SET status = 'suspended', version = m.version + 1, updated_at = clock_timestamp() WHERE m.tenant_id = c.tenant_id AND m.id = member;
  UPDATE bm.virtual_employees v SET deleted_at = clock_timestamp(), deleted_by = c.actor_id, version = v.version + 1 WHERE v.tenant_id = c.tenant_id AND v.membership_id = member;
  PERFORM bm.virtual_audit(c.tenant_id, NULL, c.actor_id, 'people.virtual.deleted', 'membership', member, NULL);
  PERFORM set_config('bm.virtual_change', '', true);
  RETURN jsonb_build_object('status', 'deleted');
END $$;

-- Everything the People page and the pickers need: only stores and people this person may see.
CREATE FUNCTION bm.virtual_list(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; places jsonb; people jsonb;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name, 'timezone', l.timezone, 'today', to_char(statement_timestamp() AT TIME ZONE l.timezone, 'YYYY-MM-DD'),
      'owner_side', bm.virtual_owner_side(c.tenant_id, c.membership_id, l.id),
      'can', (SELECT COALESCE(jsonb_agg(a ORDER BY a), '[]'::jsonb) FROM unnest(ARRAY['add', 'edit', 'hours', 'shifts']) a WHERE bm.virtual_right(c.tenant_id, c.membership_id, l.id, a)))
      ORDER BY lower(l.name), l.id), '[]'::jsonb) INTO places
    FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, l.id, statement_timestamp())
     AND (bm.virtual_owner_side(c.tenant_id, c.membership_id, l.id) OR bm.manager_runs_store(c.tenant_id, c.membership_id, l.id, NULL));
  SELECT COALESCE(jsonb_agg(p.item ORDER BY p.sort, p.id), '[]'::jsonb) INTO people FROM (
    SELECT v.membership_id AS id, lower(v.first_name || ' ' || v.last_name) AS sort, jsonb_build_object('id', v.membership_id, 'version', v.version,
        'first_name', v.first_name, 'last_name', v.last_name, 'name', v.first_name || ' ' || v.last_name, 'stores', jsonb_agg(st.item ORDER BY st.name),
        'can_edit', bool_or(st.can_edit),
        'can_delete', bool_and(st.owner_side) AND NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments o WHERE o.tenant_id = v.tenant_id AND o.employee_membership_id = v.membership_id
            AND o.status = 'active' AND NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, o.location_id))) AS item
      FROM bm.virtual_employees v
      JOIN LATERAL (
        SELECT x.location_id, l.name, bm.virtual_right(c.tenant_id, c.membership_id, l.id, 'edit') AS can_edit, bm.virtual_owner_side(c.tenant_id, c.membership_id, l.id) AS owner_side,
          jsonb_build_object('location_id', l.id, 'name', l.name, 'employee_location_id', x.id, 'starts_on', to_char(x.active_from, 'YYYY-MM-DD'),
            'hourly_rate', CASE WHEN bm.virtual_right(c.tenant_id, c.membership_id, l.id, 'edit')
              THEN trim_scale(bm.pay_rate_on(c.tenant_id, x.id, GREATEST(x.active_from, (statement_timestamp() AT TIME ZONE l.timezone)::date)))::text END) AS item
          FROM jsonb_array_elements(places) pl
          JOIN bm.locations l ON l.tenant_id = v.tenant_id AND l.id = (pl->>'id')::uuid
          JOIN bm.employee_location_assignments x ON x.tenant_id = v.tenant_id AND x.employee_membership_id = v.membership_id AND x.location_id = l.id AND x.status = 'active') st ON true
     WHERE v.tenant_id = c.tenant_id AND v.deleted_at IS NULL GROUP BY v.tenant_id, v.membership_id, v.version, v.first_name, v.last_name) p;
  RETURN jsonb_build_object('stores', places, 'people', people);
END $$;

-- One person's week at each store, and what deleting would leave.
CREATE FUNCTION bm.virtual_summary(session_id uuid, member uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; r record; w jsonb; week date; items jsonb := '[]'::jsonb; earned bigint; due bigint := 0; worked boolean := false; ahead integer := 0; money boolean; cur jsonb;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT EXISTS (SELECT 1 FROM bm.virtual_employees v WHERE v.tenant_id = c.tenant_id AND v.membership_id = member AND v.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  FOR r IN SELECT x.id, x.location_id, l.name, l.timezone FROM bm.employee_location_assignments x JOIN bm.locations l ON l.tenant_id = x.tenant_id AND l.id = x.location_id
            WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = member AND x.status = 'active'
              AND (bm.virtual_owner_side(c.tenant_id, c.membership_id, l.id) OR bm.manager_runs_store(c.tenant_id, c.membership_id, l.id, NULL)) ORDER BY lower(l.name), l.id LOOP
    week := date_trunc('week', statement_timestamp() AT TIME ZONE r.timezone)::date;
    money := bm.virtual_right(c.tenant_id, c.membership_id, r.location_id, 'edit');
    w := bm.hours_week_people(c.tenant_id, ARRAY[r.id], week)->0;
    IF money THEN
      cur := bm.pay_compute(c.tenant_id, r.id, week, week + 6); earned := (cur->>'earned_minor')::bigint;
      due := due + GREATEST(0, (bm.pay_compute(c.tenant_id, r.id, (statement_timestamp() AT TIME ZONE r.timezone)::date - 365, (statement_timestamp() AT TIME ZONE r.timezone)::date)->>'earned_minor')::bigint
        - COALESCE((SELECT sum(a.amount_minor_units) FROM bm.payroll_payment_allocations a WHERE a.tenant_id = c.tenant_id AND a.employee_location_assignment_id = r.id AND a.status = 'active' AND a.pay_period_id IS NOT NULL), 0)::bigint);
    END IF;
    worked := worked OR EXISTS (SELECT 1 FROM bm.time_logs g WHERE g.tenant_id = c.tenant_id AND g.employee_location_assignment_id = r.id);
    ahead := ahead + (SELECT count(*) FROM bm.shift_assignments a JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
      WHERE a.tenant_id = c.tenant_id AND a.employee_location_assignment_id = r.id AND a.state = 'published' AND a.resolved_start_at > statement_timestamp())::integer;
    items := items || jsonb_build_array(jsonb_build_object('location_id', r.location_id, 'name', r.name, 'timezone', r.timezone, 'week', to_char(week, 'YYYY-MM-DD'),
      'counted_seconds', COALESCE(w->>'paid_seconds', '0'), 'planned_seconds', COALESCE(w->>'planned_seconds', '0'), 'earned_minor', CASE WHEN money THEN earned::text END,
      'next_shift', (SELECT jsonb_build_object('starts_at', bm.operations_utc_text(a.resolved_start_at), 'ends_at', bm.operations_utc_text(a.resolved_end_at))
         FROM bm.shift_assignments a JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
        WHERE a.tenant_id = c.tenant_id AND a.employee_location_assignment_id = r.id AND a.state = 'published' AND a.resolved_start_at > statement_timestamp() ORDER BY a.resolved_start_at LIMIT 1)));
  END LOOP;
  RETURN jsonb_build_object('stores', items, 'worked', worked, 'shifts_ahead', ahead, 'due_minor', due::text);
END $$;

-- What a manager may do with them -------------------------------------------------------------------------------------
CREATE FUNCTION bm.virtual_rights_scope(session_id uuid, loc uuid, member uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid, editable boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.manager_runs_store(c.tenant_id, member, loc, NULL) OR bm.is_store_partner(c.tenant_id, member)
     OR NOT (bm.virtual_owner_side(c.tenant_id, c.membership_id, loc) OR member = c.membership_id) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  RETURN QUERY SELECT c.tenant_id, c.actor_id, bm.virtual_owner_side(c.tenant_id, c.membership_id, loc);
END $$;
CREATE FUNCTION bm.virtual_rights_read(session_id uuid, loc uuid, member uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_rights_scope(session_id, loc, member);
  RETURN jsonb_build_object('can_edit', c.editable, 'rights', COALESCE((SELECT to_jsonb(r.rights) FROM bm.virtual_manager_rights r
    WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.membership_id = member), '[]'::jsonb));
END $$;
CREATE FUNCTION bm.virtual_rights_set(session_id uuid, loc uuid, member uuid, wanted text[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; clean text[];
BEGIN
  SELECT * INTO c FROM bm.virtual_rights_scope(session_id, loc, member);
  IF NOT c.editable THEN RAISE EXCEPTION 'Owner only' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_owner_only'; END IF;
  IF NOT bm.session_passkey_recent(session_id) THEN RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up'; END IF;
  IF wanted IS NULL OR array_position(wanted, NULL) IS NOT NULL OR NOT wanted <@ ARRAY['add', 'edit', 'hours', 'shifts']::text[] THEN
    RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::text[]) INTO clean FROM unnest(wanted) x;
  IF cardinality(clean) = 0 THEN
    DELETE FROM bm.virtual_manager_rights r WHERE r.tenant_id = c.tenant_id AND r.location_id = loc AND r.membership_id = member;
  ELSE
    INSERT INTO bm.virtual_manager_rights (tenant_id, location_id, membership_id, rights, set_by) VALUES (c.tenant_id, loc, member, clean, c.actor_id)
    ON CONFLICT (tenant_id, location_id, membership_id) DO UPDATE SET rights = EXCLUDED.rights, set_by = EXCLUDED.set_by, set_at = clock_timestamp();
  END IF;
  PERFORM bm.virtual_audit(c.tenant_id, loc, c.actor_id, 'people.virtual.manager_rights', 'membership', member, jsonb_build_object('rights', to_jsonb(clean)));
  RETURN jsonb_build_object('can_edit', true, 'rights', to_jsonb(clean));
END $$;
-- The rights end with the role or the account.
CREATE FUNCTION bm.virtual_rights_end() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM bm.virtual_manager_rights r WHERE r.tenant_id = NEW.tenant_id AND r.membership_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER tenant_memberships_virtual_rights AFTER UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION bm.virtual_rights_end();

-- The switches -----------------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.auto_clock_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; store_on boolean; now_ timestamptz := clock_timestamp();
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, loc) OR NOT bm.location_active_at(c.tenant_id, loc, now_) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  SELECT x.enabled INTO store_on FROM bm.auto_clock_changes x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.employee_location_assignment_id IS NULL ORDER BY x.id DESC LIMIT 1;
  RETURN jsonb_build_object('location_id', loc, 'store', COALESCE(store_on, false), 'people', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('employee_location_id', e.id, 'membership_id', m.id, 'name', u.name, 'role', m.role, 'virtual', bm.is_virtual_member(c.tenant_id, m.id),
        'on', bm.auto_clock_on(c.tenant_id, loc, e.id, now_),
        -- The first shift the setting decides.
        'next_shift_at', (SELECT bm.operations_utc_text(min(a.resolved_start_at)) FROM bm.shift_assignments a
           JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
          WHERE a.tenant_id = c.tenant_id AND a.employee_location_assignment_id = e.id AND a.state = 'published' AND a.resolved_start_at > now_)) ORDER BY bm.is_virtual_member(c.tenant_id, m.id), lower(u.name), e.id)
      FROM bm.employee_location_assignments e JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id AND m.status = 'active'
      JOIN bm_auth.users u ON u.id = m.user_id JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
     WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.status = 'active' AND m.role IN ('employee', 'manager')
       AND (e.active_until IS NULL OR e.active_until >= (now_ AT TIME ZONE l.timezone)::date)), '[]'::jsonb));
END $$;
CREATE FUNCTION bm.auto_clock_set(session_id uuid, loc uuid, rel uuid, turn_on boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; now_ jsonb;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  now_ := bm.auto_clock_read(session_id, loc);
  IF turn_on IS NULL THEN RAISE EXCEPTION 'Invalid switch' USING ERRCODE = 'BM422'; END IF;
  IF rel IS NOT NULL THEN
    IF bm.is_virtual_record(c.tenant_id, rel) THEN RAISE EXCEPTION 'Always on' USING ERRCODE = 'BM422', CONSTRAINT = 'auto_clock_virtual'; END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(now_->'people') p WHERE (p->>'employee_location_id')::uuid = rel) THEN
      RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
    END IF;
  END IF;
  INSERT INTO bm.auto_clock_changes (tenant_id, location_id, employee_location_assignment_id, enabled, changed_by) VALUES (c.tenant_id, loc, rel, turn_on, c.actor_id);
  PERFORM bm.virtual_audit(c.tenant_id, loc, c.actor_id, 'workforce.auto_clock.switched', CASE WHEN rel IS NULL THEN 'location' ELSE 'employee_location' END, COALESCE(rel, loc), jsonb_build_object('on', turn_on));
  RETURN bm.auto_clock_read(session_id, loc);
END $$;
-- For the person: the stores where their next clock-in is not needed.
CREATE FUNCTION bm.auto_clock_mine(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.membership_id IS NULL OR c.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  RETURN jsonb_build_object('stores', COALESCE((SELECT jsonb_agg(jsonb_build_object('location_id', l.id, 'name', l.name, 'employee_location_id', e.id, 'since', (SELECT bm.operations_utc_text(max(x.changed_at)) FROM bm.auto_clock_changes x WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id
        AND (x.employee_location_assignment_id IS NULL OR x.employee_location_assignment_id = e.id))) ORDER BY lower(l.name), l.id)
      FROM bm.employee_location_assignments e JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
     WHERE e.tenant_id = c.tenant_id AND e.employee_membership_id = c.membership_id AND e.status = 'active' AND bm.auto_clock_on(c.tenant_id, l.id, e.id, statement_timestamp())), '[]'::jsonb),
    'asks', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', k.id, 'source_id', k.source_id, 'state', k.state) ORDER BY k.created_at DESC)
      FROM bm.auto_clock_asks k JOIN bm.employee_location_assignments e ON e.tenant_id = k.tenant_id AND e.id = k.employee_location_assignment_id
     WHERE k.tenant_id = c.tenant_id AND e.employee_membership_id = c.membership_id AND k.created_at > statement_timestamp() - interval '30 days'), '[]'::jsonb));
END $$;

-- One day changed ---------------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.auto_clock_source(t uuid, loc uuid, source uuid)
RETURNS TABLE (kind text, relation uuid, member uuid, s timestamptz, e timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT 'shift'::text, a.employee_location_assignment_id, x.employee_membership_id, a.resolved_start_at, a.resolved_end_at FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id AND sv.id = a.schedule_version_id AND sv.status = 'published'
    JOIN bm.employee_location_assignments x ON x.tenant_id = a.tenant_id AND x.id = a.employee_location_assignment_id
   WHERE a.tenant_id = t AND a.location_id = loc AND a.id = source AND a.state = 'published'
  UNION ALL
  SELECT 'coverage', g.employee_location_assignment_id, x.employee_membership_id, g.starts_at, g.ends_at FROM bm.temporary_coverage_grants g
    JOIN bm.employee_location_assignments x ON x.tenant_id = g.tenant_id AND x.id = g.employee_location_assignment_id
   WHERE g.tenant_id = t AND g.location_id = loc AND g.id = source AND g.status = 'active'
$$;
CREATE FUNCTION bm.auto_clock_day_set(session_id uuid, loc uuid, source uuid, what text, starts timestamptz, ends timestamptz, why text, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; r record; k bm.auto_clock_logs%ROWTYPE; g record; tz text; ok boolean; v_s timestamptz; v_e timestamptz; made jsonb; rev uuid := gen_random_uuid(); cmd uuid := gen_random_uuid();
  note text := NULLIF(btrim(COALESCE(why, '')), '');
BEGIN
  SELECT * INTO c FROM bm.timekeeping_context(session_id, NULL);
  IF c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  IF what NOT IN ('scheduled', 'times', 'absent') OR length(note) > 500 OR command_key IS NULL OR length(command_key) NOT BETWEEN 1 AND 150 THEN RAISE EXCEPTION 'Invalid change' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO r FROM bm.auto_clock_source(c.tenant_id, loc, source);
  IF NOT FOUND THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
  -- The same right as correcting any time record here; for a virtual employee a manager also needs it switched on.
  ok := COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, loc, 'edit', ARRAY['operations.*']::text[], true, statement_timestamp())->>'allowed')::boolean, false)
    AND (NOT bm.is_virtual_member(c.tenant_id, r.member) OR bm.virtual_right(c.tenant_id, c.membership_id, loc, 'hours'));
  IF NOT ok THEN RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_hours_right'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('autoclock:' || source::text, 291));
  SELECT x.* INTO k FROM bm.auto_clock_logs x WHERE x.tenant_id = c.tenant_id AND x.source_id = source FOR UPDATE;
  IF k.source_id IS NULL AND NOT bm.auto_clock_on(c.tenant_id, loc, r.relation, r.s) THEN
    RAISE EXCEPTION 'Not automatic' USING ERRCODE = 'BM409', CONSTRAINT = 'auto_clock_not_here';
  END IF;
  IF k.source_id IS NULL AND EXISTS (SELECT 1 FROM bm.work_clocks w WHERE w.tenant_id = c.tenant_id AND w.source_id = source AND w.status IN ('open', 'finished')) THEN
    RAISE EXCEPTION 'Clocked' USING ERRCODE = 'BM409', CONSTRAINT = 'auto_clock_not_here';
  END IF;
  IF r.s > statement_timestamp() THEN RAISE EXCEPTION 'Not started' USING ERRCODE = 'BM422', CONSTRAINT = 'auto_clock_not_started'; END IF;
  v_s := CASE WHEN what = 'times' THEN date_trunc('second', starts) ELSE r.s END; v_e := CASE WHEN what = 'times' THEN date_trunc('second', ends) ELSE r.e END;
  IF what <> 'absent' AND (v_s IS NULL OR v_e IS NULL OR v_e <= v_s OR v_e > statement_timestamp() OR v_s < r.s - interval '12 hours' OR v_e > r.e + interval '12 hours' OR v_s >= r.e OR v_e <= r.s) THEN
    RAISE EXCEPTION 'Check the times' USING ERRCODE = 'BM422', CONSTRAINT = 'auto_clock_times';
  END IF;
  SELECT t.id, t.current_version, t.current_state, t.editable_until, t.current_revision_id INTO g FROM bm.time_logs t WHERE t.tenant_id = c.tenant_id AND t.id = k.time_log_id FOR UPDATE;
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc;
  IF what = 'absent' THEN
    IF k.absent THEN RETURN jsonb_build_object('status', 'absent'); END IF;
    IF g.id IS NOT NULL AND g.current_state = 'active' THEN
      IF c.membership_role <> 'primary_owner' AND statement_timestamp() >= g.editable_until THEN RAISE EXCEPTION 'time log correction window closed' USING ERRCODE = 'BM403', CONSTRAINT = 'auto_clock_window'; END IF;
      INSERT INTO bm.time_log_revisions (tenant_id, id, time_log_id, location_id, employee_location_assignment_id, subject_membership_id, version, predecessor_revision_id, actor_user_id, actor_kind, saved_at,
        starts_at, ends_at, source_utc_offset_minutes, business_day_id, monday_week, shift_assignment_id, planned_start, planned_end, worked_seconds, worked_whole_minutes, worked_remaining_seconds, flags, notes, change, state, command_id)
      SELECT v.tenant_id, rev, v.time_log_id, v.location_id, v.employee_location_assignment_id, v.subject_membership_id, v.version + 1, v.id, c.actor_id, 'user', transaction_timestamp(),
        v.starts_at, v.ends_at, v.source_utc_offset_minutes, v.business_day_id, v.monday_week, v.shift_assignment_id, v.planned_start, v.planned_end, v.worked_seconds, v.worked_whole_minutes, v.worked_remaining_seconds,
        v.flags, 'Didn''t come.' || COALESCE(' ' || note, ''), 'cancelled', 'cancelled', cmd FROM bm.time_log_revisions v WHERE v.tenant_id = c.tenant_id AND v.id = g.current_revision_id;
      INSERT INTO bm.time_log_breaks (tenant_id, time_log_revision_id, ordinal, starts_at, ends_at)
      SELECT b.tenant_id, rev, b.ordinal, b.starts_at, b.ends_at FROM bm.time_log_breaks b WHERE b.tenant_id = c.tenant_id AND b.time_log_revision_id = g.current_revision_id;
      UPDATE bm.time_logs t SET current_revision_id = rev, current_version = t.current_version + 1, current_state = 'cancelled', updated_at = transaction_timestamp() WHERE t.tenant_id = c.tenant_id AND t.id = g.id;
      INSERT INTO bm.outbox_events (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, schema_version, actor, causation_id, payload, occurred_at)
      VALUES (c.tenant_id, gen_random_uuid(), loc, 'time_log', g.id, g.current_version + 1, 'workforce.time_log.changed.v1', 1, jsonb_build_object('id', c.actor_id, 'kind', 'user', 'support_grant_id', NULL),
        cmd, jsonb_build_object('time_log_id', g.id, 'change', 'cancelled'), transaction_timestamp());
    END IF;
  ELSIF g.id IS NOT NULL AND g.current_state = 'active' THEN
    PERFORM bm.correct_time_log(session_id, NULL, loc, g.id, g.current_version, v_s, v_e, (EXTRACT(EPOCH FROM ((v_s AT TIME ZONE tz) - (v_s AT TIME ZONE 'UTC'))) / 60)::smallint, '[]'::jsonb,
      COALESCE(note, CASE WHEN what = 'scheduled' THEN 'Worked as scheduled.' ELSE 'Worked different times.' END), 'autoday:' || command_key);
  ELSE
    IF c.membership_id = r.member AND c.membership_role = 'manager' THEN RAISE EXCEPTION 'Someone else must add this time' USING ERRCODE = 'BM403', CONSTRAINT = 'auto_clock_own_day'; END IF;
    made := bm.create_time_log_common(session_id, c.tenant_id, c.actor_id, 'user', 'tenant_membership', c.membership_id, NULL, loc, r.relation, CASE WHEN r.kind = 'shift' THEN source END,
      GREATEST(v_s, r.s), LEAST(v_e, r.e), (EXTRACT(EPOCH FROM ((GREATEST(v_s, r.s) AT TIME ZONE tz) - (GREATEST(v_s, r.s) AT TIME ZONE 'UTC'))) / 60)::smallint, '[]'::jsonb,
      COALESCE(note, 'Worked as scheduled.'), NULL, 'autoday:' || command_key, 'timekeeping.time_log.create', CASE WHEN r.kind = 'shift' THEN 'published_assignment' ELSE 'temporary_assignment' END, source);
    IF v_s < r.s OR v_e > r.e THEN
      PERFORM bm.correct_time_log(session_id, NULL, loc, (made->>'id')::uuid, 1, v_s, v_e, (EXTRACT(EPOCH FROM ((v_s AT TIME ZONE tz) - (v_s AT TIME ZONE 'UTC'))) / 60)::smallint, '[]'::jsonb,
        COALESCE(note, 'Worked different times.'), 'autoday2:' || command_key);
    END IF;
  END IF;
  INSERT INTO bm.auto_clock_logs (tenant_id, source_id, location_id, employee_location_assignment_id, kind, time_log_id, absent, changed_by, reason, version)
  VALUES (c.tenant_id, source, loc, r.relation, r.kind, COALESCE((made->>'id')::uuid, k.time_log_id), what = 'absent', c.actor_id, note, 1)
  ON CONFLICT (tenant_id, source_id) DO UPDATE SET time_log_id = EXCLUDED.time_log_id, absent = EXCLUDED.absent, changed_by = EXCLUDED.changed_by,
    reason = EXCLUDED.reason, version = bm.auto_clock_logs.version + 1, updated_at = clock_timestamp();
  PERFORM bm.virtual_audit(c.tenant_id, loc, c.actor_id, 'workforce.auto_clock.day_changed', 'shift', source, jsonb_build_object('what', what, 'starts_at', bm.operations_utc_text(v_s), 'ends_at', bm.operations_utc_text(v_e)));
  RETURN jsonb_build_object('status', what);
END $$;

-- The person asks; someone who may correct hours decides.
CREATE FUNCTION bm.auto_clock_ask(session_id uuid, source uuid, what text, starts timestamptz, ends timestamptz, why text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; loc uuid; r record; made uuid;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.membership_id IS NULL OR c.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
  SELECT a.location_id INTO loc FROM bm.shift_assignments a WHERE a.tenant_id = c.tenant_id AND a.id = source;
  SELECT * INTO r FROM bm.auto_clock_source(c.tenant_id, loc, source);
  IF NOT FOUND OR r.member <> c.membership_id OR r.s > statement_timestamp() OR r.e < statement_timestamp() - interval '14 days'
     OR NOT (bm.auto_clock_on(c.tenant_id, loc, r.relation, r.s) OR EXISTS (SELECT 1 FROM bm.auto_clock_logs k WHERE k.tenant_id = c.tenant_id AND k.source_id = source)) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  IF what NOT IN ('times', 'absent') OR length(btrim(COALESCE(why, ''))) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'Say what was different' USING ERRCODE = 'BM422', CONSTRAINT = 'auto_clock_reason'; END IF;
  IF what = 'times' AND (starts IS NULL OR ends IS NULL OR ends <= starts OR ends > statement_timestamp() OR starts < r.s - interval '12 hours' OR ends > r.e + interval '12 hours' OR starts >= r.e OR ends <= r.s) THEN
    RAISE EXCEPTION 'Check the times' USING ERRCODE = 'BM422', CONSTRAINT = 'auto_clock_times';
  END IF;
  IF EXISTS (SELECT 1 FROM bm.auto_clock_asks k WHERE k.tenant_id = c.tenant_id AND k.source_id = source AND k.state = 'waiting') THEN
    RAISE EXCEPTION 'Already asked' USING ERRCODE = 'BM409', CONSTRAINT = 'auto_clock_asked';
  END IF;
  INSERT INTO bm.auto_clock_asks (tenant_id, location_id, source_id, employee_location_assignment_id, what, starts_at, ends_at, reason)
  VALUES (c.tenant_id, loc, source, r.relation, what, CASE WHEN what = 'times' THEN date_trunc('second', starts) END, CASE WHEN what = 'times' THEN date_trunc('second', ends) END, btrim(why)) RETURNING id INTO made;
  PERFORM bm.virtual_audit(c.tenant_id, loc, c.actor_id, 'workforce.auto_clock.asked', 'shift', source, jsonb_build_object('what', what));
  RETURN jsonb_build_object('id', made, 'state', 'waiting');
END $$;
CREATE FUNCTION bm.auto_clock_asks_read(session_id uuid, only_loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  RETURN jsonb_build_object('items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', k.id, 'location_id', k.location_id, 'location_name', l.name, 'timezone', l.timezone,
      'name', bm.record_person_name(k.tenant_id, k.employee_location_assignment_id), 'what', k.what, 'reason', k.reason, 'starts_at', bm.operations_utc_text(k.starts_at), 'ends_at', bm.operations_utc_text(k.ends_at),
      'planned_start', bm.operations_utc_text(r.s), 'planned_end', bm.operations_utc_text(r.e), 'mine', r.member = c.membership_id) ORDER BY k.created_at, k.id)
    FROM bm.auto_clock_asks k JOIN bm.locations l ON l.tenant_id = k.tenant_id AND l.id = k.location_id JOIN LATERAL bm.auto_clock_source(k.tenant_id, k.location_id, k.source_id) r ON true
   WHERE k.tenant_id = c.tenant_id AND k.state = 'waiting' AND (only_loc IS NULL OR k.location_id = only_loc)
     AND COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, k.location_id, 'edit', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false)), '[]'::jsonb));
END $$;
CREATE FUNCTION bm.auto_clock_ask_decide(session_id uuid, ask uuid, approve boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; k bm.auto_clock_asks%ROWTYPE; r record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  SELECT x.* INTO k FROM bm.auto_clock_asks x WHERE x.tenant_id = c.tenant_id AND x.id = ask FOR UPDATE;
  IF NOT FOUND OR approve IS NULL OR NOT COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, k.location_id, 'edit', ARRAY['operations.*']::text[], true, statement_timestamp())->>'allowed')::boolean, false) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access';
  END IF;
  IF k.state <> 'waiting' THEN RAISE EXCEPTION 'Already decided' USING ERRCODE = 'BM409', CONSTRAINT = 'auto_clock_decided'; END IF;
  SELECT * INTO r FROM bm.auto_clock_source(k.tenant_id, k.location_id, k.source_id);
  IF r.member = c.membership_id AND c.role = 'manager' THEN RAISE EXCEPTION 'Someone else decides' USING ERRCODE = 'BM403', CONSTRAINT = 'auto_clock_own_day'; END IF;
  IF approve THEN PERFORM bm.auto_clock_day_set(session_id, k.location_id, k.source_id, k.what, k.starts_at, k.ends_at, k.reason, 'ask:' || k.id::text); END IF;
  UPDATE bm.auto_clock_asks x SET state = CASE WHEN approve THEN 'approved' ELSE 'declined' END, decided_by = c.actor_id, decided_at = clock_timestamp() WHERE x.tenant_id = k.tenant_id AND x.id = k.id;
  PERFORM bm.virtual_audit(c.tenant_id, k.location_id, c.actor_id, 'workforce.auto_clock.ask_decided', 'shift', k.source_id, jsonb_build_object('approved', approve));
  RETURN jsonb_build_object('state', CASE WHEN approve THEN 'approved' ELSE 'declined' END);
END $$;

-- Last week's automatic hours at a store, for the owner side.
CREATE FUNCTION bm.auto_clock_week(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; tz text; week date;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, loc) THEN RETURN jsonb_build_object('week', NULL, 'items', '[]'::jsonb); END IF;
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc;
  week := date_trunc('week', statement_timestamp() AT TIME ZONE tz)::date - 7;
  IF EXISTS (SELECT 1 FROM bm.auto_clock_week_checks x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.week_start = week) THEN
    RETURN jsonb_build_object('week', to_char(week, 'YYYY-MM-DD'), 'items', '[]'::jsonb);
  END IF;
  RETURN jsonb_build_object('week', to_char(week, 'YYYY-MM-DD'), 'items', COALESCE((SELECT jsonb_agg(jsonb_build_object('employee_location_id', p->>'employee_location_id', 'name', p->>'name',
      'counted_seconds', p->>'paid_seconds', 'planned_seconds', p->>'planned_seconds') ORDER BY lower(p->>'name'))
    FROM jsonb_array_elements(bm.hours_week_people(c.tenant_id, (SELECT array_agg(DISTINCT k.employee_location_assignment_id) FROM bm.auto_clock_logs k
        LEFT JOIN bm.shift_assignments a ON a.tenant_id = k.tenant_id AND a.id = k.source_id LEFT JOIN bm.temporary_coverage_grants g ON g.tenant_id = k.tenant_id AND g.id = k.source_id
       WHERE k.tenant_id = c.tenant_id AND k.location_id = loc AND (COALESCE(a.resolved_start_at, g.starts_at) AT TIME ZONE tz)::date BETWEEN week AND week + 6), week)) p), '[]'::jsonb));
END $$;
CREATE FUNCTION bm.auto_clock_week_checked(session_id uuid, loc uuid, week date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.virtual_owner_side(c.tenant_id, c.membership_id, loc) OR NOT bm.location_active_at(c.tenant_id, loc, statement_timestamp()) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'virtual_access'; END IF;
  IF week IS NULL OR extract(isodow FROM week) <> 1 OR week > current_date OR week < current_date - 60 THEN RAISE EXCEPTION 'Invalid week' USING ERRCODE = 'BM422'; END IF;
  INSERT INTO bm.auto_clock_week_checks (tenant_id, location_id, week_start, checked_by) VALUES (c.tenant_id, loc, week, c.actor_id) ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('status', 'checked');
END $$;

-- A manager without the right cannot reach a virtual employee's hours through the ordinary screens either.
CREATE FUNCTION bm.virtual_hours_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE actor uuid;
BEGIN
  IF NOT bm.is_virtual_member(NEW.tenant_id, NEW.subject_membership_id) THEN RETURN NEW; END IF;
  SELECT m.id INTO actor FROM bm.tenant_memberships m WHERE m.tenant_id = NEW.tenant_id AND m.user_id = NEW.actor_user_id;
  IF NEW.actor_kind = 'user' AND NOT bm.virtual_right(NEW.tenant_id, actor, NEW.location_id, 'hours')
     AND NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = NEW.tenant_id AND m.id = actor AND m.role IN ('primary_owner', 'partner')) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_hours_right';
  END IF;
  RETURN NEW;
END $$;

-- Entries for a virtual employee --------------------------------------------------------------------------------------
-- Called in the same transaction, just before the entry is saved. The entry's own trigger writes both names.
-- A save made for a virtual employee keeps its exact address ("?for=<their id>") in the recovery record (migration 237).
ALTER TABLE bm.submission_intents DROP CONSTRAINT submission_intents_path_check;
ALTER TABLE bm.submission_intents ADD CONSTRAINT submission_intents_path_check
  CHECK (length(path) <= 300 AND path ~ '^/api/v1/[A-Za-z0-9/_.-]+([?]for=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$');
CREATE FUNCTION bm.entry_for_person(session_id uuid, loc uuid, rel uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.virtual_right(c.tenant_id, c.membership_id, loc, 'shifts') OR NOT EXISTS (
       SELECT 1 FROM bm.employee_location_assignments e JOIN bm.virtual_employees v ON v.tenant_id = e.tenant_id AND v.membership_id = e.employee_membership_id AND v.deleted_at IS NULL
        WHERE e.tenant_id = c.tenant_id AND e.id = rel AND e.location_id = loc AND e.status = 'active') THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_shift_right';
  END IF;
  PERFORM set_config('bm.entry_for', rel::text || ':' || c.actor_id::text, true);
  RETURN true;
END $$;
CREATE FUNCTION bm.entry_person_saved() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE v text := current_setting('bm.entry_for', true);
BEGIN
  IF COALESCE(v, '') = '' THEN RETURN NULL; END IF;
  INSERT INTO bm.entry_people (tenant_id, record_kind, record_id, location_id, employee_location_assignment_id, entered_by)
  VALUES (NEW.tenant_id, TG_ARGV[0], NEW.id, NEW.location_id, split_part(v, ':', 1)::uuid, split_part(v, ':', 2)::uuid) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
CREATE TRIGGER operation_records_entry_person AFTER INSERT ON bm.operation_records FOR EACH ROW EXECUTE FUNCTION bm.entry_person_saved('operation');
CREATE TRIGGER pos_docs_entry_person AFTER INSERT ON bm.pos_docs FOR EACH ROW EXECUTE FUNCTION bm.entry_person_saved('pos_doc');
CREATE TRIGGER pnc_receipts_entry_person AFTER INSERT ON bm.pnc_receipts FOR EACH ROW EXECUTE FUNCTION bm.entry_person_saved('pnc_receipt');
CREATE FUNCTION bm.entry_person_name(t uuid, which text, record uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.record_person_name(t, p.employee_location_assignment_id) FROM bm.entry_people p WHERE p.tenant_id = t AND p.record_kind = which AND p.record_id = record
$$;

-- Owners and grants ---------------------------------------------------------------------------------------------------
DO $own$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'bm' AND (p.proname ~ '^(virtual_|auto_clock_|is_virtual_|entry_person_)' OR p.proname = 'entry_for_person') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f.sig);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f.sig);
    IF f.name IN ('virtual_create', 'virtual_save', 'virtual_delete', 'virtual_list', 'virtual_summary', 'virtual_rights_read', 'virtual_rights_set', 'auto_clock_read', 'auto_clock_set', 'auto_clock_mine',
      'auto_clock_day_set', 'auto_clock_ask', 'auto_clock_asks_read', 'auto_clock_ask_decide', 'auto_clock_week', 'auto_clock_week_checked', 'entry_for_person') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f.sig);
    END IF;
  END LOOP;
  GRANT EXECUTE ON FUNCTION bm.auto_clock_run(timestamptz) TO bm_worker;
END $own$;

-- Triggers on tables other parts own.
CREATE TRIGGER sessions_virtual_no_sign_in BEFORE INSERT ON bm_auth.sessions FOR EACH ROW EXECUTE FUNCTION bm.virtual_no_session();
CREATE TRIGGER notification_inbox_virtual BEFORE INSERT ON bm.notification_inbox FOR EACH ROW EXECUTE FUNCTION bm.virtual_no_notice();
CREATE TRIGGER time_log_revisions_virtual_hours BEFORE INSERT ON bm.time_log_revisions FOR EACH ROW EXECUTE FUNCTION bm.virtual_hours_guard();

-- What other screens show ---------------------------------------------------------------------------------------------
DO $patch$
DECLARE body text; spec text[]; owner_name name;
  specs text[][] := ARRAY[
    -- No clock for someone on automatic.
    ['bm.work_clock_start(uuid,uuid,text,uuid,timestamptz)',
     '  v_start := COALESCE(date_trunc(''second'', requested_started_at), date_trunc(''second'', v_now));',
     '  IF bm.auto_clock_on(context.tenant_id, requested_location_id, src.relation, src.starts_at) THEN
    RAISE EXCEPTION ''Your hours are counted from the schedule. You don''''t need to clock in.'' USING ERRCODE = ''BM422'', CONSTRAINT = ''auto_clock_on'';
  END IF;
  v_start := COALESCE(date_trunc(''second'', requested_started_at), date_trunc(''second'', v_now));'],
    -- Team hours and My hours.
    ['bm.hours_week_people(uuid,uuid[],date)',
     '                WHEN d.n > 0 THEN ''recorded''
                WHEN statement_timestamp() < d.ps THEN ''planned''',
     '                WHEN d.n > 0 THEN ''recorded''
                WHEN EXISTS (SELECT 1 FROM bm.auto_clock_logs k WHERE k.tenant_id = t AND k.source_id = d.id AND k.absent) THEN ''absent''
                WHEN statement_timestamp() < d.ps THEN ''planned''
                WHEN statement_timestamp() < d.pe + interval ''10 minutes'' AND bm.auto_clock_on(t, (SELECT r.location_id FROM rel r WHERE r.id = d.rel), d.rel, d.ps) THEN ''on_shift'''],
    ['bm.hours_week_people(uuid,uuid[],date)',
     '             ''planned_seconds'', EXTRACT(EPOCH FROM d.pe - d.ps)::bigint::text,',
     '             ''auto'', bm.auto_clock_on(t, (SELECT r.location_id FROM rel r WHERE r.id = d.rel), d.rel, d.ps) OR EXISTS (SELECT 1 FROM bm.auto_clock_logs k WHERE k.tenant_id = t AND k.source_id = d.id),
             ''auto_changed_by'', (SELECT bm.pnc_user_name(COALESCE(k.changed_by, CASE WHEN g.current_version > 1 THEN v.actor_user_id END)) FROM bm.auto_clock_logs k
                LEFT JOIN bm.time_logs g ON g.tenant_id = t AND g.id = k.time_log_id LEFT JOIN bm.time_log_revisions v ON v.tenant_id = t AND v.id = g.current_revision_id WHERE k.tenant_id = t AND k.source_id = d.id),
             ''planned_seconds'', EXTRACT(EPOCH FROM d.pe - d.ps)::bigint::text,'],
    ['bm.hours_week_people(uuid,uuid[],date)', '''person_id'', p.person_id, ''on_time_minutes'', p.thr,', '''person_id'', p.person_id, ''virtual'', bm.is_virtual_member(t, p.person_id), ''on_time_minutes'', p.thr,'],
    ['bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)', '''person_id'', person_id, ''schedule'',', '''person_id'', person_id, ''virtual'', bm.is_virtual_member(t, person_id), ''schedule'','],
    ['bm.discover_schedule_people(uuid,uuid,uuid,text,uuid,integer)', '''role'',role,''location_role'',location_role,', '''virtual'',bm.is_virtual_member(context.tenant_id,membership_id),''role'',role,''location_role'',location_role,'],
    -- People & access lists them on their own, from bm.virtual_list.
    ['bm.discover_administration_options(uuid,text,text,uuid,integer)',
     '       WHERE membership.tenant_id=context.selected_tenant_id
         AND (context.membership_role <> ''manager'' OR bm.manager_team_sees(context.selected_tenant_id, context.membership_id, membership.id))',
     '       WHERE membership.tenant_id=context.selected_tenant_id AND NOT bm.is_virtual_member(membership.tenant_id, membership.id)
         AND (context.membership_role <> ''manager'' OR bm.manager_team_sees(context.selected_tenant_id, context.membership_id, membership.id))'],
    ['bm.discover_administration_options(uuid,text,text,uuid,integer)', 'WHERE assignment.tenant_id=context.selected_tenant_id', 'WHERE assignment.tenant_id=context.selected_tenant_id AND NOT bm.is_virtual_member(assignment.tenant_id, assignment.employee_membership_id)'],
    ['bm.discover_administration_options(uuid,text,text,uuid,integer)', 'WHERE grant_row.tenant_id=context.selected_tenant_id', 'WHERE grant_row.tenant_id=context.selected_tenant_id AND NOT bm.is_virtual_member(grant_row.tenant_id, grant_row.membership_id)'],
    ['bm.msg_audience(uuid,uuid,uuid)', 'AND m.status = ''active'' AND (only_user IS NULL OR m.user_id = only_user)', 'AND m.status = ''active'' AND NOT bm.is_virtual_member(m.tenant_id, m.id) AND (only_user IS NULL OR m.user_id = only_user)'],
    -- Both names on an entry.
    ['bm.transactions_day_entries(uuid,uuid,uuid,text,uuid,uuid,date,text)', '''author_id'', CASE WHEN NOT s.hidden THEN s.author_id END,',
     '''author_id'', CASE WHEN NOT s.hidden THEN s.author_id END, ''for_person'', CASE WHEN NOT s.hidden THEN bm.entry_person_name(ctx_tenant, ''operation'', s.id) END,'],
    ['bm.pnc_receipt_json(bm.pnc_receipts)', '''submitted_by'', bm.pnc_user_name(r.submitted_by),', '''submitted_by'', bm.pnc_user_name(r.submitted_by) || COALESCE('' for '' || bm.entry_person_name(r.tenant_id, ''pnc_receipt'', r.id), ''''),'],
    ['bm.pos_doc_json(bm.pos_docs,uuid,boolean)', '    || jsonb_build_object(''current'', d.is_current,',
     '    || COALESCE((SELECT jsonb_build_object(''submitted_by'', bm.pos_user_name(d.submitted_by) || '' for '' || x) FROM bm.entry_person_name(d.tenant_id, ''pos_doc'', d.id) x WHERE x IS NOT NULL), ''{}''::jsonb)
    || jsonb_build_object(''current'', d.is_current,']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    IF (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition: %', spec[1], spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
