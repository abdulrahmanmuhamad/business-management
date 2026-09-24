-- BM-016 Payroll advances, payment allocations, and manual repayments.
-- Forward-only: migrations 001-041 remain immutable.

DO $migration$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'bm' AND c.relname IN ('payroll_advances','payroll_payment_allocations')
  ) THEN
    RAISE EXCEPTION '042 must be applied only once';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.payroll_advances (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  source text NOT NULL CHECK (source IN ('employee_request','manager_created')),
  state text NOT NULL CHECK (state IN ('requested','approved','rejected','cancelled')),
  requested_amount_minor_units bigint NOT NULL CHECK (requested_amount_minor_units > 0),
  approved_amount_minor_units bigint CHECK (approved_amount_minor_units IS NULL OR approved_amount_minor_units > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  requested_date date NOT NULL,
  requested_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  decided_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  decided_at timestamptz,
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((state = 'approved') = (approved_amount_minor_units IS NOT NULL)),
  CHECK ((decided_at IS NULL) = (decided_by_actor_id IS NULL))
);

CREATE TABLE bm.payroll_advance_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  advance_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','support')),
  action text NOT NULL CHECK (action IN ('requested','approved','rejected','cancelled','manager_created')),
  reason text,
  saved_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, advance_id, version),
  FOREIGN KEY (tenant_id, advance_id) REFERENCES bm.payroll_advances(tenant_id, id) ON DELETE RESTRICT,
  CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 4000)
);

CREATE TABLE bm.payroll_payment_allocations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount_minor_units bigint NOT NULL CHECK (amount_minor_units > 0),
  payment_event_id uuid NOT NULL,
  payout_record_id uuid NOT NULL,
  payout_version integer NOT NULL CHECK (payout_version > 0),
  pay_period_id uuid,
  advance_id uuid,
  status text NOT NULL DEFAULT 'active' CHECK (status = 'active'),
  recorded_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  recorded_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, payment_event_id, id),
  UNIQUE (tenant_id, payout_record_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, payment_event_id)
    REFERENCES bm.economic_events(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, payout_record_id)
    REFERENCES bm.operation_records(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, pay_period_id)
    REFERENCES bm.employee_location_paydays(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, advance_id)
    REFERENCES bm.payroll_advances(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((pay_period_id IS NULL) <> (advance_id IS NULL))
);

CREATE TABLE bm.payroll_advance_repayments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  advance_id uuid NOT NULL,
  amount_minor_units bigint NOT NULL CHECK (amount_minor_units > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  actual_repayment_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL,
  recorded_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reversed_at timestamptz,
  reversed_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reversal_reason text,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, advance_id, id),
  FOREIGN KEY (tenant_id, location_id, advance_id)
    REFERENCES bm.payroll_advances(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((reversed_at IS NULL) = (reversed_by_actor_id IS NULL)),
  CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 1 AND 4000)
);

CREATE TABLE bm.payroll_payout_allocation_state (
  tenant_id uuid NOT NULL,
  payout_record_id uuid NOT NULL,
  allocated_minor_units bigint NOT NULL DEFAULT 0 CHECK (allocated_minor_units >= 0),
  PRIMARY KEY (tenant_id, payout_record_id),
  FOREIGN KEY (tenant_id, payout_record_id)
    REFERENCES bm.operation_records(tenant_id, id) ON DELETE RESTRICT
);

INSERT INTO bm.payroll_payout_allocation_state (tenant_id, payout_record_id)
SELECT tenant_id, id FROM bm.operation_records WHERE kind='payout';

CREATE FUNCTION bm.payroll_initialize_payout_allocation_state()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE prior_tenant_setting text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  INSERT INTO bm.payroll_payout_allocation_state (tenant_id, payout_record_id)
  VALUES (NEW.tenant_id, NEW.id);
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  RETURN NEW;
END
$$;

CREATE TRIGGER payroll_initialize_payout_allocation_state
AFTER INSERT ON bm.operation_records
FOR EACH ROW
WHEN (NEW.kind = 'payout')
EXECUTE FUNCTION bm.payroll_initialize_payout_allocation_state();

CREATE INDEX payroll_advances_subject_idx
  ON bm.payroll_advances (tenant_id, subject_membership_id, created_at DESC, id DESC);
CREATE INDEX payroll_advances_location_idx
  ON bm.payroll_advances (tenant_id, location_id, created_at DESC, id DESC);
CREATE INDEX payroll_allocations_payment_idx
  ON bm.payroll_payment_allocations (tenant_id, payment_event_id, status, id);
CREATE INDEX payroll_allocations_period_idx
  ON bm.payroll_payment_allocations (tenant_id, employee_location_assignment_id, pay_period_id)
  WHERE pay_period_id IS NOT NULL;
CREATE INDEX payroll_repayments_advance_idx
  ON bm.payroll_advance_repayments (tenant_id, advance_id, recorded_at, id);

