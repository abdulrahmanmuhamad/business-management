-- Pay redesign (owner, 14 Nov 2026).
--  * Pay is worked out on its own: paid hours (migration 141's rule: scheduled time within the location's on-time
--    minutes) × the person's hourly rate at that location, per pay period. A pay period ends on the pay day
--    (weekly paid Thursday = Friday to Thursday). Overtime is added only where the location turns it on.
--  * Each person has a pay schedule (weekly, every 2 weeks, twice a month, monthly); a location can keep a usual one
--    that applies to everyone there without their own. Rates start on a date and earlier days keep the old rate.
--  * Rates: the owner (and partners) set any; a manager only at a location where the owner ticked them. Employees read
--    only their own rate.
--  * Paying someone records one Payroll payout (photo required) and applies it to the pay period in one step, for the
--    whole amount due or part of it. The owner can also take money back for an advance out of that pay.
--  * Advances are the owner's: requests, approval, and money paid back with its date (handed back or taken out of pay).
--  * A Payroll payout photo can now be opened by that location's managers with Payroll view too (owner, 14 Nov 2026).
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_pay_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  overtime_enabled boolean NOT NULL DEFAULT false,
  overtime_after_hours numeric(5,2) NOT NULL DEFAULT 40 CHECK (overtime_after_hours > 0 AND overtime_after_hours <= 168),
  overtime_multiplier numeric(4,2) NOT NULL DEFAULT 1.5 CHECK (overtime_multiplier >= 1 AND overtime_multiplier <= 3),
  default_frequency text CHECK (default_frequency IN ('weekly','biweekly','semimonthly','monthly')),
  default_pay_weekday smallint CHECK (default_pay_weekday BETWEEN 1 AND 7),
  default_anchor date,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.location_rate_managers (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  granted_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  granted_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.pay_schedules (
  tenant_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  location_id uuid NOT NULL,
  frequency text NOT NULL CHECK (frequency IN ('weekly','biweekly','semimonthly','monthly')),
  pay_weekday smallint CHECK (pay_weekday BETWEEN 1 AND 7),
  anchor_date date,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, employee_location_assignment_id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((frequency IN ('weekly','biweekly')) = (pay_weekday IS NOT NULL)),
  CHECK ((frequency = 'biweekly') = (anchor_date IS NOT NULL))
);

CREATE TABLE bm.pay_rates (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  hourly_rate numeric(12,4) NOT NULL CHECK (hourly_rate >= 0 AND hourly_rate < 100000),
  effective_from date NOT NULL,
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);
CREATE INDEX pay_rates_lookup ON bm.pay_rates (tenant_id, employee_location_assignment_id, effective_from DESC, created_at DESC);
CREATE TRIGGER pay_rates_immutable BEFORE UPDATE OR DELETE ON bm.pay_rates
  FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

ALTER TABLE bm.payroll_advance_repayments
  ADD COLUMN how text NOT NULL DEFAULT 'cash' CHECK (how IN ('cash','pay')),
  ADD COLUMN pay_period_id uuid,
  ADD COLUMN note text CHECK (note IS NULL OR length(note) <= 400),
  ADD CONSTRAINT payroll_advance_repayments_pay_period_fk FOREIGN KEY (tenant_id, pay_period_id)
    REFERENCES bm.employee_location_paydays(tenant_id, id) ON DELETE RESTRICT;

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['location_pay_settings','location_rate_managers','pay_schedules','pay_rates'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.location_pay_settings, bm.pay_schedules TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.location_rate_managers TO bm_queue_executor;
GRANT DELETE ON bm.pay_schedules TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.pay_rates TO bm_queue_executor;

-- Earlier rates move over: each starts on its local start date (the latest one wins on a shared date).
INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by, created_at)
SELECT r.tenant_id, r.id, r.location_id, r.employee_location_assignment_id, r.hourly_rate,
       (r.effective_from AT TIME ZONE l.timezone)::date, r.created_by_actor_id, r.created_at
  FROM bm.employee_location_rates r
  JOIN bm.locations l ON l.tenant_id = r.tenant_id AND l.id = r.location_id;

-- The pay period holding a date. It ends on the pay day: weekly / every two weeks on the pay weekday (every two weeks
-- counted from a known pay day), twice a month on the 15th and the last day, monthly on the last day.
CREATE FUNCTION bm.pay_period_bounds(frequency text, pay_weekday smallint, anchor date, d date,
  OUT period_start date, OUT period_end date)
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
DECLARE k integer;
BEGIN
  IF frequency = 'weekly' THEN
    period_end := d + ((pay_weekday - EXTRACT(ISODOW FROM d)::integer + 7) % 7);
    period_start := period_end - 6;
  ELSIF frequency = 'biweekly' THEN
    k := ceil((d - anchor)::numeric / 14)::integer;
    period_end := anchor + 14 * k;
    period_start := period_end - 13;
  ELSIF frequency = 'semimonthly' THEN
    IF EXTRACT(DAY FROM d) <= 15 THEN
      period_start := date_trunc('month', d)::date; period_end := period_start + 14;
    ELSE
      period_start := date_trunc('month', d)::date + 15; period_end := (date_trunc('month', d) + interval '1 month - 1 day')::date;
    END IF;
  ELSIF frequency = 'monthly' THEN
    period_start := date_trunc('month', d)::date; period_end := (date_trunc('month', d) + interval '1 month - 1 day')::date;
  END IF;
END $function$;

-- A person's pay schedule: their own, else their location's usual one, else none.
CREATE FUNCTION bm.pay_schedule_of(t uuid, rel uuid,
  OUT frequency text, OUT pay_weekday smallint, OUT anchor date, OUT source text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(s.frequency, d.default_frequency), CASE WHEN s.frequency IS NOT NULL THEN s.pay_weekday ELSE d.default_pay_weekday END,
         CASE WHEN s.frequency IS NOT NULL THEN s.anchor_date ELSE d.default_anchor END,
         CASE WHEN s.frequency IS NOT NULL THEN 'own' WHEN d.default_frequency IS NOT NULL THEN 'location' END
    FROM bm.employee_location_assignments e
    LEFT JOIN bm.pay_schedules s ON s.tenant_id = e.tenant_id AND s.employee_location_assignment_id = e.id
    LEFT JOIN bm.location_pay_settings d ON d.tenant_id = e.tenant_id AND d.location_id = e.location_id
   WHERE e.tenant_id = t AND e.id = rel
$function$;

CREATE FUNCTION bm.pay_rate_on(t uuid, rel uuid, d date) RETURNS numeric
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT r.hourly_rate FROM bm.pay_rates r
   WHERE r.tenant_id = t AND r.employee_location_assignment_id = rel AND r.effective_from <= d
   ORDER BY r.effective_from DESC, r.created_at DESC, r.id DESC LIMIT 1
$function$;

-- Days worked between two local dates (by the start of each time record), hours × rate, and overtime per 7-day block
-- counted from the first date. Amounts are in minor units (cents), rounded once at the end.
CREATE FUNCTION bm.pay_compute(t uuid, rel uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH place AS (
    SELECT e.location_id, l.timezone, l.currency, l.currency_precision,
           (SELECT s.on_time_minutes FROM bm.hours_settings_of(t, e.location_id) s) AS thr,
           COALESCE(p.overtime_enabled, false) AS ot, COALESCE(p.overtime_after_hours, 40) AS ot_after, COALESCE(p.overtime_multiplier, 1.5) AS ot_mult
      FROM bm.employee_location_assignments e
      JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      LEFT JOIN bm.location_pay_settings p ON p.tenant_id = e.tenant_id AND p.location_id = e.location_id
     WHERE e.tenant_id = t AND e.id = rel
  ), logs AS (
    SELECT (v.starts_at AT TIME ZONE place.timezone)::date AS day,
           bm.hours_paid_seconds(v.planned_start, v.planned_end, v.starts_at, v.ends_at,
             COALESCE((SELECT sum(EXTRACT(EPOCH FROM b.ends_at - b.starts_at)) FROM bm.time_log_breaks b
                        WHERE b.tenant_id = t AND b.time_log_revision_id = v.id), 0)::numeric, place.thr) AS secs
      FROM place
      JOIN bm.time_logs g ON g.tenant_id = t AND g.employee_location_assignment_id = rel AND g.current_state = 'active'
      JOIN bm.time_log_revisions v ON v.tenant_id = t AND v.id = g.current_revision_id AND v.state = 'active'
     WHERE (v.starts_at AT TIME ZONE place.timezone)::date BETWEEN from_date AND through_date
  ), days AS (
    SELECT day, floor(sum(secs)) AS secs, bm.pay_rate_on(t, rel, day) AS rate, (day - from_date) / 7 AS block
      FROM logs GROUP BY day
  ), blocks AS (
    SELECT block, sum(secs) AS secs, sum(secs * COALESCE(rate, 0)) AS amount_rate_secs FROM days GROUP BY block
  ), overtime AS (
    SELECT COALESCE(sum(GREATEST(0, b.secs - place.ot_after * 3600)), 0) AS secs,
           COALESCE(sum(CASE WHEN b.secs > place.ot_after * 3600 AND b.secs > 0
                             THEN (b.secs - place.ot_after * 3600) * (b.amount_rate_secs / b.secs) * (place.ot_mult - 1) ELSE 0 END), 0) AS premium_rate_secs
      FROM blocks b, place WHERE place.ot
  )
  SELECT jsonb_build_object(
    'from', to_char(from_date, 'YYYY-MM-DD'), 'through', to_char(through_date, 'YYYY-MM-DD'),
    'paid_seconds', COALESCE((SELECT sum(secs) FROM days), 0)::bigint::text,
    'overtime_seconds', COALESCE((SELECT secs FROM overtime), 0)::bigint::text,
    'rate_missing', EXISTS (SELECT 1 FROM days WHERE rate IS NULL),
    'earned_minor', bm.payroll_round_fractional_minor_units(
      (COALESCE((SELECT sum(secs * COALESCE(rate, 0)) FROM days), 0) + COALESCE((SELECT premium_rate_secs FROM overtime), 0))
        * power(10::numeric, (SELECT currency_precision FROM place)) / 3600)::text,
    'currency', (SELECT currency FROM place),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('date', to_char(day, 'YYYY-MM-DD'), 'paid_seconds', secs::bigint::text,
        'rate', CASE WHEN rate IS NULL THEN NULL ELSE rate::text END,
        'earned_minor', bm.payroll_round_fractional_minor_units(secs * COALESCE(rate, 0) * power(10::numeric, (SELECT currency_precision FROM place)) / 3600)::text)
        ORDER BY day) FROM days), '[]'::jsonb))
