-- Pay for chosen dates, across pay periods, and the waiting schedule change on a person's pay (owner, 15 Dec 2026).
--
--   * Pay for dates. An owner or a manager who may pay picks any From and To dates. The dates can cross pay periods.
--     For each pay period they touch, what is due for the chosen days is what those days earned less what was already
--     paid for them. A payment made earlier on a period is not tied to days: it counts against the period's EARLIEST
--     days first (owner decision, option A). One payout (one photo) is then split over the periods, the earliest period
--     first, so a part payment pays off the earliest period first (owner decision). Each part is an allocation on that
--     pay period, so the period's "Still due" goes down by its part everywhere (Team Pay, My Pay, Operations).
--     A period's overtime premium is counted with the chosen days of that period (days outside the chosen range carry
--     only their base pay); the period's total due is never exceeded.
--   * Waiting schedule change. bm.pay_schedule_pending (migration 195) was never shown. bm.pay_person now answers
--     schedule_now (the schedule in force today) and schedule_change (the one waiting, and the day it starts), so the
--     person's pay screen says a saved change is waiting instead of looking unchanged.
-- Append-only: new functions; bm.pay_person is patched with an exact anchor.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The schedule in force on a date, from the history (migration 195), else the stored one.
CREATE FUNCTION bm.pay_schedule_on(t uuid, rel uuid, d date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE f text; w smallint; a date;
BEGIN
  SELECT x.frequency, x.pay_weekday, x.anchor_date INTO f, w, a FROM bm.pay_schedule_history x
   WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel AND x.effective_from <= d ORDER BY x.effective_from DESC LIMIT 1;
  IF NOT FOUND THEN SELECT s.frequency, s.pay_weekday, s.anchor INTO f, w, a FROM bm.pay_schedule_of(t, rel) s; END IF;
  IF f IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('frequency', f, 'pay_weekday', w, 'anchor', CASE WHEN a IS NULL THEN NULL ELSE to_char(a, 'YYYY-MM-DD') END);
END $$;
ALTER FUNCTION bm.pay_schedule_on(uuid, uuid, date) OWNER TO bm_queue_executor;

-- The schedule in force today and the change waiting to start, if any.
CREATE FUNCTION bm.pay_schedule_change_json(t uuid, rel uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
-- Plain variables, not a record: a record that was never filled cannot be read, even in a CASE branch not taken.
DECLARE today date; starts date; next_frequency text; next_weekday smallint; next_anchor date;
BEGIN
  SELECT (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date INTO today
    FROM bm.employee_location_assignments e JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
   WHERE e.tenant_id = t AND e.id = rel;
  starts := bm.pay_schedule_pending(t, rel);
  IF starts IS NULL THEN
    RETURN jsonb_build_object('schedule_now', bm.pay_schedule_on(t, rel, today), 'schedule_change', NULL);
  END IF;
  SELECT x.frequency, x.pay_weekday, x.anchor_date INTO next_frequency, next_weekday, next_anchor FROM bm.pay_schedule_history x
   WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel AND x.effective_from = starts;
  RETURN jsonb_build_object('schedule_now', bm.pay_schedule_on(t, rel, today),
    'schedule_change', jsonb_build_object('starts', to_char(starts, 'YYYY-MM-DD'), 'frequency', next_frequency, 'pay_weekday', next_weekday,
      'anchor', CASE WHEN next_anchor IS NULL THEN NULL ELSE to_char(next_anchor, 'YYYY-MM-DD') END));
END $$;
ALTER FUNCTION bm.pay_schedule_change_json(uuid, uuid) OWNER TO bm_queue_executor;

-- For each pay period the dates touch: the chosen days, what they earned, what was already paid for them (earlier
-- payments count against the period's earliest days first) and what is due for them. Earliest period first.
CREATE FUNCTION bm.pay_range_parts(t uuid, rel uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE b record; d date := from_date; o_start date; o_end date; calc jsonb; full_earned bigint; before_minor bigint; after_minor bigint;
  in_minor bigint; paid bigint; covered bigint; parts jsonb := '[]'::jsonb; secs bigint; n integer := 0;
BEGIN
  WHILE d <= through_date LOOP
    n := n + 1;
    IF n > 400 THEN RAISE EXCEPTION 'too many pay periods' USING ERRCODE = 'BM422'; END IF;
    SELECT * INTO b FROM bm.pay_period_of(t, rel, d);
    IF b.period_start IS NULL THEN
      RAISE EXCEPTION 'this person has no pay schedule' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_needs_schedule';
    END IF;
    o_start := GREATEST(b.period_start, from_date); o_end := LEAST(b.period_end, through_date);
    calc := bm.pay_compute(t, rel, b.period_start, b.period_end);
    full_earned := (calc->>'earned_minor')::bigint;
    SELECT COALESCE(sum((x->>'earned_minor')::bigint) FILTER (WHERE (x->>'date')::date < o_start), 0),
           COALESCE(sum((x->>'earned_minor')::bigint) FILTER (WHERE (x->>'date')::date > o_end), 0),
           COALESCE(sum((x->>'paid_seconds')::bigint) FILTER (WHERE (x->>'date')::date BETWEEN o_start AND o_end), 0)
      INTO before_minor, after_minor, secs
      FROM jsonb_array_elements(calc->'days') x;
    in_minor := GREATEST(0, full_earned - before_minor - after_minor);
    paid := bm.pay_paid_for(t, rel, b.period_start, b.period_end);
    covered := LEAST(in_minor, GREATEST(0, paid - before_minor));
    parts := parts || jsonb_build_array(jsonb_build_object(
      'period_start', to_char(b.period_start, 'YYYY-MM-DD'), 'period_end', to_char(b.period_end, 'YYYY-MM-DD'),
      'from', to_char(o_start, 'YYYY-MM-DD'), 'through', to_char(o_end, 'YYYY-MM-DD'),
      'paid_seconds', secs::text, 'earned_minor', in_minor::text, 'already_paid_minor', covered::text,
      'due_minor', LEAST(in_minor - covered, GREATEST(0, full_earned - paid))::text,
      'period_due_minor', GREATEST(0, full_earned - paid)::text,
      'rate_missing', EXISTS (SELECT 1 FROM jsonb_array_elements(calc->'days') x
                               WHERE (x->>'date')::date BETWEEN o_start AND o_end AND x->>'rate' IS NULL)));
    d := b.period_end + 1;
  END LOOP;
  RETURN parts;
END $$;
ALTER FUNCTION bm.pay_range_parts(uuid, uuid, date, date) OWNER TO bm_queue_executor;

-- What is due for chosen dates, split by pay period (for the screen, before paying).
CREATE FUNCTION bm.pay_range_quote(session_id uuid, rel uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; e record; parts jsonb;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid dates' USING ERRCODE = 'BM422';
  END IF;
  SELECT x.* INTO e FROM bm.employee_location_assignments x
    JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  parts := bm.pay_range_parts(s.t_id, rel, from_date, through_date);
  RETURN jsonb_build_object('employee_location_id', rel, 'from', to_char(from_date, 'YYYY-MM-DD'), 'through', to_char(through_date, 'YYYY-MM-DD'),
    'can_pay', s.can_pay, 'parts', parts,
    'earned_minor', (SELECT COALESCE(sum((p->>'earned_minor')::bigint), 0) FROM jsonb_array_elements(parts) p)::text,
    'already_paid_minor', (SELECT COALESCE(sum((p->>'already_paid_minor')::bigint), 0) FROM jsonb_array_elements(parts) p)::text,
    'due_minor', (SELECT COALESCE(sum((p->>'due_minor')::bigint), 0) FROM jsonb_array_elements(parts) p)::text,
    'rate_missing', EXISTS (SELECT 1 FROM jsonb_array_elements(parts) p WHERE (p->>'rate_missing')::boolean));
END $$;
ALTER FUNCTION bm.pay_range_quote(uuid, uuid, date, date) OWNER TO bm_queue_executor;

-- Pay for chosen dates: one payout, split over the pay periods earliest first, never more than is due for the dates.
CREATE FUNCTION bm.pay_record_range(session_id uuid, rel uuid, from_date date, through_date date, amount_minor bigint, method text,
  check_number text, evidence_ids uuid[], command_key text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; e record; replay record; parts jsonb; part jsonb; due bigint; left_minor bigint; take bigint; period uuid; payout jsonb;
  offset_minutes smallint; label text; paid_parts jsonb := '[]'::jsonb; p_start date; p_end date; i integer := 0; result jsonb;
BEGIN
  IF command_key IS NULL OR length(command_key) NOT BETWEEN 8 AND 200 OR amount_minor IS NULL OR amount_minor <= 0 OR
     method NOT IN ('Cash', 'Check') OR cardinality(COALESCE(evidence_ids, ARRAY[]::uuid[])) NOT BETWEEN 1 AND 5 OR
     (method = 'Check' AND NULLIF(btrim(COALESCE(check_number, '')), '') IS NULL) OR
     from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid payment' USING ERRCODE = 'BM422';
  END IF;
  SELECT x.* INTO e FROM bm.employee_location_assignments x
    JOIN bm.resolve_schedule_session(session_id, NULL) c ON c.tenant_id = x.tenant_id WHERE x.id = rel;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO s FROM bm.pay_scope(session_id) p WHERE p.loc_id = e.location_id;
  IF NOT FOUND OR NOT s.can_pay THEN RAISE EXCEPTION 'paying not authorized' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(s.t_id, s.a_id, 'payroll.pay.record_range', command_key,
    jsonb_build_object('rel', rel, 'from', from_date, 'through', through_date, 'amount', amount_minor, 'method', method,
      'check_number', check_number, 'evidence_ids', to_jsonb(evidence_ids)));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pay:' || rel::text, 0));
  parts := bm.pay_range_parts(s.t_id, rel, from_date, through_date);
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(parts) p WHERE (p->>'rate_missing')::boolean AND (p->>'paid_seconds')::bigint > 0) THEN
    RAISE EXCEPTION 'a day has no hourly rate' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_needs_rate';
  END IF;
  -- Periods are the person's real ones; one that overlaps an older, differently shaped period already paid is refused
  -- (as for a single period, migration 195).
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(parts) p JOIN bm.employee_location_paydays d
               ON d.tenant_id = s.t_id AND d.employee_location_assignment_id = ANY(bm.record_group(s.t_id, rel))
              AND d.period_start <= (p->>'period_end')::date AND d.period_end >= (p->>'period_start')::date
              AND (d.period_start, d.period_end) IS DISTINCT FROM ((p->>'period_start')::date, (p->>'period_end')::date)
            WHERE EXISTS (SELECT 1 FROM bm.payroll_payment_allocations a WHERE a.tenant_id = d.tenant_id AND a.pay_period_id = d.id AND a.status = 'active')
               OR EXISTS (SELECT 1 FROM bm.payroll_advance_repayments r WHERE r.tenant_id = d.tenant_id AND r.pay_period_id = d.id AND r.reversed_at IS NULL)) THEN
    RAISE EXCEPTION 'overlaps a period already paid' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_period_overlaps_paid';
  END IF;
  due := (SELECT COALESCE(sum((p->>'due_minor')::bigint), 0) FROM jsonb_array_elements(parts) p);
  IF amount_minor > due THEN RAISE EXCEPTION 'more than is due' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_more_than_due'; END IF;
  label := 'Pay ' || to_char(from_date, 'Mon FMDD') || ' – ' || to_char(through_date, 'Mon FMDD');
  offset_minutes := (EXTRACT(EPOCH FROM (statement_timestamp() AT TIME ZONE s.loc_tz) - (statement_timestamp() AT TIME ZONE 'UTC')) / 60)::smallint;
  payout := bm.create_payout(session_id, NULL, e.location_id, statement_timestamp(), offset_minutes, NULL, label, evidence_ids, method, 'Payroll',
    (SELECT l.currency FROM bm.locations l WHERE l.tenant_id = s.t_id AND l.id = e.location_id), amount_minor::text, NULL, NULL, NULL,
    CASE WHEN method = 'Check' THEN btrim(check_number) END, rel, command_key || ':payout');
  left_minor := amount_minor;
  FOR part IN SELECT p FROM jsonb_array_elements(parts) p ORDER BY (p->>'period_start')::date LOOP
    EXIT WHEN left_minor = 0;
    take := LEAST(left_minor, (part->>'due_minor')::bigint);
    CONTINUE WHEN take <= 0;
    i := i + 1;
    p_start := (part->>'period_start')::date; p_end := (part->>'period_end')::date;
    SELECT d.id INTO period FROM bm.employee_location_paydays d
     WHERE d.tenant_id = s.t_id AND d.employee_location_assignment_id = rel AND d.period_start = p_start AND d.period_end = p_end
     ORDER BY d.created_at LIMIT 1;
    IF period IS NULL THEN
      period := gen_random_uuid();
      INSERT INTO bm.employee_location_paydays (tenant_id, id, location_id, employee_location_assignment_id, period_start, period_end,
        pay_date, workweek_policy_id, schedule_label, created_by_actor_id)
      VALUES (s.t_id, period, e.location_id, rel, p_start, p_end, p_end, NULL, 'Pay period', s.a_id);
    END IF;
    PERFORM bm.allocate_recorded_payment(session_id, NULL, e.location_id, rel, (payout->>'economicEventId')::uuid,
      (payout->>'version')::integer, take::text, payout->'amount'->>'currency', period, NULL, command_key || ':apply:' || i);
    paid_parts := paid_parts || jsonb_build_array(jsonb_build_object('period_start', to_char(p_start, 'YYYY-MM-DD'),
      'period_end', to_char(p_end, 'YYYY-MM-DD'), 'amount_minor', take::text));
    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (s.t_id, gen_random_uuid(), e.location_id, s.a_id, 'user', 'payroll.pay.recorded', 'employee_location_payday', period, 1,
      jsonb_build_object('employee_location_id', rel, 'amount_minor', take, 'advance_minor', 0, 'period_start', p_start, 'period_end', p_end,
        'for_dates_from', from_date, 'for_dates_through', through_date, 'actual_actor_id', s.a_id, 'tenant_id', s.t_id));
    left_minor := left_minor - take;
    period := NULL;
  END LOOP;
  IF left_minor <> 0 THEN RAISE EXCEPTION 'more than is due' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_more_than_due'; END IF;
  result := jsonb_build_object('status', 'paid', 'from', to_char(from_date, 'YYYY-MM-DD'), 'through', to_char(through_date, 'YYYY-MM-DD'),
    'amount_minor', amount_minor::text, 'parts', paid_parts);
  PERFORM bm.complete_operations_command(s.t_id, s.a_id, 'payroll.pay.record_range', command_key, result);
  RETURN result;
END $$;
ALTER FUNCTION bm.pay_record_range(uuid, uuid, date, date, bigint, text, text, uuid[], text) OWNER TO bm_queue_executor;

-- A person's pay answers the schedule in force today and the change waiting, if any.
DO $patch$
DECLARE body text; anchor text := $a$    'row', bm.pay_row(s.t_id, rel, from_date, through_date, true, s.can_rate, s.is_owner),$a$; n integer;
BEGIN
  body := pg_get_functiondef('bm.pay_person(uuid,uuid,date,date)'::regprocedure);
  n := (length(body) - length(replace(body, anchor, ''))) / length(anchor);
  IF n <> 1 THEN RAISE EXCEPTION 'Unexpected pay_person definition (% matches)', n; END IF;
  EXECUTE replace(body, anchor, anchor || $r$
    'schedule_now', bm.pay_schedule_change_json(s.t_id, rel)->'schedule_now',
    'schedule_change', bm.pay_schedule_change_json(s.t_id, rel)->'schedule_change',$r$);
  ALTER FUNCTION bm.pay_person(uuid, uuid, date, date) OWNER TO bm_queue_executor;
END $patch$;

REVOKE ALL ON FUNCTION bm.pay_schedule_on(uuid, uuid, date), bm.pay_schedule_change_json(uuid, uuid), bm.pay_range_parts(uuid, uuid, date, date),
  bm.pay_range_quote(uuid, uuid, date, date), bm.pay_record_range(uuid, uuid, date, date, bigint, text, text, uuid[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pay_range_quote(uuid, uuid, date, date) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.pay_record_range(uuid, uuid, date, date, bigint, text, text, uuid[], text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