DO $rls$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'payroll_advances','payroll_advance_revisions',
    'payroll_payment_allocations','payroll_advance_repayments','payroll_payout_allocation_state'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bm.%I USING (tenant_id = bm.current_tenant_id()) WITH CHECK (tenant_id = bm.current_tenant_id())',
      table_name
    );
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT, UPDATE ON bm.payroll_advances, bm.payroll_advance_revisions,
  bm.payroll_payment_allocations, bm.payroll_advance_repayments,
  bm.payroll_payout_allocation_state TO bm_queue_executor;
GRANT SELECT ON bm.economic_events, bm.operation_records, bm.operation_record_revisions,
  bm.payout_revisions, bm.employee_location_paydays TO bm_queue_executor;

CREATE POLICY employee_location_assignments_executor_read
  ON bm.employee_location_assignments
  FOR SELECT
  TO bm_queue_executor
  USING (true);

CREATE FUNCTION bm.payroll_context(requested_session_id uuid, requested_support_grant_id uuid)
RETURNS TABLE (
  tenant_id uuid, actor_id uuid, membership_id uuid, membership_role text,
  support_grant_id uuid
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT context.tenant_id, context.actor_id, context.membership_id,
         context.membership_role, context.support_grant_id
    FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id) AS context
$$;

CREATE FUNCTION bm.payroll_has_authority(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text
)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE authority jsonb;
BEGIN
  IF context_support_grant_id IS NOT NULL THEN RETURN false; END IF;
  IF context_membership_role IN ('primary_owner','partner') THEN RETURN true; END IF;
  authority := bm.resolve_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    NULL, requested_location_id, requested_action, ARRAY['payroll'], true, statement_timestamp()
  );
  RETURN COALESCE((authority->>'allowed')::boolean, false);
END
$$;

CREATE FUNCTION bm.payroll_lock_authority(
  requested_session_id uuid,
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE locked_count integer; initial_authority jsonb; final_authority jsonb;
  authority_ids uuid[]; membership_ids uuid[];
BEGIN
  IF context_support_grant_id IS NOT NULL THEN RETURN false; END IF;
  PERFORM session.id FROM bm_auth.sessions AS session
   WHERE session.id=requested_session_id AND session.user_id=context_actor_id
     AND session.selected_tenant_id=context_tenant_id
     AND session.selected_support_grant_id IS NULL
     AND session.auth_method IN ('email_otp','passkey')
     AND session.authenticated_at<=statement_timestamp()
     AND statement_timestamp()<session.expires_at FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM identity.id FROM bm_auth.users AS identity
   WHERE identity.id=context_actor_id AND identity.status='active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM location.id FROM bm.locations AS location
   WHERE location.tenant_id=context_tenant_id AND location.id=requested_location_id FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM membership.id FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id=context_tenant_id AND membership.id=context_membership_id
     AND membership.user_id=context_actor_id AND membership.status='active' FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF context_membership_role NOT IN ('primary_owner','partner') THEN
    initial_authority := bm.resolve_operations_authority(
      context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
      NULL, requested_location_id, requested_action, ARRAY['payroll'], true, statement_timestamp()
    );
    IF COALESCE((initial_authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN false; END IF;
    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid) INTO membership_ids
      FROM jsonb_array_elements_text(initial_authority->'membershipPath') AS path(value);
    SELECT count(*)::integer INTO locked_count FROM (
      SELECT membership.id FROM bm.tenant_memberships AS membership
       WHERE membership.tenant_id=context_tenant_id AND membership.id=ANY(membership_ids)
       ORDER BY membership.id FOR SHARE
    ) AS locked;
    IF locked_count <> cardinality(membership_ids) THEN RETURN false; END IF;
    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid) INTO authority_ids
      FROM jsonb_array_elements_text(initial_authority->'authorityPath') AS path(value);
    SELECT count(*)::integer INTO locked_count FROM (
      SELECT permission.id FROM bm.permission_grants AS permission
       WHERE permission.tenant_id=context_tenant_id AND permission.id=ANY(authority_ids)
       ORDER BY permission.id FOR SHARE
    ) AS locked;
    IF locked_count <> cardinality(authority_ids) THEN RETURN false; END IF;
    final_authority := bm.resolve_operations_authority(
      context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
      NULL, requested_location_id, requested_action, ARRAY['payroll'], true, statement_timestamp()
    );
    RETURN final_authority IS NOT DISTINCT FROM initial_authority;
  END IF;
  RETURN bm.payroll_has_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    context_support_grant_id, requested_location_id, requested_action
  );
END
$$;