$function$;

-- What was paid toward one pay period: payments applied to it (or to a shorter period inside it, after a schedule
-- change), plus money taken back for an advance out of it.
CREATE FUNCTION bm.pay_paid_for(t uuid, rel uuid, p_start date, p_end date) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT sum(a.amount_minor_units) FROM bm.payroll_payment_allocations a
                     JOIN bm.employee_location_paydays p ON p.tenant_id = a.tenant_id AND p.id = a.pay_period_id
                    WHERE a.tenant_id = t AND a.employee_location_assignment_id = rel AND a.status = 'active'
                      AND p.period_start >= p_start AND p.period_end <= p_end), 0)
       + COALESCE((SELECT sum(r.amount_minor_units) FROM bm.payroll_advance_repayments r
                     JOIN bm.employee_location_paydays p ON p.tenant_id = r.tenant_id AND p.id = r.pay_period_id
                    WHERE r.tenant_id = t AND r.reversed_at IS NULL AND p.employee_location_assignment_id = rel
                      AND p.period_start >= p_start AND p.period_end <= p_end), 0)
$function$;

-- An advance: given = the approved amount; left = given minus money paid back (not reversed).
CREATE FUNCTION bm.pay_advance_json(t uuid, a bm.payroll_advances) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', a.id, 'version', a.version, 'employee_location_id', a.employee_location_assignment_id,
    'location_id', a.location_id, 'state', a.state, 'requested_minor', a.requested_amount_minor_units::text,
    'given_minor', COALESCE(a.approved_amount_minor_units, 0)::text,
    'repaid_minor', COALESCE((SELECT sum(r.amount_minor_units) FROM bm.payroll_advance_repayments r
                               WHERE r.tenant_id = t AND r.advance_id = a.id AND r.reversed_at IS NULL), 0)::text,
    'left_minor', GREATEST(0, COALESCE(a.approved_amount_minor_units, 0) - COALESCE((SELECT sum(r.amount_minor_units)
                    FROM bm.payroll_advance_repayments r WHERE r.tenant_id = t AND r.advance_id = a.id AND r.reversed_at IS NULL), 0))::text,
    'requested_date', to_char(a.requested_date, 'YYYY-MM-DD'),
    'decided_at', CASE WHEN a.decided_at IS NULL THEN NULL ELSE bm.operations_utc_text(a.decided_at) END,
    'reason', (SELECT v.reason FROM bm.payroll_advance_revisions v WHERE v.tenant_id = t AND v.advance_id = a.id ORDER BY v.version LIMIT 1),
    'name', (SELECT u.name FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id
              WHERE m.tenant_id = t AND m.id = a.subject_membership_id),
    'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = t AND l.id = a.location_id),
    'repayments', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', r.id, 'amount_minor', r.amount_minor_units::text,
        'date', bm.operations_utc_text(r.actual_repayment_at), 'how', r.how, 'note', r.note) ORDER BY r.actual_repayment_at)
        FROM bm.payroll_advance_repayments r WHERE r.tenant_id = t AND r.advance_id = a.id AND r.reversed_at IS NULL), '[]'::jsonb))
