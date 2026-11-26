-- Notices with full details, Void summary fix (owner, 26 Nov 2026).
--   The Void total is kept as numeric; bm.notification_money takes whole cents (bigint), so the Void line failed and was
--   left out (seen on staging: "Dolfield · Nov 25, 2026 · by Automatic"). The total is now converted, and a day with
--   no POS report says so: "Voids: No POS report for the day". Only bm.notification_facts changes.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[];
  specs text[] := ARRAY[
    ['SELECT b.business_date, s2.void_minor_units INTO r FROM bm.notification_void_summaries v',
     'SELECT b.business_date, s2.void_minor_units::bigint AS void_minor_units, v.report_id INTO r FROM bm.notification_void_summaries v'],
    ['''value'', COALESCE(bm.notification_money(r.void_minor_units), ''Not recorded'')',
     '''value'', COALESCE(bm.notification_money(r.void_minor_units), CASE WHEN r.report_id IS NULL THEN ''No POS report for the day'' ELSE ''Not recorded'' END)']];
BEGIN
  body := pg_get_functiondef('bm.notification_facts(bm.notification_inbox)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_facts definition: %', spec[1]; END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
END $patch$;
ALTER FUNCTION bm.notification_facts(bm.notification_inbox) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
