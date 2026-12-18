-- Time that two records cover is paid once (owner, 17 Dec 2026).
--
--   Migration 268 stops new extra time from overlapping clock time, but records approved before it still overlap:
--   on staging an employee's Tue Dec 15 showed 25h 48m on My Pay, and pay counted the overlap twice. Nothing is
--   deleted or edited; pay and Hours now count each minute once:
--   * bm.time_log_overlap_seconds gives the part of a time record that another active record of the same person
--     (same record group) already covers. Clock and scheduled records come first, approved extra time after them;
--     among equals the earlier start (then id) comes first. So the first record keeps the shared time and the
--     later one only counts what is left.
--   * bm.pay_compute (pay, My Pay, Team pay, accountant pay) takes that part off each record's paid seconds.
--   * bm.hours_week_people (Hours) takes it off each record's worked and paid seconds.
--   Breaks are still taken off as before; a record never counts below zero.
-- Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.time_log_overlap_seconds(t uuid, group_ids uuid[], log_id uuid, basis text,
  starts timestamptz, ends timestamptz) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((
    SELECT sum(EXTRACT(EPOCH FROM upper(part) - lower(part)))::numeric
      FROM unnest(
        (SELECT range_agg(tstzrange(v.starts_at, v.ends_at))
           FROM bm.time_logs g
           JOIN bm.time_log_revisions v ON v.tenant_id = g.tenant_id AND v.id = g.current_revision_id AND v.state = 'active'
          WHERE g.tenant_id = t AND g.employee_location_assignment_id = ANY(group_ids) AND g.current_state = 'active'
            AND g.id <> log_id AND v.ends_at IS NOT NULL
            AND v.starts_at < ends AND v.ends_at > starts
            AND ((g.authorization_basis = 'approved_exception')::integer, v.starts_at, g.id)
              < ((basis = 'approved_exception')::integer, starts, log_id))
        * tstzmultirange(tstzrange(starts, ends))) AS part), 0::numeric)
   WHERE starts IS NOT NULL AND ends IS NOT NULL AND ends > starts
$function$;
ALTER FUNCTION bm.time_log_overlap_seconds(uuid, uuid[], uuid, text, timestamptz, timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.time_log_overlap_seconds(uuid, uuid[], uuid, text, timestamptz, timestamptz) FROM PUBLIC;

DO $patch$
DECLARE body text; spec text[]; item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.pay_compute(uuid,uuid,date,date)', ARRAY[
      ['           bm.hours_paid_seconds(v.planned_start, v.planned_end, v.starts_at, v.ends_at,',
       '           GREATEST(0::numeric, bm.hours_paid_seconds(v.planned_start, v.planned_end, v.starts_at, v.ends_at,'],
      ['(v.starts_at AT TIME ZONE place.timezone)::date) p)) AS secs',
       '(v.starts_at AT TIME ZONE place.timezone)::date) p))'
       || ' - bm.time_log_overlap_seconds(t, bm.record_group(t, rel), g.id, g.authorization_basis, v.starts_at, v.ends_at)) AS secs']]),
    ('bm.hours_week_people(uuid,uuid[],date)', ARRAY[
      ['v.starts_at, v.ends_at, v.worked_seconds, r.thr,',
       'v.starts_at, v.ends_at, r.thr,'
       || ' bm.time_log_overlap_seconds(t, bm.record_group(t, r.id), g.id, g.authorization_basis, v.starts_at, v.ends_at) AS overlap_seconds,'
       || ' v.worked_seconds AS recorded_worked_seconds,'],
      ['SELECT logs.*, bm.hours_paid_seconds(ps, pe, starts_at, ends_at, break_seconds, thr) AS paid FROM logs',
       'SELECT logs.*, GREATEST(0::numeric, recorded_worked_seconds - overlap_seconds) AS worked_seconds,'
       || ' GREATEST(0::numeric, bm.hours_paid_seconds(ps, pe, starts_at, ends_at, break_seconds, thr) - overlap_seconds) AS paid FROM logs']])
  ) AS v(sig, specs) LOOP
    body := pg_get_functiondef(item.sig::regprocedure);
    FOREACH spec SLICE 1 IN ARRAY item.specs LOOP
      IF (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]) <> 1 THEN
        RAISE EXCEPTION 'Unexpected % definition: %', item.sig, spec[1];
      END IF;
      body := replace(body, spec[1], spec[2]);
    END LOOP;
    EXECUTE body;
  END LOOP;
END $patch$;

ALTER FUNCTION bm.pay_compute(uuid, uuid, date, date) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.hours_week_people(uuid, uuid[], date) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