$function$;

-- Who may do what with pay at each active location the person can see pay at.
CREATE FUNCTION bm.pay_scope(session_id uuid)
RETURNS TABLE (t_id uuid, a_id uuid, m_id uuid, is_owner boolean, loc_id uuid, loc_name text, loc_tz text,
  can_pay boolean, can_rate boolean, can_settings boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l record; owner boolean;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL OR
     c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'team pay unavailable' USING ERRCODE = 'BM404';
  END IF;
  owner := c.membership_role IN ('primary_owner', 'partner');
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  FOR l IN SELECT x.id, x.name, x.timezone FROM bm.locations x
            WHERE x.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, x.id, statement_timestamp())
            ORDER BY lower(x.name), x.id LOOP
    CONTINUE WHEN NOT bm.payroll_has_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, l.id, 'view');
    RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, owner, l.id, l.name, l.timezone,
      bm.payroll_has_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, l.id, 'create'),
      owner OR EXISTS (SELECT 1 FROM bm.location_rate_managers r WHERE r.tenant_id = c.tenant_id AND r.location_id = l.id AND r.membership_id = c.membership_id),
      owner OR COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, l.id,
        'settings', ARRAY['operations.*']::text[], true, statement_timestamp())->>'allowed')::boolean, false);
  END LOOP;
END $function$;

-- One pay row: a person at a location, for one pay period (or a date range when period_end is null and mode = range).
CREATE FUNCTION bm.pay_row(t uuid, rel uuid, from_date date, through_date date, is_period boolean, show_rate boolean, show_advances boolean)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH base AS (
    SELECT e.id, e.location_id, l.name AS location_name, l.timezone, u.name AS person,
           (SELECT to_jsonb(s) FROM bm.pay_schedule_of(t, rel) s) AS schedule,
           bm.pay_compute(t, rel, from_date, through_date) AS calc,
           bm.pay_rate_on(t, rel, LEAST(through_date, (statement_timestamp() AT TIME ZONE l.timezone)::date)) AS rate
      FROM bm.employee_location_assignments e
      JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
      JOIN bm.tenant_memberships m ON m.tenant_id = e.tenant_id AND m.id = e.employee_membership_id
      JOIN bm_auth.users u ON u.id = m.user_id
     WHERE e.tenant_id = t AND e.id = rel
  ), money AS (
    SELECT base.*, (calc->>'earned_minor')::bigint AS earned,
           CASE WHEN is_period THEN bm.pay_paid_for(t, rel, from_date, through_date)
                ELSE COALESCE((SELECT sum(a.amount_minor_units) FROM bm.payroll_payment_allocations a
                                WHERE a.tenant_id = t AND a.employee_location_assignment_id = rel AND a.status = 'active' AND a.pay_period_id IS NOT NULL
                                  AND (a.recorded_at AT TIME ZONE base.timezone)::date BETWEEN from_date AND through_date), 0) END AS paid
      FROM base
  )
  SELECT jsonb_build_object('employee_location_id', id, 'location_id', location_id, 'location_name', location_name, 'timezone', timezone,
    'name', person, 'schedule', CASE WHEN schedule->>'frequency' IS NULL THEN NULL ELSE schedule END,
    'period_start', to_char(from_date, 'YYYY-MM-DD'), 'period_end', to_char(through_date, 'YYYY-MM-DD'), 'is_period', is_period,
    'rate', CASE WHEN NOT show_rate OR rate IS NULL THEN NULL ELSE rate::text END, 'has_rate', rate IS NOT NULL,
    'paid_seconds', calc->'paid_seconds', 'overtime_seconds', calc->'overtime_seconds', 'rate_missing', calc->'rate_missing',
    'currency', calc->'currency', 'earned_minor', earned::text, 'paid_minor', paid::text,
    'due_minor', GREATEST(0, earned - paid)::text,
    'status', CASE WHEN (calc->>'rate_missing')::boolean THEN 'needs_rate'
                   WHEN is_period AND schedule->>'frequency' IS NULL THEN 'needs_schedule'
                   WHEN (calc->>'paid_seconds')::bigint = 0 AND paid = 0 THEN
                     CASE WHEN rate IS NULL AND through_date >= (statement_timestamp() AT TIME ZONE timezone)::date THEN 'needs_rate' ELSE 'nothing' END
                   WHEN earned = 0 AND paid = 0 THEN 'nothing'
                   WHEN paid >= earned THEN 'paid' WHEN paid > 0 THEN 'part_paid' ELSE 'not_paid' END,
    'advance_left_minor', CASE WHEN show_advances THEN COALESCE((SELECT sum(GREATEST(0, COALESCE(a.approved_amount_minor_units, 0) -
        COALESCE((SELECT sum(r.amount_minor_units) FROM bm.payroll_advance_repayments r WHERE r.tenant_id = t AND r.advance_id = a.id AND r.reversed_at IS NULL), 0)))
        FROM bm.payroll_advances a WHERE a.tenant_id = t AND a.employee_location_assignment_id = rel AND a.state = 'approved'), 0)::text END)
    FROM money
$function$;