CREATE FUNCTION bm.payroll_project_advance(context_tenant_id uuid, requested_advance_id uuid)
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
                        AND repayment.reversed_at IS NULL), 0)::bigint AS repaid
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
    'source', source,
    'state', state,
    'version', version,
    'requested_amount', jsonb_build_object('currency', currency, 'minor_units', requested_amount_minor_units::text),
    'approved_amount', CASE WHEN approved_amount_minor_units IS NULL THEN NULL ELSE
      jsonb_build_object('currency', currency, 'minor_units', approved_amount_minor_units::text) END,
    'disbursed_amount', jsonb_build_object('currency', currency, 'minor_units', disbursed::text),
    'net_repaid_amount', jsonb_build_object('currency', currency, 'minor_units', repaid::text),
    'outstanding_amount', jsonb_build_object('currency', currency, 'minor_units', GREATEST(disbursed - repaid, 0)::text),
    'undisbursed_amount', jsonb_build_object('currency', currency, 'minor_units',
      GREATEST(COALESCE(approved_amount_minor_units, 0) - disbursed, 0)::text),
    'payment_status', CASE WHEN disbursed = 0 THEN 'unpaid'
      WHEN approved_amount_minor_units IS NOT NULL AND disbursed >= approved_amount_minor_units THEN 'recorded'
      ELSE 'partly_recorded' END,
    'requested_date', to_char(requested_date, 'YYYY-MM-DD'),
    'created_at', bm.operations_utc_text(created_at),
    'updated_at', bm.operations_utc_text(updated_at)
  )
  FROM base
$$;

CREATE FUNCTION bm.request_own_advance(
  requested_session_id uuid,
  requested_employee_location_id uuid,
  requested_amount_minor_units text,
  requested_currency text,
  requested_date date,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; assignment_row record; replay record; advance_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); amount_value bigint := requested_amount_minor_units::bigint;
  command_payload jsonb;
BEGIN
  IF amount_value <= 0 OR requested_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid advance request' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT assignment.*, location.currency
    INTO assignment_row
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.locations AS location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
   WHERE assignment.tenant_id=context.tenant_id
     AND assignment.id=requested_employee_location_id
     AND assignment.employee_membership_id=context.membership_id
     AND assignment.status='active'
   FOR SHARE;
  IF NOT FOUND OR assignment_row.currency <> requested_currency THEN
    RAISE EXCEPTION 'advance request not authorized' USING ERRCODE='BM403';
  END IF;
  command_payload := jsonb_build_object('employee_location_id',requested_employee_location_id,
    'amount_minor_units',requested_amount_minor_units,'currency',requested_currency,'requested_date',requested_date);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.request', command_key, command_payload);
  IF replay.replayed THEN
    RETURN bm.payroll_project_advance(context.tenant_id, (replay.stored_response->>'advanceId')::uuid);
  END IF;
  INSERT INTO bm.payroll_advances
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,source,state,
     requested_amount_minor_units,currency,requested_date,requested_by_actor_id,version,created_at,updated_at)
  VALUES
    (context.tenant_id,advance_id,assignment_row.location_id,assignment_row.id,assignment_row.employee_membership_id,
     'employee_request','requested',amount_value,requested_currency,requested_date,context.actor_id,1,
     transaction_timestamp(),transaction_timestamp());
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,saved_at)
  VALUES (context.tenant_id,revision_id,advance_id,1,context.actor_id,'user','requested',transaction_timestamp());
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,gen_random_uuid(),assignment_row.location_id,context.actor_id,'user',
    'payroll.advance.requested','payroll_advance',advance_id,1,
    jsonb_build_object('advance_id',advance_id,'employee_location_id',assignment_row.id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,gen_random_uuid(),assignment_row.location_id,'payroll_advance',advance_id,1,
    'advance.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind','user'),revision_id,
    jsonb_build_object('advance_id',advance_id,'change','requested'),transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.request', command_key,
    jsonb_build_object('advanceId', advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, advance_id);
END
$$;

CREATE FUNCTION bm.list_own_advances(requested_session_id uuid, after_advance_id uuid, requested_limit integer)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT COALESCE(jsonb_agg(bm.payroll_project_advance(context.tenant_id, id) ORDER BY id), '[]'::jsonb)
    INTO items
    FROM (
      SELECT id FROM bm.payroll_advances
       WHERE tenant_id=context.tenant_id
         AND subject_membership_id=context.membership_id
         AND (after_advance_id IS NULL OR id > after_advance_id)
       ORDER BY id LIMIT requested_limit
    ) AS page;
  RETURN jsonb_build_object('items',items,'next_cursor',
    CASE WHEN jsonb_array_length(items) = requested_limit THEN items->(requested_limit-1)->>'id' ELSE NULL END);
END
$$;

