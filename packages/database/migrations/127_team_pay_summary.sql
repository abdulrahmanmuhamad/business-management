-- Team pay summary for owners and managers (design study 03, Pay page).
--
-- Employees already see their own estimated pay for the current week (bm.get_own_pay): earned from
-- recorded time and effective rates, recorded payments applied to the pay period, and what is still due.
-- Owners and managers had no equivalent view: the Team pay page listed pay periods and payouts but no
-- amounts per person.
--
-- 1. The pay calculation moves, unchanged, into one internal function, bm.payroll_pay_projection, so the
--    employee's own figures and the team figures always come from the same arithmetic.
-- 2. bm.get_own_pay keeps its signature and output and now calls that function.
-- 3. New read bm.list_team_pay(session, support grant, location, after, limit) returns, for each active
--    employee at one location, the same status, hours, earned, paid and due as their own view, plus their
--    name. It is allowed only where bm.payroll_has_authority grants 'view' at that location (owners and
--    partners, and members with the Payroll permission), the rule that already gates team pay periods and
--    payroll payouts. Support access is never allowed. Hourly rates and per-rate earning segments are
--    not returned.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.payroll_pay_projection(
  context_tenant_id uuid,
  subject_assignment_ids uuid[]
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE items jsonb;
BEGIN
  WITH relationships AS (
    SELECT assignment.*, location.currency, location.currency_precision, location.timezone,
           ((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date AS period_start,
           (((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date + 6) AS period_end
      FROM bm.employee_location_assignments assignment
      JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
     WHERE assignment.tenant_id=context_tenant_id
       AND assignment.id = ANY(subject_assignment_ids)
  ), log_heads AS (
    SELECT relationships.id AS employee_location_id,
           revision.id AS revision_id,
           revision.time_log_id,
           revision.starts_at,
           revision.ends_at,
           revision.worked_seconds
      FROM relationships
      JOIN bm.time_logs AS log
        ON log.tenant_id=relationships.tenant_id
       AND log.employee_location_assignment_id=relationships.id
       AND log.current_state='active'
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id=log.tenant_id
       AND revision.id=log.current_revision_id
       AND revision.monday_week=relationships.period_start
       AND revision.state='active'
  ), earning_segments AS (
    SELECT log_heads.employee_location_id,
           rate.id AS rate_revision_id,
           rate.hourly_rate,
           rate.currency,
           GREATEST(log_heads.starts_at, rate.effective_from) AS segment_start,
           LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at)) AS segment_end,
           GREATEST(0::numeric,
             EXTRACT(EPOCH FROM LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at)) -
                                GREATEST(log_heads.starts_at, rate.effective_from)) -
             COALESCE((
               SELECT sum(EXTRACT(EPOCH FROM LEAST(breaks.ends_at, LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))) -
                                             GREATEST(breaks.starts_at, GREATEST(log_heads.starts_at, rate.effective_from))))
                 FROM bm.time_log_breaks AS breaks
                WHERE breaks.tenant_id=context_tenant_id
                  AND breaks.time_log_revision_id=log_heads.revision_id
                  AND breaks.starts_at < LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))
                  AND GREATEST(log_heads.starts_at, rate.effective_from) < breaks.ends_at
             ), 0)
           ) AS worked_seconds
      FROM log_heads
      JOIN bm.employee_location_rates AS rate
        ON rate.tenant_id=context_tenant_id
       AND rate.employee_location_assignment_id=log_heads.employee_location_id
       AND rate.effective_from < log_heads.ends_at
       AND log_heads.starts_at < COALESCE(rate.effective_until, 'infinity'::timestamptz)
     WHERE GREATEST(log_heads.starts_at, rate.effective_from) <
           LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))
  ), segment_rollup AS (
    SELECT earning_segments.employee_location_id,
           sum(earning_segments.worked_seconds) AS segmented_seconds,
           jsonb_agg(jsonb_build_object(
             'rate_revision_id', earning_segments.rate_revision_id,
             'hourly_rate', earning_segments.hourly_rate::text,
             'worked_seconds', earning_segments.worked_seconds::text,
             'divisor_seconds_per_hour', '3600'
           ) ORDER BY earning_segments.segment_start, earning_segments.rate_revision_id) FILTER (WHERE earning_segments.worked_seconds > 0) AS segments,
           sum(earning_segments.worked_seconds * earning_segments.hourly_rate) AS hour_second_amount
      FROM earning_segments
     GROUP BY earning_segments.employee_location_id
  ), worked_rollup AS (
    SELECT employee_location_id, COALESCE(sum(worked_seconds),0) AS worked_seconds
      FROM log_heads
     GROUP BY employee_location_id
  ), rate_catalog AS (
    SELECT r.employee_location_assignment_id AS employee_location_id,
           jsonb_agg(jsonb_build_object(
             'location_id', r.location_id, 'hourly_rate', r.hourly_rate::text,
             'currency', r.currency,
             'effective_from', bm.operations_utc_text(r.effective_from),
             'effective_until', CASE WHEN r.effective_until IS NULL THEN NULL ELSE bm.operations_utc_text(r.effective_until) END,
             'employee_location_id', r.employee_location_assignment_id
           ) ORDER BY r.effective_from, r.id) AS rates
      FROM bm.employee_location_rates AS r
     WHERE r.tenant_id=context_tenant_id
       AND r.employee_location_assignment_id IN (SELECT id FROM relationships)
     GROUP BY r.employee_location_assignment_id
  ), pay_projection AS (
    SELECT relationships.*,
           payday.id AS payday_id,
           payday.pay_date,
           COALESCE(worked.worked_seconds,0) AS worked_seconds,
           COALESCE(segments.segmented_seconds,0) AS segmented_seconds,
           COALESCE(segments.hour_second_amount,0) AS hour_second_amount,
           COALESCE(segments.segments,'[]'::jsonb) AS earning_segments,
           COALESCE(rate_catalog.rates,'[]'::jsonb) AS rates,
           COALESCE((
             SELECT sum(allocation.amount_minor_units)
               FROM bm.payroll_payment_allocations AS allocation
              WHERE allocation.tenant_id=relationships.tenant_id
                AND allocation.employee_location_assignment_id=relationships.id
                AND allocation.pay_period_id=payday.id
                AND allocation.status='active'
           ),0)::bigint AS paid_minor_units,
           COALESCE((
             SELECT jsonb_agg(allocation.payment_event_id ORDER BY allocation.id)
               FROM bm.payroll_payment_allocations AS allocation
              WHERE allocation.tenant_id=relationships.tenant_id
                AND allocation.employee_location_assignment_id=relationships.id
                AND allocation.pay_period_id=payday.id
                AND allocation.status='active'
           ),'[]'::jsonb) AS payment_event_ids
      FROM relationships
      LEFT JOIN worked_rollup AS worked ON worked.employee_location_id=relationships.id
      LEFT JOIN segment_rollup AS segments ON segments.employee_location_id=relationships.id
      LEFT JOIN rate_catalog ON rate_catalog.employee_location_id=relationships.id
      LEFT JOIN LATERAL (
        SELECT p.id, p.pay_date
          FROM bm.employee_location_paydays AS p
         WHERE p.tenant_id=relationships.tenant_id
           AND p.employee_location_assignment_id=relationships.id
           AND p.period_start <= relationships.period_start
           AND p.period_end >= relationships.period_end
         ORDER BY p.pay_date, p.id
         LIMIT 1
      ) AS payday ON true
  ), pay_amounts AS (
    SELECT pay_projection.*,
           bm.payroll_round_fractional_minor_units(
             pay_projection.hour_second_amount * power(10::numeric, pay_projection.currency_precision) / 3600
           ) AS earned_minor_units
      FROM pay_projection
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'subject_membership_id', pay_amounts.employee_membership_id,
      'period_start', to_char(pay_amounts.period_start, 'YYYY-MM-DD'),
      'period_end', to_char(pay_amounts.period_end, 'YYYY-MM-DD'),
      'status', CASE
        WHEN COALESCE(pay_amounts.payroll_state,'configuration_required') <> 'configured' OR pay_amounts.payday_id IS NULL OR
             pay_amounts.worked_seconds <> pay_amounts.segmented_seconds
          THEN 'configuration_required'
        ELSE 'estimated' END,
      'earned', CASE
        WHEN COALESCE(pay_amounts.payroll_state,'configuration_required') <> 'configured' OR pay_amounts.payday_id IS NULL OR
             pay_amounts.worked_seconds <> pay_amounts.segmented_seconds
          THEN NULL
        ELSE jsonb_build_object('currency',pay_amounts.currency,'minor_units',pay_amounts.earned_minor_units::text)
        END,
      'paid', jsonb_build_object('currency',pay_amounts.currency,'minor_units',pay_amounts.paid_minor_units::text),
      'due', CASE
        WHEN COALESCE(pay_amounts.payroll_state,'configuration_required') <> 'configured' OR pay_amounts.payday_id IS NULL OR
             pay_amounts.worked_seconds <> pay_amounts.segmented_seconds
          THEN NULL
        ELSE jsonb_build_object('currency',pay_amounts.currency,'minor_units',
          GREATEST(pay_amounts.earned_minor_units - pay_amounts.paid_minor_units, 0)::text)
        END,
      'next_pay_date', CASE WHEN pay_amounts.pay_date IS NULL THEN NULL ELSE to_char(pay_amounts.pay_date,'YYYY-MM-DD') END,
      'calculation_version', bm.operations_deterministic_uuid('own-pay', pay_amounts.tenant_id::text || ':' || pay_amounts.id::text || ':' || pay_amounts.period_start::text),
      'payment_event_ids', pay_amounts.payment_event_ids,
      'rates', pay_amounts.rates,
      'employee_location_id', pay_amounts.id,
      'location_id', pay_amounts.location_id,
      'payroll_state', COALESCE(pay_amounts.payroll_state,'configuration_required'),
      'pay_schedule_id', pay_amounts.payday_id,
      'worked_seconds', pay_amounts.worked_seconds::text,
      'earning_segments', pay_amounts.earning_segments,
      'pending_exception_ids', COALESCE((SELECT jsonb_agg(e.id ORDER BY e.id) FROM bm.unscheduled_work e WHERE e.tenant_id=pay_amounts.tenant_id AND e.employee_location_assignment_id=pay_amounts.id AND e.current_state='pending'), '[]'::jsonb),
      'monetary_precision', pay_amounts.currency_precision,
      'monetary_rounding_policy_id', 'half_away_from_zero_v1'
    ) ORDER BY pay_amounts.id), '[]'::jsonb)
    INTO items
    FROM pay_amounts;
  RETURN items;