-- Team pay. mode: payday (pay periods whose pay day falls between from and through), current (the period holding
-- from), last (the one before it), range (hours and pay between from and through, no periods).
CREATE FUNCTION bm.pay_team(session_id uuid, requested_location uuid, mode text, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; e record; sched record; bounds record; rows jsonb := '[]'::jsonb; places jsonb := '[]'::jsonb; owner boolean := false;
  d date; seen date[];
BEGIN
  IF mode NOT IN ('payday', 'current', 'last', 'range') OR from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid pay period' USING ERRCODE = 'BM422';
  END IF;
  FOR s IN SELECT * FROM bm.pay_scope(session_id) LOOP
    owner := s.is_owner;
    CONTINUE WHEN requested_location IS NOT NULL AND s.loc_id <> requested_location;
    places := places || jsonb_build_array(jsonb_build_object('id', s.loc_id, 'name', s.loc_name, 'timezone', s.loc_tz,
      'can_pay', s.can_pay, 'can_rate', s.can_rate, 'can_settings', s.can_settings));
    FOR e IN SELECT x.id FROM bm.employee_location_assignments x
              WHERE x.tenant_id = s.t_id AND x.location_id = s.loc_id
                AND (x.status = 'active' OR EXISTS (SELECT 1 FROM bm.time_logs g WHERE g.tenant_id = s.t_id AND g.employee_location_assignment_id = x.id
                       AND g.current_state = 'active' AND g.created_at > statement_timestamp() - interval '62 days'))
                AND EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = x.tenant_id AND m.id = x.employee_membership_id AND m.role <> 'primary_owner') LOOP
      SELECT * INTO sched FROM bm.pay_schedule_of(s.t_id, e.id);
      IF mode = 'range' OR sched.frequency IS NULL THEN
        rows := rows || jsonb_build_array(bm.pay_row(s.t_id, e.id, from_date, through_date, false, s.can_rate, s.is_owner)
          || CASE WHEN mode <> 'range' THEN jsonb_build_object('status', 'needs_schedule') ELSE '{}'::jsonb END);
      ELSIF mode = 'payday' THEN
        seen := ARRAY[]::date[]; d := from_date;
        WHILE d <= through_date LOOP
          SELECT * INTO bounds FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, d);
          IF bounds.period_end BETWEEN from_date AND through_date AND NOT bounds.period_end = ANY(seen) THEN
            seen := seen || bounds.period_end;
            rows := rows || jsonb_build_array(bm.pay_row(s.t_id, e.id, bounds.period_start, bounds.period_end, true, s.can_rate, s.is_owner));
          END IF;
          d := bounds.period_end + 1;
        END LOOP;
      ELSE
        SELECT * INTO bounds FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, from_date);
        IF mode = 'last' THEN SELECT * INTO bounds FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, bounds.period_start - 1); END IF;
        rows := rows || jsonb_build_array(bm.pay_row(s.t_id, e.id, bounds.period_start, bounds.period_end, true, s.can_rate, s.is_owner));
      END IF;
    END LOOP;
  END LOOP;
  IF requested_location IS NOT NULL AND jsonb_array_length(places) = 0 THEN
    RAISE EXCEPTION 'team pay unavailable' USING ERRCODE = 'BM404';
  END IF;
  RETURN jsonb_build_object('owner', owner, 'mode', mode, 'from', to_char(from_date, 'YYYY-MM-DD'), 'through', to_char(through_date, 'YYYY-MM-DD'),
    'locations', places, 'rows', COALESCE((SELECT jsonb_agg(r ORDER BY lower(r->>'name'), lower(r->>'location_name'), r->>'period_end') FROM jsonb_array_elements(rows) r), '[]'::jsonb));
END $function$;

-- One person's pay period in detail: days, payments, advances (owner only), rates (when the person may see them).
CREATE FUNCTION bm.pay_person(session_id uuid, rel uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; e record; calc jsonb;
BEGIN
  SELECT x.* INTO e FROM bm.employee_location_assignments x
    JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid pay period' USING ERRCODE = 'BM422';
  END IF;
  calc := bm.pay_compute(s.t_id, rel, from_date, through_date);
  RETURN jsonb_build_object(
    'row', bm.pay_row(s.t_id, rel, from_date, through_date, true, s.can_rate, s.is_owner),
    'days', calc->'days', 'can_pay', s.can_pay, 'can_rate', s.can_rate, 'owner', s.is_owner,
    'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', 'payment', 'amount_minor', a.amount_minor_units::text,
        'at', bm.operations_utc_text(a.recorded_at), 'method', pr.method, 'check_number', pr.check_number,
        'recorded_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = a.recorded_by_actor_id),
        'evidence_ids', COALESCE((SELECT jsonb_agg(link.evidence_id ORDER BY link.evidence_id) FROM bm.operation_revision_evidence link
          WHERE link.tenant_id = a.tenant_id AND link.operation_revision_id = rec.current_revision_id), '[]'::jsonb)) ORDER BY a.recorded_at)
      FROM bm.payroll_payment_allocations a
      JOIN bm.employee_location_paydays p ON p.tenant_id = a.tenant_id AND p.id = a.pay_period_id
      JOIN bm.operation_records rec ON rec.tenant_id = a.tenant_id AND rec.id = a.payout_record_id
      JOIN bm.payout_revisions pr ON pr.tenant_id = rec.tenant_id AND pr.operation_revision_id = rec.current_revision_id
     WHERE a.tenant_id = s.t_id AND a.employee_location_assignment_id = rel AND a.status = 'active'
       AND p.period_start >= from_date AND p.period_end <= through_date), '[]'::jsonb)
     || COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', 'advance', 'amount_minor', r.amount_minor_units::text,
        'at', bm.operations_utc_text(r.recorded_at), 'method', 'Advance repaid', 'check_number', NULL,
        'recorded_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = r.recorded_by_actor_id), 'evidence_ids', '[]'::jsonb) ORDER BY r.recorded_at)
      FROM bm.payroll_advance_repayments r JOIN bm.employee_location_paydays p ON p.tenant_id = r.tenant_id AND p.id = r.pay_period_id
     WHERE s.is_owner AND r.tenant_id = s.t_id AND r.reversed_at IS NULL AND p.employee_location_assignment_id = rel
       AND p.period_start >= from_date AND p.period_end <= through_date), '[]'::jsonb),
    'advances', CASE WHEN s.is_owner THEN COALESCE((SELECT jsonb_agg(bm.pay_advance_json(s.t_id, a) ORDER BY a.requested_date DESC)
      FROM bm.payroll_advances a WHERE a.tenant_id = s.t_id AND a.employee_location_assignment_id = rel AND a.state IN ('requested','approved')), '[]'::jsonb) END,
    'rates', CASE WHEN s.can_rate THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('rate', r.hourly_rate::text,
      'effective_from', to_char(r.effective_from, 'YYYY-MM-DD')) ORDER BY r.effective_from DESC, r.created_at DESC)
      FROM bm.pay_rates r WHERE r.tenant_id = s.t_id AND r.employee_location_assignment_id = rel), '[]'::jsonb) END,
    'own_schedule', (SELECT jsonb_build_object('frequency', p.frequency, 'pay_weekday', p.pay_weekday, 'anchor', p.anchor_date)
      FROM bm.pay_schedules p WHERE p.tenant_id = s.t_id AND p.employee_location_assignment_id = rel));