CREATE FUNCTION bm.decide_employee_advance(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_advance_id uuid,
  expected_version integer,
  requested_decision text,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; advance_row record; replay record; command_payload jsonb; normalized_reason text := NULLIF(btrim(requested_reason),'');
BEGIN
  IF expected_version < 1 OR requested_decision NOT IN ('approve','reject') THEN RAISE EXCEPTION 'invalid decision' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO advance_row FROM bm.payroll_advances
   WHERE tenant_id=context.tenant_id AND id=requested_advance_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE='BM404'; END IF;
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,advance_row.location_id,'approve') THEN
    RAISE EXCEPTION 'advance decision not authorized' USING ERRCODE='BM403';
  END IF;
  command_payload := jsonb_build_object('advance_id',requested_advance_id,'expected_version',expected_version,
    'decision',requested_decision,'reason',normalized_reason);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.decision', command_key, command_payload);
  IF replay.replayed THEN RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id); END IF;
  IF advance_row.state <> 'requested' OR advance_row.version <> expected_version THEN
    RAISE EXCEPTION 'advance state conflict' USING ERRCODE='BM409', CONSTRAINT='payroll_advance_state_conflict';
  END IF;
  UPDATE bm.payroll_advances
     SET state=CASE WHEN requested_decision='approve' THEN 'approved' ELSE 'rejected' END,
         approved_amount_minor_units=CASE WHEN requested_decision='approve' THEN requested_amount_minor_units ELSE NULL END,
         decided_by_actor_id=context.actor_id, decided_at=transaction_timestamp(),
         version=version+1, updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_advance_id;
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,reason,saved_at)
  VALUES (context.tenant_id,gen_random_uuid(),requested_advance_id,advance_row.version+1,context.actor_id,
    CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
    CASE WHEN requested_decision='approve' THEN 'approved' ELSE 'rejected' END, normalized_reason, transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.decision', command_key,
    jsonb_build_object('advanceId', requested_advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id);
END
$$;

CREATE FUNCTION bm.create_manager_advance(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_amount_minor_units text,
  requested_currency text,
  requested_date date,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; assignment_row record; replay record; advance_id uuid := gen_random_uuid();
  amount_value bigint := requested_amount_minor_units::bigint; command_payload jsonb;
BEGIN
  IF amount_value <= 0 OR requested_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'invalid advance' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,requested_location_id,'create') THEN
    RAISE EXCEPTION 'manager advance not authorized' USING ERRCODE='BM403';
  END IF;
  SELECT assignment.*, location.currency INTO assignment_row
    FROM bm.employee_location_assignments assignment
    JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
   WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
     AND assignment.id=requested_employee_location_id AND assignment.status='active'
   FOR SHARE;
  IF NOT FOUND OR assignment_row.currency <> requested_currency THEN RAISE EXCEPTION 'employee location not found' USING ERRCODE='BM404'; END IF;
  command_payload := jsonb_build_object('location_id',requested_location_id,'employee_location_id',requested_employee_location_id,
    'amount_minor_units',requested_amount_minor_units,'currency',requested_currency,'requested_date',requested_date);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.manager_create', command_key, command_payload);
  IF replay.replayed THEN RETURN bm.payroll_project_advance(context.tenant_id, (replay.stored_response->>'advanceId')::uuid); END IF;
  INSERT INTO bm.payroll_advances
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,source,state,
     requested_amount_minor_units,approved_amount_minor_units,currency,requested_date,requested_by_actor_id,
     decided_by_actor_id,decided_at,version,created_at,updated_at)
  VALUES
    (context.tenant_id,advance_id,requested_location_id,assignment_row.id,assignment_row.employee_membership_id,
     'manager_created','approved',amount_value,amount_value,requested_currency,requested_date,context.actor_id,
     context.actor_id,transaction_timestamp(),1,transaction_timestamp(),transaction_timestamp());
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,saved_at)
  VALUES (context.tenant_id,gen_random_uuid(),advance_id,1,context.actor_id,'user','manager_created',transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.manager_create', command_key,
    jsonb_build_object('advanceId', advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, advance_id);
END
$$;

CREATE FUNCTION bm.list_authorized_advances(
  requested_session_id uuid, requested_support_grant_id uuid, after_advance_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT COALESCE(jsonb_agg(bm.payroll_project_advance(context.tenant_id, id) ORDER BY id), '[]'::jsonb)
    INTO items
    FROM (
      SELECT a.id
        FROM bm.payroll_advances AS a
       WHERE a.tenant_id=context.tenant_id
         AND (after_advance_id IS NULL OR a.id > after_advance_id)
         AND bm.payroll_has_authority(context.tenant_id,context.actor_id,context.membership_id,
             context.membership_role,context.support_grant_id,a.location_id,'view')
         AND (context.membership_role IN ('primary_owner','partner') OR a.state='approved')
       ORDER BY a.id LIMIT requested_limit
    ) AS page;
  RETURN jsonb_build_object('items',items,'next_cursor',
    CASE WHEN jsonb_array_length(items) = requested_limit THEN items->(requested_limit-1)->>'id' ELSE NULL END);
END
$$;

CREATE FUNCTION bm.get_authorized_advance(
  requested_session_id uuid, requested_support_grant_id uuid, requested_advance_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; advance_row record;
BEGIN
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO advance_row FROM bm.payroll_advances
   WHERE tenant_id=context.tenant_id AND id=requested_advance_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF advance_row.subject_membership_id=context.membership_id THEN
    RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id);
  END IF;
  IF bm.payroll_has_authority(context.tenant_id,context.actor_id,context.membership_id,
       context.membership_role,context.support_grant_id,advance_row.location_id,'view') AND
     (context.membership_role IN ('primary_owner','partner') OR advance_row.state='approved') THEN
    RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id);
  END IF;
  RETURN NULL;
END
$$;

CREATE FUNCTION bm.cancel_own_advance(
  requested_session_id uuid, requested_advance_id uuid, expected_version integer, requested_reason text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; advance_row record; replay record; normalized_reason text := NULLIF(btrim(requested_reason),'');
BEGIN
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO advance_row FROM bm.payroll_advances
   WHERE tenant_id=context.tenant_id AND id=requested_advance_id FOR UPDATE;
  IF NOT FOUND OR advance_row.subject_membership_id <> context.membership_id THEN RAISE EXCEPTION 'advance not found' USING ERRCODE='BM404'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.cancel_own', command_key, jsonb_build_object('advance_id',requested_advance_id,'expected_version',expected_version,'reason',normalized_reason));
  IF replay.replayed THEN RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id); END IF;
  IF advance_row.state <> 'requested' OR advance_row.version <> expected_version THEN
    RAISE EXCEPTION 'advance state conflict' USING ERRCODE='BM409', CONSTRAINT='payroll_advance_state_conflict';
  END IF;
  UPDATE bm.payroll_advances SET state='cancelled', version=version+1, updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_advance_id;
  INSERT INTO bm.payroll_advance_revisions
    (tenant_id,id,advance_id,version,actor_user_id,actor_kind,action,reason,saved_at)
  VALUES (context.tenant_id,gen_random_uuid(),requested_advance_id,advance_row.version+1,context.actor_id,'user',
    'cancelled',normalized_reason,transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.cancel_own', command_key,
    jsonb_build_object('advanceId', requested_advance_id));
  RETURN bm.payroll_project_advance(context.tenant_id, requested_advance_id);
END
$$;

CREATE FUNCTION bm.allocate_recorded_payment(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_payment_event_id uuid,
  expected_payment_version integer,
  requested_amount_minor_units text,
  requested_currency text,
  requested_pay_period_id uuid,
  requested_advance_id uuid,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; payout_row record; target_amount bigint; already_allocated bigint; amount_value bigint := requested_amount_minor_units::bigint;
  advance_row record; payday_row record; allocation_id uuid := gen_random_uuid(); replay record; command_payload jsonb;
BEGIN
  IF amount_value <= 0 OR requested_currency !~ '^[A-Z]{3}$' OR (requested_pay_period_id IS NULL) = (requested_advance_id IS NULL) THEN
    RAISE EXCEPTION 'invalid payment allocation' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,requested_location_id,'create') THEN
    RAISE EXCEPTION 'payment allocation not authorized' USING ERRCODE='BM403';
  END IF;
  SELECT record.id AS payout_record_id, record.current_version, record.current_state,
         payout.amount_minor_units, payout.currency, payout.pay_subject_id, payout.purpose
    INTO payout_row
    FROM bm.operation_records record
    JOIN bm.payout_revisions payout ON payout.tenant_id=record.tenant_id AND payout.operation_revision_id=record.current_revision_id
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.economic_event_id=requested_payment_event_id AND record.kind='payout'
   FOR UPDATE OF record;
  IF NOT FOUND OR payout_row.current_state <> 'active' OR payout_row.purpose <> 'Payroll' OR
     payout_row.current_version <> expected_payment_version OR payout_row.currency <> requested_currency OR
     payout_row.pay_subject_id <> requested_employee_location_id THEN
    RAISE EXCEPTION 'payment allocation state conflict' USING ERRCODE='BM409', CONSTRAINT='payroll_payment_allocation_conflict';
  END IF;
  IF requested_pay_period_id IS NOT NULL THEN
    SELECT * INTO payday_row FROM bm.employee_location_paydays
     WHERE tenant_id=context.tenant_id AND location_id=requested_location_id
       AND id=requested_pay_period_id AND employee_location_assignment_id=requested_employee_location_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'pay period not found' USING ERRCODE='BM404'; END IF;
  ELSE
    SELECT * INTO advance_row FROM bm.payroll_advances
     WHERE tenant_id=context.tenant_id AND location_id=requested_location_id
       AND id=requested_advance_id AND employee_location_assignment_id=requested_employee_location_id
     FOR UPDATE;
    IF NOT FOUND OR advance_row.state <> 'approved' OR advance_row.currency <> requested_currency THEN
      RAISE EXCEPTION 'advance not allocatable' USING ERRCODE='BM409', CONSTRAINT='payroll_advance_state_conflict';
    END IF;
  END IF;
  command_payload := jsonb_build_object('location_id',requested_location_id,'employee_location_id',requested_employee_location_id,
    'payment_event_id',requested_payment_event_id,'expected_payment_version',expected_payment_version,
    'amount_minor_units',requested_amount_minor_units,'currency',requested_currency,
    'pay_period_id',requested_pay_period_id,'advance_id',requested_advance_id);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.payment.allocate', command_key, command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT allocated_minor_units INTO already_allocated
    FROM bm.payroll_payout_allocation_state
   WHERE tenant_id=context.tenant_id AND payout_record_id=payout_row.payout_record_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payment allocation state unavailable' USING ERRCODE='BM409', CONSTRAINT='payroll_payment_allocation_conflict';
  END IF;
  IF already_allocated + amount_value > payout_row.amount_minor_units THEN
    RAISE EXCEPTION 'payment allocation exceeds payout' USING ERRCODE='BM409', CONSTRAINT='payroll_payment_allocation_conflict';
  END IF;
  IF requested_advance_id IS NOT NULL THEN
    SELECT COALESCE(sum(amount_minor_units),0) INTO target_amount
      FROM bm.payroll_payment_allocations
     WHERE tenant_id=context.tenant_id AND advance_id=requested_advance_id AND status='active';
    IF target_amount + amount_value > advance_row.approved_amount_minor_units THEN
      RAISE EXCEPTION 'advance disbursement exceeds approved amount' USING ERRCODE='BM409', CONSTRAINT='payroll_advance_state_conflict';
    END IF;
  END IF;
  INSERT INTO bm.payroll_payment_allocations
    (tenant_id,id,location_id,employee_location_assignment_id,currency,amount_minor_units,payment_event_id,
     payout_record_id,payout_version,pay_period_id,advance_id,recorded_by_actor_id,recorded_at)
  VALUES
    (context.tenant_id,allocation_id,requested_location_id,requested_employee_location_id,requested_currency,amount_value,
     requested_payment_event_id,payout_row.payout_record_id,expected_payment_version,requested_pay_period_id,
     requested_advance_id,context.actor_id,transaction_timestamp());
  UPDATE bm.payroll_payout_allocation_state
     SET allocated_minor_units = allocated_minor_units + amount_value
   WHERE tenant_id=context.tenant_id AND payout_record_id=payout_row.payout_record_id;
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.payment.allocate', command_key,
    jsonb_build_object('id',allocation_id,'version',1,'status','accepted','request_id',allocation_id));
  RETURN jsonb_build_object('id',allocation_id,'version',1,'status','accepted','request_id',allocation_id);