END
$$;

CREATE OR REPLACE FUNCTION bm.get_own_pay(
  requested_session_id uuid,
  after_employee_location_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; subject_ids uuid[];
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT COALESCE(array_agg(page.id ORDER BY page.id), ARRAY[]::uuid[]) INTO subject_ids
    FROM (
      SELECT assignment.id
        FROM bm.employee_location_assignments assignment
       WHERE assignment.tenant_id=context.tenant_id
         AND assignment.employee_membership_id=context.membership_id
         AND (after_employee_location_id IS NULL OR assignment.id > after_employee_location_id)
       ORDER BY assignment.id LIMIT requested_limit
    ) AS page;
  RETURN jsonb_build_object('items', bm.payroll_pay_projection(context.tenant_id, subject_ids));
END
$$;

CREATE FUNCTION bm.list_team_pay(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  after_employee_location_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; subject_ids uuid[]; has_more boolean; projected jsonb; items jsonb;
BEGIN
  IF requested_location_id IS NULL OR requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN
    RAISE EXCEPTION 'invalid team pay request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  PERFORM 1 FROM bm.locations AS location
   WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT bm.payroll_has_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'view'
  ) THEN RETURN NULL; END IF;

  WITH page AS (
    SELECT assignment.id
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id=membership.user_id
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.location_id=requested_location_id
       AND assignment.status='active' AND membership.status='active' AND identity.status='active'
       AND (after_employee_location_id IS NULL OR assignment.id > after_employee_location_id)
     ORDER BY assignment.id LIMIT requested_limit + 1
  )
  SELECT COALESCE(array_agg(page.id ORDER BY page.id), ARRAY[]::uuid[]) INTO subject_ids FROM page;
  has_more := cardinality(subject_ids) > requested_limit;
  IF has_more THEN subject_ids := subject_ids[1:requested_limit]; END IF;

  projected := bm.payroll_pay_projection(context.tenant_id, subject_ids);
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'employee_location_id', item->'employee_location_id',
      'subject_membership_id', item->'subject_membership_id',
      'employee_label', identity.name,
      'location_id', item->'location_id',
      'period_start', item->'period_start',
      'period_end', item->'period_end',
      'status', item->'status',
      'payroll_state', item->'payroll_state',
      'worked_seconds', item->'worked_seconds',
      'earned', item->'earned',
      'paid', item->'paid',
      'due', item->'due',
      'next_pay_date', item->'next_pay_date',
      'pay_schedule_id', item->'pay_schedule_id',
      'pending_exception_count', jsonb_array_length(item->'pending_exception_ids'),
      'calculation_version', item->'calculation_version',
      'monetary_precision', item->'monetary_precision',
      'monetary_rounding_policy_id', item->'monetary_rounding_policy_id'
    ) ORDER BY item->>'employee_location_id'), '[]'::jsonb)
    INTO items
    FROM jsonb_array_elements(projected) AS item
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id=context.tenant_id AND membership.id=(item->>'subject_membership_id')::uuid
    JOIN bm_auth.users AS identity ON identity.id=membership.user_id;

  RETURN jsonb_build_object(
    'items', items,
    'next_after', CASE WHEN has_more THEN subject_ids[requested_limit]::text ELSE NULL END
  );
END
$$;

ALTER FUNCTION bm.payroll_pay_projection(uuid,uuid[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_own_pay(uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_team_pay(uuid,uuid,uuid,uuid,integer) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.payroll_pay_projection(uuid,uuid[]) FROM PUBLIC, bm_worker, bm_app;
REVOKE ALL ON FUNCTION bm.list_team_pay(uuid,uuid,uuid,uuid,integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_team_pay(uuid,uuid,uuid,uuid,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
