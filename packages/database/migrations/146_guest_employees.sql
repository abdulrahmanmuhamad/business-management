-- Guest employees and required lottery photos (owner, 15 Nov 2026).
--
-- Guests
--  * The owner, a partner or a manager of the location adds a guest: first and last name, email, the location, a period
--    and the days inside it they work (each day a whole day or from-to hours), and an hourly rate.
--  * The guest gets an invite link (it stops working when the period ends). On sign-up the guest becomes an employee of
--    that one location with the same access as any employee, until the end of their last work day.
--  * Each work day is a coverage window, so the guest can clock in only on their days.
--  * At the end time (or when the owner or a manager ends it early) access closes by itself: the access rights end,
--    the person is signed out everywhere and cannot sign in again, and an open clock is closed and flagged.
--    Hours, pay, entries and photos stay.
--  * Bringing the same person back later reuses their record.
-- Lottery
--  * Saving a day's numbers needs the report photos with them: a machine report photo once Actual lines have numbers,
--    a register report photo once Register lines have numbers. The last photo of a kind cannot be taken off while
--    its lines have numbers.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.guest_passes (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  first_name text NOT NULL CHECK (length(btrim(first_name)) BETWEEN 1 AND 60),
  last_name text NOT NULL CHECK (length(btrim(last_name)) BETWEEN 1 AND 60),
  email text NOT NULL,
  user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  invitation_id uuid,
  period_from date NOT NULL,
  period_to date NOT NULL,
  days jsonb NOT NULL CHECK (jsonb_typeof(days) = 'array' AND jsonb_array_length(days) BETWEEN 1 AND 62),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  hourly_rate numeric(12,4) CHECK (hourly_rate IS NULL OR (hourly_rate >= 0 AND hourly_rate < 100000)),
  status text NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'active', 'ended')),
  membership_id uuid,
  assignment_id uuid,
  grant_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  ended_at timestamptz,
  end_reason text CHECK (end_reason IS NULL OR end_reason IN ('time', 'early')),
  clock_closed boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_by_membership uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (period_to >= period_from AND period_to - period_from <= 92),
  CHECK (ends_at > starts_at),
  CHECK ((status = 'ended') = (ended_at IS NOT NULL))
);
CREATE INDEX guest_passes_location ON bm.guest_passes (tenant_id, location_id, ends_at DESC);
CREATE INDEX guest_passes_due ON bm.guest_passes (ends_at) WHERE status <> 'ended';
CREATE UNIQUE INDEX guest_passes_one_open_per_person ON bm.guest_passes (tenant_id, user_id) WHERE status <> 'ended';
ALTER TABLE bm.guest_passes ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.guest_passes FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.guest_passes TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.guest_passes TO bm_queue_executor;