END
$$;

CREATE FUNCTION bm.record_advance_repayment(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_advance_id uuid,
  requested_amount_minor_units text,
  requested_currency text,
  requested_actual_repayment_at timestamptz,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; advance_row record; disbursed bigint; repaid bigint; amount_value bigint := requested_amount_minor_units::bigint;
  repayment_id uuid := gen_random_uuid(); replay record;
BEGIN
  IF amount_value <= 0 OR requested_actual_repayment_at > statement_timestamp() THEN RAISE EXCEPTION 'invalid repayment' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO advance_row FROM bm.payroll_advances WHERE tenant_id=context.tenant_id AND id=requested_advance_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'advance not found' USING ERRCODE='BM404'; END IF;
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,advance_row.location_id,'create') THEN
    RAISE EXCEPTION 'repayment not authorized' USING ERRCODE='BM403';
  END IF;
  IF advance_row.currency <> requested_currency THEN RAISE EXCEPTION 'currency mismatch' USING ERRCODE='BM422'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.repayment.record', command_key,
    jsonb_build_object('advance_id',requested_advance_id,'amount_minor_units',requested_amount_minor_units,
      'currency',requested_currency,'actual_repayment_at',bm.operations_utc_text(requested_actual_repayment_at)));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT COALESCE(sum(amount_minor_units),0) INTO disbursed FROM bm.payroll_payment_allocations
   WHERE tenant_id=context.tenant_id AND advance_id=requested_advance_id AND status='active';
  SELECT COALESCE(sum(amount_minor_units),0) INTO repaid FROM bm.payroll_advance_repayments
   WHERE tenant_id=context.tenant_id AND advance_id=requested_advance_id AND reversed_at IS NULL;
  IF amount_value > disbursed - repaid THEN
    RAISE EXCEPTION 'repayment exceeds outstanding disbursed principal' USING ERRCODE='BM409', CONSTRAINT='payroll_repayment_overage';
  END IF;
  INSERT INTO bm.payroll_advance_repayments
    (tenant_id,id,location_id,advance_id,amount_minor_units,currency,actual_repayment_at,recorded_at,recorded_by_actor_id)
  VALUES
    (context.tenant_id,repayment_id,advance_row.location_id,requested_advance_id,amount_value,requested_currency,
     requested_actual_repayment_at,transaction_timestamp(),context.actor_id);
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.repayment.record', command_key,
    jsonb_build_object('id',repayment_id,'version',1,'status','accepted','request_id',repayment_id));
  RETURN jsonb_build_object('id',repayment_id,'version',1,'status','accepted','request_id',repayment_id);
