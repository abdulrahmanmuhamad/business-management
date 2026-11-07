-- Phase 4 step 4b: POS report reminders.
--  * 'pos_report_due': 30 minutes before a published shift that carries the POS report duty ends
--    (and until that shift's own grace after the end runs out), the employee on that shift gets an
--    in-app notice, unless the POS report for that business date is already in. Only that employee
--    sees it, and it disappears from their inbox once the report is in.
--  * 'pos_report_missing': from 08:00 local time the morning after a business date, the managers and
--    owners who can see operations at the location are told when no POS report came in for that date
--    and one was expected (someone had the POS report duty that day, or the location sent a POS
--    report in the 14 days before).
--  * bm.notification_schedule_pos_reminders(): one bounded step for the worker. It only looks at
--    shifts ending around now and at yesterday's business date, so nothing historical is backfilled.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pos_report_reminders (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  location_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('due','missing')),
  business_date date NOT NULL,
  shift_assignment_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  CHECK ((kind = 'due') = (shift_assignment_id IS NOT NULL)),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, shift_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX pos_report_reminders_due ON bm.pos_report_reminders(tenant_id, shift_assignment_id) WHERE kind = 'due';
CREATE UNIQUE INDEX pos_report_reminders_missing ON bm.pos_report_reminders(tenant_id, location_id, business_date) WHERE kind = 'missing';
CREATE INDEX shift_assignments_published_end ON bm.shift_assignments(resolved_end_at) WHERE state = 'published';
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.pos_report_reminders FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
ALTER TABLE bm.pos_report_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.pos_report_reminders FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.pos_report_reminders TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.pos_report_reminders FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT ON bm.pos_report_reminders TO bm_queue_executor;

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing'));

-- True when the location already has a current POS report for the business date.
CREATE FUNCTION bm.pos_report_in(p_tenant uuid, p_location uuid, p_date date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS (SELECT 1 FROM bm.pos_reports r
    WHERE r.tenant_id = p_tenant AND r.location_id = p_location AND r.business_date = p_date AND r.is_current)
$function$;
ALTER FUNCTION bm.pos_report_in(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pos_report_in(uuid, uuid, date) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE original text; definition text;
BEGIN
  -- Recipient authority. The due reminder goes only to the employee on that shift, while the report
  -- is still not in. The missing notice falls through to the existing operations-visibility rule
  -- (owners, partners and managers who can see operations at the location).
  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  IF (length(original) - length(replace(original, ' IF n.kind=''report_replaced'' AND m.role=''employee'' THEN', ''))) / length(' IF n.kind=''report_replaced'' AND m.role=''employee'' THEN') <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  definition := replace(original, ' IF n.kind=''report_replaced'' AND m.role=''employee'' THEN',
    ' IF n.kind=''pos_report_due'' THEN
  RETURN EXISTS(SELECT 1 FROM bm.pos_report_reminders rr
    JOIN bm.shift_assignments a ON a.tenant_id=rr.tenant_id AND a.id=rr.shift_assignment_id AND a.state=''published''
    JOIN bm.employee_location_assignments e ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id AND e.status=''active''
    WHERE rr.tenant_id=n.tenant_id AND rr.id=n.target_id AND rr.location_id=n.location_id AND rr.kind=''due''
      AND e.employee_membership_id=m.id AND NOT bm.pos_report_in(rr.tenant_id,rr.location_id,rr.business_date));
 END IF;
 IF n.kind=''pos_report_missing'' AND NOT EXISTS(SELECT 1 FROM bm.pos_report_reminders rr
    WHERE rr.tenant_id=n.tenant_id AND rr.id=n.target_id AND rr.location_id=n.location_id AND rr.kind=''missing'') THEN
  RETURN false;
 END IF;
 IF n.kind=''report_replaced'' AND m.role=''employee'' THEN');
  EXECUTE definition;

  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  IF position('WHEN ''report_replaced'' THEN ''A report was replaced''' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  definition := replace(original, 'WHEN ''report_replaced'' THEN ''A report was replaced''',
    'WHEN ''report_replaced'' THEN ''A report was replaced'' WHEN ''pos_report_due'' THEN ''POS report due before your shift ends'' WHEN ''pos_report_missing'' THEN ''A POS report is missing''');
  EXECUTE definition;

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF position('WHEN n.kind=''report_replaced'' THEN' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  definition := replace(original, 'WHEN n.kind=''report_replaced'' THEN',
    'WHEN n.kind IN(''pos_report_due'',''pos_report_missing'') THEN ''/pos'' WHEN n.kind=''report_replaced'' THEN');
  EXECUTE definition;
END
$patch$;

-- The business date a shift's POS report belongs to: the business day in which the shift ends.
CREATE FUNCTION bm.pos_report_reminder_date(p_end timestamptz, p_timezone text, p_cutoff time) RETURNS date
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT (((p_end - interval '1 second') AT TIME ZONE p_timezone) - (p_cutoff - time '00:00'))::date
$function$;

CREATE FUNCTION bm.notification_schedule_pos_reminders() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  now_at timestamptz := clock_timestamp();
  due record; missing record; created uuid; did_work boolean := false;
  service jsonb := jsonb_build_object('kind','service','service','notifications-v1');
BEGIN
  PERFORM bm.queue_worker_principal();

  -- 1. One due reminder: a POS-duty shift ending within 30 minutes (or inside its grace after the end).
  SELECT a.tenant_id, a.location_id, a.id AS assignment_id,
         bm.pos_report_reminder_date(a.resolved_end_at, l.timezone, l.business_day_cutoff) AS business_date
    INTO due
    FROM bm.shift_assignments a
    JOIN bm.schedule_versions s ON s.tenant_id = a.tenant_id AND s.id = a.schedule_version_id AND s.status = 'published'
    JOIN bm.shift_assignment_responsibilities duty ON duty.tenant_id = a.tenant_id AND duty.shift_assignment_id = a.id
     AND duty.responsibility = 'pos_report'
    JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id AND e.status = 'active'
    JOIN bm.locations l ON l.tenant_id = a.tenant_id AND l.id = a.location_id
   WHERE a.state = 'published'
     AND a.resolved_end_at BETWEEN now_at - interval '1 day' AND now_at + interval '30 minutes'
     AND a.resolved_end_at - interval '30 minutes' <= now_at
     AND now_at < a.resolved_end_at + bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_after_seconds) * interval '1 second'
     AND bm.location_active_at(a.tenant_id, a.location_id, now_at)
     AND NOT EXISTS (SELECT 1 FROM bm.pos_report_reminders rr WHERE rr.tenant_id = a.tenant_id AND rr.shift_assignment_id = a.id AND rr.kind = 'due')
     AND NOT bm.pos_report_in(a.tenant_id, a.location_id, bm.pos_report_reminder_date(a.resolved_end_at, l.timezone, l.business_day_cutoff))
   ORDER BY a.resolved_end_at, a.id
   LIMIT 1;
  IF FOUND THEN
    PERFORM set_config('app.tenant_id', due.tenant_id::text, true);
    INSERT INTO bm.pos_report_reminders (tenant_id, location_id, kind, business_date, shift_assignment_id)
    VALUES (due.tenant_id, due.location_id, 'due', due.business_date, due.assignment_id)
    ON CONFLICT DO NOTHING RETURNING id INTO created;
    IF created IS NOT NULL THEN
      PERFORM bm.notification_fanout(due.tenant_id, due.location_id, 'pos-due:' || created::text, NULL,
        'pos_report_due', 'pos_report_reminder', created, service);
      did_work := true;
    END IF;
  END IF;

  -- 2. One missing notice: yesterday's business date, from 08:00 local, when a report was expected.
  created := NULL;
  SELECT l.tenant_id, l.id AS location_id, x.business_date
    INTO missing
    FROM bm.locations l
    CROSS JOIN LATERAL (SELECT (((now_at AT TIME ZONE l.timezone) - (l.business_day_cutoff - time '00:00'))::date - 1) AS business_date) x
   WHERE bm.location_active_at(l.tenant_id, l.id, now_at)
     AND (now_at AT TIME ZONE l.timezone)::time >= time '08:00'
     AND (now_at AT TIME ZONE l.timezone)::date > x.business_date
     AND NOT EXISTS (SELECT 1 FROM bm.pos_report_reminders rr WHERE rr.tenant_id = l.tenant_id AND rr.location_id = l.id
                      AND rr.kind = 'missing' AND rr.business_date = x.business_date)
     AND NOT bm.pos_report_in(l.tenant_id, l.id, x.business_date)
     AND (EXISTS (SELECT 1 FROM bm.shift_assignments a
            JOIN bm.schedule_versions s ON s.tenant_id = a.tenant_id AND s.id = a.schedule_version_id AND s.status = 'published'
            JOIN bm.shift_assignment_responsibilities duty ON duty.tenant_id = a.tenant_id AND duty.shift_assignment_id = a.id
             AND duty.responsibility = 'pos_report'
           WHERE a.tenant_id = l.tenant_id AND a.location_id = l.id AND a.state = 'published'
             AND a.resolved_end_at BETWEEN now_at - interval '3 days' AND now_at
             AND bm.pos_report_reminder_date(a.resolved_end_at, l.timezone, l.business_day_cutoff) = x.business_date)
       OR EXISTS (SELECT 1 FROM bm.pos_reports r WHERE r.tenant_id = l.tenant_id AND r.location_id = l.id
             AND r.business_date BETWEEN x.business_date - 14 AND x.business_date - 1))
   ORDER BY l.tenant_id, l.id
   LIMIT 1;
  IF FOUND THEN
    PERFORM set_config('app.tenant_id', missing.tenant_id::text, true);
    INSERT INTO bm.pos_report_reminders (tenant_id, location_id, kind, business_date)
    VALUES (missing.tenant_id, missing.location_id, 'missing', missing.business_date)
    ON CONFLICT DO NOTHING RETURNING id INTO created;
    IF created IS NOT NULL THEN
      PERFORM bm.notification_fanout(missing.tenant_id, missing.location_id, 'pos-missing:' || created::text, NULL,
        'pos_report_missing', 'pos_report_reminder', created, service);
      did_work := true;
    END IF;
  END IF;

  RETURN jsonb_build_object('status', CASE WHEN did_work THEN 'processed' ELSE 'idle' END);
END
$function$;

ALTER FUNCTION bm.pos_report_reminder_date(timestamptz, text, time) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.notification_schedule_pos_reminders() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pos_report_reminder_date(timestamptz, text, time) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.notification_schedule_pos_reminders() FROM PUBLIC, bm_app;
GRANT EXECUTE ON FUNCTION bm.notification_schedule_pos_reminders() TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