-- What the guest functions touch.
GRANT SELECT, INSERT, UPDATE ON bm.user_enrollment_invitations TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.tenant_memberships TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.employee_location_assignments TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.permission_grants TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.pay_rates TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.temporary_coverage_grants TO bm_queue_executor;
GRANT SELECT, UPDATE ON bm.work_clocks TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE (name, updated_at) ON bm_auth.users TO bm_queue_executor;
GRANT SELECT, DELETE ON bm_auth.sessions TO bm_queue_executor;
GRANT INSERT ON bm.audit_events TO bm_queue_executor;
DO $policies$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['user_enrollment_invitations', 'tenant_memberships', 'employee_location_assignments',
    'permission_grants', 'pay_rates', 'temporary_coverage_grants', 'audit_events'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'bm' AND tablename = t AND policyname = 'guest_executor') THEN
      EXECUTE format('CREATE POLICY guest_executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    END IF;
  END LOOP;
END $policies$;

-- One work day's window: {date, start: "HH:MM" | null, end: "HH:MM" | null}. No hours = the whole day. An end at or
-- before the start runs past midnight.
CREATE FUNCTION bm.guest_day_window(tz text, d jsonb, OUT s timestamptz, OUT e timestamptz)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
DECLARE day date := (d->>'date')::date; st time; en time;
BEGIN
  IF d->>'start' IS NULL OR d->>'end' IS NULL THEN
    s := day::timestamp AT TIME ZONE tz; e := (day + 1)::timestamp AT TIME ZONE tz; RETURN;
  END IF;
  st := (d->>'start')::time; en := (d->>'end')::time;
  s := (day + st) AT TIME ZONE tz;
  e := (CASE WHEN en <= st THEN day + 1 ELSE day END + en) AT TIME ZONE tz;
END $function$;

-- Check and tidy a list of days for a period. Returns the days sorted, each with its window.
CREATE FUNCTION bm.guest_clean_days(tz text, period_from date, period_to date, days jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SET search_path = pg_catalog AS $function$
DECLARE d jsonb; w record; out jsonb := '[]'::jsonb; seen date[] := ARRAY[]::date[]; day date;
BEGIN
  IF period_from IS NULL OR period_to IS NULL OR period_to < period_from OR period_to - period_from > 92
     OR jsonb_typeof(days) IS DISTINCT FROM 'array' OR jsonb_array_length(days) NOT BETWEEN 1 AND 62 THEN
    RAISE EXCEPTION 'Pick a period of up to 3 months and at least one work day' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_period';
  END IF;
  FOR d IN SELECT value FROM jsonb_array_elements(days) ORDER BY value->>'date' LOOP
    BEGIN
      day := (d->>'date')::date;
      IF (d->>'start' IS NULL) <> (d->>'end' IS NULL) OR (d->>'start' IS NOT NULL AND (d->>'start' !~ '^\d{2}:\d{2}$' OR d->>'end' !~ '^\d{2}:\d{2}$')) THEN
        RAISE EXCEPTION 'bad hours';
      END IF;
      PERFORM (d->>'start')::time, (d->>'end')::time;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'A work day is not valid' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_day';
    END;
    IF day < period_from OR day > period_to THEN
      RAISE EXCEPTION 'Work days must be inside the period' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_day_outside';
    END IF;
    IF day = ANY(seen) THEN RAISE EXCEPTION 'A day is picked twice' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_day_twice'; END IF;
    seen := seen || day;
    SELECT * INTO w FROM bm.guest_day_window(tz, d);
    out := out || jsonb_build_array(jsonb_build_object('date', day, 'start', d->>'start', 'end', d->>'end',
      'starts_at', w.s, 'ends_at', w.e, 'coverage_id', d->'coverage_id'));
  END LOOP;
  RETURN out;
END $function$;

-- Owners and partners for any location; managers for their own locations.
CREATE FUNCTION bm.guest_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, role text, tz text, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; z text;
BEGIN
  BEGIN
    SELECT * INTO ctx FROM bm.resolve_location_access_setup(session_id, loc);
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'Guests unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'guest_access';
  END;
  IF ctx.context_tenant_id IS NULL OR NOT ctx.can_manage_assignments
     OR ctx.context_membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'Guests unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'guest_access';
  END IF;
  PERFORM set_config('app.tenant_id', ctx.context_tenant_id::text, true);
  SELECT x.timezone INTO z FROM bm.locations x WHERE x.tenant_id = ctx.context_tenant_id AND x.id = loc;
  RETURN QUERY SELECT ctx.context_tenant_id, ctx.context_actor_id, ctx.context_membership_id, ctx.context_membership_role,
    z, (clock_timestamp() AT TIME ZONE z)::date;
END $function$;

CREATE FUNCTION bm.guest_audit(t uuid, loc uuid, actor uuid, action text, pass uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', 'guest.' || action, 'guest_pass', pass, 1, COALESCE(details, '{}'::jsonb));
$function$;

-- Give an active guest their access: the assignment, the employee rights (ending at the end time), the rate and one
-- coverage window per work day.
CREATE FUNCTION bm.guest_open(p bm.guest_passes, member uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE tz text; until_day date; a uuid; ids uuid[] := ARRAY[]::uuid[]; g uuid; d jsonb; new_days jsonb := '[]'::jsonb; cov uuid;
BEGIN
  SELECT x.timezone INTO tz FROM bm.locations x WHERE x.tenant_id = p.tenant_id AND x.id = p.location_id;
  until_day := (p.ends_at - interval '1 second') AT TIME ZONE tz;
  UPDATE bm.tenant_memberships SET status = 'active', activated_at = COALESCE(activated_at, clock_timestamp()),
         version = version + 1, updated_at = clock_timestamp()
   WHERE tenant_id = p.tenant_id AND id = member AND status <> 'active';
  SELECT x.id INTO a FROM bm.employee_location_assignments x
   WHERE x.tenant_id = p.tenant_id AND x.employee_membership_id = member AND x.location_id = p.location_id
   ORDER BY x.active_from DESC, x.id DESC LIMIT 1 FOR UPDATE;
  IF a IS NULL THEN
    a := gen_random_uuid();
    INSERT INTO bm.employee_location_assignments (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from, active_until)
    VALUES (p.tenant_id, a, member, p.location_id, 'employee', 'active', LEAST(p.period_from, (clock_timestamp() AT TIME ZONE tz)::date), until_day);
  ELSE
    UPDATE bm.employee_location_assignments SET status = 'active', active_until = until_day,
           active_from = LEAST(active_from, p.period_from), version = version + 1, updated_at = clock_timestamp()
     WHERE tenant_id = p.tenant_id AND id = a;
  END IF;
  -- The same rights a regular employee gets (role template + Operations preset), ending at the guest's end time.
  FOR g IN
    INSERT INTO bm.permission_grants (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate,
      granted_by_membership_id, grant_source, operations_preset, starts_at, ends_at)
    VALUES
      (p.tenant_id, gen_random_uuid(), member, p.location_id, 'about', ARRAY['view'], ARRAY['name','location_type','timezone','currency'],
       false, p.created_by_membership, 'role_template', false, clock_timestamp(), p.ends_at),
      (p.tenant_id, gen_random_uuid(), member, p.location_id, 'operations', ARRAY['view','create','edit','cancel'], ARRAY['operations.*'],
       false, p.created_by_membership, 'owner_delegation', true, clock_timestamp(), p.ends_at),
      (p.tenant_id, gen_random_uuid(), member, p.location_id, 'schedules', ARRAY['view','create','edit','cancel'], ARRAY['operations.*'],
       false, p.created_by_membership, 'owner_delegation', true, clock_timestamp(), p.ends_at)
    RETURNING id
  LOOP ids := ids || g; END LOOP;
  IF p.hourly_rate IS NOT NULL THEN
    INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)
    VALUES (p.tenant_id, gen_random_uuid(), p.location_id, a, p.hourly_rate, LEAST(p.period_from, (clock_timestamp() AT TIME ZONE tz)::date), p.created_by);
  END IF;
  FOR d IN SELECT value FROM jsonb_array_elements(p.days) LOOP
    cov := NULL;
    IF (d->>'ends_at')::timestamptz > clock_timestamp() THEN
      cov := gen_random_uuid();
      INSERT INTO bm.temporary_coverage_grants (tenant_id, id, location_id, employee_location_assignment_id, starts_at, ends_at,
        allowed_actions, reason, approved_by_actor_id)
      VALUES (p.tenant_id, cov, p.location_id, a, (d->>'starts_at')::timestamptz, (d->>'ends_at')::timestamptz,
        ARRAY['view','create','edit','cancel'], 'Guest work day', p.created_by);
    END IF;
    new_days := new_days || jsonb_build_array(d || jsonb_build_object('coverage_id', cov));
  END LOOP;
  UPDATE bm.guest_passes SET status = 'active', membership_id = member, assignment_id = a, grant_ids = ids, days = new_days,
         version = version + 1, updated_at = clock_timestamp()
   WHERE tenant_id = p.tenant_id AND id = p.id;
END $function$;

-- Close a guest's access now (end time reached, or ended early).
CREATE FUNCTION bm.guest_close(p bm.guest_passes, actor uuid, reason text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE tz text; now_ts timestamptz := clock_timestamp(); today date; c bm.work_clocks%ROWTYPE; closed boolean := false;
  stop_at timestamptz; who uuid;
BEGIN
  SELECT x.timezone INTO tz FROM bm.locations x WHERE x.tenant_id = p.tenant_id AND x.id = p.location_id;
  today := (now_ts AT TIME ZONE tz)::date;
  IF p.invitation_id IS NOT NULL THEN
    UPDATE bm.user_enrollment_invitations SET revoked_at = now_ts, version = version + 1, updated_at = now_ts
     WHERE tenant_id = p.tenant_id AND id = p.invitation_id AND revoked_at IS NULL AND redeemed_at IS NULL;
  END IF;
  IF p.membership_id IS NOT NULL THEN
    UPDATE bm.permission_grants SET revoked_at = GREATEST(now_ts, starts_at), version = version + 1
     WHERE tenant_id = p.tenant_id AND id = ANY(p.grant_ids) AND revoked_at IS NULL;
    UPDATE bm.temporary_coverage_grants SET status = 'revoked', revoked_at = now_ts, revoked_by_actor_id = actor,
           version = version + 1, updated_at = now_ts
     WHERE tenant_id = p.tenant_id AND employee_location_assignment_id = p.assignment_id AND status = 'active' AND ends_at > now_ts;
    UPDATE bm.employee_location_assignments SET active_until = GREATEST(active_from, LEAST(COALESCE(active_until, today), today)),
           version = version + 1, updated_at = now_ts
     WHERE tenant_id = p.tenant_id AND id = p.assignment_id;
    FOR c IN SELECT * FROM bm.work_clocks w WHERE w.tenant_id = p.tenant_id AND w.membership_id = p.membership_id AND w.status = 'open' FOR UPDATE LOOP
      stop_at := COALESCE(c.stopped_at, LEAST(now_ts, GREATEST(c.source_ends_at, c.started_at + interval '1 second')));
      UPDATE bm.work_clocks SET stopped_at = stop_at, break_started_at = NULL, status = 'finished', version = version + 1, updated_at = now_ts
       WHERE tenant_id = c.tenant_id AND id = c.id;
      closed := true;
    END LOOP;
    -- Signed out everywhere, unless the person also belongs to another business.
    UPDATE bm.tenant_memberships SET status = 'suspended', version = version + 1, updated_at = now_ts
     WHERE tenant_id = p.tenant_id AND id = p.membership_id AND status = 'active' AND NOT protected_primary AND role = 'employee';
    SELECT m.user_id INTO who FROM bm.tenant_memberships m WHERE m.tenant_id = p.tenant_id AND m.id = p.membership_id;
    IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships o WHERE o.user_id = who AND o.status = 'active' AND o.tenant_id <> p.tenant_id) THEN
      DELETE FROM bm_auth.sessions WHERE user_id = who;
    END IF;
  END IF;
  UPDATE bm.guest_passes SET status = 'ended', ended_at = now_ts, end_reason = reason, clock_closed = closed,
         version = version + 1, updated_at = now_ts
   WHERE tenant_id = p.tenant_id AND id = p.id;
  PERFORM bm.guest_audit(p.tenant_id, p.location_id, actor, 'ended', p.id, jsonb_build_object('reason', reason, 'clock_closed', closed));
END $function$;

-- Add a guest. A person who already has an account here (an earlier guest) is reused and starts right away; anyone
-- else gets an invite link (token_hash is the hash of its secret).
CREATE FUNCTION bm.guest_create(session_id uuid, loc uuid, first_name text, last_name text, email text, period_from date,
  period_to date, days jsonb, hourly_rate numeric, token_hash text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; normalized text := lower(btrim(email)); clean jsonb; s timestamptz; e timestamptz; who uuid; m record;
  pass bm.guest_passes%ROWTYPE; inv uuid;
BEGIN
  SELECT * INTO ctx FROM bm.guest_ctx(session_id, loc);
  IF first_name IS NULL OR length(btrim(first_name)) NOT BETWEEN 1 AND 60 OR last_name IS NULL OR length(btrim(last_name)) NOT BETWEEN 1 AND 60 THEN
    RAISE EXCEPTION 'Enter the first and last name' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_name';
  END IF;
  IF email IS NULL OR octet_length(email) > 254 OR normalized !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$' THEN
    RAISE EXCEPTION 'Enter a valid email' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_email';
  END IF;
  IF hourly_rate IS NOT NULL AND (hourly_rate < 0 OR hourly_rate >= 100000) THEN
    RAISE EXCEPTION 'The rate is not valid' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_rate';
  END IF;
  IF token_hash IS NULL OR token_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid guest request' USING ERRCODE = 'BM422'; END IF;
  IF period_from < ctx.today THEN
    RAISE EXCEPTION 'The period cannot start in the past' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_past';
  END IF;
  clean := bm.guest_clean_days(ctx.tz, period_from, period_to, days);
  SELECT min((x->>'starts_at')::timestamptz), max((x->>'ends_at')::timestamptz) INTO s, e FROM jsonb_array_elements(clean) x;
  IF e <= clock_timestamp() THEN
    RAISE EXCEPTION 'The last work day has already ended' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_past';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':guest:' || normalized, 146));
  SELECT u.id INTO who FROM bm_auth.users u WHERE u.email = normalized FOR UPDATE;
  IF who IS NULL THEN
    who := gen_random_uuid();
    INSERT INTO bm_auth.users (id, name, email, email_verified, status, created_at, updated_at)
    VALUES (who, btrim(first_name) || ' ' || btrim(last_name), normalized, false, 'active', clock_timestamp(), clock_timestamp());
  END IF;
  IF EXISTS (SELECT 1 FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.user_id = who AND g.status <> 'ended') THEN
    RAISE EXCEPTION 'This person already has guest access' USING ERRCODE = 'BM409', CONSTRAINT = 'guest_open';
  END IF;
  SELECT x.* INTO m FROM bm.tenant_memberships x WHERE x.tenant_id = ctx.tenant_id AND x.user_id = who FOR UPDATE;
  IF m.id IS NOT NULL AND (m.role <> 'employee' OR m.status = 'active' OR m.protected_primary
     OR NOT EXISTS (SELECT 1 FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.user_id = who)) THEN
    RAISE EXCEPTION 'This email already belongs to someone on your team' USING ERRCODE = 'BM409', CONSTRAINT = 'guest_team_member';
  END IF;
  IF m.id IS NULL THEN
    inv := gen_random_uuid();
    INSERT INTO bm.user_enrollment_invitations (tenant_id, id, recipient_email, intended_role, token_hash, issued_by_membership_id, expires_at)
    VALUES (ctx.tenant_id, inv, normalized, 'employee', token_hash, ctx.membership_id, e);
  END IF;
  INSERT INTO bm.guest_passes (tenant_id, id, location_id, first_name, last_name, email, user_id, invitation_id, period_from, period_to,
    days, starts_at, ends_at, hourly_rate, created_by, created_by_membership)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, btrim(first_name), btrim(last_name), normalized, who, inv, period_from, period_to,
    clean, s, e, round(hourly_rate, 4), ctx.actor_id, ctx.membership_id)
  RETURNING * INTO pass;
  IF m.id IS NOT NULL THEN PERFORM bm.guest_open(pass, m.id); END IF;
  PERFORM bm.guest_audit(ctx.tenant_id, loc, ctx.actor_id, 'added', pass.id, jsonb_build_object('days', jsonb_array_length(clean), 'returning', m.id IS NOT NULL));
  RETURN jsonb_build_object('id', pass.id, 'invite', inv IS NOT NULL, 'status', CASE WHEN m.id IS NULL THEN 'invited' ELSE 'active' END, 'ends_at', e);
END $function$;

-- The guest, just after accepting the invite: start their access.
CREATE FUNCTION bm.guest_activate_mine(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; p bm.guest_passes%ROWTYPE; inv record; n integer := 0;
BEGIN
  SELECT s.user_id INTO who FROM bm_auth.sessions s WHERE s.id = session_id AND clock_timestamp() < s.expires_at;
  IF who IS NULL THEN RETURN jsonb_build_object('guest', false); END IF;
  FOR p IN SELECT * FROM bm.guest_passes g WHERE g.user_id = who AND g.status = 'invited' FOR UPDATE LOOP
    SELECT i.* INTO inv FROM bm.user_enrollment_invitations i WHERE i.tenant_id = p.tenant_id AND i.id = p.invitation_id;
    IF inv.redeemed_by_user_id = who AND inv.membership_id IS NOT NULL THEN
      IF p.ends_at <= clock_timestamp() THEN PERFORM bm.guest_close(p, p.created_by, 'time');
      ELSE PERFORM bm.guest_open(p, inv.membership_id); n := n + 1;
        PERFORM bm.guest_audit(p.tenant_id, p.location_id, who, 'signed_up', p.id, NULL);
      END IF;
    END IF;
  END LOOP;
  RETURN jsonb_build_object('guest', n > 0);
END $function$;

CREATE FUNCTION bm.guest_json(p bm.guest_passes) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', p.id, 'location_id', p.location_id,
    'name', COALESCE(NULLIF((SELECT u.name FROM bm_auth.users u WHERE u.id = p.user_id AND p.status <> 'invited'), ''), p.first_name || ' ' || p.last_name),
    'first_name', p.first_name, 'last_name', p.last_name, 'email', p.email, 'status', p.status,
    'period_from', p.period_from, 'period_to', p.period_to,
    'days', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', d->>'date', 'start', d->>'start', 'end', d->>'end',
        'starts_at', d->>'starts_at', 'ends_at', d->>'ends_at', 'started', (d->>'starts_at')::timestamptz <= clock_timestamp())
        ORDER BY d->>'date'), '[]'::jsonb) FROM jsonb_array_elements(p.days) d),
    'starts_at', p.starts_at, 'ends_at', p.ends_at, 'hourly_rate', p.hourly_rate::text, 'ended_at', p.ended_at,
    'end_reason', p.end_reason, 'clock_closed', p.clock_closed, 'version', p.version, 'employee_location_id', p.assignment_id,
    'clocked_in', p.membership_id IS NOT NULL AND EXISTS (SELECT 1 FROM bm.work_clocks w WHERE w.tenant_id = p.tenant_id AND w.membership_id = p.membership_id AND w.status = 'open'),
    'worked_seconds', COALESCE((SELECT sum(EXTRACT(epoch FROM (w.stopped_at - w.started_at)))::bigint FROM bm.work_clocks w
       WHERE w.tenant_id = p.tenant_id AND w.employee_location_assignment_id = p.assignment_id AND w.stopped_at IS NOT NULL
         AND w.status <> 'cancelled' AND w.started_at >= p.starts_at - interval '1 day'), 0));
