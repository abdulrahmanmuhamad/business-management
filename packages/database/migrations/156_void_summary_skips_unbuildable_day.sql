-- Void summary calendar (staging, 18 Nov 2026).
--
-- Crown Belair's business day start changed from midnight to 6:00 AM on 6 Nov 2026. The stored 6 Nov ends at
-- midnight and the stored 8 Nov starts at 6:00 AM, so 7 Nov cannot be built under either rule and
-- bm.operations_business_day_for_date refuses it ("business calendar configuration conflicts with persisted
-- history"). The void summary scheduler asked for 7 Nov on every worker poll from then on; the error ended the
-- poll, so nothing after it ran for any location (PNC receipt reading, photo checks, reminders, reports).
--
-- Now a day the calendar refuses (BM422) is skipped: the scheduler moves to the next day and that day gets no
-- void summary. Nothing else changes; the calendar rule itself is untouched.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text; definition text;
  anchor text := '  SELECT * INTO day FROM bm.operations_business_day_for_date(c.tenant_id,c.location_id,c.next_date,true);
  IF day.ends_at<=clock_timestamp() THEN';
  replacement text := '  BEGIN
   SELECT * INTO day FROM bm.operations_business_day_for_date(c.tenant_id,c.location_id,c.next_date,true);
  EXCEPTION WHEN SQLSTATE ''BM422'' THEN
   -- A day the business calendar refuses (e.g. around a change of the day start) gets no summary.
   UPDATE bm.notification_calendars SET next_date=next_date+1 WHERE tenant_id=c.tenant_id AND location_id=c.location_id;
   RETURN jsonb_build_object(''status'',''processed'');
  END;
  IF day.ends_at<=clock_timestamp() THEN';
BEGIN
  original := pg_get_functiondef('bm.notification_schedule_void()'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_schedule_void definition';
  END IF;
  definition := replace(original, anchor, replacement);
  EXECUTE definition;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
