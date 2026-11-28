-- Closed months keep their pay when rates or pay settings change later (audit FIN-C, 28 Nov 2026).
--
--   * Rates: a rate starting in the past changes every day from its start to the next rate. It is now refused while
--     any of those days is in a closed month that is not reopened ("Reopen <month> first"), and when it is allowed
--     (the owner reopened the month) the month lock records it with the other changes after closing and tells the
--     accountant, as for any other change (bm.month_guard on pay_rates, area pay).
--   * Settings: overtime (on/off, after how many hours, multiplier) and the on-time tolerance used to round paid time
--     were read as they are now, so changing them rewrote every past month. Each change is now kept with the day it
--     starts (the station's current business day), and pay uses the settings in force then: the on-time tolerance of
--     each day, and for overtime the settings in force on the week's Monday (a change made mid-week counts from the
--     next Monday, so one week is never paid under two rules). Before a station's first change, the settings it has
--     now apply to the past, as before.
-- Append-only: bm.pay_compute's body is replaced (same signature and result); other functions are patched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.pay_policy_history (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  effective_from date NOT NULL,
  overtime_enabled boolean NOT NULL,
  overtime_after_hours numeric(5,2) NOT NULL,
  overtime_multiplier numeric(4,2) NOT NULL,
  on_time_minutes smallint NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, effective_from),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.pay_policy_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.pay_policy_history FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.pay_policy_history TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.pay_policy_history FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.pay_policy_history TO bm_queue_executor;