$function$;

-- Guests of a location: open ones and those that ended in the last 60 days.
CREATE FUNCTION bm.guest_list(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.guest_passes%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.guest_ctx(session_id, loc);
  FOR p IN SELECT * FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.status <> 'ended'
     AND g.ends_at <= clock_timestamp() FOR UPDATE LOOP
    PERFORM bm.guest_close(p, p.created_by, 'time');
  END LOOP;
  RETURN jsonb_build_object('today', ctx.today, 'timezone', ctx.tz, 'items', COALESCE((SELECT jsonb_agg(bm.guest_json(g)
      ORDER BY (g.status = 'ended'), g.starts_at)
    FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc
     AND (g.status <> 'ended' OR g.ended_at > clock_timestamp() - interval '60 days')), '[]'::jsonb));
END $function$;

-- Change the work days (and so the period and end time). Days that have started cannot be taken off.
CREATE FUNCTION bm.guest_set_days(session_id uuid, loc uuid, pass_id uuid, expected integer, period_from date, period_to date, days jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.guest_passes%ROWTYPE; clean jsonb; s timestamptz; e timestamptz; old jsonb; d jsonb; keep jsonb; out jsonb := '[]'::jsonb;
  cov uuid; until_day date;
BEGIN
  SELECT * INTO ctx FROM bm.guest_ctx(session_id, loc);
  SELECT * INTO p FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.id = pass_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Guest not found' USING ERRCODE = 'BM404'; END IF;
  IF p.status = 'ended' THEN RAISE EXCEPTION 'This guest access has ended. Add them again instead.' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_ended'; END IF;
  IF p.version <> expected THEN RAISE EXCEPTION 'Guest changed' USING ERRCODE = 'BM409', CONSTRAINT = 'guest_version'; END IF;
  clean := bm.guest_clean_days(ctx.tz, period_from, period_to, days);
  -- Days already started stay as they were.
  FOR old IN SELECT value FROM jsonb_array_elements(p.days) LOOP
    IF (old->>'starts_at')::timestamptz <= clock_timestamp() THEN
      SELECT x INTO keep FROM jsonb_array_elements(clean) x WHERE x->>'date' = old->>'date';
      IF keep IS NULL OR keep->>'start' IS DISTINCT FROM old->>'start' OR keep->>'end' IS DISTINCT FROM old->>'end' THEN
        RAISE EXCEPTION 'A day that has started cannot be changed or taken off' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_day_started';
      END IF;
    END IF;
  END LOOP;
  SELECT min((x->>'starts_at')::timestamptz), max((x->>'ends_at')::timestamptz) INTO s, e FROM jsonb_array_elements(clean) x;
  IF e <= clock_timestamp() THEN RAISE EXCEPTION 'The last work day has already ended' USING ERRCODE = 'BM422', CONSTRAINT = 'guest_past'; END IF;
  FOR d IN SELECT value FROM jsonb_array_elements(clean) LOOP
    SELECT x INTO old FROM jsonb_array_elements(p.days) x WHERE x->>'date' = d->>'date';
    cov := NULLIF(old->>'coverage_id', '')::uuid;
    IF p.status = 'active' THEN
      IF cov IS NOT NULL AND (old->>'start' IS DISTINCT FROM d->>'start' OR old->>'end' IS DISTINCT FROM d->>'end') THEN
        UPDATE bm.temporary_coverage_grants SET status = 'revoked', revoked_at = clock_timestamp(), revoked_by_actor_id = ctx.actor_id,
               version = version + 1, updated_at = clock_timestamp() WHERE tenant_id = p.tenant_id AND id = cov AND status = 'active';
        cov := NULL;
      END IF;
      IF cov IS NULL AND (d->>'ends_at')::timestamptz > clock_timestamp() THEN
        cov := gen_random_uuid();
        INSERT INTO bm.temporary_coverage_grants (tenant_id, id, location_id, employee_location_assignment_id, starts_at, ends_at,
          allowed_actions, reason, approved_by_actor_id)
        VALUES (p.tenant_id, cov, p.location_id, p.assignment_id, (d->>'starts_at')::timestamptz, (d->>'ends_at')::timestamptz,
          ARRAY['view','create','edit','cancel'], 'Guest work day', ctx.actor_id);
      END IF;
    END IF;
    out := out || jsonb_build_array(d || jsonb_build_object('coverage_id', cov));
  END LOOP;
  IF p.status = 'active' THEN
    -- Days taken off lose their window.
    UPDATE bm.temporary_coverage_grants c SET status = 'revoked', revoked_at = clock_timestamp(), revoked_by_actor_id = ctx.actor_id,
           version = c.version + 1, updated_at = clock_timestamp()
     WHERE c.tenant_id = p.tenant_id AND c.status = 'active' AND c.id IN (
       SELECT (x->>'coverage_id')::uuid FROM jsonb_array_elements(p.days) x WHERE x->>'coverage_id' IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(out) y WHERE y->>'coverage_id' = x->>'coverage_id'));
    UPDATE bm.permission_grants SET ends_at = e, version = version + 1
     WHERE tenant_id = p.tenant_id AND id = ANY(p.grant_ids) AND revoked_at IS NULL;
    until_day := (e - interval '1 second') AT TIME ZONE ctx.tz;
    UPDATE bm.employee_location_assignments SET active_until = until_day, version = version + 1, updated_at = clock_timestamp()
     WHERE tenant_id = p.tenant_id AND id = p.assignment_id;
  ELSIF p.invitation_id IS NOT NULL THEN
    UPDATE bm.user_enrollment_invitations SET expires_at = e, version = version + 1, updated_at = clock_timestamp()
     WHERE tenant_id = p.tenant_id AND id = p.invitation_id AND redeemed_at IS NULL AND revoked_at IS NULL;
  END IF;
  UPDATE bm.guest_passes SET days = out, period_from = guest_set_days.period_from, period_to = guest_set_days.period_to,
         starts_at = s, ends_at = e, version = version + 1, updated_at = clock_timestamp()
   WHERE tenant_id = p.tenant_id AND id = p.id;
  PERFORM bm.guest_audit(p.tenant_id, loc, ctx.actor_id, 'days_changed', p.id, jsonb_build_object('days', jsonb_array_length(out)));
  RETURN jsonb_build_object('status', 'saved', 'ends_at', e);
END $function$;

-- End a guest's access now.
CREATE FUNCTION bm.guest_end(session_id uuid, loc uuid, pass_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.guest_passes%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.guest_ctx(session_id, loc);
  SELECT * INTO p FROM bm.guest_passes g WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.id = pass_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Guest not found' USING ERRCODE = 'BM404'; END IF;
  IF p.status <> 'ended' THEN PERFORM bm.guest_close(p, ctx.actor_id, 'early'); END IF;
  RETURN jsonb_build_object('status', 'ended');
END $function$;

-- Worker: close guests whose end time has passed (a few at a time).
CREATE FUNCTION bm.guest_end_due() RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p bm.guest_passes%ROWTYPE; n integer := 0;
BEGIN
  FOR p IN SELECT * FROM bm.guest_passes g WHERE g.status <> 'ended' AND g.ends_at <= clock_timestamp()
     ORDER BY g.ends_at LIMIT 20 FOR UPDATE SKIP LOCKED LOOP
    PERFORM set_config('app.tenant_id', p.tenant_id::text, true);
    PERFORM bm.guest_close(p, p.created_by, 'time'); n := n + 1;
  END LOOP;
  RETURN jsonb_build_object('status', CASE WHEN n > 0 THEN 'processed' ELSE 'idle' END, 'ended', n);
END $function$;

-- The signed-in person's own guest access (for their home page), or the one that ended most recently.
CREATE FUNCTION bm.guest_mine(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who uuid; p bm.guest_passes%ROWTYPE;
BEGIN
  SELECT s.user_id INTO who FROM bm_auth.sessions s WHERE s.id = session_id AND clock_timestamp() < s.expires_at;
  IF who IS NULL THEN RETURN jsonb_build_object('guest', NULL); END IF;
  SELECT * INTO p FROM bm.guest_passes g WHERE g.user_id = who ORDER BY (g.status = 'ended'), g.ends_at DESC LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('guest', NULL); END IF;
  RETURN jsonb_build_object('guest', bm.guest_json(p) || jsonb_build_object('location_name',
    (SELECT l.name FROM bm.locations l WHERE l.tenant_id = p.tenant_id AND l.id = p.location_id),
    'timezone', (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = p.tenant_id AND l.id = p.location_id)));
END $function$;

-- What an invite link is for, shown on the sign-up page (the link's secret is the key).
CREATE FUNCTION bm.guest_invite_info(token_hash text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p bm.guest_passes%ROWTYPE;
BEGIN
  IF token_hash IS NULL OR token_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  SELECT g.* INTO p FROM bm.guest_passes g JOIN bm.user_enrollment_invitations i ON i.tenant_id = g.tenant_id AND i.id = g.invitation_id
   WHERE i.token_hash = guest_invite_info.token_hash;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('first_name', p.first_name, 'last_name', p.last_name, 'status', p.status, 'ends_at', p.ends_at,
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = p.tenant_id AND l.id = p.location_id),
    'timezone', (SELECT l.timezone FROM bm.locations l WHERE l.tenant_id = p.tenant_id AND l.id = p.location_id),
    'days', (SELECT COALESCE(jsonb_agg(jsonb_build_object('date', d->>'date', 'start', d->>'start', 'end', d->>'end') ORDER BY d->>'date'), '[]'::jsonb)
      FROM jsonb_array_elements(p.days) d));
END $function$;

-- Guest work days at a location for a week (schedule page): owners, partners, managers and employees of the location.
CREATE FUNCTION bm.guest_schedule(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 62 THEN
    RAISE EXCEPTION 'invalid period' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.ebt_context(session_id, NULL, loc, 'view', false, NULL, false, false);
  IF ctx.support_grant_id IS NOT NULL OR ctx.membership_id IS NULL THEN RAISE EXCEPTION 'unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN jsonb_build_object('items', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('pass_id', g.id, 'name', COALESCE(NULLIF(CASE WHEN g.status <> 'invited' THEN u.name END, ''), g.first_name || ' ' || g.last_name),
        'status', g.status, 'date', d->>'date', 'start', d->>'start', 'end', d->>'end', 'last_day', d->>'date' = (
          SELECT max(z->>'date') FROM jsonb_array_elements(g.days) z), 'ends_at', g.ends_at) ORDER BY d->>'date', d->>'start')
      FROM bm.guest_passes g JOIN bm_auth.users u ON u.id = g.user_id, jsonb_array_elements(g.days) d
     WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND (d->>'date')::date BETWEEN from_date AND through_date
       AND (g.status <> 'ended' OR (d->>'starts_at')::timestamptz < g.ended_at)), '[]'::jsonb));
