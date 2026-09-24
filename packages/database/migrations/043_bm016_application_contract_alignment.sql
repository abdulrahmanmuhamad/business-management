GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
SET ROLE bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.payroll_project_advance(context_tenant_id uuid, requested_advance_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  WITH base AS (
    SELECT advance.*,
           COALESCE((SELECT sum(allocation.amount_minor_units)
                       FROM bm.payroll_payment_allocations AS allocation
                      WHERE allocation.tenant_id = advance.tenant_id
                        AND allocation.advance_id = advance.id
                        AND allocation.status = 'active'), 0)::bigint AS disbursed,
           COALESCE((SELECT sum(repayment.amount_minor_units)
                       FROM bm.payroll_advance_repayments AS repayment
                      WHERE repayment.tenant_id = advance.tenant_id
                        AND repayment.advance_id = advance.id
                        AND repayment.reversed_at IS NULL), 0)::bigint AS repaid,
           COALESCE((SELECT jsonb_agg(payment_event_id ORDER BY payment_event_id)
                       FROM (
                         SELECT DISTINCT allocation.payment_event_id
                           FROM bm.payroll_payment_allocations AS allocation
                          WHERE allocation.tenant_id = advance.tenant_id
                            AND allocation.advance_id = advance.id
                            AND allocation.status = 'active'
                          ORDER BY allocation.payment_event_id
                       ) AS payment_events), '[]'::jsonb) AS payment_event_ids,
           (SELECT count(DISTINCT allocation.payment_event_id)
              FROM bm.payroll_payment_allocations AS allocation
             WHERE allocation.tenant_id = advance.tenant_id
               AND allocation.advance_id = advance.id
               AND allocation.status = 'active') AS payment_event_count
      FROM bm.payroll_advances AS advance
     WHERE advance.tenant_id = context_tenant_id
       AND advance.id = requested_advance_id
  )
  SELECT jsonb_build_object(
    'id', id,
    'tenant_id', tenant_id,
    'location_id', location_id,
    'employee_location_id', employee_location_assignment_id,
    'subject_membership_id', subject_membership_id,
    'source', CASE source WHEN 'manager_created' THEN 'manager_recorded' ELSE source END,
    'state', state,
    'version', version,
    'amount', jsonb_build_object('currency', currency, 'minor_units', requested_amount_minor_units::text),
    'requested_amount', jsonb_build_object('currency', currency, 'minor_units', requested_amount_minor_units::text),
    'approved_amount', CASE WHEN approved_amount_minor_units IS NULL THEN NULL ELSE
      jsonb_build_object('currency', currency, 'minor_units', approved_amount_minor_units::text) END,
    'disbursed_amount', jsonb_build_object('currency', currency, 'minor_units', disbursed::text),
    'net_repaid_amount', jsonb_build_object('currency', currency, 'minor_units', repaid::text),
    'outstanding_amount', jsonb_build_object('currency', currency, 'minor_units', GREATEST(disbursed - repaid, 0)::text),
    'undisbursed_amount', jsonb_build_object('currency', currency, 'minor_units',
      GREATEST(COALESCE(approved_amount_minor_units, 0) - disbursed, 0)::text),
    'payment_event_id', CASE WHEN payment_event_count = 1 THEN payment_event_ids->>0 ELSE NULL END,
    'payment_event_ids', payment_event_ids,
    'payment_status', CASE WHEN disbursed = 0 THEN 'unpaid'
      WHEN approved_amount_minor_units IS NOT NULL AND disbursed >= approved_amount_minor_units THEN 'recorded'
      ELSE 'partly_recorded' END,
    'requested_date', to_char(requested_date, 'YYYY-MM-DD'),
    'created_at', bm.operations_utc_text(created_at),
    'updated_at', bm.operations_utc_text(updated_at),
    'requested_by', requested_by_actor_id,
    'notes', NULL
  )
  FROM base
$$;

DROP FUNCTION bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,date,text);

CREATE FUNCTION bm.create_manager_advance(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_amount_minor_units text,
  requested_currency text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; assignment_row record; replay record; advance_id uuid := gen_random_uuid();
  amount_value bigint := requested_amount_minor_units::bigint; command_payload jsonb; derived_requested_date date;
  existing_command record; replay_advance record; legacy_payload jsonb;
BEGIN
  IF amount_value <= 0 OR requested_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid advance' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,requested_location_id,'create') THEN
    RAISE EXCEPTION 'manager advance not authorized' USING ERRCODE='BM403';
  END IF;
  SELECT assignment.*, location.currency, location.timezone INTO assignment_row
    FROM bm.employee_location_assignments assignment
    JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
   WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
     AND assignment.id=requested_employee_location_id AND assignment.status='active'
   FOR SHARE;
  IF NOT FOUND OR assignment_row.currency <> requested_currency THEN RAISE EXCEPTION 'employee location not found' USING ERRCODE='BM404'; END IF;
  derived_requested_date := (transaction_timestamp() AT TIME ZONE assignment_row.timezone)::date;
  command_payload := jsonb_build_object('location_id',requested_location_id,'employee_location_id',requested_employee_location_id,
    'amount_minor_units',requested_amount_minor_units,'currency',requested_currency);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE = 'BM422';
  END IF;
  SELECT command_record.request_hash, command_record.status, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context.tenant_id
     AND command_record.actor_id = context.actor_id
     AND command_record.operation = 'payroll.advance.manager_create'
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.status <> 'completed' OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict' USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    SELECT * INTO replay_advance
      FROM bm.payroll_advances AS advance
     WHERE advance.tenant_id = context.tenant_id
       AND advance.id = (existing_command.response->>'advanceId')::uuid
       AND advance.location_id = requested_location_id
       AND advance.employee_location_assignment_id = requested_employee_location_id
       AND advance.requested_amount_minor_units = amount_value
       AND advance.currency = requested_currency
     FOR SHARE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'operations idempotency conflict' USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    legacy_payload := command_payload || jsonb_build_object('requested_date', replay_advance.requested_date);
    IF existing_command.request_hash <> bm.operations_command_hash(command_payload)
       AND existing_command.request_hash <> bm.operations_command_hash(legacy_payload) THEN
      RAISE EXCEPTION 'operations idempotency conflict' USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    RETURN bm.payroll_project_advance(context.tenant_id, replay_advance.id);
  END IF;
  INSERT INTO bm.idempotency_records
    (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
  VALUES
    (context.tenant_id, context.actor_id, 'payroll.advance.manager_create', command_key,
     bm.operations_command_hash(command_payload), 'in_progress');
  INSERT INTO bm.payroll_advances
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,source,state,
     requested_amount_minor_units,approved_amount_minor_units,currency,requested_date,requested_by_actor_id,
     decided_by_actor_id,decided_at,version,created_at,updated_at)
  VALUES
    (context.tenant_id,advance_id,requested_location_id,assignment_row.id,assignment_row.employee_membership_id,
     'manager_created','approved',amount_value,amount_value,requested_currency,derived_requested_date,context.actor_id,
     context.actor_id,transaction_timestamp(),1,transaction_timestamp(),transaction_timestamp());
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,saved_at)
  VALUES (context.tenant_id,gen_random_uuid(),advance_id,1,context.actor_id,'user','manager_created',transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.manager_create', command_key,
    jsonb_build_object('advanceId', advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, advance_id);
END
$$;

REVOKE ALL ON FUNCTION bm.payroll_project_advance(uuid,uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION bm.payroll_project_advance(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,text) TO bm_app;

RESET ROLE;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