-- The settings as they are now (defaults when none are saved).
CREATE FUNCTION bm.pay_policy_now(t uuid, loc uuid) RETURNS TABLE(overtime_enabled boolean, overtime_after_hours numeric, overtime_multiplier numeric, on_time_minutes integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(p.overtime_enabled, false), COALESCE(p.overtime_after_hours, 40), COALESCE(p.overtime_multiplier, 1.5),
         (SELECT h.on_time_minutes FROM bm.hours_settings_of(t, loc) h)
    FROM (SELECT 1) one LEFT JOIN bm.location_pay_settings p ON p.tenant_id = t AND p.location_id = loc
$function$;
ALTER FUNCTION bm.pay_policy_now(uuid, uuid) OWNER TO bm_queue_executor;

-- The settings in force on a day.
CREATE FUNCTION bm.pay_policy_on(t uuid, loc uuid, d date) RETURNS TABLE(overtime_enabled boolean, overtime_after_hours numeric, overtime_multiplier numeric, on_time_minutes integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT * FROM (
    SELECT h.overtime_enabled, h.overtime_after_hours, h.overtime_multiplier, h.on_time_minutes::integer FROM bm.pay_policy_history h
     WHERE h.tenant_id = t AND h.location_id = loc AND h.effective_from <= d ORDER BY h.effective_from DESC LIMIT 1) kept
  UNION ALL
  SELECT * FROM bm.pay_policy_now(t, loc)
   WHERE NOT EXISTS (SELECT 1 FROM bm.pay_policy_history h WHERE h.tenant_id = t AND h.location_id = loc AND h.effective_from <= d)
$function$;
ALTER FUNCTION bm.pay_policy_on(uuid, uuid, date) OWNER TO bm_queue_executor;

-- Before a settings change: keep what applied until now (once), so the change starts today.
CREATE FUNCTION bm.pay_policy_before(t uuid, loc uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bm.pay_policy_history h WHERE h.tenant_id = t AND h.location_id = loc) THEN
    INSERT INTO bm.pay_policy_history (tenant_id, location_id, effective_from, overtime_enabled, overtime_after_hours, overtime_multiplier, on_time_minutes)
    SELECT t, loc, '-infinity', n.overtime_enabled, n.overtime_after_hours, n.overtime_multiplier, n.on_time_minutes FROM bm.pay_policy_now(t, loc) n;
  END IF;
END $function$;
ALTER FUNCTION bm.pay_policy_before(uuid, uuid) OWNER TO bm_queue_executor;

-- After a settings change: the new settings start on the station's current business day.
CREATE FUNCTION bm.pay_policy_after(t uuid, loc uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE today date; n record;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date INTO today FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc;
  SELECT * INTO n FROM bm.pay_policy_now(t, loc);
  IF EXISTS (SELECT 1 FROM bm.pay_policy_on(t, loc, today) p WHERE (p.overtime_enabled, p.overtime_after_hours, p.overtime_multiplier, p.on_time_minutes)
               IS NOT DISTINCT FROM (n.overtime_enabled, n.overtime_after_hours, n.overtime_multiplier, n.on_time_minutes)) THEN RETURN; END IF;
  INSERT INTO bm.pay_policy_history (tenant_id, location_id, effective_from, overtime_enabled, overtime_after_hours, overtime_multiplier, on_time_minutes)
  VALUES (t, loc, today, n.overtime_enabled, n.overtime_after_hours, n.overtime_multiplier, n.on_time_minutes)
  ON CONFLICT (tenant_id, location_id, effective_from) DO UPDATE
     SET overtime_enabled = EXCLUDED.overtime_enabled, overtime_after_hours = EXCLUDED.overtime_after_hours,
         overtime_multiplier = EXCLUDED.overtime_multiplier, on_time_minutes = EXCLUDED.on_time_minutes, recorded_at = clock_timestamp();
END $function$;
ALTER FUNCTION bm.pay_policy_after(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_policy_now(uuid, uuid), bm.pay_policy_on(uuid, uuid, date), bm.pay_policy_before(uuid, uuid), bm.pay_policy_after(uuid, uuid) FROM PUBLIC;

-- The two settings saves keep their history.
DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    ['bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)', '  INSERT INTO bm.location_pay_settings AS p',
     E'  PERFORM bm.pay_policy_before(s.t_id, loc);\n  INSERT INTO bm.location_pay_settings AS p'],
    ['bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)', '  IF rate_managers IS NOT NULL THEN',
     E'  PERFORM bm.pay_policy_after(s.t_id, loc);\n  IF rate_managers IS NOT NULL THEN'],
    ['bm.pay_set_rate(uuid,uuid,numeric,date)', '  INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)',
     $a$  -- A rate starting in the past changes every day up to the next rate: no closed month in that span may change
  -- unless it is reopened (audit FIN-C).
  DECLARE m date; until date;
  BEGIN
    SELECT min(r.effective_from) - 1 INTO until FROM bm.pay_rates r
     WHERE r.tenant_id = s.t_id AND r.employee_location_assignment_id = rel AND r.effective_from > pay_set_rate.effective_from;
    FOR m IN SELECT g::date FROM generate_series(date_trunc('month', pay_set_rate.effective_from), date_trunc('month', LEAST(COALESCE(until, 'infinity'::date), statement_timestamp()::date)), interval '1 month') g LOOP
      IF bm.month_is_closed(s.t_id, e.location_id, m) AND bm.month_open_reopening(s.t_id, e.location_id, m) IS NULL THEN
        RAISE EXCEPTION 'closed month' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_rate_closed_month', DETAIL = to_char(m, 'FMMonth YYYY');
      END IF;
    END LOOP;
  END;
  INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

-- The hours settings save (on-time tolerance) keeps its history too.
DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    [E'  IF cur IS NULL THEN\n    INSERT INTO bm.location_hours_settings', E'  PERFORM bm.pay_policy_before(c.tenant_id, loc);\n  IF cur IS NULL THEN\n    INSERT INTO bm.location_hours_settings'],
    ['  RETURN bm.hours_settings_json(c.tenant_id, loc);', E'  PERFORM bm.pay_policy_after(c.tenant_id, loc);\n  RETURN bm.hours_settings_json(c.tenant_id, loc);']];
BEGIN
  body := pg_get_functiondef('bm.hours_settings_save(uuid,uuid,integer,integer,integer,integer)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    n := (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected hours_settings_save definition (% matches): %', n, spec[1]; END IF;
    body := replace(body, spec[1], spec[2]);
  END LOOP;
  EXECUTE body;
  ALTER FUNCTION bm.hours_settings_save(uuid,uuid,integer,integer,integer,integer) OWNER TO bm_queue_executor;
END $patch$;

-- A rate in a reopened month is recorded with the month's other changes.
CREATE TRIGGER month_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.pay_rates
  FOR EACH ROW EXECUTE FUNCTION bm.month_guard('col:effective_from', 'location_id', 'created_by', 'pay');

-- Pay uses the settings in force on each day (on-time) and on each week's Monday (overtime).
CREATE OR REPLACE FUNCTION bm.pay_compute(t uuid, rel uuid, from_date date, through_date date)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH place AS (
    SELECT e.location_id, l.timezone, l.currency, l.currency_precision,
           e.location_id AS loc
      FROM bm.employee_location_assignments e
      JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
     WHERE e.tenant_id = t AND e.id = rel
  ), span AS (
    -- Every whole Monday-to-Sunday week the asked-for dates touch.
    SELECT (from_date - (EXTRACT(ISODOW FROM from_date)::integer - 1)) AS wf, (through_date + (7 - EXTRACT(ISODOW FROM through_date)::integer)) AS wt
  ), logs AS (
    SELECT (v.starts_at AT TIME ZONE place.timezone)::date AS day,
           bm.hours_paid_seconds(v.planned_start, v.planned_end, v.starts_at, v.ends_at,
             COALESCE((SELECT sum(EXTRACT(EPOCH FROM b.ends_at - b.starts_at)) FROM bm.time_log_breaks b
                        WHERE b.tenant_id = t AND b.time_log_revision_id = v.id), 0)::numeric,
             (SELECT p.on_time_minutes FROM bm.pay_policy_on(t, place.loc, (v.starts_at AT TIME ZONE place.timezone)::date) p)) AS secs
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
    -- Overtime under the settings in force on the week's Monday.
    SELECT r.day, r.secs, r.rate,
           CASE WHEN w.overtime_enabled THEN GREATEST(0, LEAST(r.secs, r.before_secs + r.secs - w.overtime_after_hours * 3600)) ELSE 0 END AS ot_secs,
           CASE WHEN r.week_secs > 0 THEN r.week_rate_secs / r.week_secs ELSE 0 END AS week_rate,
           w.overtime_multiplier AS ot_mult
      FROM ranked r CROSS JOIN place CROSS JOIN LATERAL bm.pay_policy_on(t, place.loc, r.week) w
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