END $function$;

-- Pay someone: one Payroll payout (with its photo) applied to the pay period, for all that is due or part of it. The
-- owner may also take money back for an advance out of this pay.
CREATE FUNCTION bm.pay_record(session_id uuid, rel uuid, from_date date, through_date date, amount_minor bigint, method text,
  check_number text, evidence_ids uuid[], advance uuid, advance_minor bigint, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; e record; replay record; due bigint; period uuid; payout jsonb; adv bm.payroll_advances%ROWTYPE; left_minor bigint;
  offset_minutes smallint; result jsonb; label text;
BEGIN
  IF command_key IS NULL OR length(command_key) NOT BETWEEN 8 AND 200 OR amount_minor IS NULL OR amount_minor < 0 OR
     COALESCE(advance_minor, 0) < 0 OR amount_minor + COALESCE(advance_minor, 0) <= 0 OR (advance IS NULL) <> (COALESCE(advance_minor, 0) = 0) OR
     (amount_minor > 0 AND (method NOT IN ('Cash', 'Check') OR cardinality(COALESCE(evidence_ids, ARRAY[]::uuid[])) < 1)) OR
     (method = 'Check' AND amount_minor > 0 AND NULLIF(btrim(COALESCE(check_number, '')), '') IS NULL) OR
     from_date IS NULL OR through_date IS NULL OR through_date < from_date THEN
    RAISE EXCEPTION 'invalid payment' USING ERRCODE = 'BM422';
  END IF;
  SELECT x.* INTO e FROM bm.employee_location_assignments x
    JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
  IF NOT FOUND OR NOT s.can_pay THEN RAISE EXCEPTION 'paying not authorized' USING ERRCODE = 'BM403'; END IF;
  IF advance IS NOT NULL AND NOT s.is_owner THEN RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(s.t_id, s.a_id, 'payroll.pay.record', command_key,
    jsonb_build_object('rel', rel, 'from', from_date, 'through', through_date, 'amount', amount_minor, 'method', method,
      'check_number', check_number, 'evidence_ids', to_jsonb(evidence_ids), 'advance', advance, 'advance_minor', advance_minor));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pay:' || rel::text, 0));
  due := GREATEST(0, (bm.pay_compute(s.t_id, rel, from_date, through_date)->>'earned_minor')::bigint - bm.pay_paid_for(s.t_id, rel, from_date, through_date));
  IF amount_minor + COALESCE(advance_minor, 0) > due THEN
    RAISE EXCEPTION 'more than is due' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_more_than_due';
  END IF;
  SELECT p.id INTO period FROM bm.employee_location_paydays p
   WHERE p.tenant_id = s.t_id AND p.employee_location_assignment_id = rel AND p.period_start = from_date AND p.period_end = through_date
   ORDER BY p.created_at LIMIT 1;
  IF period IS NULL THEN
    period := gen_random_uuid();
    INSERT INTO bm.employee_location_paydays (tenant_id, id, location_id, employee_location_assignment_id, period_start, period_end,
      pay_date, workweek_policy_id, schedule_label, created_by_actor_id)
    VALUES (s.t_id, period, e.location_id, rel, from_date, through_date, through_date, NULL, 'Pay period', s.a_id);
  END IF;
  label := 'Pay ' || to_char(from_date, 'Mon FMDD') || ' – ' || to_char(through_date, 'Mon FMDD');
  IF amount_minor > 0 THEN
    offset_minutes := (EXTRACT(EPOCH FROM (statement_timestamp() AT TIME ZONE s.loc_tz) - (statement_timestamp() AT TIME ZONE 'UTC')) / 60)::smallint;
    payout := bm.create_payout(session_id, NULL, e.location_id, date_trunc('second', statement_timestamp()), offset_minutes, NULL, label,
      evidence_ids, method, 'Payroll', (SELECT l.currency FROM bm.locations l WHERE l.tenant_id = s.t_id AND l.id = e.location_id),
      amount_minor::text, NULL, NULL, NULL, CASE WHEN method = 'Check' THEN btrim(check_number) END, rel, command_key || ':payout');
    PERFORM bm.allocate_recorded_payment(session_id, NULL, e.location_id, rel, (payout->>'economicEventId')::uuid,
      (payout->>'version')::integer, amount_minor::text, payout->'amount'->>'currency', period, NULL, command_key || ':apply');
  END IF;
  IF advance IS NOT NULL THEN
    SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = s.t_id AND a.id = advance AND a.employee_location_assignment_id = rel FOR UPDATE;
    IF NOT FOUND OR adv.state <> 'approved' THEN RAISE EXCEPTION 'advance not open' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_not_open'; END IF;
    left_minor := (bm.pay_advance_json(s.t_id, adv)->>'left_minor')::bigint;
    IF advance_minor > left_minor THEN RAISE EXCEPTION 'more than the advance left' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_overage'; END IF;
    INSERT INTO bm.payroll_advance_repayments (tenant_id, id, location_id, advance_id, amount_minor_units, currency, actual_repayment_at,
      recorded_at, recorded_by_actor_id, how, pay_period_id, note)
    VALUES (s.t_id, gen_random_uuid(), adv.location_id, advance, advance_minor, adv.currency, statement_timestamp(), transaction_timestamp(),
      s.a_id, 'pay', period, label);
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.t_id, gen_random_uuid(), e.location_id, s.a_id, 'user', 'payroll.pay.recorded', 'employee_location_payday', period, 1,
    jsonb_build_object('employee_location_id', rel, 'amount_minor', amount_minor, 'advance_minor', COALESCE(advance_minor, 0),
      'period_start', from_date, 'period_end', through_date, 'actual_actor_id', s.a_id, 'tenant_id', s.t_id));
  result := jsonb_build_object('status', 'paid', 'row', bm.pay_row(s.t_id, rel, from_date, through_date, true, s.can_rate, s.is_owner));
  PERFORM bm.complete_operations_command(s.t_id, s.a_id, 'payroll.pay.record', command_key, result);
  RETURN result;
END $function$;