END
$$;

CREATE FUNCTION bm.reverse_advance_repayment(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_repayment_id uuid,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; repayment_row record; advance_row record; normalized_reason text := NULLIF(btrim(requested_reason),''); replay record;
BEGIN
  IF normalized_reason IS NULL OR length(normalized_reason) > 4000 THEN RAISE EXCEPTION 'reversal reason required' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO repayment_row FROM bm.payroll_advance_repayments
   WHERE tenant_id=context.tenant_id AND id=requested_repayment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'repayment not found' USING ERRCODE='BM404'; END IF;
  SELECT * INTO advance_row FROM bm.payroll_advances
   WHERE tenant_id=context.tenant_id AND id=repayment_row.advance_id FOR UPDATE;
  IF NOT bm.payroll_lock_authority(requested_session_id,context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,advance_row.location_id,'approve') THEN
    RAISE EXCEPTION 'repayment reversal not authorized' USING ERRCODE='BM403';
  END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id,
    'payroll.advance.repayment.reverse', command_key,
    jsonb_build_object('repayment_id',requested_repayment_id,'reason',normalized_reason));
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF repayment_row.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'repayment already reversed' USING ERRCODE='BM409', CONSTRAINT='payroll_repayment_reversal_conflict';
  END IF;
  UPDATE bm.payroll_advance_repayments
     SET reversed_at=transaction_timestamp(), reversed_by_actor_id=context.actor_id, reversal_reason=normalized_reason
   WHERE tenant_id=context.tenant_id AND id=requested_repayment_id AND reversed_at IS NULL;
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'payroll.advance.repayment.reverse', command_key,
    jsonb_build_object('id',requested_repayment_id,'version',1,'status','accepted','request_id',requested_repayment_id));
  RETURN jsonb_build_object('id',requested_repayment_id,'version',1,'status','accepted','request_id',requested_repayment_id);
