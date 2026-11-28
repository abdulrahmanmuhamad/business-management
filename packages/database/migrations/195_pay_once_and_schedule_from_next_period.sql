-- Employee pay is paid once, from either screen; schedule changes start with the next pay period
-- (audit FIN-A and FIN-B; owner decisions 27 Nov 2026, claude/PR209-AUDIT-OWNER-DECISIONS-2026-11-27.md).
--
--   * FIN-A. Team Pay and the Operations "Employee payment" now go through one command, bm.pay_record_core, which
--     creates the payout and puts it on a pay period in the same transaction, never more than is due. The payouts
--     API no longer accepts purpose Payroll (the app sends employee payments to this command), and a correction
--     cannot turn a payout into an employee payment or change whose it is. bm.create_payout itself still accepts
--     Payroll for the payout fixtures of the test suites; only bm.pay_record_core calls it that way in the app.
--     Operations keeps the option (an employee may pay another employee), with a pay period picked on the form.
--   * FIN-B. A payment is recorded only for a real pay period of that person (bm.pay_period_of). Changing a pay
--     schedule or a station's default schedule no longer moves past periods: the new schedule starts the day after
--     the current period ends, so periods never overlap. A payment into a period that overlaps one already paid is
--     refused.
--   * Old unallocated employee payments are left as they are (owner decision 3).
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- The schedule each person is paid on, from a date. '-infinity' is "since the beginning". A NULL frequency means
-- "no schedule" from that date.
CREATE TABLE bm.pay_schedule_history (
  tenant_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  effective_from date NOT NULL,
  frequency text CHECK (frequency IN ('weekly', 'biweekly', 'semimonthly', 'monthly')),
  pay_weekday smallint CHECK (pay_weekday BETWEEN 1 AND 7),
  anchor_date date,
  recorded_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, employee_location_assignment_id, effective_from),
  FOREIGN KEY (tenant_id, employee_location_assignment_id) REFERENCES bm.employee_location_assignments(tenant_id, id) ON DELETE RESTRICT
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['pay_schedule_history'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON bm.%I TO bm_queue_executor', t);
  END LOOP;
END $tables$;

-- The pay period a date falls in, for this person, under the schedule in force on that date. NULLs: no schedule.
CREATE FUNCTION bm.pay_period_of(t uuid, rel uuid, d date, OUT period_start date, OUT period_end date) RETURNS record
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE h record; b record; eff date := '-infinity'; nxt date;
BEGIN
  SELECT x.frequency, x.pay_weekday, x.anchor_date AS anchor, x.effective_from INTO h FROM bm.pay_schedule_history x
   WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel AND x.effective_from <= d ORDER BY x.effective_from DESC LIMIT 1;
  IF FOUND THEN eff := h.effective_from;
  ELSE SELECT s.frequency, s.pay_weekday, s.anchor INTO h FROM bm.pay_schedule_of(t, rel) s;
  END IF;
  IF h.frequency IS NULL THEN RETURN; END IF;
  SELECT * INTO b FROM bm.pay_period_bounds(h.frequency, h.pay_weekday, h.anchor, d);
  period_start := GREATEST(b.period_start, eff); period_end := b.period_end;
  SELECT min(x.effective_from) INTO nxt FROM bm.pay_schedule_history x
   WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel AND x.effective_from > d;
  IF nxt IS NOT NULL AND nxt <= period_end THEN period_end := nxt - 1; END IF;
END $$;
ALTER FUNCTION bm.pay_period_of(uuid, uuid, date) OWNER TO bm_queue_executor;

-- Before a schedule change: the schedule now and when the current period ends.
CREATE FUNCTION bm.pay_schedule_before(t uuid, rel uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('frequency', s.frequency, 'pay_weekday', s.pay_weekday, 'anchor', s.anchor,
           'current_end', (SELECT p.period_end FROM bm.pay_period_of(t, rel,
              (SELECT (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date FROM bm.employee_location_assignments e
                 JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id WHERE e.tenant_id = t AND e.id = rel)) p))
    FROM bm.pay_schedule_of(t, rel) s
$$;
ALTER FUNCTION bm.pay_schedule_before(uuid, uuid) OWNER TO bm_queue_executor;

-- After a schedule change: the new schedule starts the day after the current period ends (owner decision 1.3).
CREATE FUNCTION bm.pay_schedule_after(t uuid, rel uuid, before jsonb, actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n record; eff date;
BEGIN
  SELECT s.frequency, s.pay_weekday, s.anchor INTO n FROM bm.pay_schedule_of(t, rel) s;
  IF n.frequency IS NOT DISTINCT FROM before->>'frequency' AND n.pay_weekday IS NOT DISTINCT FROM (before->>'pay_weekday')::smallint
     AND n.anchor IS NOT DISTINCT FROM (before->>'anchor')::date THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.pay_schedule_history x WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel)
     AND before->>'frequency' IS NOT NULL THEN
    INSERT INTO bm.pay_schedule_history (tenant_id, employee_location_assignment_id, effective_from, frequency, pay_weekday, anchor_date, recorded_by)
    VALUES (t, rel, '-infinity', before->>'frequency', (before->>'pay_weekday')::smallint, (before->>'anchor')::date, actor);
  END IF;
  eff := COALESCE((before->>'current_end')::date + 1, '-infinity'::date);
  -- A change not started yet is replaced by this one.
  DELETE FROM bm.pay_schedule_history x WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel AND x.effective_from >= eff;
  INSERT INTO bm.pay_schedule_history (tenant_id, employee_location_assignment_id, effective_from, frequency, pay_weekday, anchor_date, recorded_by)
  VALUES (t, rel, eff, n.frequency, n.pay_weekday, n.anchor, actor);
END $$;
ALTER FUNCTION bm.pay_schedule_after(uuid, uuid, jsonb, uuid) OWNER TO bm_queue_executor;

-- When a person's next schedule starts, if a change is waiting (shown on Team Pay).
CREATE FUNCTION bm.pay_schedule_pending(t uuid, rel uuid) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT min(x.effective_from) FROM bm.pay_schedule_history x JOIN bm.employee_location_assignments e ON e.tenant_id = x.tenant_id AND e.id = x.employee_location_assignment_id
    JOIN bm.locations l ON l.tenant_id = e.tenant_id AND l.id = e.location_id
   WHERE x.tenant_id = t AND x.employee_location_assignment_id = rel
     AND x.effective_from > (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date
$$;
ALTER FUNCTION bm.pay_schedule_pending(uuid, uuid) OWNER TO bm_queue_executor;

-- The one command that records employee pay: creates the payout and puts it on the pay period, never more than is
-- due, and never into a period that overlaps another one already paid. Callers check who may pay and reserve the
-- idempotency key first.
CREATE FUNCTION bm.pay_record_core(session_id uuid, t uuid, actor uuid, loc uuid, loc_tz text, rel uuid, from_date date, through_date date,
  amount_minor bigint, method text, check_number text, evidence_ids uuid[], advance uuid, advance_minor bigint,
  occurred_at timestamptz, notes text, command_key text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE b record; due bigint; period uuid; payout jsonb; adv bm.payroll_advances%ROWTYPE; left_minor bigint; offset_minutes smallint; label text;
BEGIN
  SELECT * INTO b FROM bm.pay_period_of(t, rel, through_date);
  IF b.period_start IS DISTINCT FROM from_date OR b.period_end IS DISTINCT FROM through_date THEN
    RAISE EXCEPTION 'not a pay period of this person' USING ERRCODE = 'BM422', CONSTRAINT = 'pay_not_a_period';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('pay:' || rel::text, 0));
  IF EXISTS (SELECT 1 FROM bm.employee_location_paydays p
              WHERE p.tenant_id = t AND p.employee_location_assignment_id = ANY(bm.record_group(t, rel))
                AND p.period_start <= through_date AND p.period_end >= from_date
                AND (p.period_start, p.period_end) IS DISTINCT FROM (from_date, through_date)
                AND (EXISTS (SELECT 1 FROM bm.payroll_payment_allocations a WHERE a.tenant_id = p.tenant_id AND a.pay_period_id = p.id AND a.status = 'active')
                  OR EXISTS (SELECT 1 FROM bm.payroll_advance_repayments r WHERE r.tenant_id = p.tenant_id AND r.pay_period_id = p.id AND r.reversed_at IS NULL))) THEN
    RAISE EXCEPTION 'overlaps a period already paid' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_period_overlaps_paid';
  END IF;
  due := GREATEST(0, (bm.pay_compute(t, rel, from_date, through_date)->>'earned_minor')::bigint - bm.pay_paid_for(t, rel, from_date, through_date));
  IF amount_minor + COALESCE(advance_minor, 0) > due THEN
    RAISE EXCEPTION 'more than is due' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_more_than_due';
  END IF;
  SELECT p.id INTO period FROM bm.employee_location_paydays p
   WHERE p.tenant_id = t AND p.employee_location_assignment_id = rel AND p.period_start = from_date AND p.period_end = through_date
   ORDER BY p.created_at LIMIT 1;
  IF period IS NULL THEN
    period := gen_random_uuid();
    INSERT INTO bm.employee_location_paydays (tenant_id, id, location_id, employee_location_assignment_id, period_start, period_end,
      pay_date, workweek_policy_id, schedule_label, created_by_actor_id)
    VALUES (t, period, loc, rel, from_date, through_date, through_date, NULL, 'Pay period', actor);
  END IF;
  label := 'Pay ' || to_char(from_date, 'Mon FMDD') || ' – ' || to_char(through_date, 'Mon FMDD');
  IF amount_minor > 0 THEN
    offset_minutes := (EXTRACT(EPOCH FROM (occurred_at AT TIME ZONE loc_tz) - (occurred_at AT TIME ZONE 'UTC')) / 60)::smallint;
    payout := bm.create_payout(session_id, NULL, loc, occurred_at, offset_minutes, NULL, COALESCE(NULLIF(btrim(COALESCE(notes, '')), ''), label),
      evidence_ids, method, 'Payroll', (SELECT l.currency FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc),
      amount_minor::text, NULL, NULL, NULL, CASE WHEN method = 'Check' THEN btrim(check_number) END, rel, command_key || ':payout');
    PERFORM bm.allocate_recorded_payment(session_id, NULL, loc, rel, (payout->>'economicEventId')::uuid,
      (payout->>'version')::integer, amount_minor::text, payout->'amount'->>'currency', period, NULL, command_key || ':apply');
  END IF;
  IF advance IS NOT NULL THEN
    SELECT * INTO adv FROM bm.payroll_advances a WHERE a.tenant_id = t AND a.id = advance AND a.employee_location_assignment_id = rel FOR UPDATE;
    IF NOT FOUND OR adv.state <> 'approved' THEN RAISE EXCEPTION 'advance not open' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_not_open'; END IF;
    left_minor := (bm.pay_advance_json(t, adv)->>'left_minor')::bigint;
    IF advance_minor > left_minor THEN RAISE EXCEPTION 'more than the advance left' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_advance_overage'; END IF;
    INSERT INTO bm.payroll_advance_repayments (tenant_id, id, location_id, advance_id, amount_minor_units, currency, actual_repayment_at,
      recorded_at, recorded_by_actor_id, how, pay_period_id, note)
    VALUES (t, gen_random_uuid(), adv.location_id, advance, advance_minor, adv.currency, statement_timestamp(), transaction_timestamp(),
      actor, 'pay', period, label);
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', 'payroll.pay.recorded', 'employee_location_payday', period, 1,
    jsonb_build_object('employee_location_id', rel, 'amount_minor', amount_minor, 'advance_minor', COALESCE(advance_minor, 0),
      'period_start', from_date, 'period_end', through_date, 'actual_actor_id', actor, 'tenant_id', t));
  RETURN period;
END $$;
ALTER FUNCTION bm.pay_record_core(uuid, uuid, uuid, uuid, text, uuid, date, date, bigint, text, text, uuid[], uuid, bigint, timestamptz, text, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_record_core(uuid, uuid, uuid, uuid, text, uuid, date, date, bigint, text, text, uuid[], uuid, bigint, timestamptz, text, text) FROM PUBLIC;

-- Team Pay (same checks and answer as before; the work is now bm.pay_record_core).
CREATE OR REPLACE FUNCTION bm.pay_record(session_id uuid, rel uuid, from_date date, through_date date, amount_minor bigint, method text, check_number text,
  evidence_ids uuid[], advance uuid, advance_minor bigint, command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; e record; replay record; result jsonb;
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
  PERFORM bm.pay_record_core(session_id, s.t_id, s.a_id, e.location_id, s.loc_tz, rel, from_date, through_date, amount_minor, method, check_number,
    evidence_ids, advance, advance_minor, statement_timestamp(), NULL, command_key);
  result := jsonb_build_object('status', 'paid', 'row', bm.pay_row(s.t_id, rel, from_date, through_date, true, s.can_rate, s.is_owner));
  PERFORM bm.complete_operations_command(s.t_id, s.a_id, 'payroll.pay.record', command_key, result);
  RETURN result;
END $$;
ALTER FUNCTION bm.pay_record(uuid, uuid, date, date, bigint, text, text, uuid[], uuid, bigint, text) OWNER TO bm_queue_executor;

-- Operations "Employee payment": anyone allowed to record employee payments at the station (an employee may pay
-- another employee). The pay period is the one the chosen date falls in. The answer says only that it was saved, so
-- a payer who cannot see pay learns nothing about it.
CREATE FUNCTION bm.pay_record_operations(session_id uuid, loc uuid, rel uuid, period_date date, amount_minor bigint, method text, check_number text,
  evidence_ids uuid[], occurred_at timestamptz, notes text, command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; e record; replay record; b record; tz text; result jsonb;
BEGIN
  IF command_key IS NULL OR length(command_key) NOT BETWEEN 8 AND 200 OR amount_minor IS NULL OR amount_minor <= 0 OR
     method NOT IN ('Cash', 'Check') OR (method = 'Check' AND NULLIF(btrim(COALESCE(check_number, '')), '') IS NULL) OR
     cardinality(COALESCE(evidence_ids, ARRAY[]::uuid[])) > 5 OR period_date IS NULL OR occurred_at IS NULL OR char_length(COALESCE(notes, '')) > 2000 THEN
    RAISE EXCEPTION 'invalid payment' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.payroll_context(session_id, NULL);
  IF NOT FOUND THEN RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404'; END IF;
  PERFORM set_config('app.tenant_id', c.tenant_id::text, true);
  SELECT x.* INTO e FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.id = rel AND x.location_id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'pay subject is unavailable for this location' USING ERRCODE = 'BM404'; END IF;
  IF NOT bm.payroll_lock_authority(session_id, c.tenant_id, c.actor_id, c.membership_id, c.membership_role, c.support_grant_id, loc, 'create') THEN
    RAISE EXCEPTION 'paying not authorized' USING ERRCODE = 'BM403';
  END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(c.tenant_id, c.actor_id, 'payroll.pay.record_operations', command_key,
    jsonb_build_object('rel', rel, 'location', loc, 'period_date', period_date, 'amount', amount_minor, 'method', method, 'check_number', check_number,
      'evidence_ids', to_jsonb(evidence_ids), 'occurred_at', occurred_at, 'notes', notes));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT * INTO b FROM bm.pay_period_of(c.tenant_id, rel, period_date);
  IF b.period_start IS NULL THEN RAISE EXCEPTION 'this person has no pay schedule' USING ERRCODE = 'BM409', CONSTRAINT = 'pay_needs_schedule'; END IF;
  SELECT l.timezone INTO tz FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc;
  PERFORM bm.pay_record_core(session_id, c.tenant_id, c.actor_id, loc, tz, rel, b.period_start, b.period_end, amount_minor, method, check_number,
    evidence_ids, NULL, NULL, occurred_at, notes, command_key);
  result := jsonb_build_object('status', 'paid', 'period_start', b.period_start, 'period_end', b.period_end);
  PERFORM bm.complete_operations_command(c.tenant_id, c.actor_id, 'payroll.pay.record_operations', command_key, result);
  RETURN result;
END $$;
ALTER FUNCTION bm.pay_record_operations(uuid, uuid, uuid, date, bigint, text, text, uuid[], timestamptz, text, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_record_operations(uuid, uuid, uuid, date, bigint, text, text, uuid[], timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pay_record_operations(uuid, uuid, uuid, date, bigint, text, text, uuid[], timestamptz, text, text) TO bm_app;

-- The last few pay periods of a person, for the Operations form (dates only: no pay is shown).
CREATE FUNCTION bm.pay_periods_operations(session_id uuid, loc uuid, rel uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; b record; d date; items jsonb := '[]'::jsonb; i integer;
BEGIN
  SELECT * INTO c FROM bm.payroll_context(session_id, NULL);
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.employee_location_assignments x WHERE x.tenant_id = c.tenant_id AND x.id = rel AND x.location_id = loc)
     OR NOT bm.payroll_has_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, c.support_grant_id, loc, 'create') THEN
    RAISE EXCEPTION 'pay unavailable' USING ERRCODE = 'BM404';
  END IF;
  SELECT (statement_timestamp() AT TIME ZONE l.timezone - l.business_day_cutoff)::date INTO d FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc;
  FOR i IN 1..5 LOOP
    SELECT * INTO b FROM bm.pay_period_of(c.tenant_id, rel, d);
    EXIT WHEN b.period_start IS NULL OR b.period_start = '-infinity'::date;
    items := items || jsonb_build_array(jsonb_build_object('from', b.period_start, 'through', b.period_end, 'current', i = 1));
    d := b.period_start - 1;
  END LOOP;
  RETURN jsonb_build_object('items', items);
END $$;
ALTER FUNCTION bm.pay_periods_operations(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pay_periods_operations(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pay_periods_operations(uuid, uuid, uuid) TO bm_app;

REVOKE ALL ON FUNCTION bm.pay_period_of(uuid, uuid, date), bm.pay_schedule_before(uuid, uuid), bm.pay_schedule_after(uuid, uuid, jsonb, uuid),
  bm.pay_schedule_pending(uuid, uuid) FROM PUBLIC;

-- pay_settings_save needs one more variable.
DO $patch$
DECLARE body text; anchor text;
BEGIN
  body := pg_get_functiondef('bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)'::regprocedure);
  anchor := substring(body FROM 'DECLARE[^;]*;');
  IF anchor IS NULL OR (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pay_settings_save declarations'; END IF;
  EXECUTE replace(body, anchor, anchor || ' befores jsonb;');
  ALTER FUNCTION bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer) OWNER TO bm_queue_executor;
END $patch$;

DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    -- correct_payout: cannot turn a payout into an employee payment or change whose it is.
    ['bm.correct_payout(uuid,uuid,uuid,uuid,integer,uuid,timestamp with time zone,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid,text)', '1',
     $a$     (expected_revision_id IS NOT NULL AND current_row.current_revision_id <> expected_revision_id) THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;$a$,
     $a$     (expected_revision_id IS NOT NULL AND current_row.current_revision_id <> expected_revision_id) THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;
  IF (requested_purpose = 'Payroll' OR requested_pay_subject_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM bm.payout_revisions pr
       WHERE pr.tenant_id = context.tenant_id AND pr.operation_revision_id = current_row.current_revision_id
         AND pr.purpose = 'Payroll' AND pr.pay_subject_id IS NOT DISTINCT FROM requested_pay_subject_id) THEN
    RAISE EXCEPTION 'employee payments are recorded for a pay period' USING ERRCODE = 'BM422', CONSTRAINT = 'payroll_needs_pay_period';
  END IF;$a$],
    -- Team Pay and My Pay: periods follow the schedule in force on each date.
    ['bm.pay_team(uuid,uuid,text,date,date)', '3', 'bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, ', 'bm.pay_period_of(s.t_id, e.id, '],
    ['bm.pay_my(uuid)', '4', 'bm.pay_period_bounds(sched.frequency, sched.pay_weekday, sched.anchor, ', 'bm.pay_period_of(c.tenant_id, e.id, '],
    -- Schedule changes start the day after the current period ends.
    ['bm.pay_set_schedule(uuid,uuid[],text,smallint,date)', '1',
     'DECLARE s record; e record; done integer := 0;', 'DECLARE s record; e record; done integer := 0; before jsonb;'],
    ['bm.pay_set_schedule(uuid,uuid[],text,smallint,date)', '1',
     $a$    IF frequency IS NULL THEN
      DELETE FROM bm.pay_schedules$a$,
     $a$    before := bm.pay_schedule_before(e.tenant_id, e.id);
    IF frequency IS NULL THEN
      DELETE FROM bm.pay_schedules$a$],
    ['bm.pay_set_schedule(uuid,uuid[],text,smallint,date)', '1',
     $a$    done := done + 1;$a$,
     $a$    PERFORM bm.pay_schedule_after(e.tenant_id, e.id, before, s.a_id);
    done := done + 1;$a$],
    ['bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)', '1',
     $a$  INSERT INTO bm.location_pay_settings AS p$a$,
     $a$  befores := (SELECT COALESCE(jsonb_object_agg(x.id, bm.pay_schedule_before(s.t_id, x.id)), '{}'::jsonb) FROM bm.employee_location_assignments x
                WHERE x.tenant_id = s.t_id AND x.location_id = loc);
  INSERT INTO bm.location_pay_settings AS p$a$],
    ['bm.pay_settings_save(uuid,uuid,boolean,numeric,numeric,text,smallint,date,uuid[],integer)', '1',
     $a$  IF rate_managers IS NOT NULL THEN$a$,
     $a$  PERFORM bm.pay_schedule_after(s.t_id, k::uuid, v, s.a_id) FROM jsonb_each(befores) AS j(k, v);
  IF rate_managers IS NOT NULL THEN$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[3], ''))) / length(spec[3]);
    IF n <> spec[2]::integer THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[3]; END IF;
    EXECUTE replace(body, spec[3], spec[4]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;


REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