-- Set a rate from a date (owner, partner, or a manager the owner allowed at that location).
CREATE FUNCTION bm.pay_set_rate(session_id uuid, rel uuid, hourly_rate numeric, effective_from date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; e record;
BEGIN
  IF hourly_rate IS NULL OR hourly_rate < 0 OR hourly_rate >= 100000 OR effective_from IS NULL THEN
    RAISE EXCEPTION 'invalid rate' USING ERRCODE = 'BM422';
  END IF;
  SELECT x.* INTO e FROM bm.employee_location_assignments x
    JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
  IF NOT FOUND OR NOT s.can_rate THEN RAISE EXCEPTION 'rates not authorized' USING ERRCODE = 'BM403'; END IF;
  INSERT INTO bm.pay_rates (tenant_id, id, location_id, employee_location_assignment_id, hourly_rate, effective_from, created_by)
  VALUES (s.t_id, gen_random_uuid(), e.location_id, rel, round(hourly_rate, 4), effective_from, s.a_id);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.t_id, gen_random_uuid(), e.location_id, s.a_id, 'user', 'payroll.rate.set', 'employee_location', rel, 1,
    jsonb_build_object('hourly_rate', hourly_rate, 'effective_from', effective_from, 'actual_actor_id', s.a_id, 'tenant_id', s.t_id));
  RETURN jsonb_build_object('status', 'saved', 'rate', round(hourly_rate, 4)::text, 'effective_from', to_char(effective_from, 'YYYY-MM-DD'));
END $function$;

-- A person's own pay schedule, or back to their location's usual one (frequency null).
CREATE FUNCTION bm.pay_set_schedule(session_id uuid, rels uuid[], frequency text, pay_weekday smallint, anchor date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; e record; done integer := 0;
BEGIN
  IF rels IS NULL OR cardinality(rels) = 0 OR cardinality(rels) > 500 OR
     (frequency IS NOT NULL AND (frequency NOT IN ('weekly','biweekly','semimonthly','monthly') OR
       (frequency IN ('weekly','biweekly')) <> (pay_weekday IS NOT NULL) OR (frequency = 'biweekly') <> (anchor IS NOT NULL) OR
       (frequency = 'biweekly' AND EXTRACT(ISODOW FROM anchor)::smallint <> pay_weekday))) THEN
    RAISE EXCEPTION 'invalid pay schedule' USING ERRCODE = 'BM422';
  END IF;
  FOR e IN SELECT x.* FROM bm.employee_location_assignments x
             JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = ANY(rels) LOOP
    SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
    IF NOT FOUND OR NOT s.can_rate THEN RAISE EXCEPTION 'pay setup not authorized' USING ERRCODE = 'BM403'; END IF;
    IF frequency IS NULL THEN
      DELETE FROM bm.pay_schedules p WHERE p.tenant_id = e.tenant_id AND p.employee_location_assignment_id = e.id;
    ELSE
      INSERT INTO bm.pay_schedules AS p (tenant_id, employee_location_assignment_id, location_id, frequency, pay_weekday, anchor_date, updated_by)
      VALUES (e.tenant_id, e.id, e.location_id, frequency, CASE WHEN frequency IN ('weekly','biweekly') THEN pay_weekday END,
        CASE WHEN frequency = 'biweekly' THEN anchor END, s.a_id)
      ON CONFLICT (tenant_id, employee_location_assignment_id) DO UPDATE SET frequency = EXCLUDED.frequency, pay_weekday = EXCLUDED.pay_weekday,
        anchor_date = EXCLUDED.anchor_date, version = p.version + 1, updated_by = EXCLUDED.updated_by, updated_at = transaction_timestamp();
    END IF;
    done := done + 1;
  END LOOP;
  IF done <> cardinality(rels) THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN jsonb_build_object('status', 'saved', 'count', done);
END $function$;

-- A location's pay settings and (for the owner) its managers and who may set rates.
CREATE FUNCTION bm.pay_settings_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  RETURN (SELECT jsonb_build_object('location_id', loc, 'overtime_enabled', COALESCE(p.overtime_enabled, false),
      'overtime_after_hours', COALESCE(p.overtime_after_hours, 40)::text, 'overtime_multiplier', COALESCE(p.overtime_multiplier, 1.5)::text,
      'default_frequency', p.default_frequency, 'default_pay_weekday', p.default_pay_weekday,
      'default_anchor', CASE WHEN p.default_anchor IS NULL THEN NULL ELSE to_char(p.default_anchor, 'YYYY-MM-DD') END,
      'version', COALESCE(p.version, 0), 'can_change', s.can_settings, 'owner', s.is_owner,
      'managers', CASE WHEN s.is_owner THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('membership_id', m.id, 'name', u.name,
          'can_set_rates', EXISTS (SELECT 1 FROM bm.location_rate_managers r WHERE r.tenant_id = s.t_id AND r.location_id = loc AND r.membership_id = m.id))
          ORDER BY lower(u.name))
        FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id
       WHERE m.tenant_id = s.t_id AND m.role = 'manager' AND m.status = 'active' AND EXISTS (SELECT 1 FROM bm.employee_location_assignments x
         WHERE x.tenant_id = m.tenant_id AND x.employee_membership_id = m.id AND x.location_id = loc AND x.status = 'active')), '[]'::jsonb) END)
    FROM (SELECT 1) one LEFT JOIN bm.location_pay_settings p ON p.tenant_id = s.t_id AND p.location_id = loc);
END $function$;

