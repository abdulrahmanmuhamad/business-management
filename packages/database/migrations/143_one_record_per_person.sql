-- One person, one row (owner, 15 Nov 2026): a person who has an ended duplicate work record at a place (AbdulRahman at
-- Crown Belair) showed twice on Hours and Pay. Every list now shows ONE record per person per location (the active
-- one; else the latest), and the hours, payments and advances saved under the older records still count for that row.
-- History is untouched. Append-only: older functions are patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Every work record of the same person at the same location.
CREATE FUNCTION bm.record_group(p_tenant uuid, p_record uuid) RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(array_agg(o.id), ARRAY[p_record]) FROM bm.employee_location_assignments e
    JOIN bm.employee_location_assignments o ON o.tenant_id = e.tenant_id AND o.location_id = e.location_id
     AND o.employee_membership_id = e.employee_membership_id
   WHERE e.tenant_id = p_tenant AND e.id = p_record;
$function$;

-- The one record that represents the person at that location: the active one, else the most recent.
CREATE FUNCTION bm.record_is_primary(p_tenant uuid, p_record uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT NOT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments e
      JOIN bm.employee_location_assignments o ON o.tenant_id = e.tenant_id AND o.location_id = e.location_id
       AND o.employee_membership_id = e.employee_membership_id AND o.id <> e.id
     WHERE e.tenant_id = p_tenant AND e.id = p_record
       AND ((o.status = 'active' AND e.status <> 'active')
         OR (o.status = e.status AND (o.active_from, o.id) > (e.active_from, e.id))));
$function$;
ALTER FUNCTION bm.record_group(uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.record_is_primary(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.record_group(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.record_is_primary(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE patched text; sig regprocedure; pair text[]; spec text[]; n integer;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ['bm.hours_team_week(uuid,uuid,date)',
     'WHERE e.tenant_id = c.tenant_id AND e.location_id = l.id);', 'WHERE e.tenant_id = c.tenant_id AND e.location_id = l.id AND bm.record_is_primary(e.tenant_id, e.id));'],
    ['bm.hours_my_week(uuid,date)',
     'WHERE e.tenant_id = c.tenant_id AND e.employee_membership_id = c.membership_id);', 'WHERE e.tenant_id = c.tenant_id AND e.employee_membership_id = c.membership_id AND bm.record_is_primary(e.tenant_id, e.id));'],
    ['bm.hours_week_people(uuid,uuid[],date)',
     'g.employee_location_assignment_id = r.id AND g.current_state', 'g.employee_location_assignment_id = ANY(bm.record_group(t, r.id)) AND g.current_state'],
    ['bm.pay_compute(uuid,uuid,date,date)',
     'g.employee_location_assignment_id = rel AND g.current_state', 'g.employee_location_assignment_id = ANY(bm.record_group(t, rel)) AND g.current_state'],
    ['bm.pay_paid_for(uuid,uuid,date,date)',
     'a.employee_location_assignment_id = rel', 'a.employee_location_assignment_id = ANY(bm.record_group(t, rel))'],
    ['bm.pay_paid_for(uuid,uuid,date,date)',
     'p.employee_location_assignment_id = rel', 'p.employee_location_assignment_id = ANY(bm.record_group(t, rel))'],
    ['bm.pay_team(uuid,uuid,text,date,date)',
     'AND EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = x.tenant_id AND m.id = x.employee_membership_id AND m.role <> ''primary_owner'') LOOP',
     'AND bm.record_is_primary(x.tenant_id, x.id) AND EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = x.tenant_id AND m.id = x.employee_membership_id AND m.role <> ''primary_owner'') LOOP'],
    ['bm.pay_my(uuid)',
     'WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = c.membership_id ORDER BY', 'WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = c.membership_id AND bm.record_is_primary(x.tenant_id, x.id) ORDER BY']
  ] LOOP
    sig := spec[1]::regprocedure;
    patched := pg_get_functiondef(sig);
    n := (length(patched) - length(replace(patched, spec[2], ''))) / length(spec[2]);
    IF n < 1 THEN RAISE EXCEPTION 'Unexpected definition of %: %', spec[1], spec[2]; END IF;
    EXECUTE replace(patched, spec[2], spec[3]);
  END LOOP;
  -- pay_row: payments and advances saved under an older record of the same person
  sig := 'bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)'::regprocedure;
  patched := pg_get_functiondef(sig);
  IF position('a.employee_location_assignment_id = rel' IN patched) = 0 THEN RAISE EXCEPTION 'Unexpected pay_row definition'; END IF;
  EXECUTE replace(patched, 'a.employee_location_assignment_id = rel', 'a.employee_location_assignment_id = ANY(bm.record_group(t, rel))');
END $patch$;

ALTER FUNCTION bm.hours_team_week(uuid, uuid, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.hours_my_week(uuid, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.hours_week_people(uuid, uuid[], date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pay_compute(uuid, uuid, date, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pay_paid_for(uuid, uuid, date, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pay_team(uuid, uuid, text, date, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pay_my(uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.pay_row(uuid, uuid, date, date, boolean, boolean, boolean) OWNER TO bm_queue_executor;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