END $function$;

-- ===================================== Lottery: photos are required with the numbers =====================================

DROP FUNCTION bm.lottery_day_save(uuid, uuid, date, integer, bigint, bigint, bigint, bigint, bigint);

CREATE FUNCTION bm.lot_require_photos(t uuid, day uuid, x bm.lottery_days) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF (x.lotto_actual IS NOT NULL OR x.payout_actual IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM bm.lottery_day_photos p
       WHERE p.tenant_id = t AND p.day_id = day AND p.kind = 'machine' AND p.status = 'active') THEN
    RAISE EXCEPTION 'Add a photo of the lottery machine report' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_required_machine';
  END IF;
  IF (x.lotto_register IS NOT NULL OR x.scratch_register IS NOT NULL OR x.payout_register IS NOT NULL) AND NOT EXISTS (
       SELECT 1 FROM bm.lottery_day_photos p WHERE p.tenant_id = t AND p.day_id = day AND p.kind = 'register' AND p.status = 'active') THEN
    RAISE EXCEPTION 'Add a photo of the register report' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_required_register';
  END IF;
END $function$;

-- Save the day's Register and Actual values (null = blank) together with new report photos. A day with Actual
-- numbers needs a machine report photo; a day with Register numbers needs a register report photo.
CREATE FUNCTION bm.lottery_day_save(session_id uuid, loc uuid, d date, expected integer,
  lotto_reg bigint, lotto_act bigint, scratch_reg bigint, payout_reg bigint, payout_act bigint,
  machine_photos uuid[], register_photos uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; x bm.lottery_days%ROWTYPE; changes boolean; v bigint; have integer; which text; ids uuid[];
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  FOREACH v IN ARRAY ARRAY[lotto_reg, lotto_act, scratch_reg, payout_reg, payout_act] LOOP
    IF v IS NOT NULL AND (v < 0 OR v > 100000000) THEN
      RAISE EXCEPTION 'invalid lottery amount' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_amount';
    END IF;
  END LOOP;
  IF COALESCE(cardinality(machine_photos), 0) > 5 OR COALESCE(cardinality(register_photos), 0) > 5 THEN
    RAISE EXCEPTION 'Up to 5 photos of each report' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_limit';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  SELECT * INTO x FROM bm.lottery_days y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.business_date = d FOR UPDATE;
  IF COALESCE(x.version, 0) <> COALESCE(expected, -1) THEN
    RAISE EXCEPTION 'Lottery day changed' USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_version';
  END IF;
  x := bm.lot_day_row(ctx.tenant_id, loc, d, ctx.actor_id);
  changes := (x.lotto_register IS NOT NULL AND x.lotto_register IS DISTINCT FROM lotto_reg)
          OR (x.lotto_actual IS NOT NULL AND x.lotto_actual IS DISTINCT FROM lotto_act)
          OR (x.scratch_register IS NOT NULL AND x.scratch_register IS DISTINCT FROM scratch_reg)
          OR (x.payout_register IS NOT NULL AND x.payout_register IS DISTINCT FROM payout_reg)
          OR (x.payout_actual IS NOT NULL AND x.payout_actual IS DISTINCT FROM payout_act);
  IF changes AND NOT bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, x.created_by, x.created_at) THEN
    RAISE EXCEPTION 'Only the person who saved it (within 36 hours), a manager (within 36 hours) or the owner can change it'
      USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours';
  END IF;
  FOREACH which IN ARRAY ARRAY['machine', 'register'] LOOP
    ids := CASE WHEN which = 'machine' THEN machine_photos ELSE register_photos END;
    IF COALESCE(cardinality(ids), 0) > 0 THEN
      SELECT count(*) INTO have FROM bm.lottery_day_photos p WHERE p.tenant_id = ctx.tenant_id AND p.day_id = x.id AND p.kind = which AND p.status = 'active';
      IF have + cardinality(ids) > 5 THEN
        RAISE EXCEPTION 'Up to 5 photos of each report' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_limit';
      END IF;
      PERFORM bm.lot_claim_photos(ctx.tenant_id, loc, ctx.actor_id, x.id, which, ids);
    END IF;
  END LOOP;
  UPDATE bm.lottery_days SET lotto_register = lotto_reg, lotto_actual = lotto_act, scratch_register = scratch_reg,
         payout_register = payout_reg, payout_actual = payout_act, version = x.version + 1,
         updated_by = ctx.actor_id, updated_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = x.id
  RETURNING * INTO x;
  PERFORM bm.lot_require_photos(ctx.tenant_id, x.id, x);
  INSERT INTO bm.lottery_day_revisions (tenant_id, day_id, version, lines, actor_id)
  VALUES (ctx.tenant_id, x.id, x.version, jsonb_build_object('lotto_register', lotto_reg, 'lotto_actual', lotto_act,
    'scratch_register', scratch_reg, 'payout_register', payout_reg, 'payout_actual', payout_act), ctx.actor_id);
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'day_saved', x.id, jsonb_build_object('business_date', d, 'changed', changes,
    'machine_photos', COALESCE(cardinality(machine_photos), 0), 'register_photos', COALESCE(cardinality(register_photos), 0)));
  RETURN jsonb_build_object('status', 'saved', 'version', x.version);
