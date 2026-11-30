-- A schedule notice opens the week it is about (post-#240 audit CP28).
--
-- "Schedule updated" opened /schedule (or the working manager's own schedule) at the current week. Publishing next
-- week's schedule therefore showed this week. The notice now carries the published week: the Monday of the first
-- shift of that version (the recipient's own first shift when they have one), as date=YYYY-MM-DD. The employee
-- calendar, the working manager's own calendar and the manager's schedule open at that week; what the page shows is
-- still read with the person's current rights.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text;
  a1 text := 'DECLARE ctx record; n bm.notification_inbox%ROWTYPE;';
  a2 text := ' IF n.kind=''report_revision'' THEN result:=jsonb_set';
  a3 text := 'to_jsonb(''/workspace?view=schedule&location=''||n.location_id::text));';
BEGIN
  body := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF (length(body) - length(replace(body, a1, ''))) / length(a1) <> 1 OR (length(body) - length(replace(body, a2, ''))) / length(a2) <> 1
     OR (length(body) - length(replace(body, a3, ''))) / length(a3) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  body := replace(body, a1, 'DECLARE schedule_week date; ctx record; n bm.notification_inbox%ROWTYPE;');
  body := replace(body, a2, ' -- Post-#240 audit CP28: the schedule notice opens the published week.
 IF n.kind=''schedule_change'' AND n.target_id IS NOT NULL THEN
  SELECT date_trunc(''week'', COALESCE(min(a.local_assignment_date) FILTER (WHERE e.employee_membership_id=n.recipient_id), min(a.local_assignment_date)))::date
    INTO schedule_week
    FROM bm.shift_assignments a JOIN bm.employee_location_assignments e ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id
   WHERE a.tenant_id=n.tenant_id AND a.location_id=n.location_id AND a.schedule_version_id=n.target_id;
  IF schedule_week IS NOT NULL THEN result:=jsonb_set(result,''{href}'',to_jsonb((result->>''href'')||''&date=''||schedule_week::text)); END IF;
 END IF;
' || a2);
  body := replace(body, a3, 'to_jsonb(''/workspace?view=schedule&location=''||n.location_id::text||CASE WHEN schedule_week IS NULL THEN '''' ELSE ''&date=''||schedule_week::text END));');
  EXECUTE body;
  ALTER FUNCTION bm.notification_detail(uuid, uuid, boolean) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
