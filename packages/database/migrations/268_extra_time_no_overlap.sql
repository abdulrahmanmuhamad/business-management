-- Extra time is never counted twice (owner, 17 Dec 2026).
--
--   An employee clocked 12:35 AM – 7:00 AM, then asked for 7:00 PM – 7:00 AM as extra time. Approval made a second time
--   record over the clock record, so the day showed 18h 24m and pay counted the overlap twice. The app now asks for the
--   whole real time and sends only the part not recorded yet; the database refuses the rest:
--   * A waiting or approved extra-time request may not overlap an active time record of the same person at that
--     location (its own approved record excepted), nor another waiting request of theirs.
--   * Refused with BM409 and constraint extra_time_overlaps_recorded, so the app can say what to do.
--   Rejecting or cancelling is never refused. Records saved before this migration are left as they are.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.unscheduled_work_no_overlap() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NEW.state NOT IN ('pending', 'approved') THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM bm.time_logs l
      JOIN bm.time_log_revisions v ON v.tenant_id = l.tenant_id AND v.id = l.current_revision_id
     WHERE l.tenant_id = NEW.tenant_id AND l.employee_location_assignment_id = NEW.employee_location_assignment_id
       AND l.current_state = 'active'
       AND l.unscheduled_work_id IS DISTINCT FROM NEW.unscheduled_work_id
       AND l.id IS DISTINCT FROM NEW.approved_time_log_id
       AND v.starts_at < NEW.ends_at AND v.ends_at > NEW.starts_at)
  OR (NEW.state = 'pending' AND EXISTS (
    SELECT 1 FROM bm.unscheduled_work w
      JOIN bm.unscheduled_work_revisions r ON r.tenant_id = w.tenant_id AND r.id = w.current_revision_id
     WHERE w.tenant_id = NEW.tenant_id AND w.employee_location_assignment_id = NEW.employee_location_assignment_id
       AND w.id <> NEW.unscheduled_work_id AND w.current_state = 'pending'
       AND r.starts_at < NEW.ends_at AND r.ends_at > NEW.starts_at)) THEN
    RAISE EXCEPTION 'extra time overlaps recorded time' USING ERRCODE = 'BM409', CONSTRAINT = 'extra_time_overlaps_recorded';
  END IF;
  RETURN NEW;
END $function$;
ALTER FUNCTION bm.unscheduled_work_no_overlap() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.unscheduled_work_no_overlap() FROM PUBLIC;
CREATE TRIGGER unscheduled_work_no_overlap BEFORE INSERT ON bm.unscheduled_work_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.unscheduled_work_no_overlap();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
