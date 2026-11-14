-- EBT by shift (owner, 14 Nov 2026).
--  * The shifts of a day are the station's shift pattern on the calendar for that day (two shifts in the pattern = two
--    EBT shifts). A location with no pattern for the day has one shift, "Whole day".
--  * Each shift can hold several EBT entries; each entry needs at least one photo of the EBT slip (1 to 5 photos).
--  * Who may add: owners, partners and managers to any shift on any past day; an employee to a shift they are
--    scheduled for (published shift overlapping it), on one of the last 7 days.
--  * Who may change or delete an entry: the person who entered it within 36 hours (as for Payouts), and owners,
--    partners and managers at any time. Everyone else who can open EBT sees the entry, read only.
--  * EBT counts in the day's payout total (the application adds it).
--  * EBT history (owners, partners and managers): every day's shift totals for a period.
--  * The older shift contributions (migrations 067/068) stay in the database untouched; the app no longer shows them.
-- Append-only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.ebt_entries (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL,
  business_date date NOT NULL,
  position smallint NOT NULL CHECK (position BETWEEN 0 AND 6),
  shift_label text NOT NULL CHECK (length(btrim(shift_label)) BETWEEN 1 AND 60),
  amount_cents bigint NOT NULL CHECK (amount_cents BETWEEN 0 AND 10000000),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 500),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleted')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX ebt_entries_day ON bm.ebt_entries (tenant_id, location_id, business_date);