END $function$;

-- Taking a photo off: the last photo of a report cannot go while that report's lines have numbers.
CREATE OR REPLACE FUNCTION bm.lottery_photo_remove(session_id uuid, loc uuid, evidence uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.lottery_day_photos%ROWTYPE; x bm.lottery_days%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  SELECT * INTO p FROM bm.lottery_day_photos y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.evidence_id = evidence AND y.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lottery photo not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO x FROM bm.lottery_days WHERE tenant_id = ctx.tenant_id AND id = p.day_id;
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, x.business_date);
  IF NOT bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, p.added_by, p.added_at) THEN
    RAISE EXCEPTION 'Only the person who added it (within 36 hours), a manager (within 36 hours) or the owner can remove it'
      USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours';
  END IF;
  UPDATE bm.lottery_day_photos SET status = 'removed' WHERE tenant_id = ctx.tenant_id AND id = p.id;
  BEGIN
    PERFORM bm.lot_require_photos(ctx.tenant_id, p.day_id, x);
  EXCEPTION WHEN SQLSTATE 'BM422' THEN
    RAISE EXCEPTION 'Add another photo of this report before taking this one off' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_last';
  END;
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'photo_removed', p.day_id, jsonb_build_object('evidence_id', evidence));
  RETURN jsonb_build_object('status', 'removed');
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.guest_day_window(text,jsonb)', 'bm.guest_clean_days(text,date,date,jsonb)', 'bm.guest_ctx(uuid,uuid)',
    'bm.guest_audit(uuid,uuid,uuid,text,uuid,jsonb)', 'bm.guest_open(bm.guest_passes,uuid)', 'bm.guest_close(bm.guest_passes,uuid,text)',
    'bm.guest_json(bm.guest_passes)', 'bm.lot_require_photos(uuid,uuid,bm.lottery_days)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.guest_create(uuid,uuid,text,text,text,date,date,jsonb,numeric,text)', 'bm.guest_activate_mine(uuid)',
    'bm.guest_list(uuid,uuid)', 'bm.guest_set_days(uuid,uuid,uuid,integer,date,date,jsonb)', 'bm.guest_end(uuid,uuid,uuid)',
    'bm.guest_mine(uuid)', 'bm.guest_invite_info(text)', 'bm.guest_schedule(uuid,uuid,date,date)',
    'bm.lottery_day_save(uuid,uuid,date,integer,bigint,bigint,bigint,bigint,bigint,uuid[],uuid[])',
    'bm.lottery_photo_remove(uuid,uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  EXECUTE 'ALTER FUNCTION bm.guest_end_due() OWNER TO bm_queue_executor';
  EXECUTE 'REVOKE ALL ON FUNCTION bm.guest_end_due() FROM PUBLIC, bm_app';
  EXECUTE 'GRANT EXECUTE ON FUNCTION bm.guest_end_due() TO bm_worker';
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
