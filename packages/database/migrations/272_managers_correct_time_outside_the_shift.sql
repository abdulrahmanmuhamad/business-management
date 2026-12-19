-- The owner, a partner or a manager can correct someone's time to start before (or end after) the shift (owner, 18 Dec 2026).
--
--   On staging the owner moved an employee's start earlier than the scheduled start and was refused with
--   "approved work coverage required" (shown as access denied): bm.correct_time_log kept every corrected record
--   inside the published shift or the extra-help window.
--   * Anyone who already passes the correction checks (edit access at the location; the correction window, which the
--     primary owner is not held to) and is not an employee may now set the start up to 12 hours before the shift or
--     coverage start and the end up to 12 hours after its end. 12 hours stops a wrong day from being saved.
--   * Employees are unchanged: their own time stays inside the shift; time outside it is an extra-time request.
--   * Platform support and the personal (My hours) path are unchanged.
--   Pay already counts time before the start from the actual start (bm.hours_paid_seconds), and time that two
--   records cover is counted once (migration 269).
-- Append-only.

DO $patch$
DECLARE body text; spec text[]; specs text[] := ARRAY[
  ['       AND assignment.resolved_start_at <= requested_starts_at
       AND requested_ends_at <= assignment.resolved_end_at',
   '       AND ((assignment.resolved_start_at <= requested_starts_at AND requested_ends_at <= assignment.resolved_end_at)
            OR (context.support_grant_id IS NULL AND NOT retained_personal
                AND context.membership_role IN (''primary_owner'', ''partner'', ''manager'')
                AND assignment.resolved_start_at - interval ''12 hours'' <= requested_starts_at
                AND requested_ends_at <= assignment.resolved_end_at + interval ''12 hours''))'],
  ['       AND coverage.starts_at <= requested_starts_at
       AND requested_ends_at <= coverage.ends_at',
   '       AND ((coverage.starts_at <= requested_starts_at AND requested_ends_at <= coverage.ends_at)
            OR (context.support_grant_id IS NULL AND NOT retained_personal
                AND context.membership_role IN (''primary_owner'', ''partner'', ''manager'')
                AND coverage.starts_at - interval ''12 hours'' <= requested_starts_at
                AND requested_ends_at <= coverage.ends_at + interval ''12 hours''))']];
BEGIN
  body := pg_get_functiondef('bm.correct_time_log(uuid,uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected bm.correct_time_log definition: %', spec[1];
    END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
END
$patch$;
