-- Station fixes (owner, 12 Nov 2026).
--
-- 1. One active work record per person per location. Adding someone to a location where they already have an
--    active record (with an overlapping active period) is refused. Existing duplicates are left alone so the
--    owner can end the extra one; only new or re-activated records are checked.
-- 2. No overlapping shifts for the same person, at any location of the business. Two shifts on the same day at
--    different times stay allowed. The check runs at the end of every transaction that publishes, carries,
--    or changes a shift (calendar publish, Change a shift, the older builder), so it covers every path. Shifts
--    that have already ended are not checked. The calendar no longer offers "publish anyway".
-- 3. bm.remove_shift_assignment: an owner, partner or manager who can approve the schedule removes a person
--    from one published shift when nothing has been recorded against it (time, entries, reports, fuel, EBT,
--    lottery). The shift is kept as history (state 'revoked') with who removed it, when and why.
-- 4. The location people picker (payroll employee list, manager time entry, pay setup) lists only active
--    work records whose period has not ended.
-- 5. bm.end_duplicate_location_record: the owner or a partner ends an extra work record of a person who has two
--    or more at one location; its upcoming shifts that are identical copies of the other record's are removed.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- 1. One active work record per person per location -------------------------------------------------------
CREATE FUNCTION bm.refuse_duplicate_location_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.status <> 'active' THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM bm.employee_location_assignments other
     WHERE other.tenant_id = NEW.tenant_id AND other.location_id = NEW.location_id
       AND other.employee_membership_id = NEW.employee_membership_id AND other.id <> NEW.id
       AND other.status = 'active'
       AND other.active_from <= COALESCE(NEW.active_until, 'infinity'::date)
       AND NEW.active_from <= COALESCE(other.active_until, 'infinity'::date)
  ) THEN
    RAISE EXCEPTION 'this person already works at this location' USING ERRCODE = 'BM409',
      CONSTRAINT = 'employee_location_single_active_record';
  END IF;
  RETURN NEW;
END $function$;
ALTER FUNCTION bm.refuse_duplicate_location_record() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.refuse_duplicate_location_record() FROM PUBLIC, bm_app, bm_worker;
CREATE TRIGGER employee_location_single_active_record
  BEFORE INSERT OR UPDATE OF status, active_from, active_until, employee_membership_id, location_id
  ON bm.employee_location_assignments
  FOR EACH ROW EXECUTE FUNCTION bm.refuse_duplicate_location_record();