END
$$;

CREATE FUNCTION bm.list_advance_repayment_history(
  requested_session_id uuid, requested_support_grant_id uuid, requested_advance_id uuid, after_repayment_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; advance_row record; items jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.payroll_context(requested_session_id, requested_support_grant_id);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  SELECT * INTO advance_row FROM bm.payroll_advances WHERE tenant_id=context.tenant_id AND id=requested_advance_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF advance_row.subject_membership_id <> context.membership_id AND NOT bm.payroll_has_authority(
       context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
       context.support_grant_id,advance_row.location_id,'view') THEN
    RETURN NULL;
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'id',id,'advance_id',advance_id,'amount',jsonb_build_object('currency',currency,'minor_units',amount_minor_units::text),
      'actual_repayment_at',bm.operations_utc_text(actual_repayment_at),
      'recorded_at',bm.operations_utc_text(recorded_at),'recorded_by',recorded_by_actor_id,
      'reversed_at',CASE WHEN reversed_at IS NULL THEN NULL ELSE bm.operations_utc_text(reversed_at) END,
      'reversed_by',reversed_by_actor_id) ORDER BY id), '[]'::jsonb)
    INTO items
    FROM (
      SELECT * FROM bm.payroll_advance_repayments
       WHERE tenant_id=context.tenant_id AND advance_id=requested_advance_id
         AND (after_repayment_id IS NULL OR id > after_repayment_id)
       ORDER BY id LIMIT requested_limit
    ) AS page;
  RETURN jsonb_build_object('items',items,'next_cursor',
    CASE WHEN jsonb_array_length(items) = requested_limit THEN items->(requested_limit-1)->>'id' ELSE NULL END);
END
$$;

CREATE FUNCTION bm.payroll_prevent_allocated_payout_correction()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE allocated bigint; current_purpose text; current_subject uuid; current_currency text;
  prior_tenant_setting text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
  SELECT state.allocated_minor_units, payout.purpose, payout.pay_subject_id, payout.currency
    INTO allocated, current_purpose, current_subject, current_currency
    FROM bm.operation_records AS record
    JOIN bm.payout_revisions AS payout
      ON payout.tenant_id=record.tenant_id AND payout.operation_revision_id=record.current_revision_id
    JOIN bm.payroll_payout_allocation_state AS state
      ON state.tenant_id=record.tenant_id AND state.payout_record_id=record.id
   WHERE record.tenant_id=NEW.tenant_id AND record.id=NEW.operation_record_id
   FOR SHARE OF state;
  IF allocated > 0 AND (
       NEW.purpose <> 'Payroll' OR NEW.pay_subject_id IS NULL OR
       NEW.amount_minor_units < allocated OR
       current_purpose <> 'Payroll' OR current_subject <> NEW.pay_subject_id OR
       current_currency <> NEW.currency
     ) THEN
    RAISE EXCEPTION 'allocated payout correction conflict'
      USING ERRCODE='BM409', CONSTRAINT='payroll_payment_allocation_conflict';
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  RETURN NEW;
END
$$;

CREATE TRIGGER payroll_prevent_allocated_payout_correction
BEFORE INSERT ON bm.payout_revisions
FOR EACH ROW
EXECUTE FUNCTION bm.payroll_prevent_allocated_payout_correction();

CREATE FUNCTION bm.payroll_prevent_allocated_payout_cancel()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE prior_tenant_setting text := current_setting('app.tenant_id', true);
BEGIN
  PERFORM set_config('app.tenant_id', OLD.tenant_id::text, true);
  IF NEW.current_state = 'cancelled' AND OLD.current_state <> 'cancelled' AND EXISTS (
    SELECT 1 FROM bm.payroll_payout_allocation_state AS state
     WHERE state.tenant_id=OLD.tenant_id AND state.payout_record_id=OLD.id
       AND state.allocated_minor_units > 0
     FOR SHARE
  ) THEN
    RAISE EXCEPTION 'allocated payout cannot be cancelled'
      USING ERRCODE='BM409', CONSTRAINT='payroll_payment_allocation_conflict';
  END IF;
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  RETURN NEW;
END
$$;