CREATE FUNCTION bm.pay_settings_save(session_id uuid, loc uuid, overtime_enabled boolean, overtime_after_hours numeric,
  overtime_multiplier numeric, default_frequency text, default_pay_weekday smallint, default_anchor date, rate_managers uuid[],
  expected_version integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; cur integer;
BEGIN
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = loc;
  IF NOT FOUND OR NOT s.can_settings OR (rate_managers IS NOT NULL AND NOT s.is_owner) THEN
    RAISE EXCEPTION 'pay settings not authorized' USING ERRCODE = 'BM403';
  END IF;
  IF overtime_enabled IS NULL OR overtime_after_hours IS NULL OR overtime_after_hours <= 0 OR overtime_after_hours > 168 OR
     overtime_multiplier IS NULL OR overtime_multiplier < 1 OR overtime_multiplier > 3 OR
     (default_frequency IS NOT NULL AND (default_frequency NOT IN ('weekly','biweekly','semimonthly','monthly') OR
       (default_frequency IN ('weekly','biweekly')) <> (default_pay_weekday IS NOT NULL) OR (default_frequency = 'biweekly') <> (default_anchor IS NOT NULL) OR
       (default_frequency = 'biweekly' AND EXTRACT(ISODOW FROM default_anchor)::smallint <> default_pay_weekday))) OR
     (default_frequency IS NULL AND (default_pay_weekday IS NOT NULL OR default_anchor IS NOT NULL)) THEN
    RAISE EXCEPTION 'invalid pay settings' USING ERRCODE = 'BM422';
  END IF;
  SELECT p.version INTO cur FROM bm.location_pay_settings p WHERE p.tenant_id = s.t_id AND p.location_id = loc FOR UPDATE;
  IF COALESCE(cur, 0) <> COALESCE(expected_version, -1) THEN
    RAISE EXCEPTION 'pay settings changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_settings_version_conflict';
  END IF;
  INSERT INTO bm.location_pay_settings AS p (tenant_id, location_id, overtime_enabled, overtime_after_hours, overtime_multiplier,
    default_frequency, default_pay_weekday, default_anchor, updated_by)
  VALUES (s.t_id, loc, overtime_enabled, overtime_after_hours, overtime_multiplier, default_frequency, default_pay_weekday,
    CASE WHEN default_frequency = 'biweekly' THEN default_anchor END, s.a_id)
  ON CONFLICT (tenant_id, location_id) DO UPDATE SET overtime_enabled = EXCLUDED.overtime_enabled, overtime_after_hours = EXCLUDED.overtime_after_hours,
    overtime_multiplier = EXCLUDED.overtime_multiplier, default_frequency = EXCLUDED.default_frequency, default_pay_weekday = EXCLUDED.default_pay_weekday,
    default_anchor = EXCLUDED.default_anchor, version = p.version + 1, updated_by = EXCLUDED.updated_by, updated_at = transaction_timestamp();
  IF rate_managers IS NOT NULL THEN
    DELETE FROM bm.location_rate_managers r WHERE r.tenant_id = s.t_id AND r.location_id = loc AND NOT r.membership_id = ANY(rate_managers);
    INSERT INTO bm.location_rate_managers (tenant_id, location_id, membership_id, granted_by)
    SELECT s.t_id, loc, m.id, s.a_id FROM bm.tenant_memberships m
     WHERE m.tenant_id = s.t_id AND m.id = ANY(rate_managers) AND m.role = 'manager'
    ON CONFLICT DO NOTHING;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (s.t_id, gen_random_uuid(), loc, s.a_id, 'user', 'payroll.settings.saved', 'location_pay_settings', loc, COALESCE(cur, 0) + 1,
    jsonb_build_object('overtime_enabled', overtime_enabled, 'overtime_after_hours', overtime_after_hours, 'overtime_multiplier', overtime_multiplier,
      'default_frequency', default_frequency, 'default_pay_weekday', default_pay_weekday, 'rate_managers', to_jsonb(rate_managers),
      'actual_actor_id', s.a_id, 'tenant_id', s.t_id));
  RETURN bm.pay_settings_read(session_id, loc);
END $function$;

-- Advances are the owner's (owner, 14 Nov 2026): every request and open advance, with what was paid back.
CREATE FUNCTION bm.pay_advances(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM404';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  RETURN jsonb_build_object(
    'waiting', COALESCE((SELECT jsonb_agg(bm.pay_advance_json(c.tenant_id, a) ORDER BY a.requested_date, a.created_at)
      FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.state = 'requested'), '[]'::jsonb),
    'open', COALESCE((SELECT jsonb_agg(j ORDER BY j->>'decided_at') FROM (SELECT bm.pay_advance_json(c.tenant_id, a) j
      FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.state = 'approved') x WHERE (j->>'left_minor')::bigint > 0), '[]'::jsonb),
    'closed', COALESCE((SELECT jsonb_agg(j ORDER BY j->>'decided_at' DESC) FROM (SELECT bm.pay_advance_json(c.tenant_id, a) j
      FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.state = 'approved' AND a.decided_at > statement_timestamp() - interval '120 days') x
      WHERE (j->>'left_minor')::bigint = 0), '[]'::jsonb));
END $function$;

-- The owner records money paid back for an advance, with the date it came back and how.
CREATE FUNCTION bm.pay_advance_repay(session_id uuid, advance uuid, amount_minor bigint, paid_on date, how text, note text, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; adv bm.payroll_advances%ROWTYPE; replay record; tz text; result jsonb;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM403';
  END IF;
  IF amount_minor IS NULL OR amount_minor <= 0 OR paid_on IS NULL OR how NOT IN ('cash', 'pay') OR length(COALESCE(note, '')) > 400 OR
     command_key IS NULL OR length(command_key) NOT BETWEEN 8 AND 200 THEN
    RAISE EXCEPTION 'invalid repayment' USING ERRCODE = 'BM422';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT * INTO replay FROM bm.reserve_operations_command(c.tenant_id, c.actor_id, 'payroll.advance.paid_back', command_key,
    jsonb_build_object('advance', advance, 'amount', amount_minor, 'paid_on', paid_on, 'how', how, 'note', note));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE = 'BM404'; END IF;
  IF adv.state <> 'approved' THEN RAISE EXCEPTION 'advance not open' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_not_open'; END IF;
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = adv.location_id;
  IF paid_on > (statement_timestamp() AT TIME ZONE tz)::date THEN RAISE EXCEPTION 'paid back in the future' USING ERRCODE = 'BM422'; END IF;
  IF amount_minor > (bm.pay_advance_json(c.tenant_id, adv)->>'left_minor')::bigint THEN
    RAISE EXCEPTION 'more than the advance left' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_overage';
  END IF;
  INSERT INTO bm.payroll_advance_repayments (tenant_id, id, location_id, advance_id, amount_minor_units, currency, actual_repayment_at,
    recorded_at, recorded_by_actor_id, how, note)
  VALUES (c.tenant_id, gen_random_uuid(), adv.location_id, advance, amount_minor, adv.currency,
    LEAST(statement_timestamp(), (paid_on + time '12:00')::timestamp AT TIME ZONE tz), transaction_timestamp(), c.actor_id, how, NULLIF(btrim(note), ''));
  result := jsonb_build_object('status', 'saved', 'advance', bm.pay_advance_json(c.tenant_id, adv));
  PERFORM bm.complete_operations_command(c.tenant_id, c.actor_id, 'payroll.advance.paid_back', command_key, result);
  RETURN result;
END $function$;

-- Approve or decline an advance request (owner only).
CREATE FUNCTION bm.pay_advance_decide(session_id uuid, advance uuid, approve boolean, command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; adv bm.payroll_advances%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'advances are the owner''s' USING ERRCODE = 'BM403';
  END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE = 'BM404'; END IF;
  PERFORM bm.decide_employee_advance(session_id, NULL, advance, adv.version, CASE WHEN approve THEN 'approve' ELSE 'reject' END, NULL, command_key);
  SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = c.tenant_id AND a.id = advance;
  RETURN jsonb_build_object('status', 'saved', 'advance', bm.pay_advance_json(c.tenant_id, adv));
END $function$;

-- The employee's own pay: for each place they work, the current pay period (and the one just paid), their rate, the
-- days, what was paid, and earlier periods.
CREATE FUNCTION bm.pay_my(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; e record; sched record; cur record; prev record; items jsonb := '[]'::jsonb; today date; past jsonb; d date; i integer;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_id IS NULL THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  FOR e IN SELECT x.id, x.location_id, l.timezone FROM bm.employee_location_assignments x JOIN bm.locations l ON l.tenant_id = x.tenant_id AND l.id = x.location_id
            WHERE x.tenant_id = c.tenant_id AND x.employee_membership_id = c.membership_id ORDER BY lower(l.name), x.id LOOP
    today := (statement_timestamp() AT TIME ZONE e.timezone)::date;
    SELECT * INTO sched FROM bm.pay_schedule_of(c.tenant_id, e.id);
    IF sched.frequency IS NULL THEN
      items := items || jsonb_build_array(jsonb_build_object('current', bm.pay_row(c.tenant_id, e.id, today - ((EXTRACT(ISODOW FROM today)::integer) - 1), today, false, true, false),
        'days', bm.pay_compute(c.tenant_id, e.id, today - ((EXTRACT(ISODOW FROM today)::integer) - 1), today)->'days', 'past', '[]'::jsonb, 'next', NULL));
      CONTINUE;
    END IF;
    SELECT * INTO cur FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, today);
    SELECT * INTO prev FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, cur.period_start - 1);
    past := '[]'::jsonb; d := prev.period_start - 1;
    FOR i IN 1..4 LOOP
      SELECT * INTO prev FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, d);
      past := past || jsonb_build_array(bm.pay_row(c.tenant_id, e.id, prev.period_start, prev.period_end, true, true, false));
      d := prev.period_start - 1;
    END LOOP;
    SELECT * INTO prev FROM bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, cur.period_start - 1);
    items := items || jsonb_build_array(jsonb_build_object(
      'current', bm.pay_row(c.tenant_id, e.id, cur.period_start, cur.period_end, true, true, false),
      'days', bm.pay_compute(c.tenant_id, e.id, cur.period_start, cur.period_end)->'days',
      'previous', bm.pay_row(c.tenant_id, e.id, prev.period_start, prev.period_end, true, true, false),
      'past', past,
      'payments', COALESCE((SELECT jsonb_agg(jsonb_build_object('amount_minor', a.amount_minor_units::text, 'at', bm.operations_utc_text(a.recorded_at),
          'method', pr.method, 'period_end', to_char(p.period_end, 'YYYY-MM-DD')) ORDER BY a.recorded_at)
        FROM bm.payroll_payment_allocations a
        JOIN bm.employee_location_paydays p ON p.tenant_id = a.tenant_id AND p.id = a.pay_period_id
        JOIN bm.operation_records rec ON rec.tenant_id = a.tenant_id AND rec.id = a.payout_record_id
        JOIN bm.payout_revisions pr ON pr.tenant_id = rec.tenant_id AND pr.operation_revision_id = rec.current_revision_id
       WHERE a.tenant_id = c.tenant_id AND a.employee_location_assignment_id = e.id AND a.status = 'active'
         AND p.period_end >= prev.period_start), '[]'::jsonb)));
  END LOOP;
  RETURN jsonb_build_object('items', items);
