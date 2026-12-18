-- A person who is suspended, revoked or taken off a location leaves the schedule there (owner, 18 Dec 2026).
--
--   Suspending an account took the person's permissions and location records away, but their published shifts stayed
--   on the station schedule. Now, when a location record stops being active (suspended or revoked account, location
--   removed, duplicate record ended), every shift of that record that has not started yet is removed, exactly as
--   "Remove shift" does: the shift is revoked, a removal row gives the reason, and the calendar spot shows as open
--   so a manager can fill it.
--   * Shifts that have started, or that already have something recorded (time, entries, reports, an open clock),
--     are kept: they are history.
--   * The person doing the change is the remover (app.actor_id); without one, the business's primary owner.
--   * People who are already not active keep no future shifts either: those are removed once below.
--   Reactivating someone does not bring removed shifts back.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.remove_future_shifts_of_record(p_tenant uuid, p_record uuid, p_reason text) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_actor uuid; s record; v_removed integer := 0;
BEGIN
  BEGIN
    v_actor := NULLIF(current_setting('app.actor_id', true), '')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN v_actor := NULL;
  END;
  IF v_actor IS NULL THEN
    SELECT m.user_id INTO v_actor FROM bm.tenant_memberships m
     WHERE m.tenant_id = p_tenant AND m.role = 'primary_owner' ORDER BY m.protected_primary DESC, m.id LIMIT 1;
  END IF;
  IF v_actor IS NULL THEN RETURN 0; END IF;
  FOR s IN
    SELECT a.id, a.location_id
      FROM bm.shift_assignments a
      JOIN bm.schedule_versions sv ON sv.tenant_id = a.tenant_id AND sv.location_id = a.location_id
       AND sv.id = a.schedule_version_id AND sv.status = 'published'
     WHERE a.tenant_id = p_tenant AND a.employee_location_assignment_id = p_record AND a.state = 'published'
       AND a.resolved_start_at > transaction_timestamp()
     ORDER BY a.resolved_start_at
     FOR UPDATE OF a
  LOOP
    CONTINUE WHEN bm.shift_has_records(p_tenant, s.id);
    UPDATE bm.shift_assignments
       SET state = 'revoked', version = version + 1, revoked_by_actor_id = v_actor,
           revoked_at = transaction_timestamp(), updated_at = transaction_timestamp()
     WHERE tenant_id = p_tenant AND id = s.id;
    INSERT INTO bm.shift_removals (tenant_id, assignment_id, location_id, removed_by_actor_id, reason)
    VALUES (p_tenant, s.id, s.location_id, v_actor, p_reason);
    v_removed := v_removed + 1;
  END LOOP;
  RETURN v_removed;
END $function$;
ALTER FUNCTION bm.remove_future_shifts_of_record(uuid, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.remove_future_shifts_of_record(uuid, uuid, text) FROM PUBLIC;

CREATE FUNCTION bm.location_record_left_schedule() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  -- The same lock as Remove shift and the calendar publish, so they never cross.
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.tenant_id::text || ':' || NEW.location_id::text, 119119));
  PERFORM bm.remove_future_shifts_of_record(NEW.tenant_id, NEW.id, 'Removed automatically: this person is no longer active here.');
  RETURN NULL;
END $function$;
ALTER FUNCTION bm.location_record_left_schedule() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.location_record_left_schedule() FROM PUBLIC;

CREATE TRIGGER employee_location_left_schedule
AFTER UPDATE OF status ON bm.employee_location_assignments
FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active')
EXECUTE FUNCTION bm.location_record_left_schedule();

-- People who are already not active (record inactive, or account suspended or revoked) keep no future shifts.
SELECT bm.remove_future_shifts_of_record(e.tenant_id, e.id,
         'Removed automatically: this person is no longer active here.')
  FROM bm.employee_location_assignments e
  JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
 WHERE (e.status <> 'active' OR m.status <> 'active')
   AND EXISTS (SELECT 1 FROM bm.shift_assignments a
                WHERE a.tenant_id = e.tenant_id AND a.employee_location_assignment_id = e.id
                  AND a.state = 'published' AND a.resolved_start_at > transaction_timestamp());

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
