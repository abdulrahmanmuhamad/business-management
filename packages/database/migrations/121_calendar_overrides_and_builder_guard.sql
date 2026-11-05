-- Phase 1-3 completeness fixes (D-45).
--  * "Change This Shift" (bm.apply_schedule_override) replaces an assignment with a new one and marks the
--    old one superseded. When the old assignment filled a calendar spot, the new one now takes over that
--    spot, so the calendar shows the new person instead of "Missing" plus an unmanaged shift. Existing
--    override chains are linked once below.
--  * The retired template builder cannot create or publish a schedule version at a location that plans
--    shifts on the calendar (has a shift pattern): a builder publish would supersede every calendar shift.
--    The calendar's own publish runs under the calendar's location lock and is not affected.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.calendar_follow_override() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  INSERT INTO bm.calendar_slot_assignments (tenant_id, location_id, assignment_id, local_date, position, spot)
  SELECT c.tenant_id, c.location_id, NEW.superseded_by_assignment_id, c.local_date, c.position, c.spot
    FROM bm.calendar_slot_assignments c
   WHERE c.tenant_id = NEW.tenant_id AND c.assignment_id = NEW.id
  ON CONFLICT (tenant_id, assignment_id) DO NOTHING;
  RETURN NULL;
END $function$;

CREATE TRIGGER shift_assignments_calendar_follow_override
AFTER UPDATE OF state ON bm.shift_assignments
FOR EACH ROW
WHEN (NEW.state = 'superseded' AND OLD.state IS DISTINCT FROM 'superseded' AND NEW.superseded_by_assignment_id IS NOT NULL)
EXECUTE FUNCTION bm.calendar_follow_override();

-- True while this transaction holds the calendar's lock for the location (taken by every calendar write).
CREATE FUNCTION bm.calendar_lock_held(p_tenant uuid, p_location uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH k AS (SELECT hashtextextended(p_tenant::text || ':' || p_location::text, 119119) AS key)
  SELECT EXISTS (
    SELECT 1 FROM pg_catalog.pg_locks l, k
     WHERE l.locktype = 'advisory' AND l.pid = pg_catalog.pg_backend_pid() AND l.granted
       AND l.objsubid = 1
       AND l.classid::text::bigint = ((k.key >> 32) & 4294967295)
       AND l.objid::text::bigint = (k.key & 4294967295))
$function$;

CREATE FUNCTION bm.refuse_builder_on_calendar_location() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF (TG_OP = 'INSERT' OR NEW.status = 'published') AND
     EXISTS (SELECT 1 FROM bm.calendar_patterns p WHERE p.tenant_id = NEW.tenant_id AND p.location_id = NEW.location_id) AND
     NOT bm.calendar_lock_held(NEW.tenant_id, NEW.location_id) THEN
    RAISE EXCEPTION 'this location plans shifts on the shift calendar; the old template builder cannot change its schedule'
      USING ERRCODE = 'BM422';
  END IF;
  RETURN NEW;
END $function$;

CREATE TRIGGER schedule_versions_refuse_builder_on_calendar
BEFORE INSERT ON bm.schedule_versions
FOR EACH ROW EXECUTE FUNCTION bm.refuse_builder_on_calendar_location();

CREATE TRIGGER schedule_versions_refuse_builder_publish_on_calendar
BEFORE UPDATE OF status ON bm.schedule_versions
FOR EACH ROW
WHEN (NEW.status = 'published' AND OLD.status IS DISTINCT FROM 'published')
EXECUTE FUNCTION bm.refuse_builder_on_calendar_location();

-- Link overrides that already happened on calendar shifts (follow each chain to its end).
SET LOCAL ROLE bm_queue_executor;
WITH RECURSIVE chain AS (
  SELECT c.tenant_id, c.location_id, a.superseded_by_assignment_id AS assignment_id, c.local_date, c.position, c.spot
    FROM bm.calendar_slot_assignments c
    JOIN bm.shift_assignments a ON a.tenant_id = c.tenant_id AND a.id = c.assignment_id
   WHERE a.state = 'superseded' AND a.superseded_by_assignment_id IS NOT NULL
  UNION
  SELECT ch.tenant_id, ch.location_id, a.superseded_by_assignment_id, ch.local_date, ch.position, ch.spot
    FROM chain ch
    JOIN bm.shift_assignments a ON a.tenant_id = ch.tenant_id AND a.id = ch.assignment_id
   WHERE a.state = 'superseded' AND a.superseded_by_assignment_id IS NOT NULL
)
INSERT INTO bm.calendar_slot_assignments (tenant_id, location_id, assignment_id, local_date, position, spot)
SELECT tenant_id, location_id, assignment_id, local_date, position, spot FROM chain
ON CONFLICT (tenant_id, assignment_id) DO NOTHING;
RESET ROLE;

ALTER FUNCTION bm.calendar_follow_override() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.calendar_lock_held(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.refuse_builder_on_calendar_location() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.calendar_follow_override() FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.calendar_lock_held(uuid,uuid) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.refuse_builder_on_calendar_location() FROM PUBLIC, bm_worker, bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
