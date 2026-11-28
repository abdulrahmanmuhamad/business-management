-- Overtime by the Monday-to-Sunday work week (audit FIN-G; owner decision 1.1–1.2, 27 Nov 2026: the week starts
-- Monday; overtime is the hours over 40 in that week at 1.5x, the same at every station).
--
--   Before, bm.pay_compute cut the asked-for dates into 7-day blocks counted from the first asked-for day, and read
--   only the hours inside those dates. The same work then earned different overtime depending on the dates asked
--   for: a week split by a month end or a pay period counted each piece on its own.
--   Now it reads each whole Monday-to-Sunday week the dates touch, finds the hours over the limit in that week in time
--   order (the latest hours of the week are the overtime ones), and puts each overtime hour on the day it was worked,
--   at the multiplier times the week's average rate. A report then adds up only its own days, so any split of the
--   same weeks adds up to the same pay. The limit and multiplier still come from the station's pay settings
--   (40 hours and 1.5x by default).
-- Append-only: replaces bm.pay_compute's body; its signature and result keys stay the same (each day also says its
-- overtime seconds).

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.pay_compute(t uuid, rel uuid, from_date date, through_date date)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH place AS (
    SELECT e.location_id, l.timezone, l.currency, l.currency_precision,
           (SELECT s.on_time_minutes FROM bm.hours_settings_of(t, e.location_id) s) AS thr,
           COALESCE(p.overtime_enabled, false) AS ot, COALESCE(p.overtime_after_hours, 40) AS ot_after, COALESCE(p.overtime_multiplier, 1.5) AS ot_mult
      FROM bm.employee_location_assignments e
      JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      LEFT JOIN bm.location_pay_settings p ON p.tenant_id = e.tenant_id AND p.location_id = e.location_id
     WHERE e.tenant_id = t AND e.id = rel
  ), span AS (
    -- Every whole Monday-to-Sunday week the asked-for dates touch.
    SELECT (from_date - (EXTRACT(ISODOW FROM from_date)::integer - 1)) AS wf, (through_date + (7 - EXTRACT(ISODOW FROM through_date)::integer)) AS wt
  ), logs AS (
    SELECT (v.starts_at AT TIME ZONE place.timezone)::date AS day,
           bm.hours_paid_seconds(v.planned_start, v.planned_end, v.starts_at, v.ends_at,
             COALESCE((SELECT sum(EXTRACT(EPOCH FROM b.ends_at - b.starts_at)) FROM bm.time_log_breaks b
                        WHERE b.tenant_id = t AND b.time_log_revision_id = v.id), 0)::numeric, place.thr) AS secs
      FROM place CROSS JOIN span
      JOIN bm.time_logs g ON g.tenant_id = t AND g.employee_location_assignment_id = ANY(bm.record_group(t, rel)) AND g.current_state = 'active'
      JOIN bm.time_log_revisions v ON v.tenant_id = t AND v.id = g.current_revision_id AND v.state = 'active'
     WHERE (v.starts_at AT TIME ZONE place.timezone)::date BETWEEN span.wf AND span.wt
  ), week_days AS (
    SELECT day, floor(sum(secs)) AS secs, bm.pay_rate_on(t, rel, day) AS rate,
           (day - (EXTRACT(ISODOW FROM day)::integer - 1)) AS week
      FROM logs GROUP BY day
  ), ranked AS (
    SELECT d.*,
           COALESCE(sum(d.secs) OVER (PARTITION BY d.week ORDER BY d.day ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS before_secs,
           sum(d.secs) OVER (PARTITION BY d.week) AS week_secs,
           sum(d.secs * COALESCE(d.rate, 0)) OVER (PARTITION BY d.week) AS week_rate_secs
      FROM week_days d
  ), days AS (
    SELECT r.day, r.secs, r.rate,
           CASE WHEN place.ot THEN GREATEST(0, LEAST(r.secs, r.before_secs + r.secs - place.ot_after * 3600)) ELSE 0 END AS ot_secs,
           CASE WHEN r.week_secs > 0 THEN r.week_rate_secs / r.week_secs ELSE 0 END AS week_rate,
           place.ot_mult
      FROM ranked r, place
     WHERE r.day BETWEEN from_date AND through_date
  )
  SELECT jsonb_build_object(
    'from', to_char(from_date, 'YYYY-MM-DD'), 'through', to_char(through_date, 'YYYY-MM-DD'),
    'paid_seconds', COALESCE((SELECT sum(secs) FROM days), 0)::bigint::text,
    'overtime_seconds', COALESCE((SELECT sum(ot_secs) FROM days), 0)::bigint::text,
    'rate_missing', EXISTS (SELECT 1 FROM days WHERE rate IS NULL),
    'earned_minor', bm.payroll_round_fractional_minor_units(
      (COALESCE((SELECT sum(secs * COALESCE(rate, 0)) FROM days), 0) + COALESCE((SELECT sum(ot_secs * week_rate * (ot_mult - 1)) FROM days), 0))
        * power(10::numeric, (SELECT currency_precision FROM place)) / 3600)::text,
    'currency', (SELECT currency FROM place),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', to_char(day, 'YYYY-MM-DD'), 'paid_seconds', secs::bigint::text,
        'overtime_seconds', ot_secs::bigint::text,
        'rate', CASE WHEN rate IS NULL THEN NULL ELSE rate::text END,
        'earned_minor', bm.payroll_round_fractional_minor_units(secs * COALESCE(rate, 0) * power(10::numeric, (SELECT currency_precision FROM place)) / 3600)::text)
        ORDER BY day) FROM days), '[]'::jsonb))
$function$;
ALTER FUNCTION bm.pay_compute(uuid, uuid, date, date) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