END $function$;

-- Payroll payout photos: also the managers of that location who have Payroll view there (owner, 14 Nov 2026).
DO $patch$
DECLARE original text; patched text;
  old_line text := $o$IF on_payroll AND context.membership_role NOT IN ('primary_owner','partner') THEN RETURN NULL; END IF;$o$;
  new_line text := $n$IF on_payroll AND NOT (context.membership_role IN ('primary_owner','partner') OR (context.membership_role = 'manager' AND
      bm.payroll_has_authority(context.tenant_id, context.actor_id, context.membership_id, context.membership_role, NULL, evidence.location_id, 'view'))) THEN RETURN NULL; END IF;$n$;
BEGIN
  original := pg_get_functiondef('bm.get_entry_photo_record(uuid,uuid)'::regprocedure);
  IF (length(original) - length(replace(original, old_line, ''))) / length(old_line) <> 1 THEN
    RAISE EXCEPTION 'Unexpected get_entry_photo_record definition';
  END IF;
  patched := replace(original, old_line, new_line);
  EXECUTE patched;
END $patch$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.pay_period_bounds(text,smallint,date,date)', 'bm.pay_schedule_of(uuid,uuid)', 'bm.pay_rate_on(uuid,uuid,date)',
    'bm.pay_compute(uuid,uuid,date,date)', 'bm.pay_paid_for(uuid,uuid,date,date)', 'bm.pay_advance_json(uuid,bm.payroll_advances)',
    'bm.pay_scope(uuid)', 'bm.pay_row(uuid,uuid,date,date,boolean,boolean,boolean)', 'bm.pay_team(uuid,uuid,text,date,date)',
    'bm.pay_person(uuid,uuid,date,date)', 'bm.pay_record(uuid,uuid,date,date,bigint,text,text,uuid[],uuid,bigint,text)',
    'bm.pay_set_rate(uuid,uuid,numeric,date)', 'bm.pay_set_schedule(uuid,uuid[],text,smallint,date)',
    'bm.pay_settings_read(uuid,uuid)', 'bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)',
    'bm.pay_advances(uuid)', 'bm.pay_advance_repay(uuid,uuid,bigint,date,text,text,text)', 'bm.pay_advance_decide(uuid,uuid,boolean,text)',
    'bm.pay_my(uuid)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.pay_team(uuid,uuid,text,date,date)', 'bm.pay_person(uuid,uuid,date,date)',
    'bm.pay_record(uuid,uuid,date,date,bigint,text,text,uuid[],uuid,bigint,text)', 'bm.pay_set_rate(uuid,uuid,numeric,date)',
    'bm.pay_set_schedule(uuid,uuid[],text,smallint,date)', 'bm.pay_settings_read(uuid,uuid)',
    'bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)', 'bm.pay_advances(uuid)',
    'bm.pay_advance_repay(uuid,uuid,bigint,date,text,text,text)', 'bm.pay_advance_decide(uuid,uuid,boolean,text)', 'bm.pay_my(uuid)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