CREATE TRIGGER payroll_prevent_allocated_payout_cancel
BEFORE UPDATE OF current_state ON bm.operation_records
FOR EACH ROW
WHEN (OLD.kind = 'payout')
EXECUTE FUNCTION bm.payroll_prevent_allocated_payout_cancel();

CREATE FUNCTION bm.payroll_round_fractional_minor_units(fractional_minor_units numeric)
RETURNS bigint
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN fractional_minor_units >= 0 THEN floor(fractional_minor_units + 0.5)
    ELSE ceil(fractional_minor_units - 0.5)
  END::bigint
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
DECLARE context record; items jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, NULL);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  WITH relationships AS (
    SELECT assignment.*, location.currency, location.currency_precision, location.timezone,
           ((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date AS period_start,
           (((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date + 6) AS period_end
      FROM bm.employee_location_assignments assignment
      JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.employee_membership_id=context.membership_id
       AND (after_employee_location_id IS NULL OR assignment.id > after_employee_location_id)
     ORDER BY assignment.id LIMIT requested_limit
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
                WHERE breaks.tenant_id=context.tenant_id
                  AND breaks.time_log_revision_id=log_heads.revision_id
                  AND breaks.starts_at < LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))
                  AND GREATEST(log_heads.starts_at, rate.effective_from) < breaks.ends_at
             ), 0)
           ) AS worked_seconds
      FROM log_heads
      JOIN bm.employee_location_rates AS rate
        ON rate.tenant_id=context.tenant_id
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
     WHERE r.tenant_id=context.tenant_id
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
  RETURN jsonb_build_object('items',items);
END
$$;

ALTER FUNCTION bm.payroll_context(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_initialize_payout_allocation_state() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_has_authority(uuid,uuid,uuid,text,uuid,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_lock_authority(uuid,uuid,uuid,uuid,text,uuid,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_project_advance(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.request_own_advance(uuid,uuid,text,text,date,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_advances(uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.decide_employee_advance(uuid,uuid,uuid,integer,text,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,date,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_authorized_advances(uuid,uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_authorized_advance(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.cancel_own_advance(uuid,uuid,integer,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.allocate_recorded_payment(uuid,uuid,uuid,uuid,uuid,integer,text,text,uuid,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.record_advance_repayment(uuid,uuid,uuid,text,text,timestamptz,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reverse_advance_repayment(uuid,uuid,uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_advance_repayment_history(uuid,uuid,uuid,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_prevent_allocated_payout_correction() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_prevent_allocated_payout_cancel() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payroll_round_fractional_minor_units(numeric) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_own_pay(uuid,uuid,integer) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION
  bm.payroll_context(uuid,uuid),
  bm.payroll_initialize_payout_allocation_state(),
  bm.payroll_has_authority(uuid,uuid,uuid,text,uuid,uuid,text),
  bm.payroll_lock_authority(uuid,uuid,uuid,uuid,text,uuid,uuid,text),
  bm.payroll_project_advance(uuid,uuid),
  bm.payroll_prevent_allocated_payout_correction(),
  bm.payroll_prevent_allocated_payout_cancel(),
  bm.request_own_advance(uuid,uuid,text,text,date,text),
  bm.list_own_advances(uuid,uuid,integer),
  bm.decide_employee_advance(uuid,uuid,uuid,integer,text,text,text),
  bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,date,text),
  bm.list_authorized_advances(uuid,uuid,uuid,integer),
  bm.get_authorized_advance(uuid,uuid,uuid),
  bm.cancel_own_advance(uuid,uuid,integer,text,text),
  bm.allocate_recorded_payment(uuid,uuid,uuid,uuid,uuid,integer,text,text,uuid,uuid,text),
  bm.record_advance_repayment(uuid,uuid,uuid,text,text,timestamptz,text),
  bm.reverse_advance_repayment(uuid,uuid,uuid,text,text),
  bm.list_advance_repayment_history(uuid,uuid,uuid,uuid,integer)
FROM PUBLIC, bm_worker;

REVOKE ALL ON FUNCTION bm.payroll_round_fractional_minor_units(numeric) FROM PUBLIC, bm_worker, bm_app;

GRANT EXECUTE ON FUNCTION
  bm.request_own_advance(uuid,uuid,text,text,date,text),
  bm.list_own_advances(uuid,uuid,integer),
  bm.decide_employee_advance(uuid,uuid,uuid,integer,text,text,text),
  bm.create_manager_advance(uuid,uuid,uuid,uuid,text,text,date,text),
  bm.list_authorized_advances(uuid,uuid,uuid,integer),
  bm.get_authorized_advance(uuid,uuid,uuid),
  bm.cancel_own_advance(uuid,uuid,integer,text,text),
  bm.allocate_recorded_payment(uuid,uuid,uuid,uuid,uuid,integer,text,text,uuid,uuid,text),
  bm.record_advance_repayment(uuid,uuid,uuid,text,text,timestamptz,text),
  bm.reverse_advance_repayment(uuid,uuid,uuid,text,text),
  bm.list_advance_repayment_history(uuid,uuid,uuid,uuid,integer)
TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

