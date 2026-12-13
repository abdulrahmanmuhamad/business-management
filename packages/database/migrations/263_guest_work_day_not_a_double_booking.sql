-- Guests on the shift calendar (owner, 12 Dec 2026).
--
-- A guest's work days are kept as temporary coverage windows (reason 'Guest work day', migration 146) so the guest can
-- clock in on those days. The calendar's double-booking check treated that window as the guest "already covering this
-- time", and since migration 129 any conflict stops the publish. So a guest could never be put on a shift on one of
-- their own work days, while the guest's own page showed no shifts (a coverage window is not a shift).
--
-- A guest's own work-day window is what the shift fills in, not a second booking. Both double-booking checks (publish
-- and the weekly auto-copy) now skip it. Any other coverage window, and every overlapping shift, still stops the publish.
-- Append-only: older functions are patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- True when the coverage window is one of the work days of a guest pass of this work record.
CREATE FUNCTION bm.is_guest_work_day_coverage(p_tenant uuid, p_relation uuid, p_coverage uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (
    SELECT 1 FROM bm.guest_passes gp
     WHERE gp.tenant_id = p_tenant AND gp.assignment_id = p_relation
       AND gp.days @> jsonb_build_array(jsonb_build_object('coverage_id', p_coverage::text)));
$function$;
ALTER FUNCTION bm.is_guest_work_day_coverage(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.is_guest_work_day_coverage(uuid, uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE original text; anchor text := 'AND g.status = ''active'' AND g.starts_at < v_re AND v_rs < g.ends_at';
  replacement text := 'AND g.status = ''active'' AND g.starts_at < v_re AND v_rs < g.ends_at
                  AND NOT bm.is_guest_work_day_coverage(g.tenant_id, g.employee_location_assignment_id, g.id)';
BEGIN
  original := pg_get_functiondef('bm.publish_calendar(uuid,uuid,jsonb,boolean,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected publish_calendar definition';
  END IF;
  EXECUTE replace(original, anchor, replacement);

  original := pg_get_functiondef('bm.calendar_autocopy(timestamptz)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected calendar_autocopy definition';
  END IF;
  EXECUTE replace(original, anchor, replacement);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