CREATE TABLE bm.ebt_entry_photos (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL, entry_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  added_by uuid NOT NULL REFERENCES bm_auth.users(id), added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES bm.ebt_entries(tenant_id, id),
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX ebt_entry_photos_entry ON bm.ebt_entry_photos (tenant_id, entry_id);

-- Every version of every entry: who did what, when, and the amount at that point.
CREATE TABLE bm.ebt_entry_revisions (
  tenant_id uuid NOT NULL, entry_id uuid NOT NULL, version integer NOT NULL CHECK (version > 0),
  action text NOT NULL CHECK (action IN ('created', 'edited', 'deleted')),
  amount_cents bigint NOT NULL, note text NOT NULL,
  actor_id uuid NOT NULL REFERENCES bm_auth.users(id), at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, entry_id, version),
  FOREIGN KEY (tenant_id, entry_id) REFERENCES bm.ebt_entries(tenant_id, id)
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['ebt_entries', 'ebt_entry_photos', 'ebt_entry_revisions'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.ebt_entries TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.ebt_entry_photos TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.ebt_entry_revisions TO bm_queue_executor;

-- Who is asking. Same authority as the EBT tab (EBT switched on, employees on shift as for every entry). A support
-- session may only read (the dashboard's EBT card); entries are written by the business's own people.
CREATE FUNCTION bm.ebt_shift_ctx(session_id uuid, support_id uuid, loc uuid, mutation boolean)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, manage boolean, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; d date;
BEGIN
  IF mutation AND support_id IS NOT NULL THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO ctx FROM bm.ebt_context(session_id, support_id, loc, CASE WHEN mutation THEN 'create' ELSE 'view' END, mutation, NULL, false, true);
  IF ctx.support_grant_id IS NULL AND ctx.membership_id IS NULL OR mutation AND ctx.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'EBT unavailable' USING ERRCODE = 'BM404';
  END IF;
  SELECT day.business_date INTO d FROM bm.operations_business_day_for_instant(ctx.tenant_id, loc, clock_timestamp(), false) day;
  RETURN QUERY SELECT ctx.tenant_id, ctx.actor_id, ctx.membership_id,
    ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner', 'manager'), d;
END $function$;

-- True when this session may add or change EBT right now.
CREATE FUNCTION bm.ebt_shift_can(session_id uuid, loc uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM 1 FROM bm.ebt_shift_ctx(session_id, NULL, loc, true);
  RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $function$;

-- The EBT shifts of a day: the calendar's shift pattern for that day, or one "Whole day" shift without a pattern.
CREATE FUNCTION bm.ebt_shift_windows(t uuid, loc uuid, d date)
RETURNS TABLE (w_position smallint, w_label text, w_start text, w_end text, w_starts timestamptz, w_ends timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE tz text; shifts jsonb := bm.calendar_day_shifts(t, loc, d);
BEGIN
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  IF jsonb_array_length(shifts) = 0 THEN
    RETURN QUERY SELECT 0::smallint, 'Whole day'::text, NULL::text, NULL::text,
      (d::timestamp) AT TIME ZONE tz, ((d + 1)::timestamp) AT TIME ZONE tz;
    RETURN;
  END IF;
  RETURN QUERY SELECT (s->>'position')::smallint, s->>'label', s->>'start', s->>'end',
      (d + (s->>'start')::time) AT TIME ZONE tz,
      ((d + (s->>'end_day_offset')::integer) + (s->>'end')::time) AT TIME ZONE tz
    FROM jsonb_array_elements(shifts) s ORDER BY (s->>'position')::smallint;
END $function$;

-- People scheduled in a shift: a published shift that overlaps it by at least an hour (or half of their shift).
CREATE FUNCTION bm.ebt_shift_people(t uuid, loc uuid, starts timestamptz, ends timestamptz)
RETURNS TABLE (membership_id uuid, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT DISTINCT m.id, u.name
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions v ON v.tenant_id = a.tenant_id AND v.location_id = a.location_id
     AND v.id = a.schedule_version_id AND v.status = 'published'
    JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id
    JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
    JOIN bm_auth.users u ON u.id = m.user_id
   WHERE a.tenant_id = t AND a.location_id = loc AND a.state = 'published'
     AND a.resolved_start_at < ends AND a.resolved_end_at > starts
     AND least(a.resolved_end_at, ends) - greatest(a.resolved_start_at, starts)
         >= least(interval '1 hour', (a.resolved_end_at - a.resolved_start_at) / 2)
$function$;

CREATE FUNCTION bm.ebt_shift_audit(t uuid, loc uuid, actor uuid, action text, record uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'ebt_entry.' || action, 'ebt_entry', COALESCE(record, loc), 1,
          details || jsonb_build_object('actor_kind', 'user'));
$function$;

-- Attach the person's own clean uploads for this location to an entry (each photo only once).
CREATE FUNCTION bm.ebt_claim_photos(t uuid, loc uuid, actor uuid, entry uuid, ids uuid[]) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE one uuid;
BEGIN
  FOREACH one IN ARRAY ids LOOP
    IF one IS NULL OR NOT EXISTS (
      SELECT 1 FROM bm.entry_photo_drafts d JOIN bm.evidence_objects e ON e.tenant_id = d.tenant_id AND e.id = d.evidence_id
       WHERE d.tenant_id = t AND d.evidence_id = one AND d.location_id = loc AND d.created_by_actor_id = actor
         AND e.status = 'clean' AND e.purpose = 'entry_attachment') THEN
      RAISE EXCEPTION 'The EBT photo is not ready' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_photo';
    END IF;
    INSERT INTO bm.ebt_entry_photos (tenant_id, location_id, entry_id, evidence_id, added_by) VALUES (t, loc, entry, one, actor);
  END LOOP;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'The EBT photo is already used' USING ERRCODE = 'BM409', CONSTRAINT = 'ebt_entry_photo_used';
END $function$;

-- A date someone may write for: not in the future; employees only the last 7 days.
CREATE FUNCTION bm.ebt_check_date(manage boolean, today date, d date) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
BEGIN
  IF d IS NULL OR d > today THEN RAISE EXCEPTION 'EBT date unavailable' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_future'; END IF;
  IF NOT manage AND d < today - 6 THEN
    RAISE EXCEPTION 'Only the last 7 days can be changed. Ask a manager.' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_edit_window';
  END IF;
END $function$;

-- May this person change this entry (edit or delete)?
CREATE FUNCTION bm.ebt_entry_changeable(manage boolean, can_write boolean, actor uuid, today date, x bm.ebt_entries) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT can_write AND x.status = 'active' AND (manage OR (x.created_by = actor AND clock_timestamp() < x.created_at + interval '36 hours'
    AND x.business_date >= today - 6))
$function$;

-- The EBT tab for one day: its shifts, who works them, and their entries.
CREATE FUNCTION bm.ebt_day_read(session_id uuid, support_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; can_write boolean; w record; shifts jsonb := '[]'::jsonb; people jsonb; mine boolean; entries jsonb;
  total bigint := 0; shift_total bigint; entered integer := 0; count_shifts integer := 0; date_ok boolean;
BEGIN
  IF d IS NULL THEN RAISE EXCEPTION 'EBT date required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.ebt_shift_ctx(session_id, support_id, loc, false);
  can_write := support_id IS NULL AND bm.ebt_shift_can(session_id, loc);
  date_ok := d <= ctx.today AND (ctx.manage OR d >= ctx.today - 6);
  FOR w IN SELECT * FROM bm.ebt_shift_windows(ctx.tenant_id, loc, d) LOOP
    count_shifts := count_shifts + 1;
    SELECT COALESCE(jsonb_agg(p.name ORDER BY p.name), '[]'::jsonb), COALESCE(bool_or(p.membership_id = ctx.membership_id), false)
      INTO people, mine FROM bm.ebt_shift_people(ctx.tenant_id, loc, w.w_starts, w.w_ends) p;
    SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'id', x.id, 'amount_cents', x.amount_cents, 'note', x.note, 'version', x.version,
        'created_by', cu.name, 'created_by_me', x.created_by = ctx.actor_id, 'created_at', bm.operations_utc_text(x.created_at),
        'edited', x.version > 1, 'updated_by', uu.name, 'updated_at', bm.operations_utc_text(x.updated_at),
        'photos', (SELECT COALESCE(jsonb_agg(ph.evidence_id ORDER BY ph.added_at, ph.id), '[]'::jsonb) FROM bm.ebt_entry_photos ph
                    WHERE ph.tenant_id = x.tenant_id AND ph.entry_id = x.id AND ph.status = 'active'),
        'can_change', bm.ebt_entry_changeable(ctx.manage, can_write, ctx.actor_id, ctx.today, x)) ORDER BY x.created_at, x.id), '[]'::jsonb),
      COALESCE(sum(x.amount_cents), 0)
      INTO entries, shift_total
      FROM bm.ebt_entries x JOIN bm_auth.users cu ON cu.id = x.created_by JOIN bm_auth.users uu ON uu.id = x.updated_by
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date = d AND x.position = w.w_position AND x.status = 'active';
    total := total + shift_total;
    IF jsonb_array_length(entries) > 0 THEN entered := entered + 1; END IF;
    shifts := shifts || jsonb_build_object('position', w.w_position, 'label', w.w_label, 'start', w.w_start, 'end', w.w_end,
      'people', people, 'mine', mine, 'total_cents', shift_total, 'entries', entries,
      'can_add', can_write AND date_ok AND (ctx.manage OR mine));
  END LOOP;
  RETURN jsonb_build_object('business_date', d, 'today', ctx.today, 'manage', ctx.manage, 'can_write', can_write,
    'currency', 'USD', 'total_cents', total, 'shifts_entered', entered, 'shifts_count', count_shifts, 'shifts', shifts);
END $function$;

-- Add an entry to a shift: amount in cents, an optional note and 1 to 5 photos of the EBT slip.
CREATE FUNCTION bm.ebt_entry_create(session_id uuid, loc uuid, d date, pos smallint, amount bigint, body text, photos uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; w record; mine boolean; entry uuid := gen_random_uuid();
BEGIN
  SELECT * INTO ctx FROM bm.ebt_shift_ctx(session_id, NULL, loc, true);
  PERFORM bm.ebt_check_date(ctx.manage, ctx.today, d);
  IF amount IS NULL OR amount < 0 OR amount > 10000000 OR length(COALESCE(body, '')) > 500 THEN
    RAISE EXCEPTION 'invalid EBT amount' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_amount';
  END IF;
  IF photos IS NULL OR cardinality(photos) < 1 THEN
    RAISE EXCEPTION 'Attach a photo of the EBT slip' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_photo_required';
  END IF;
  IF cardinality(photos) > 5 THEN RAISE EXCEPTION 'invalid EBT photos' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO w FROM bm.ebt_shift_windows(ctx.tenant_id, loc, d) x WHERE x.w_position = pos;
  IF NOT FOUND THEN RAISE EXCEPTION 'That shift is not on this day' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_shift'; END IF;
  IF NOT ctx.manage THEN
    SELECT EXISTS (SELECT 1 FROM bm.ebt_shift_people(ctx.tenant_id, loc, w.w_starts, w.w_ends) p WHERE p.membership_id = ctx.membership_id) INTO mine;
    IF NOT mine THEN
      RAISE EXCEPTION 'Only the people working this shift can add its EBT' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_not_your_shift';
    END IF;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':ebt-entries:' || loc::text, 138));
  INSERT INTO bm.ebt_entries (tenant_id, id, location_id, business_date, position, shift_label, amount_cents, note, created_by, updated_by)
  VALUES (ctx.tenant_id, entry, loc, d, pos, w.w_label, amount, btrim(COALESCE(body, '')), ctx.actor_id, ctx.actor_id);
  INSERT INTO bm.ebt_entry_revisions (tenant_id, entry_id, version, action, amount_cents, note, actor_id)
  VALUES (ctx.tenant_id, entry, 1, 'created', amount, btrim(COALESCE(body, '')), ctx.actor_id);
  PERFORM bm.ebt_claim_photos(ctx.tenant_id, loc, ctx.actor_id, entry, photos);
  PERFORM bm.ebt_shift_audit(ctx.tenant_id, loc, ctx.actor_id, 'created', entry,
    jsonb_build_object('business_date', d, 'shift', w.w_label, 'amount_cents', amount, 'photos', cardinality(photos)));
  RETURN jsonb_build_object('status', 'saved', 'id', entry);
END $function$;

-- Change an entry's amount or note; new photos (when given) replace the old ones.
CREATE FUNCTION bm.ebt_entry_update(session_id uuid, loc uuid, entry uuid, expected integer, amount bigint, body text, photos uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; x bm.ebt_entries%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.ebt_shift_ctx(session_id, NULL, loc, true);
  IF amount IS NULL OR amount < 0 OR amount > 10000000 OR length(COALESCE(body, '')) > 500 THEN
    RAISE EXCEPTION 'invalid EBT amount' USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_amount';
  END IF;
  IF photos IS NOT NULL AND cardinality(photos) NOT BETWEEN 1 AND 5 THEN RAISE EXCEPTION 'invalid EBT photos' USING ERRCODE = 'BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':ebt-entries:' || loc::text, 138));
  SELECT * INTO x FROM bm.ebt_entries e WHERE e.tenant_id = ctx.tenant_id AND e.location_id = loc AND e.id = entry FOR UPDATE;
  IF NOT FOUND OR x.status <> 'active' THEN RAISE EXCEPTION 'EBT entry not found' USING ERRCODE = 'BM404'; END IF;
  IF NOT bm.ebt_entry_changeable(ctx.manage, true, ctx.actor_id, ctx.today, x) THEN
    RAISE EXCEPTION 'Only the person who entered it (within 36 hours) or a manager can change this EBT'
      USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_not_yours';
  END IF;
  IF expected IS DISTINCT FROM x.version THEN RAISE EXCEPTION 'EBT entry changed' USING ERRCODE = 'BM409', CONSTRAINT = 'ebt_entry_version'; END IF;
  UPDATE bm.ebt_entries SET amount_cents = amount, note = btrim(COALESCE(body, '')), version = x.version + 1,
         updated_by = ctx.actor_id, updated_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = entry;
  INSERT INTO bm.ebt_entry_revisions (tenant_id, entry_id, version, action, amount_cents, note, actor_id)
  VALUES (ctx.tenant_id, entry, x.version + 1, 'edited', amount, btrim(COALESCE(body, '')), ctx.actor_id);
  IF photos IS NOT NULL THEN
    UPDATE bm.ebt_entry_photos SET status = 'removed' WHERE tenant_id = ctx.tenant_id AND entry_id = entry AND status = 'active'
       AND NOT (evidence_id = ANY(photos));
    PERFORM bm.ebt_claim_photos(ctx.tenant_id, loc, ctx.actor_id, entry,
      ARRAY(SELECT p FROM unnest(photos) p WHERE NOT EXISTS (
        SELECT 1 FROM bm.ebt_entry_photos ph WHERE ph.tenant_id = ctx.tenant_id AND ph.entry_id = entry AND ph.evidence_id = p AND ph.status = 'active')));
  END IF;
  PERFORM bm.ebt_shift_audit(ctx.tenant_id, loc, ctx.actor_id, 'edited', entry,
    jsonb_build_object('business_date', x.business_date, 'amount_cents', amount, 'previous_cents', x.amount_cents));
  RETURN jsonb_build_object('status', 'saved', 'id', entry, 'version', x.version + 1);
END $function$;

CREATE FUNCTION bm.ebt_entry_delete(session_id uuid, loc uuid, entry uuid, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; x bm.ebt_entries%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.ebt_shift_ctx(session_id, NULL, loc, true);
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':ebt-entries:' || loc::text, 138));
  SELECT * INTO x FROM bm.ebt_entries e WHERE e.tenant_id = ctx.tenant_id AND e.location_id = loc AND e.id = entry FOR UPDATE;
  IF NOT FOUND OR x.status <> 'active' THEN RAISE EXCEPTION 'EBT entry not found' USING ERRCODE = 'BM404'; END IF;
  IF NOT bm.ebt_entry_changeable(ctx.manage, true, ctx.actor_id, ctx.today, x) THEN
    RAISE EXCEPTION 'Only the person who entered it (within 36 hours) or a manager can delete this EBT'
      USING ERRCODE = 'BM422', CONSTRAINT = 'ebt_entry_not_yours';
  END IF;
  IF expected IS DISTINCT FROM x.version THEN RAISE EXCEPTION 'EBT entry changed' USING ERRCODE = 'BM409', CONSTRAINT = 'ebt_entry_version'; END IF;
  UPDATE bm.ebt_entries SET status = 'deleted', version = x.version + 1, updated_by = ctx.actor_id, updated_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = entry;
  INSERT INTO bm.ebt_entry_revisions (tenant_id, entry_id, version, action, amount_cents, note, actor_id)
  VALUES (ctx.tenant_id, entry, x.version + 1, 'deleted', x.amount_cents, x.note, ctx.actor_id);
  PERFORM bm.ebt_shift_audit(ctx.tenant_id, loc, ctx.actor_id, 'deleted', entry,
    jsonb_build_object('business_date', x.business_date, 'amount_cents', x.amount_cents));
  RETURN jsonb_build_object('status', 'deleted');
END $function$;

-- EBT history (owners, partners, managers): each day from the first entry, each shift's total (null = nothing entered).
CREATE FUNCTION bm.ebt_history(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; first_day date; d date; last_day date; days jsonb := '[]'::jsonb; shifts jsonb; w record; cents bigint;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid EBT period' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.ebt_shift_ctx(session_id, NULL, loc, false);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'EBT history unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT min(x.business_date) INTO first_day FROM bm.ebt_entries x
   WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.status = 'active';
  IF first_day IS NOT NULL THEN
    d := greatest(from_date, first_day); last_day := least(through_date, ctx.today);
    WHILE d <= last_day LOOP
      shifts := '[]'::jsonb;
      FOR w IN SELECT * FROM bm.ebt_shift_windows(ctx.tenant_id, loc, d) LOOP
        SELECT sum(x.amount_cents) INTO cents FROM bm.ebt_entries x
         WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date = d AND x.position = w.w_position AND x.status = 'active';
        shifts := shifts || jsonb_build_object('position', w.w_position, 'label', w.w_label, 'cents', cents);
      END LOOP;
      -- An entry left on a shift that is no longer in the pattern still counts, under its own label.
      SELECT shifts || COALESCE(jsonb_agg(jsonb_build_object('position', o.position, 'label', o.shift_label, 'cents', o.cents)), '[]'::jsonb)
        INTO shifts FROM (SELECT x.position, min(x.shift_label) AS shift_label, sum(x.amount_cents) AS cents FROM bm.ebt_entries x
          WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date = d AND x.status = 'active'
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(shifts) s WHERE (s->>'position')::smallint = x.position)
          GROUP BY x.position) o;
      days := days || jsonb_build_object('date', d, 'shifts', shifts);
      d := d + 1;
    END LOOP;
  END IF;
  RETURN jsonb_build_object('today', ctx.today, 'first_date', first_day, 'days', days);
END $function$;

-- Anyone who can open the EBT tab can open the photos on its saved entries (137 rule plus EBT slips).
CREATE OR REPLACE FUNCTION bm.get_entry_photo_record(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  object bm.evidence_object_versions%ROWTYPE; declaration bm.evidence_intake_declarations%ROWTYPE;
  draft bm.entry_photo_drafts%ROWTYPE; is_author boolean; on_payroll boolean;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT map.* INTO draft FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id=context.tenant_id AND item.id=requested_evidence_id
     AND item.purpose='entry_attachment' AND item.sensitivity='operational';
  IF NOT FOUND THEN RETURN NULL; END IF;

  is_author := draft.actor_membership_id=context.membership_id AND draft.created_by_actor_id=context.actor_id;
  IF NOT is_author THEN
    -- Owners, partners, managers and (since 12 Nov 2026) employees who can view Operations at the photo's location.
    IF context.membership_role NOT IN ('primary_owner','partner','manager','employee') OR NOT COALESCE((bm.resolve_operations_authority(
         context.tenant_id, context.actor_id, context.membership_id, context.membership_role, NULL, evidence.location_id,
         'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
      RETURN NULL;
    END IF;
    -- An employee sees another person's photo only once it is on a saved Safe Drop, Payout, delivery or EBT entry.
    IF context.membership_role = 'employee' AND NOT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id
    ) AND NOT EXISTS (
      SELECT 1 FROM bm.fuel_ledger_delivery_photos fuel WHERE fuel.tenant_id=context.tenant_id AND fuel.evidence_id=evidence.id
         AND fuel.status='active'
    ) AND NOT EXISTS (
      SELECT 1 FROM bm.ebt_entry_photos ebt JOIN bm.ebt_entries x ON x.tenant_id=ebt.tenant_id AND x.id=ebt.entry_id
       WHERE ebt.tenant_id=context.tenant_id AND ebt.evidence_id=evidence.id AND ebt.status='active' AND x.status='active'
    ) THEN RETURN NULL; END IF;
    SELECT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link
        JOIN bm.payout_revisions payout
          ON payout.tenant_id=link.tenant_id AND payout.operation_revision_id=link.operation_revision_id
       WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id AND payout.purpose='Payroll'
    ) INTO on_payroll;
    -- Payroll payout photos stay with the person who attached them, owners and partners.
    IF on_payroll AND context.membership_role NOT IN ('primary_owner','partner') THEN RETURN NULL; END IF;
  END IF;

  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  RETURN jsonb_build_object(
    'id',evidence.id,'version',evidence.version,'locationId',evidence.location_id,
    'createdBy',evidence.created_by_actor_id,'createdAt',evidence.created_at,
    'status',evidence.status,'sensitivity',evidence.sensitivity,
    'sourceKind',evidence.source_kind,'purpose',evidence.purpose,
    'objectVersion',object.object_version,'filename',object.original_filename,
    'mediaType',object.media_type,'byteSize',object.byte_size::text,
    'sha256',object.checksum_sha256,'storageProvider',object.storage_provider,
    'storageKey',object.storage_key,'providerObjectVersion',object.provider_object_version,
    'declaredFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredSha256',declaration.declared_checksum_sha256
  );
END
$$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.ebt_shift_ctx(uuid,uuid,uuid,boolean)', 'bm.ebt_shift_windows(uuid,uuid,date)',
    'bm.ebt_shift_people(uuid,uuid,timestamptz,timestamptz)', 'bm.ebt_shift_audit(uuid,uuid,uuid,text,uuid,jsonb)',
    'bm.ebt_claim_photos(uuid,uuid,uuid,uuid,uuid[])', 'bm.ebt_check_date(boolean,date,date)',
    'bm.ebt_entry_changeable(boolean,boolean,uuid,date,bm.ebt_entries)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.ebt_shift_can(uuid,uuid)', 'bm.ebt_day_read(uuid,uuid,uuid,date)',
    'bm.ebt_entry_create(uuid,uuid,date,smallint,bigint,text,uuid[])',
    'bm.ebt_entry_update(uuid,uuid,uuid,integer,bigint,text,uuid[])', 'bm.ebt_entry_delete(uuid,uuid,uuid,integer)',
    'bm.ebt_history(uuid,uuid,date,date)', 'bm.get_entry_photo_record(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