-- 2. No overlapping shifts for the same person -------------------------------------------------------------
-- Raises when the given published, not yet ended shift overlaps another live shift of the same person.
CREATE FUNCTION bm.check_shift_overlap(p_tenant uuid, p_assignment uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE mine record; other record;
BEGIN
  SELECT a.id, a.resolved_start_at, a.resolved_end_at, e.employee_membership_id AS membership INTO mine
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
     AND sv.id = a.schedule_version_id AND sv.status = 'published'
    JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.location_id = a.location_id
     AND e.id = a.employee_location_assignment_id
   WHERE a.tenant_id = p_tenant AND a.id = p_assignment AND a.state = 'published'
     AND a.resolved_end_at > transaction_timestamp();
  IF NOT FOUND THEN RETURN; END IF;
  SELECT a.local_start_at, a.local_end_at, l.name AS location_name, u.name AS person INTO other
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
     AND sv.id = a.schedule_version_id AND sv.status = 'published'
    JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.location_id = a.location_id
     AND e.id = a.employee_location_assignment_id
    JOIN bm.locations l ON l.tenant_id = a.tenant_id AND l.id = a.location_id
    JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
    JOIN bm_auth.users u ON u.id = m.user_id
   WHERE a.tenant_id = p_tenant AND a.id <> mine.id AND a.state = 'published'
     AND e.employee_membership_id = mine.membership
     AND a.resolved_start_at < mine.resolved_end_at AND mine.resolved_start_at < a.resolved_end_at
   ORDER BY a.resolved_start_at LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '% already has a shift at % from % to % that overlaps. Remove one of the two shifts first.',
      other.person, other.location_name, to_char(other.local_start_at, 'Mon DD HH12:MI AM'),
      to_char(other.local_end_at, 'Mon DD HH12:MI AM')
      USING ERRCODE = 'BM422', CONSTRAINT = 'shift_assignment_no_overlap';
  END IF;
END $function$;
ALTER FUNCTION bm.check_shift_overlap(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.check_shift_overlap(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

-- Checked at commit (deferred), against the rows as they are then, so a publish that moves shifts between
-- versions is judged on its final result.
CREATE FUNCTION bm.refuse_overlapping_shift() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM bm.check_shift_overlap(NEW.tenant_id, NEW.id);
  RETURN NULL;
END $function$;
ALTER FUNCTION bm.refuse_overlapping_shift() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.refuse_overlapping_shift() FROM PUBLIC, bm_app, bm_worker;
CREATE CONSTRAINT TRIGGER shift_assignment_no_overlap
  AFTER INSERT OR UPDATE OF state, schedule_version_id, employee_location_assignment_id, resolved_start_at, resolved_end_at
  ON bm.shift_assignments
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION bm.refuse_overlapping_shift();

-- A schedule version becoming published brings its shifts live: check them too.
CREATE FUNCTION bm.refuse_overlapping_shift_on_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE row_id uuid;
BEGIN
  IF NEW.status <> 'published' OR OLD.status = 'published' THEN RETURN NULL; END IF;
  FOR row_id IN SELECT a.id FROM bm.shift_assignments a
                 WHERE a.tenant_id = NEW.tenant_id AND a.schedule_version_id = NEW.id LOOP
    PERFORM bm.check_shift_overlap(NEW.tenant_id, row_id);
  END LOOP;
  RETURN NULL;
END $function$;
ALTER FUNCTION bm.refuse_overlapping_shift_on_version() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.refuse_overlapping_shift_on_version() FROM PUBLIC, bm_app, bm_worker;
CREATE CONSTRAINT TRIGGER schedule_version_no_overlap
  AFTER UPDATE OF status ON bm.schedule_versions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION bm.refuse_overlapping_shift_on_version();

-- The calendar's double-booking review can no longer be overridden: any overlap stops the publish.
DO $patch$
DECLARE original text; anchor text := 'IF jsonb_array_length(v_conflicts) > 0 AND NOT acknowledge_overlaps THEN';
BEGIN
  original := pg_get_functiondef('bm.publish_calendar(uuid,uuid,jsonb,boolean,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected publish_calendar definition';
  END IF;
  EXECUTE replace(original, anchor, 'IF jsonb_array_length(v_conflicts) > 0 THEN');
END $patch$;

-- 3. Remove a person from one published shift ---------------------------------------------------------
CREATE TABLE bm.shift_removals (
  tenant_id uuid NOT NULL,
  assignment_id uuid NOT NULL,
  location_id uuid NOT NULL,
  removed_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  removed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  PRIMARY KEY (tenant_id, assignment_id),
  FOREIGN KEY (tenant_id, location_id, assignment_id) REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.shift_removals ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.shift_removals FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.shift_removals TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON bm.shift_removals TO bm_queue_executor;

-- True when anything has been recorded against the shift.
CREATE FUNCTION bm.shift_has_records(p_tenant uuid, p_assignment uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (SELECT 1 FROM bm.time_log_revisions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.operation_record_revisions r WHERE r.tenant_id = p_tenant AND r.asserted_shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pos_reports r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pnc_candidates r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.pnc_capture_authorities r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.fuel_revisions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.ebt_day_shifts r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.ebt_contributions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
      OR EXISTS (SELECT 1 FROM bm.lottery_contributions r WHERE r.tenant_id = p_tenant AND r.shift_assignment_id = p_assignment)
$function$;
ALTER FUNCTION bm.shift_has_records(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.shift_has_records(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

CREATE FUNCTION bm.remove_shift_assignment(
  requested_session_id uuid, requested_location_id uuid, requested_assignment_id uuid,
  expected_version integer, requested_reason text, command_key text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command_state record; target record; v_result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'approve', true) THEN
    RAISE EXCEPTION 'shift removal is not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_assignment_id IS NULL OR expected_version IS NULL OR expected_version < 1 OR requested_reason IS NULL OR
     length(btrim(requested_reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Give a short reason for removing the shift.' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id,
    'schedule.assignment.remove', command_key,
    jsonb_build_object('locationId', requested_location_id, 'assignmentId', requested_assignment_id,
      'expectedVersion', expected_version, 'reason', btrim(requested_reason)));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT a.id, a.version, a.state INTO target
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
     AND sv.id = a.schedule_version_id AND sv.status = 'published'
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id AND a.id = requested_assignment_id
   FOR UPDATE OF a;
  IF NOT FOUND OR target.state <> 'published' THEN
    RAISE EXCEPTION 'shift not found' USING ERRCODE = 'BM404';
  END IF;
  IF target.version <> expected_version THEN
    RAISE EXCEPTION 'the shift changed; reload' USING ERRCODE = 'BM409';
  END IF;
  IF bm.shift_has_records(context.tenant_id, requested_assignment_id) THEN
    RAISE EXCEPTION 'Something is already recorded on this shift (time, entries or reports). Use Change a shift instead.'
      USING ERRCODE = 'BM422';
  END IF;
  UPDATE bm.shift_assignments
     SET state = 'revoked', version = version + 1, revoked_by_actor_id = context.actor_id,
         revoked_at = transaction_timestamp(), updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = requested_assignment_id;
  INSERT INTO bm.shift_removals (tenant_id, assignment_id, location_id, removed_by_actor_id, reason)
  VALUES (context.tenant_id, requested_assignment_id, requested_location_id, context.actor_id, btrim(requested_reason));
  v_result := jsonb_build_object('status', 'removed', 'assignment_id', requested_assignment_id, 'version', target.version + 1);
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'schedule.assignment.remove', command_key, v_result);
  RETURN v_result;
END $function$;
ALTER FUNCTION bm.remove_shift_assignment(uuid, uuid, uuid, integer, text, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.remove_shift_assignment(uuid, uuid, uuid, integer, text, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.remove_shift_assignment(uuid, uuid, uuid, integer, text, text) TO bm_app;

-- 3b. End an extra (duplicate) work record --------------------------------------------------------------------
-- For a person with two or more active work records at one location. The owner or a partner ends one of them.
-- Each of its shifts that has not ended must have an identical copy (same times) on another active record of the
-- same person, and nothing may be recorded on it; those copies are removed (kept as history) and the record
-- becomes inactive. Drafts that name the record are dropped. Anything else is refused with a reason.
CREATE FUNCTION bm.end_duplicate_location_record(
  requested_session_id uuid, requested_location_id uuid, requested_record_id uuid, expected_version integer, command_key text
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; command_state record; target record; s record; v_removed integer := 0; v_drafts integer; v_result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     context.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'ending a work record is not authorized' USING ERRCODE = '42501';
  END IF;
  IF requested_record_id IS NULL OR expected_version IS NULL OR expected_version < 1 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 119119));
  SELECT * INTO command_state FROM bm.reserve_schedule_command(context.tenant_id, context.actor_id,
    'access.location_record.end_duplicate', command_key,
    jsonb_build_object('locationId', requested_location_id, 'recordId', requested_record_id, 'expectedVersion', expected_version));
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT e.* INTO target FROM bm.employee_location_assignments e
   WHERE e.tenant_id = context.tenant_id AND e.location_id = requested_location_id AND e.id = requested_record_id
   FOR UPDATE;
  IF NOT FOUND OR target.status <> 'active' THEN RAISE EXCEPTION 'work record not found' USING ERRCODE = 'BM404'; END IF;
  IF target.version <> expected_version THEN RAISE EXCEPTION 'the work record changed; reload' USING ERRCODE = 'BM409'; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments o
                  WHERE o.tenant_id = target.tenant_id AND o.location_id = target.location_id AND o.id <> target.id
                    AND o.employee_membership_id = target.employee_membership_id AND o.status = 'active') THEN
    RAISE EXCEPTION 'This is the person''s only work record here. Change it in Location assignments instead.' USING ERRCODE = 'BM422';
  END IF;

  FOR s IN
    SELECT a.id, a.resolved_start_at, a.resolved_end_at, a.local_start_at
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.tenant_id = target.tenant_id AND a.employee_location_assignment_id = target.id AND a.state = 'published'
       AND a.resolved_end_at > transaction_timestamp()
     ORDER BY a.resolved_start_at
     FOR UPDATE OF a
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM bm.shift_assignments twin
        JOIN bm.schedule_versions sv ON sv.tenant_id = twin.tenant_id AND sv.location_id = twin.location_id
         AND sv.id = twin.schedule_version_id AND sv.status = 'published'
        JOIN bm.employee_location_assignments o ON o.tenant_id = twin.tenant_id AND o.id = twin.employee_location_assignment_id
       WHERE twin.tenant_id = target.tenant_id AND twin.location_id = target.location_id AND twin.id <> s.id
         AND twin.state = 'published' AND o.id <> target.id AND o.status = 'active'
         AND o.employee_membership_id = target.employee_membership_id
         AND twin.resolved_start_at = s.resolved_start_at AND twin.resolved_end_at = s.resolved_end_at
    ) THEN
      RAISE EXCEPTION 'The shift on % belongs only to this record. Remove it or move it to the other record first.',
        to_char(s.local_start_at, 'Mon DD HH12:MI AM') USING ERRCODE = 'BM422';
    END IF;
    IF bm.shift_has_records(target.tenant_id, s.id) THEN
      RAISE EXCEPTION 'Something is already recorded on the shift of %. Try again after that shift ends.',
        to_char(s.local_start_at, 'Mon DD HH12:MI AM') USING ERRCODE = 'BM422';
    END IF;
    UPDATE bm.shift_assignments
       SET state = 'revoked', version = version + 1, revoked_by_actor_id = context.actor_id,
           revoked_at = transaction_timestamp(), updated_at = transaction_timestamp()
     WHERE tenant_id = target.tenant_id AND id = s.id;
    INSERT INTO bm.shift_removals (tenant_id, assignment_id, location_id, removed_by_actor_id, reason)
    VALUES (target.tenant_id, s.id, target.location_id, context.actor_id, 'Duplicate work record ended');
    v_removed := v_removed + 1;
  END LOOP;
  DELETE FROM bm.calendar_drafts d
   WHERE d.tenant_id = target.tenant_id AND d.location_id = target.location_id AND d.employee_location_assignment_id = target.id;
  GET DIAGNOSTICS v_drafts = ROW_COUNT;
  UPDATE bm.employee_location_assignments
     SET status = 'inactive', version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = target.tenant_id AND id = target.id;
  v_result := jsonb_build_object('status', 'ended', 'record_id', target.id, 'version', target.version + 1,
    'removed_shifts', v_removed, 'dropped_drafts', v_drafts);
  PERFORM bm.complete_schedule_command(context.tenant_id, context.actor_id, 'access.location_record.end_duplicate', command_key, v_result);
  RETURN v_result;
END $function$;
ALTER FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) TO bm_app;

-- 4. The location people picker lists active work records only ---------------------------------------------
DO $patch$
DECLARE original text;
  anchor text := 'WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
         AND membership.status=''active'' AND identity.status=''active''
         AND (normalized_query IS NULL';
BEGIN
  original := pg_get_functiondef('bm.discover_location_options(uuid,uuid,uuid,text,text,uuid,integer)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected discover_location_options definition';
  END IF;
  EXECUTE replace(original, anchor, 'WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
         AND assignment.status=''active'' AND (assignment.active_until IS NULL OR assignment.active_until >= current_date)
         AND membership.status=''active'' AND identity.status=''active''
         AND (normalized_query IS NULL');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
