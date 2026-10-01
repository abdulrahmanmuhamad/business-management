-- Employee Operations defaults and schedule-picker repair.
-- Forward-only: migrations 001-057 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '058 requires the isolated executor role';
  END IF;
  IF to_regclass('bm_migrations.applied') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM bm_migrations.applied
       WHERE name = '057_v1_operations_admin_ux_qa_remediation.sql'
    ) THEN
      RAISE EXCEPTION '058 requires the reviewed 057 boundary';
    END IF;
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '058: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Assignment state and effective dates are the live authorization fence.
-- Preserve explicit and generated permission rows as immutable provenance;
-- the active/effective assignment predicates make access disappear immediately.
CREATE OR REPLACE FUNCTION bm.reconcile_assignment_authority()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, bm
AS $$
BEGIN
  RETURN NEW;
END
$$;

-- A new active employee assignment receives one coherent exact-location
-- Operations grant plus the narrow schedules scope retained only for internal
-- compatibility. Any earlier intentional grant or revocation for that feature
-- remains an owner decision and blocks automatic recreation.
CREATE OR REPLACE FUNCTION bm.ensure_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  owner_membership_id uuid;
BEGIN
  IF NEW.status <> 'active' OR NEW.location_role <> 'employee' OR NOT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS subject
     WHERE subject.tenant_id = NEW.tenant_id
       AND subject.id = NEW.employee_membership_id
       AND subject.role = 'employee'
       AND subject.status = 'active'
  ) THEN
    RETURN NEW;
  END IF;

  SELECT owner.id
    INTO owner_membership_id
    FROM bm.tenant_memberships AS owner
   WHERE owner.tenant_id = NEW.tenant_id
     AND owner.role = 'primary_owner'
     AND owner.protected_primary
     AND owner.status = 'active'
   ORDER BY owner.id
   LIMIT 1;
  IF owner_membership_id IS NULL THEN RETURN NEW; END IF;

  INSERT INTO bm.permission_grants
    (tenant_id, id, membership_id, location_id, feature, actions, fields,
     can_delegate, granted_by_membership_id, grant_source, assignment_default)
  SELECT NEW.tenant_id, gen_random_uuid(), NEW.employee_membership_id,
         NEW.location_id, default_grant.feature, default_grant.actions,
         ARRAY['operations.*']::text[], false, owner_membership_id,
         'owner_delegation', true
    FROM (VALUES
      ('operations'::text, ARRAY['view','create','edit','cancel']::text[]),
      ('schedules'::text, ARRAY['view','create','edit','cancel']::text[])
    ) AS default_grant(feature, actions)
   WHERE NOT EXISTS (
     SELECT 1
       FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = NEW.tenant_id
        AND existing.membership_id = NEW.employee_membership_id
        AND existing.location_id = NEW.location_id
        AND existing.feature = default_grant.feature
   );
  RETURN NEW;
END
$$;

-- Operations creation records the current permission and effective location
-- assignment. A shift ID, when supplied, is validated only as attribution; it
-- is never an access window.

CREATE OR REPLACE FUNCTION bm.create_safe_drop(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_shift_assignment_id uuid,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_category text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_pnc_machine_id uuid,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  operations_authority jsonb;
  permission_grant_id uuid;
  permission_grant_version integer;
  employee_location_id uuid;
  work_authority_kind text;
  work_authority_id uuid;
  work_authority_version integer;
  normalized_notes text := COALESCE(requested_notes, '');
  normalized_evidence_ids uuid[];
  amount_value bigint;
  day_row record;
  machine_row record;
  replay record;
  command_payload jsonb;
  record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid();
  economic_event_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  first_saved_at timestamptz := transaction_timestamp();
  original_author_kind text;
  original_author_id uuid;
  actor_kind text;
  retention_version integer;
  result jsonb;
BEGIN
  IF requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes) > 4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids) > 20 OR
     array_position(requested_evidence_ids, NULL) IS NOT NULL OR
     (requested_category = 'PNC Safe') <> (requested_pnc_machine_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop input' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'safe drop amount exceeds bigint range' USING ERRCODE = 'BM422';
  END;
  IF amount_value <= 0 THEN RAISE EXCEPTION 'safe drop amount must be positive' USING ERRCODE = 'BM422'; END IF;

  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id), ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;
  IF cardinality(normalized_evidence_ids) <> cardinality(requested_evidence_ids) THEN
    RAISE EXCEPTION 'safe drop evidence ids must be unique' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501'; END IF;

  operations_authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((operations_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop create not authorized' USING ERRCODE = '42501';
  END IF;

  permission_grant_id := NULLIF(operations_authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(operations_authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(operations_authority->>'employeeLocationId','')::uuid;

  IF context.support_grant_id IS NOT NULL THEN
    original_author_kind := 'support_user';
    original_author_id := context.actor_id;
    actor_kind := 'support';
    work_authority_kind := 'support_grant';
    work_authority_id := context.support_grant_id;
    work_authority_version := permission_grant_version;
    permission_grant_id := NULL;
    permission_grant_version := NULL;
  ELSE
    IF context.membership_id IS NULL THEN
      RAISE EXCEPTION 'tenant membership required' USING ERRCODE = '42501';
    END IF;
    original_author_kind := 'tenant_membership';
    original_author_id := context.membership_id;
    actor_kind := 'user';
    work_authority_kind := 'operations_permission';
    work_authority_id := permission_grant_id;
    work_authority_version := permission_grant_version;

    IF requested_shift_assignment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS relationship
        ON relationship.tenant_id = assignment.tenant_id
       AND relationship.location_id = assignment.location_id
       AND relationship.id = assignment.employee_location_assignment_id
       WHERE assignment.tenant_id = context.tenant_id
         AND assignment.location_id = requested_location_id
         AND assignment.id = requested_shift_assignment_id
         AND relationship.employee_membership_id = context.membership_id
    ) THEN
      RAISE EXCEPTION 'asserted shift assignment does not match the actor'
        USING ERRCODE = 'BM422';
    END IF;
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'shift_assignment_id', requested_shift_assignment_id,
    'notes', normalized_notes,
    'evidence_ids', to_jsonb(normalized_evidence_ids),
    'category', requested_category,
    'currency', requested_currency,
    'amount_minor_units', requested_amount_minor_units,
    'pnc_machine_id', requested_pnc_machine_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'safe drop currency does not match business day currency' USING ERRCODE = 'BM422';
  END IF;

  IF requested_category = 'PNC Safe' THEN
    SELECT machine.id, machine.version, machine.label, machine.external_reference,
           machine.active_from, machine.active_until
      INTO machine_row
      FROM bm.pnc_machines AS machine
     WHERE machine.tenant_id = context.tenant_id
       AND machine.location_id = requested_location_id
       AND machine.id = requested_pnc_machine_id
       AND machine.active_from <= requested_occurred_at
       AND (machine.active_until IS NULL OR requested_occurred_at < machine.active_until);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PNC machine is unavailable for this occurrence' USING ERRCODE = 'BM422';
    END IF;
  ELSE
    SELECT NULL::uuid AS id, NULL::integer AS version, NULL::text AS label,
           NULL::text AS external_reference, NULL::timestamptz AS active_from,
           NULL::timestamptz AS active_until
      INTO machine_row;
  END IF;

  IF cardinality(normalized_evidence_ids) > 0 AND (
    SELECT count(*)
      FROM bm.evidence_objects AS evidence
      JOIN bm.evidence_object_versions AS version
        ON version.tenant_id = evidence.tenant_id
       AND version.evidence_id = evidence.id
       AND version.object_version = evidence.current_object_version
     WHERE evidence.tenant_id = context.tenant_id
       AND evidence.location_id = requested_location_id
       AND evidence.id = ANY(normalized_evidence_ids)
       AND evidence.purpose = 'entry_attachment'
       AND evidence.sensitivity = 'operational'
       AND evidence.status = 'clean'
  ) <> cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  SELECT COALESCE((
    SELECT policy.version FROM bm.retention_policies AS policy
     WHERE policy.tenant_id = context.tenant_id AND policy.record_type = 'safe_drop'
  ), 1) INTO retention_version;

  INSERT INTO bm.economic_events
    (tenant_id, id, location_id, occurred_at, currency, created_at)
  VALUES
    (context.tenant_id, economic_event_id, requested_location_id,
     requested_occurred_at, requested_currency, first_saved_at);

  INSERT INTO bm.operation_records
    (tenant_id, id, location_id, kind, economic_event_id,
     original_author_kind, original_author_id, first_saved_at, source_kind,
     current_revision_id, current_version, current_state,
     retention_record_type, retention_policy_version, created_at, updated_at)
  VALUES
    (context.tenant_id, record_id, requested_location_id, 'safe_drop', economic_event_id,
     original_author_kind, original_author_id, first_saved_at, 'manual',
     revision_id, 1, 'active', 'safe_drop', retention_version,
     first_saved_at, first_saved_at);

  INSERT INTO bm.operation_record_revisions
    (tenant_id, id, location_id, operation_record_id, version,
     actor_user_id, actor_kind, support_grant_id, saved_at, state, change,
     business_day_id, occurred_at, source_utc_offset_minutes,
     employee_location_assignment_id, permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     asserted_shift_assignment_id, command_id, notes)
  VALUES
    (context.tenant_id, revision_id, requested_location_id, record_id, 1,
     context.actor_id, actor_kind, context.support_grant_id, first_saved_at,
     'active', 'created', day_row.id, requested_occurred_at,
     requested_source_utc_offset_minutes, employee_location_id,
     permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     requested_shift_assignment_id, command_id, normalized_notes);

  INSERT INTO bm.safe_drop_revisions
    (tenant_id, operation_revision_id, operation_record_id, location_id,
     business_day_id, category, amount_minor_units, currency, occurred_at,
     pnc_machine_id, pnc_machine_version, pnc_machine_label_snapshot,
     pnc_machine_external_reference_snapshot, pnc_machine_active_from_snapshot,
     pnc_machine_active_until_snapshot)
  VALUES
    (context.tenant_id, revision_id, record_id, requested_location_id,
     day_row.id, requested_category, amount_value, requested_currency,
     requested_occurred_at, machine_row.id, machine_row.version, machine_row.label,
     machine_row.external_reference, machine_row.active_from, machine_row.active_until);

  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id, evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         evidence.id, evidence.current_object_version
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.id = ANY(normalized_evidence_ids)
   ORDER BY evidence.id;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     actor_kind, context.support_grant_id, 'operations.safe_drop.created',
     'safe_drop', record_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id,
       'actor_kind', actor_kind,
       'support_grant_id', context.support_grant_id,
       'original_author_kind', original_author_kind,
       'original_author_id', original_author_id,
       'tenant_id', context.tenant_id,
       'location_id', requested_location_id,
       'record_id', record_id,
       'revision_id', revision_id,
       'version', 1,
       'category', requested_category,
       'amount_minor_units', requested_amount_minor_units,
       'currency', requested_currency,
       'pnc_machine_id', requested_pnc_machine_id,
       'employee_location_id', employee_location_id,
       'permission_grant_id', permission_grant_id,
       'permission_grant_version', permission_grant_version,
       'work_authority_kind', work_authority_kind,
       'work_authority_id', work_authority_id,
       'work_authority_version', work_authority_version,
       'shift_assignment_id', requested_shift_assignment_id,
       'occurred_at', bm.operations_utc_text(requested_occurred_at),
       'source_utc_offset_minutes', requested_source_utc_offset_minutes,
       'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
       'command_id', command_id,
       'idempotency_key_hash', encode(sha256(convert_to(command_key, 'UTF8')), 'hex'),
       'notes', normalized_notes,
       'evidence_ids', to_jsonb(normalized_evidence_ids)
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, actor, causation_id,
     payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'safe_drop',
     record_id, 1, 'operation.changed.v1', 1,
      jsonb_build_object(
        'id', context.actor_id,
        'kind', actor_kind,
        'support_grant_id', context.support_grant_id
      ),
      command_id,
      jsonb_build_object(
       'record_id', record_id,
       'record_kind', 'safe_drop',
       'previous_version', NULL,
       'new_version', 1,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL,
         'pnc_machine_ids', CASE WHEN requested_pnc_machine_id IS NULL
           THEN '[]'::jsonb ELSE jsonb_build_array(requested_pnc_machine_id) END
       )),
       'change', 'created'
     ), first_saved_at);

  result := bm.project_safe_drop_revision(context.tenant_id, record_id, revision_id) ||
    jsonb_build_object('auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.safe_drop.create',
    command_key, result
  );
  RETURN result;
END
$$;

CREATE OR REPLACE FUNCTION bm.create_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_shift_assignment_id uuid,
  requested_notes text,
  requested_evidence_ids uuid[],
  requested_method text,
  requested_purpose text,
  requested_currency text,
  requested_amount_minor_units text,
  requested_vendor_id uuid,
  requested_other_vendor_name text,
  requested_invoice_number text,
  requested_check_number text,
  requested_pay_subject_id uuid,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  operations_authority jsonb;
  permission_grant_id uuid;
  permission_grant_version integer;
  employee_location_id uuid;
  work_authority_kind text;
  work_authority_id uuid;
  work_authority_version integer;
  normalized_notes text := COALESCE(requested_notes, '');
  normalized_evidence_ids uuid[];
  validated_evidence_ids uuid[];
  validated_evidence_object_versions integer[];
  normalized_other_vendor_name text := NULLIF(btrim(requested_other_vendor_name), '');
  normalized_invoice_number text := NULLIF(btrim(requested_invoice_number), '');
  normalized_check_number text := NULLIF(btrim(requested_check_number), '');
  amount_value bigint;
  day_row record;
  replay record;
  command_payload jsonb;
  record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid();
  economic_event_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  first_saved_at timestamptz := transaction_timestamp();
  original_author_kind text;
  original_author_id uuid;
  actor_kind text;
  retention_version integer;
  check_required boolean;
  result jsonb;
  prior_actor_setting text;
  prior_tenant_setting text;
  prior_support_setting text;
BEGIN
  IF requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_method NOT IN ('Cash','Check') OR
     requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR
     requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes) > 4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids) > 20 OR
     array_position(requested_evidence_ids, NULL) IS NOT NULL OR
     (requested_other_vendor_name IS NOT NULL AND
       (normalized_other_vendor_name IS NULL OR length(normalized_other_vendor_name) > 200)) OR
     (requested_invoice_number IS NOT NULL AND
       (normalized_invoice_number IS NULL OR length(normalized_invoice_number) > 120)) OR
     (requested_check_number IS NOT NULL AND
       (normalized_check_number IS NULL OR length(normalized_check_number) > 80)) OR
     (requested_purpose = 'Vendor' AND (
       normalized_invoice_number IS NULL OR
       ((requested_vendor_id IS NULL)::integer +
        (normalized_other_vendor_name IS NULL)::integer) <> 1
     )) OR
     (requested_purpose <> 'Vendor' AND
       (requested_vendor_id IS NOT NULL OR normalized_other_vendor_name IS NOT NULL)) OR
     ((requested_purpose = 'Payroll') <> (requested_pay_subject_id IS NOT NULL)) OR
     (requested_method = 'Cash' AND normalized_check_number IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout input' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'payout amount exceeds bigint range' USING ERRCODE = 'BM422';
  END;
  IF amount_value <= 0 THEN
    RAISE EXCEPTION 'payout amount must be positive' USING ERRCODE = 'BM422';
  END IF;

  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id), ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations session not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN
    RAISE EXCEPTION 'payout create not authorized' USING ERRCODE = '42501';
  END IF;
  operations_authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((operations_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'payout create not authorized' USING ERRCODE = '42501';
  END IF;

  permission_grant_id := NULLIF(operations_authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(operations_authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(operations_authority->>'employeeLocationId','')::uuid;
  IF context.support_grant_id IS NOT NULL THEN
    original_author_kind := 'support_user';
    original_author_id := context.actor_id;
    actor_kind := 'support';
    work_authority_kind := 'support_grant';
    work_authority_id := context.support_grant_id;
    work_authority_version := permission_grant_version;
    permission_grant_id := NULL;
    permission_grant_version := NULL;
  ELSE
    IF context.membership_id IS NULL THEN
      RAISE EXCEPTION 'tenant membership required' USING ERRCODE = '42501';
    END IF;
    original_author_kind := 'tenant_membership';
    original_author_id := context.membership_id;
    actor_kind := 'user';
    work_authority_kind := 'operations_permission';
    work_authority_id := permission_grant_id;
    work_authority_version := permission_grant_version;

    IF requested_shift_assignment_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM bm.shift_assignments AS assignment
      JOIN bm.employee_location_assignments AS relationship
        ON relationship.tenant_id = assignment.tenant_id
       AND relationship.location_id = assignment.location_id
       AND relationship.id = assignment.employee_location_assignment_id
       WHERE assignment.tenant_id = context.tenant_id
         AND assignment.location_id = requested_location_id
         AND assignment.id = requested_shift_assignment_id
         AND relationship.employee_membership_id = context.membership_id
    ) THEN
      RAISE EXCEPTION 'asserted shift assignment does not match the actor'
        USING ERRCODE = 'BM422';
    END IF;
  END IF;

  -- The payout entry point resolves its principal from the authoritative session
  -- parameter. Bridge that resolved identity into the approved evidence policy's
  -- transaction-local context only for the evidence decision, then restore it.
  prior_actor_setting := current_setting('app.actor_id', true);
  prior_tenant_setting := current_setting('app.tenant_id', true);
  prior_support_setting := current_setting('app.support_grant_id', true);
  PERFORM set_config('app.actor_id', context.actor_id::text, true);
  PERFORM set_config('app.tenant_id', context.tenant_id::text, true);
  PERFORM set_config(
    'app.support_grant_id', COALESCE(context.support_grant_id::text, ''), true
  );
  SELECT
      COALESCE(array_agg(candidate.evidence_id ORDER BY candidate.evidence_id), ARRAY[]::uuid[]),
      COALESCE(array_agg(candidate.object_version ORDER BY candidate.evidence_id), ARRAY[]::integer[])
    INTO validated_evidence_ids, validated_evidence_object_versions
    FROM (
      SELECT evidence.id AS evidence_id,
             evidence.current_object_version AS object_version
        FROM bm.evidence_objects AS evidence
        JOIN bm.evidence_object_versions AS version
          ON version.tenant_id = evidence.tenant_id
         AND version.evidence_id = evidence.id
         AND version.object_version = evidence.current_object_version
       WHERE evidence.tenant_id = context.tenant_id
         AND evidence.location_id = requested_location_id
         AND evidence.id = ANY(normalized_evidence_ids)
         AND evidence.purpose = 'entry_attachment'
         AND evidence.sensitivity IN ('operational','payroll','mixed')
         AND evidence.status = 'clean'
         AND bm.evidence_action_authorized(
               evidence.tenant_id, evidence.location_id,
               'view', 'evidence', evidence.sensitivity
             )
    ) AS candidate;
  PERFORM set_config('app.actor_id', COALESCE(prior_actor_setting, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  PERFORM set_config('app.support_grant_id', COALESCE(prior_support_setting, ''), true);
  IF cardinality(validated_evidence_ids) <> cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'shift_assignment_id', requested_shift_assignment_id,
    'notes', normalized_notes,
    'evidence_ids', to_jsonb(normalized_evidence_ids),
    'method', requested_method, 'purpose', requested_purpose,
    'currency', requested_currency,
    'amount_minor_units', requested_amount_minor_units,
    'vendor_id', requested_vendor_id,
    'other_vendor_name', normalized_other_vendor_name,
    'invoice_number', normalized_invoice_number,
    'check_number', normalized_check_number,
    'pay_subject_id', requested_pay_subject_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.create',
    command_key, command_payload
  );
  IF replay.replayed THEN
    RETURN bm.project_payout_revision(
      context.tenant_id, (replay.stored_response->>'recordId')::uuid,
      (replay.stored_response->>'revisionId')::uuid, context.actor_id,
      context.membership_id, context.membership_role, context.support_grant_id
    );
  END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503';
  END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'payout currency does not match business day currency'
      USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(policy.check_number_required, false)
    INTO check_required
    FROM (SELECT 1) AS singleton
    LEFT JOIN bm.location_payout_policies AS policy
      ON policy.tenant_id = context.tenant_id
     AND policy.location_id = requested_location_id;
  IF requested_method = 'Check' AND check_required AND normalized_check_number IS NULL THEN
    RAISE EXCEPTION 'location policy requires a check number' USING ERRCODE = 'BM422';
  END IF;

  IF requested_vendor_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM bm.permanent_vendor_locations AS link
     WHERE link.tenant_id = context.tenant_id
       AND link.location_id = requested_location_id
       AND link.vendor_id = requested_vendor_id
  ) THEN
    RAISE EXCEPTION 'vendor is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;
  IF requested_pay_subject_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments AS assignment
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = requested_pay_subject_id
  ) THEN
    RAISE EXCEPTION 'pay subject is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;

  SELECT COALESCE((
    SELECT policy.version FROM bm.retention_policies AS policy
     WHERE policy.tenant_id = context.tenant_id
       AND policy.record_type = 'payout'
  ), 1) INTO retention_version;

  INSERT INTO bm.economic_events
    (tenant_id, id, location_id, occurred_at, currency, created_at)
  VALUES
    (context.tenant_id, economic_event_id, requested_location_id,
     requested_occurred_at, requested_currency, first_saved_at);
  INSERT INTO bm.operation_records
    (tenant_id, id, location_id, kind, economic_event_id,
     original_author_kind, original_author_id, first_saved_at, source_kind,
     current_revision_id, current_version, current_state,
     retention_record_type, retention_policy_version, created_at, updated_at)
  VALUES
    (context.tenant_id, record_id, requested_location_id, 'payout', economic_event_id,
     original_author_kind, original_author_id, first_saved_at, 'manual',
     revision_id, 1, 'active', 'payout', retention_version,
     first_saved_at, first_saved_at);
  INSERT INTO bm.operation_record_revisions
    (tenant_id, id, location_id, operation_record_id, version,
     actor_user_id, actor_kind, support_grant_id, saved_at, state, change,
     business_day_id, occurred_at, source_utc_offset_minutes,
     employee_location_assignment_id, permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     asserted_shift_assignment_id, command_id, notes)
  VALUES
    (context.tenant_id, revision_id, requested_location_id, record_id, 1,
     context.actor_id, actor_kind, context.support_grant_id, first_saved_at,
     'active', 'created', day_row.id, requested_occurred_at,
     requested_source_utc_offset_minutes, employee_location_id,
     permission_grant_id, permission_grant_version,
     work_authority_kind, work_authority_id, work_authority_version,
     requested_shift_assignment_id, command_id, normalized_notes);
  INSERT INTO bm.payout_revisions
    (tenant_id, operation_revision_id, operation_record_id, location_id,
     business_day_id, occurred_at, method, purpose, amount_minor_units, currency,
     vendor_id, other_vendor_name_snapshot, invoice_number, check_number,
     pay_subject_id)
  VALUES
    (context.tenant_id, revision_id, record_id, requested_location_id,
     day_row.id, requested_occurred_at, requested_method, requested_purpose,
     amount_value, requested_currency, requested_vendor_id,
     normalized_other_vendor_name, normalized_invoice_number,
     normalized_check_number, requested_pay_subject_id);
  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id,
     evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         validated.evidence_id, validated.evidence_object_version
    FROM unnest(validated_evidence_ids, validated_evidence_object_versions)
      AS validated(evidence_id, evidence_object_version)
   ORDER BY validated.evidence_id;

  -- Generic audit metadata deliberately omits payout amount, pay subject,
  -- notes, evidence, vendor, invoice, and check number.
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     actor_kind, context.support_grant_id, 'operations.payout.created',
     'payout', record_id, 1,
     jsonb_build_object(
       'actual_actor_id', context.actor_id, 'actor_kind', actor_kind,
       'support_grant_id', context.support_grant_id,
       'original_author_kind', original_author_kind,
       'original_author_id', original_author_id,
       'tenant_id', context.tenant_id, 'location_id', requested_location_id,
       'record_id', record_id, 'revision_id', revision_id, 'version', 1,
       'permission_grant_id', permission_grant_id,
       'permission_grant_version', permission_grant_version,
       'work_authority_kind', work_authority_kind,
       'work_authority_id', work_authority_id,
       'work_authority_version', work_authority_version,
       'shift_assignment_id', requested_shift_assignment_id,
       'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
       'command_id', command_id,
       'idempotency_key_hash', encode(sha256(convert_to(command_key, 'UTF8')), 'hex')
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, actor, causation_id,
     payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'payout',
     record_id, 1, 'operation.changed.v1', 1,
     jsonb_build_object('id', context.actor_id, 'kind', actor_kind,
                        'support_grant_id', context.support_grant_id),
     command_id,
     jsonb_build_object(
       'record_id', record_id, 'record_kind', 'payout',
       'previous_version', NULL, 'new_version', 1,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(day_row.business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL, 'pnc_machine_ids', '[]'::jsonb
       )), 'change', 'created'
     ), first_saved_at);

  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.create', command_key,
    jsonb_build_object('recordId', record_id, 'revisionId', revision_id,
                       'economicEventId', economic_event_id,
                       'auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id)
  );
  result := bm.project_payout_revision(
    context.tenant_id, record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  RETURN result;
END
$$;


-- Replace only still-active generated partial defaults. Explicit grants and
-- already-revoked generated defaults are left unchanged so a prior restriction
-- or revocation cannot be silently undone by this upgrade.
WITH replaced AS (
  UPDATE bm.permission_grants AS generated
     SET revoked_at = transaction_timestamp(), version = generated.version + 1
   WHERE generated.assignment_default
     AND generated.feature = 'operations'
     AND generated.revoked_at IS NULL
     AND generated.actions <> ARRAY['view','create','edit','cancel']::text[]
     AND generated.fields = ARRAY['operations.*']::text[]
     AND NOT generated.can_delegate
     AND NOT EXISTS (
       SELECT 1 FROM bm.permission_grants AS intentional
        WHERE intentional.tenant_id = generated.tenant_id
          AND intentional.membership_id = generated.membership_id
          AND intentional.location_id = generated.location_id
          AND intentional.feature = generated.feature
          AND NOT intentional.assignment_default
     )
  RETURNING generated.tenant_id, generated.membership_id,
            generated.location_id, generated.granted_by_membership_id
)
INSERT INTO bm.permission_grants
  (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
   granted_by_membership_id,grant_source,assignment_default)
SELECT replaced.tenant_id,gen_random_uuid(),replaced.membership_id,
       replaced.location_id,'operations',ARRAY['view','create','edit','cancel']::text[],
       ARRAY['operations.*']::text[],false,replaced.granted_by_membership_id,
       'owner_delegation',true
  FROM replaced;

-- An employee restore preset is authoritative only when it is coherent. The
-- preset function remains the explicit owner action for fragmented historical
-- assignments; this trigger makes a direct database invocation fail closed.
CREATE OR REPLACE FUNCTION bm.replace_employee_operations_default()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.operations_preset AND NEW.location_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM bm.tenant_memberships AS subject
     WHERE subject.tenant_id = NEW.tenant_id
       AND subject.id = NEW.membership_id
       AND subject.role = 'employee'
  ) AND (
    (NEW.feature = 'operations' AND (
      NEW.actions <> ARRAY['view','create','edit','cancel']::text[] OR
      NEW.fields <> ARRAY['operations.*']::text[] OR NEW.can_delegate
    )) OR
    (NEW.feature = 'schedules' AND (
      NEW.actions <> ARRAY['view','create','edit','cancel']::text[] OR
      NEW.fields <> ARRAY['operations.*']::text[] OR NEW.can_delegate
    ))
  ) THEN
    RAISE EXCEPTION 'employee Operations defaults must be coherent'
      USING ERRCODE = 'BM422';
  END IF;
  IF NEW.feature IN ('operations','schedules') AND NEW.location_id IS NOT NULL
     AND NOT NEW.assignment_default THEN
    UPDATE bm.permission_grants AS existing
       SET revoked_at = transaction_timestamp(), version = existing.version + 1
     WHERE existing.tenant_id = NEW.tenant_id
       AND existing.membership_id = NEW.membership_id
       AND existing.location_id = NEW.location_id
       AND existing.feature = NEW.feature
       AND existing.assignment_default
       AND existing.revoked_at IS NULL;
  END IF;
  RETURN NEW;
END
$$;

-- Discovery identity is the tenant membership, not an assignment row or name.
-- One current/future eligible representative assignment is returned per member;
-- historical inactive or expired assignments cannot duplicate the picker.
CREATE OR REPLACE FUNCTION bm.discover_schedule_people(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_query text, after_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; authority jsonb; items jsonb; has_more boolean;
  normalized_query text:=NULLIF(lower(btrim(requested_query)),'');
BEGIN
  IF requested_limit IS NULL OR requested_limit<1 OR requested_limit>50 OR
     requested_query IS NULL OR length(requested_query)>100 THEN
    RAISE EXCEPTION 'invalid discovery request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(
    requested_session_id,requested_support_grant_id
  );
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,
    context.membership_role,context.support_grant_id,requested_location_id,
    'view',ARRAY['operations.*']::text[],false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  WITH location_context AS (
    SELECT (statement_timestamp() AT TIME ZONE location.timezone)::date AS local_date
      FROM bm.locations AS location
     WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id
  ), eligible_members AS (
    SELECT membership.id AS membership_id,identity.name AS label,membership.role
      FROM bm.tenant_memberships AS membership
      JOIN bm_auth.users AS identity ON identity.id=membership.user_id
     WHERE membership.tenant_id=context.tenant_id
       AND membership.status='active' AND identity.status='active'
       AND EXISTS (
         SELECT 1 FROM bm.employee_location_assignments AS assignment
         CROSS JOIN location_context
          WHERE assignment.tenant_id=membership.tenant_id
            AND assignment.employee_membership_id=membership.id
            AND assignment.location_id=requested_location_id
            AND assignment.status='active'
            AND (assignment.active_until IS NULL OR
                 assignment.active_until>=location_context.local_date)
       )
       AND (normalized_query IS NULL OR lower(identity.name) LIKE '%'||normalized_query||'%')
       AND (after_id IS NULL OR membership.id>after_id)
     ORDER BY membership.id LIMIT requested_limit+1
  ), page AS (
    SELECT eligible.*,representative.id AS assignment_id,
           representative.version,representative.location_role,
           representative.status,representative.active_from,representative.active_until,
           row_number() OVER(ORDER BY eligible.membership_id) AS ordinal
      FROM eligible_members AS eligible
      CROSS JOIN LATERAL (
        SELECT assignment.id,assignment.version,assignment.location_role,
               assignment.status,assignment.active_from,assignment.active_until
          FROM bm.employee_location_assignments AS assignment
         WHERE assignment.tenant_id=context.tenant_id
           AND assignment.location_id=requested_location_id
           AND assignment.employee_membership_id=eligible.membership_id
           AND assignment.status='active'
           AND (assignment.active_until IS NULL OR assignment.active_until >= (
             SELECT local_date FROM location_context
           ))
         ORDER BY assignment.active_from DESC,assignment.id DESC LIMIT 1
      ) AS representative
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id',membership_id,'employee_location_id',assignment_id,
           'membership_id',membership_id,'version',version,'label',label,
           'role',role,'location_role',location_role,'status',status,
           'active_from',active_from,'active_until',active_until
         ) ORDER BY membership_id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),
         count(*)>requested_limit
    INTO items,has_more FROM page;
  RETURN jsonb_build_object(
    'items',items,
    'next_key',CASE WHEN has_more
      THEN items->(jsonb_array_length(items)-1)->>'membership_id' ELSE NULL END
  );
END
$$;

-- Resolve an assignment for each scheduled local date. Latest effective start
-- wins deterministically if legacy data contains overlapping active rows.
CREATE OR REPLACE FUNCTION bm.resolve_scheduling_employee_locations(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_location_id uuid, requested_subjects jsonb
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; item jsonb; subject_membership_id uuid; local_date date;
  employee_location_id uuid; results jsonb:='[]'::jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id,requested_support_grant_id
  );
  IF NOT FOUND OR
     (context.support_grant_id IS NULL AND
      context.membership_role NOT IN ('primary_owner','partner','manager')) OR
     NOT bm.schedule_action_authorized(
       context.tenant_id,context.actor_id,context.membership_id,
       context.support_grant_id,requested_location_id,'view',false
     ) THEN RETURN NULL; END IF;
  IF jsonb_typeof(requested_subjects)<>'array' OR
     jsonb_array_length(requested_subjects) NOT BETWEEN 1 AND 1000 OR NOT EXISTS (
       SELECT 1 FROM bm.locations
        WHERE tenant_id=context.tenant_id AND id=requested_location_id
     ) THEN RETURN NULL; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(requested_subjects) LOOP
    IF jsonb_typeof(item)<>'object' OR
       item-ARRAY['subjectMembershipId','localDate']::text[]<>'{}'::jsonb OR
       NOT (item?&ARRAY['subjectMembershipId','localDate']::text[]) THEN RETURN NULL; END IF;
    BEGIN
      subject_membership_id:=(item->>'subjectMembershipId')::uuid;
      local_date:=(item->>'localDate')::date;
    EXCEPTION WHEN OTHERS THEN RETURN NULL; END;
    SELECT assignment.id INTO employee_location_id
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id=assignment.tenant_id
       AND membership.id=assignment.employee_membership_id
      JOIN bm_auth.users AS identity ON identity.id=membership.user_id
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.location_id=requested_location_id
       AND assignment.employee_membership_id=subject_membership_id
       AND assignment.status='active' AND assignment.active_from<=local_date
       AND (assignment.active_until IS NULL OR assignment.active_until>=local_date)
       AND membership.status='active' AND identity.status='active'
     ORDER BY assignment.active_from DESC,assignment.id DESC LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    results:=results||jsonb_build_array(jsonb_build_object(
      'subjectMembershipId',subject_membership_id,'localDate',local_date,
      'employeeLocationId',employee_location_id
    ));
  END LOOP;
  RETURN results;
END
$$;

-- Own-record mutation keeps the original 36-hour rule but no longer requires
-- a published shift. Current exact-location Operations authority still requires
-- an active membership and an effective active assignment.
CREATE OR REPLACE FUNCTION bm.safe_drop_mutation_authority(
  context_tenant_id uuid, context_actor_id uuid, context_membership_id uuid,
  context_membership_role text, context_support_grant_id uuid,
  requested_location_id uuid, record_original_author_kind text,
  record_original_author_id uuid, record_first_saved_at timestamptz,
  requested_action text, authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE authority jsonb;
BEGIN
  IF requested_action NOT IN ('edit','cancel') THEN RETURN jsonb_build_object('allowed',false); END IF;
  IF requested_action='edit' AND authoritative_instant>=record_first_saved_at+interval '36 hours' THEN
    IF context_support_grant_id IS NULL AND bm.safe_drop_primary_owner_authorized(
         context_tenant_id,context_actor_id,context_membership_id,context_membership_role
       ) THEN
      authority:=bm.resolve_operations_authority(
        context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
        NULL,requested_location_id,'edit',ARRAY['operations.*']::text[],true,
        authoritative_instant
      );
      IF COALESCE((authority->>'allowed')::boolean,false) THEN
        RETURN authority||jsonb_build_object('mutationRole','primary_owner_after_window');
      END IF;
    END IF;
    RETURN jsonb_build_object('allowed',false);
  END IF;
  authority:=bm.resolve_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    context_support_grant_id,requested_location_id,requested_action,
    ARRAY['operations.*']::text[],true,authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed',false);
  END IF;
  IF context_support_grant_id IS NULL AND context_membership_role='employee' THEN
    IF record_original_author_kind<>'tenant_membership' OR
       record_original_author_id IS DISTINCT FROM context_membership_id THEN
      RETURN jsonb_build_object('allowed',false);
    END IF;
    RETURN authority||jsonb_build_object(
      'mutationRole','employee_own',
      'employeeLocationId',NULLIF(authority->>'employeeLocationId','')
    );
  END IF;
  RETURN authority||jsonb_build_object('mutationRole',CASE
    WHEN bm.safe_drop_primary_owner_authorized(
      context_tenant_id,context_actor_id,context_membership_id,context_membership_role
    ) THEN 'primary_owner' ELSE context_membership_role END);
END
$$;

CREATE OR REPLACE FUNCTION bm.payout_mutation_authority(
  context_tenant_id uuid, context_actor_id uuid, context_membership_id uuid,
  context_membership_role text, context_support_grant_id uuid,
  requested_location_id uuid, record_original_author_kind text,
  record_original_author_id uuid, record_first_saved_at timestamptz,
  requested_action text, authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE authority jsonb;
BEGIN
  IF requested_action NOT IN ('edit','cancel') THEN RETURN jsonb_build_object('allowed',false); END IF;
  IF requested_action='edit' AND authoritative_instant>=record_first_saved_at+interval '36 hours' THEN
    IF context_support_grant_id IS NULL AND bm.payout_primary_owner_authorized(
         context_tenant_id,context_actor_id,context_membership_id,context_membership_role
       ) THEN
      authority:=bm.resolve_operations_authority(
        context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
        NULL,requested_location_id,'edit',ARRAY['operations.*']::text[],true,
        authoritative_instant
      );
      IF COALESCE((authority->>'allowed')::boolean,false) THEN
        RETURN authority||jsonb_build_object('mutationRole','primary_owner_after_window');
      END IF;
    END IF;
    RETURN jsonb_build_object('allowed',false);
  END IF;
  authority:=bm.resolve_operations_authority(
    context_tenant_id,context_actor_id,context_membership_id,context_membership_role,
    context_support_grant_id,requested_location_id,requested_action,
    ARRAY['operations.*']::text[],true,authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed',false);
  END IF;
  IF context_support_grant_id IS NULL AND context_membership_role='employee' THEN
    IF record_original_author_kind<>'tenant_membership' OR
       record_original_author_id IS DISTINCT FROM context_membership_id THEN
      RETURN jsonb_build_object('allowed',false);
    END IF;
    RETURN authority||jsonb_build_object(
      'mutationRole','employee_own',
      'employeeLocationId',NULLIF(authority->>'employeeLocationId','')
    );
  END IF;
  RETURN authority||jsonb_build_object('mutationRole',context_membership_role);
END
$$;

-- Operations reads are permission- and assignment-scoped, not shift-scoped.
-- Existing business-date bounds, snapshot fencing, payout privacy, pagination,
-- and lifecycle checks remain unchanged.
CREATE OR REPLACE FUNCTION bm.list_safe_drop_revisions(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid,
  after_revision_number integer,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; record_row record;
  page_items jsonb; next_revision_number integer;
BEGIN
  IF requested_limit IS NULL OR requested_limit<1 OR requested_limit>100 OR
     (after_revision_number IS NOT NULL AND after_revision_number<1) THEN
    RAISE EXCEPTION 'invalid safe drop revision page request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,requested_support_grant_id);
  IF NOT FOUND OR NOT bm.location_active_at(context.tenant_id,requested_location_id,statement_timestamp()) THEN RETURN NULL; END IF;
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],
    false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT record.id INTO record_row FROM bm.operation_records AS record
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.id=requested_record_id AND record.kind='safe_drop';
  IF NOT FOUND THEN RETURN NULL; END IF;
  WITH page AS (
    SELECT revision.id,revision.version,revision.saved_at,revision.change,
           revision.actor_user_id,revision.actor_kind,
           row_number() OVER (ORDER BY revision.version) AS ordinal
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id=context.tenant_id AND revision.location_id=requested_location_id
       AND revision.operation_record_id=requested_record_id
       AND (after_revision_number IS NULL OR revision.version>after_revision_number)
     ORDER BY revision.version LIMIT requested_limit+1
  ), selected AS (SELECT * FROM page WHERE ordinal<=requested_limit)
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'revision_id',selected.id,'revision_number',selected.version,
           'version',selected.version,'committed_at',bm.operations_utc_text(selected.saved_at),
           'transition',selected.change,
           'actor',jsonb_build_object('id',selected.actor_user_id,'kind',selected.actor_kind),
           'safe_drop',bm.project_safe_drop_revision(
             context.tenant_id,requested_record_id,selected.id)
         ) ORDER BY selected.version),'[]'::jsonb),
         CASE WHEN (SELECT count(*) FROM page)>requested_limit
              THEN (SELECT version FROM selected ORDER BY version DESC LIMIT 1) ELSE NULL END
    INTO page_items,next_revision_number FROM selected;
  RETURN jsonb_build_object('items',page_items,'nextRevisionNumber',next_revision_number);
END
$$;

CREATE OR REPLACE FUNCTION bm.get_safe_drop(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; record_row record;
  correction_authority jsonb; cancellation_authority jsonb; projected jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,requested_support_grant_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],
    false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT record.* INTO record_row FROM bm.operation_records AS record
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.id=requested_record_id AND record.kind='safe_drop';
  IF NOT FOUND THEN RETURN NULL; END IF;
  projected:=bm.project_safe_drop_revision(
    context.tenant_id,record_row.id,record_row.current_revision_id
  );
  correction_authority:=bm.safe_drop_mutation_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,record_row.original_author_kind,
    record_row.original_author_id,record_row.first_saved_at,'edit',statement_timestamp()
  );
  cancellation_authority:=bm.safe_drop_mutation_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,record_row.original_author_kind,
    record_row.original_author_id,record_row.first_saved_at,'cancel',statement_timestamp()
  );
  RETURN projected || jsonb_build_object('capabilities',jsonb_build_object(
    'canCorrect',record_row.current_state='active' AND COALESCE((correction_authority->>'allowed')::boolean,false),
    'canCancel',record_row.current_state='active' AND COALESCE((cancellation_authority->>'allowed')::boolean,false)
  ));
END
$$;

CREATE OR REPLACE FUNCTION bm.list_safe_drops(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_status_filter text,
  requested_snapshot_id uuid,
  requested_as_of timestamptz,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; day_row record;
  snapshot_as_of timestamptz; head_fence text; policy_fence text;
  resolved_snapshot_id uuid; current_business_date date; use_authoritative_current boolean;
  pnc_total numeric; reg_total numeric; liquid_total numeric; grand_total numeric;
  page_items jsonb; page_has_more boolean; next_occurred_at timestamptz; next_record_id uuid;
BEGIN
  IF requested_status_filter NOT IN ('active','cancelled','all') OR requested_limit IS NULL OR
     requested_limit<1 OR requested_limit>100 OR
     (requested_snapshot_id IS NULL)<>(requested_as_of IS NULL) OR
     (after_occurred_at IS NULL)<>(after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop page request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501'; END IF;
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],
    false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501';
  END IF;
  policy_fence:=COALESCE(authority->>'authorityId','')||':'||
    COALESCE(authority->>'authorityVersion','')||':status='||requested_status_filter;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' THEN
    SELECT derived.business_date INTO current_business_date
      FROM bm.operations_business_day_for_instant(
        context.tenant_id,requested_location_id,statement_timestamp(),false
      ) AS derived;
    IF requested_business_date NOT IN (current_business_date,current_business_date-1) THEN
      RAISE EXCEPTION 'employee day selection not authorized' USING ERRCODE='42501';
    END IF;
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id,requested_location_id,requested_business_date,false
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE='BM503'; END IF;
  use_authoritative_current:=requested_as_of IS NULL;
  snapshot_as_of:=COALESCE(requested_as_of,statement_timestamp());
  WITH global_heads AS MATERIALIZED (
    SELECT * FROM bm.operation_visible_heads_at(
      context.tenant_id,requested_location_id,snapshot_as_of,use_authoritative_current
    )
  ), day_heads AS (
    SELECT head.* FROM global_heads AS head
     WHERE head.business_day_id=day_row.id
       AND EXISTS (
         SELECT 1 FROM bm.operation_records AS record
          WHERE record.tenant_id=context.tenant_id
            AND record.id=head.operation_record_id AND record.kind='safe_drop'
       )
  )
  SELECT encode(sha256(convert_to(COALESCE(string_agg(
           day_heads.operation_record_id::text||':'||day_heads.version::text||':'||
           day_heads.revision_id::text||':'||day_heads.state,',' ORDER BY day_heads.operation_record_id
         ),''),'UTF8')),'hex') INTO head_fence FROM day_heads;
  resolved_snapshot_id:=bm.operations_snapshot_id(
    context.tenant_id,requested_location_id,day_row.id,day_row.snapshot_version,
    context.actor_id,policy_fence,snapshot_as_of,head_fence
  );
  IF requested_snapshot_id IS NOT NULL AND requested_snapshot_id<>resolved_snapshot_id THEN
    RAISE EXCEPTION 'safe drop snapshot conflict' USING ERRCODE='BM409';
  END IF;
  WITH global_heads AS MATERIALIZED (
    SELECT * FROM bm.operation_visible_heads_at(
      context.tenant_id,requested_location_id,snapshot_as_of,use_authoritative_current
    )
  ), day_heads AS (
    SELECT head.* FROM global_heads AS head
     WHERE head.business_day_id=day_row.id
       AND EXISTS (
         SELECT 1 FROM bm.operation_records AS record
          WHERE record.tenant_id=context.tenant_id
            AND record.id=head.operation_record_id AND record.kind='safe_drop'
       )
  ), page AS (
    SELECT day_heads.*,row_number() OVER (
             ORDER BY day_heads.occurred_at,day_heads.operation_record_id
           ) AS page_number
      FROM day_heads
     WHERE (requested_status_filter='all' OR day_heads.state=requested_status_filter)
       AND (after_occurred_at IS NULL OR
            (day_heads.occurred_at,day_heads.operation_record_id)>(after_occurred_at,after_record_id))
     ORDER BY day_heads.occurred_at,day_heads.operation_record_id LIMIT requested_limit+1
  ), selected AS (SELECT * FROM page WHERE page_number<=requested_limit)
  SELECT COALESCE(jsonb_agg(
           (bm.project_safe_drop_revision(context.tenant_id,selected.operation_record_id,
                                          selected.revision_id) - 'cancellation' - 'capabilities')
           ORDER BY selected.page_number
         ),'[]'::jsonb),
         (SELECT count(*)>requested_limit FROM page),
         (SELECT occurred_at FROM selected ORDER BY page_number DESC LIMIT 1),
         (SELECT operation_record_id FROM selected ORDER BY page_number DESC LIMIT 1)
    INTO page_items,page_has_more,next_occurred_at,next_record_id FROM selected;
  WITH global_heads AS MATERIALIZED (
    SELECT * FROM bm.operation_visible_heads_at(
      context.tenant_id,requested_location_id,snapshot_as_of,use_authoritative_current
    )
  ), day_heads AS (
    SELECT head.* FROM global_heads AS head
     WHERE head.business_day_id=day_row.id
       AND EXISTS (
         SELECT 1 FROM bm.operation_records AS record
          WHERE record.tenant_id=context.tenant_id
            AND record.id=head.operation_record_id AND record.kind='safe_drop'
       )
  )
  SELECT COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category='PNC Safe' AND day_heads.state='active'),0),
         COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category='Reg Safe' AND day_heads.state='active'),0),
         COALESCE(sum(safe_drop.amount_minor_units) FILTER (
           WHERE safe_drop.category='Liquid Cash' AND day_heads.state='active'),0)
    INTO pnc_total,reg_total,liquid_total FROM day_heads
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id=context.tenant_id
     AND safe_drop.operation_revision_id=day_heads.revision_id;
  grand_total:=pnc_total+reg_total+liquid_total;
  IF pnc_total>9223372036854775807 OR reg_total>9223372036854775807 OR
     liquid_total>9223372036854775807 OR grand_total>9223372036854775807 THEN
    RAISE EXCEPTION 'safe drop total exceeds bigint range' USING ERRCODE='22003';
  END IF;
  RETURN jsonb_build_object(
    'businessDay',jsonb_build_object(
      'id',day_row.id,'version',day_row.snapshot_version,
      'businessDate',to_char(day_row.business_date,'YYYY-MM-DD'),
      'startsAt',bm.operations_utc_text(day_row.starts_at),
      'endsAt',bm.operations_utc_text(day_row.ends_at),'timezone',day_row.timezone_snapshot,
      'businessDayCutoff',day_row.business_day_cutoff_snapshot::text,
      'currency',day_row.currency_snapshot,'minorUnitPrecision',day_row.currency_precision_snapshot,
      'locationConfigurationVersion',day_row.location_configuration_version),
    'snapshotId',resolved_snapshot_id,'asOf',bm.operations_utc_text(snapshot_as_of),
    'items',page_items,'hasMore',page_has_more,
    'nextKey',CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt',bm.operations_utc_text(next_occurred_at),'recordId',next_record_id) ELSE NULL END,
    'totals',jsonb_build_object(
      'businessDate',to_char(day_row.business_date,'YYYY-MM-DD'),
      'asOf',bm.operations_utc_text(snapshot_as_of),'snapshotId',resolved_snapshot_id,
      'pncSafe',jsonb_build_object('currency',day_row.currency_snapshot,'minorUnits',pnc_total::text),
      'regSafe',jsonb_build_object('currency',day_row.currency_snapshot,'minorUnits',reg_total::text),
      'liquidCash',jsonb_build_object('currency',day_row.currency_snapshot,'minorUnits',liquid_total::text),
      'total',jsonb_build_object('currency',day_row.currency_snapshot,'minorUnits',grand_total::text))
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.get_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  authority jsonb;
  record_row record;
  current_business_date date;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN RETURN NULL; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN RETURN NULL; END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT record.id, record.current_revision_id, day.business_date INTO record_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = record.current_revision_id
     AND revision.version = record.current_version
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.location_id = revision.location_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    SELECT derived.business_date INTO current_business_date
      FROM bm.operations_business_day_for_instant(
        context.tenant_id, requested_location_id, statement_timestamp(), false
      ) AS derived;
    IF record_row.business_date NOT IN (current_business_date, current_business_date - 1) THEN
      RETURN NULL;
    END IF;
  END IF;
  RETURN bm.project_payout_revision(
    context.tenant_id, record_row.id, record_row.current_revision_id,
    context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.list_payouts(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  authority jsonb;
  day_row record;
  current_business_date date;
  page_items jsonb;
  page_has_more boolean;
  next_occurred_at timestamptz;
  next_record_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations AS location
     WHERE location.tenant_id = context.tenant_id
       AND location.id = requested_location_id
  ) THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    SELECT derived.business_date INTO current_business_date
      FROM bm.operations_business_day_for_instant(
        context.tenant_id, requested_location_id, statement_timestamp(), false
      ) AS derived;
    IF requested_business_date NOT IN (current_business_date, current_business_date - 1) THEN
      RAISE EXCEPTION 'employee day selection not authorized' USING ERRCODE = '42501';
    END IF;
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id, requested_location_id, requested_business_date, false
  );
  IF NOT FOUND THEN
    RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503';
  END IF;

  WITH current_heads AS MATERIALIZED (
    SELECT record.id AS operation_record_id,
           revision.id AS revision_id,
           revision.occurred_at, revision.business_day_id, revision.state
      FROM bm.operation_records AS record
      JOIN bm.operation_record_revisions AS revision
        ON revision.tenant_id = record.tenant_id
       AND revision.operation_record_id = record.id
       AND revision.id = record.current_revision_id
       AND revision.version = record.current_version
     WHERE record.tenant_id = context.tenant_id
       AND record.location_id = requested_location_id
       AND record.kind = 'payout'
  ), day_heads AS (
    SELECT * FROM current_heads
     WHERE business_day_id = day_row.id AND state = 'active'
  ), page AS (
    SELECT day_heads.*, row_number() OVER (
             ORDER BY day_heads.occurred_at, day_heads.operation_record_id
           ) AS page_number
      FROM day_heads
     WHERE after_occurred_at IS NULL OR
           (day_heads.occurred_at, day_heads.operation_record_id) >
           (after_occurred_at, after_record_id)
     ORDER BY day_heads.occurred_at, day_heads.operation_record_id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE page_number <= requested_limit
  ), projected AS (
    SELECT selected.page_number, selected.occurred_at,
           selected.operation_record_id,
           bm.project_payout_revision(
             context.tenant_id, selected.operation_record_id,
             selected.revision_id, context.actor_id, context.membership_id,
             context.membership_role, context.support_grant_id
           ) AS item
      FROM selected
  )
  SELECT COALESCE((
           SELECT jsonb_agg(projected.item ORDER BY projected.page_number)
             FROM projected
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT page.occurred_at FROM page
           WHERE page.page_number = requested_limit),
         (SELECT page.operation_record_id FROM page
           WHERE page.page_number = requested_limit)
    INTO page_items, page_has_more, next_occurred_at, next_record_id;

  RETURN jsonb_build_object(
    'items', page_items,
    'hasMore', page_has_more,
    'nextKey', CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt', bm.operations_utc_text(next_occurred_at),
      'recordId', next_record_id
    ) ELSE NULL END
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.list_payouts_frozen(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_snapshot_id uuid,
  requested_as_of timestamptz,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; snapshot_row record;
  day_row record; resolved_snapshot_id uuid; resolved_as_of timestamptz;
  authority_id uuid; authority_version integer; employee_id uuid; employee_version integer;
  payroll_allowed boolean; payroll_id uuid; payroll_version integer;
  page_items jsonb; page_has_more boolean; next_occurred_at timestamptz;
  next_record_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_occurred_at IS NULL) <> (after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL) <> (requested_as_of IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
  END IF;
  authority_id := NULLIF(authority->>'authorityId','')::uuid;
  authority_version := NULLIF(authority->>'authorityVersion','')::integer;
  IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
    employee_id := NULLIF(authority->>'employeeLocationId','')::uuid;
    SELECT assignment.version INTO employee_version
      FROM bm.employee_location_assignments AS assignment
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = employee_id;
    IF employee_id IS NULL OR employee_version IS NULL THEN
      RAISE EXCEPTION 'operations read not authorized' USING ERRCODE = '42501';
    END IF;
  END IF;
  payroll_allowed := bm.payout_payroll_private_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id
  );
  IF payroll_allowed THEN
    IF context.support_grant_id IS NOT NULL THEN
      SELECT support.id, support.version INTO payroll_id, payroll_version
        FROM bm.support_grants AS support
       WHERE support.tenant_id = context.tenant_id
         AND support.id = context.support_grant_id;
    ELSE
      SELECT permission.id, permission.version INTO payroll_id, payroll_version
        FROM bm.permission_grants AS permission
       WHERE permission.tenant_id = context.tenant_id
         AND permission.membership_id = context.membership_id
         AND permission.feature = 'payroll'
         AND permission.revoked_at IS NULL
         AND permission.starts_at <= statement_timestamp()
         AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
         AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
         AND 'view' = ANY(permission.actions)
       ORDER BY permission.location_id NULLS FIRST, permission.id LIMIT 1;
    END IF;
    IF payroll_id IS NULL THEN
      RAISE EXCEPTION 'payroll projection authority unavailable' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF requested_snapshot_id IS NULL THEN
    SELECT * INTO day_row FROM bm.operations_business_day_for_date(
      context.tenant_id, requested_location_id, requested_business_date, true
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
    resolved_snapshot_id := gen_random_uuid();
    resolved_as_of := statement_timestamp();
    INSERT INTO bm.payout_read_snapshots
      (tenant_id,id,location_id,business_day_id,business_date,as_of,head_fence,
       actor_id,membership_id,support_grant_id,effective_limit,complete_filter,
       operations_authority_id,operations_authority_version,
       payroll_projection_authority_id,payroll_projection_authority_version,
       employee_authority_id,employee_authority_version)
    VALUES
      (context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
       requested_business_date,resolved_as_of,resolved_as_of,context.actor_id,
       context.membership_id,context.support_grant_id,requested_limit,'all',
       authority_id,authority_version,payroll_id,payroll_version,
       employee_id,employee_version);
    INSERT INTO bm.payout_read_snapshot_rows
      (tenant_id,snapshot_id,location_id,business_day_id,operation_record_id,
       operation_revision_id,occurred_at)
    SELECT context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
           candidate.operation_record_id,candidate.revision_id,candidate.occurred_at
      FROM (
        SELECT DISTINCT ON (revision.operation_record_id)
               revision.operation_record_id,revision.id AS revision_id,
               revision.occurred_at,revision.state,revision.business_day_id
          FROM bm.operation_record_revisions AS revision
          JOIN bm.operation_records AS stable
            ON stable.tenant_id=revision.tenant_id
           AND stable.id=revision.operation_record_id
           AND stable.kind='payout'
         WHERE revision.tenant_id=context.tenant_id
           AND revision.location_id=requested_location_id
           AND revision.saved_at <= resolved_as_of
         ORDER BY revision.operation_record_id, revision.version DESC
      ) AS candidate
     WHERE candidate.business_day_id=day_row.id AND candidate.state='active';
  ELSE
    SELECT * INTO snapshot_row
      FROM bm.payout_read_snapshots AS snapshot
     WHERE snapshot.tenant_id=context.tenant_id AND snapshot.id=requested_snapshot_id;
    IF NOT FOUND OR snapshot_row.location_id <> requested_location_id OR
       snapshot_row.business_date <> requested_business_date OR
       snapshot_row.as_of <> requested_as_of OR
       snapshot_row.actor_id <> context.actor_id OR
       snapshot_row.membership_id IS DISTINCT FROM context.membership_id OR
       snapshot_row.support_grant_id IS DISTINCT FROM context.support_grant_id OR
       snapshot_row.effective_limit <> requested_limit OR
       snapshot_row.complete_filter <> 'all' OR
       snapshot_row.operations_authority_id <> authority_id OR
       snapshot_row.operations_authority_version <> authority_version OR
       snapshot_row.payroll_projection_authority_id IS DISTINCT FROM payroll_id OR
       snapshot_row.payroll_projection_authority_version IS DISTINCT FROM payroll_version OR
       snapshot_row.employee_authority_id IS DISTINCT FROM employee_id OR
       snapshot_row.employee_authority_version IS DISTINCT FROM employee_version THEN
      RAISE EXCEPTION 'payout snapshot state conflict' USING ERRCODE = 'BM409';
    END IF;
    resolved_snapshot_id := requested_snapshot_id;
    resolved_as_of := requested_as_of;
  END IF;

  WITH page AS (
    SELECT row.operation_record_id,row.operation_revision_id,row.occurred_at,
           row_number() OVER (ORDER BY row.occurred_at,row.operation_record_id) AS ordinal
      FROM bm.payout_read_snapshot_rows AS row
     WHERE row.tenant_id=context.tenant_id AND row.snapshot_id=resolved_snapshot_id
       AND (after_occurred_at IS NULL OR
            (row.occurred_at,row.operation_record_id) > (after_occurred_at,after_record_id))
     ORDER BY row.occurred_at,row.operation_record_id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE ordinal <= requested_limit
  )
  SELECT COALESCE(jsonb_agg(
           bm.project_payout_revision(
             context.tenant_id,selected.operation_record_id,
             selected.operation_revision_id,context.actor_id,context.membership_id,
             context.membership_role,context.support_grant_id
           ) ORDER BY selected.ordinal
         ), '[]'::jsonb),
         (SELECT count(*) > requested_limit FROM page),
         (SELECT occurred_at FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT operation_record_id FROM selected ORDER BY ordinal DESC LIMIT 1)
    INTO page_items,page_has_more,next_occurred_at,next_record_id FROM selected;
  RETURN jsonb_build_object(
    'snapshotId',resolved_snapshot_id,
    'asOf',bm.operations_utc_text(resolved_as_of),
    'items',page_items,'hasMore',page_has_more,
    'nextKey',CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt',bm.operations_utc_text(next_occurred_at),'recordId',next_record_id
    ) ELSE NULL END
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.list_payouts_frozen(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_status_filter text,
  requested_snapshot_id uuid,
  requested_as_of timestamptz,
  after_occurred_at timestamptz,
  after_record_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; authority jsonb; snapshot_row record; day_row record;
  resolved_snapshot_id uuid; resolved_as_of timestamptz; authority_id uuid;
  authority_version integer; employee_id uuid; employee_version integer;
  payroll_allowed boolean; payroll_id uuid; payroll_version integer;
  page_items jsonb; page_has_more boolean; next_occurred_at timestamptz; next_record_id uuid;
BEGIN
  IF requested_status_filter NOT IN ('active','cancelled','all') OR requested_limit IS NULL OR
     requested_limit<1 OR requested_limit>100 OR
     (after_occurred_at IS NULL)<>(after_record_id IS NULL) OR
     (requested_snapshot_id IS NULL)<>(requested_as_of IS NULL) OR
     (requested_snapshot_id IS NULL AND after_record_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid payout page request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,requested_support_grant_id);
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id,requested_location_id,statement_timestamp()
     ) THEN RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501'; END IF;
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],
    false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501';
  END IF;
  authority_id:=NULLIF(authority->>'authorityId','')::uuid;
  authority_version:=NULLIF(authority->>'authorityVersion','')::integer;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' THEN
    employee_id:=NULLIF(authority->>'employeeLocationId','')::uuid;
    SELECT assignment.version INTO employee_version
      FROM bm.employee_location_assignments AS assignment
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.location_id=requested_location_id
       AND assignment.id=employee_id;
    IF employee_id IS NULL OR employee_version IS NULL THEN
      RAISE EXCEPTION 'operations read not authorized' USING ERRCODE='42501';
    END IF;
  END IF;
  payroll_allowed:=bm.payout_payroll_private_authorized(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id
  );
  IF payroll_allowed THEN
    IF context.support_grant_id IS NOT NULL THEN
      SELECT support.id,support.version INTO payroll_id,payroll_version
        FROM bm.support_grants AS support
       WHERE support.tenant_id=context.tenant_id AND support.id=context.support_grant_id;
    ELSE
      SELECT permission.id,permission.version INTO payroll_id,payroll_version
        FROM bm.permission_grants AS permission
       WHERE permission.tenant_id=context.tenant_id
         AND permission.membership_id=context.membership_id AND permission.feature='payroll'
         AND permission.revoked_at IS NULL AND permission.starts_at<=statement_timestamp()
         AND (permission.ends_at IS NULL OR statement_timestamp()<permission.ends_at)
         AND (permission.location_id IS NULL OR permission.location_id=requested_location_id)
         AND 'view'=ANY(permission.actions)
       ORDER BY permission.location_id NULLS FIRST,permission.id LIMIT 1;
    END IF;
    IF payroll_id IS NULL THEN
      RAISE EXCEPTION 'payroll projection authority unavailable' USING ERRCODE='42501';
    END IF;
  END IF;
  IF requested_snapshot_id IS NULL THEN
    SELECT * INTO day_row FROM bm.operations_business_day_for_date(
      context.tenant_id,requested_location_id,requested_business_date,true
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE='BM503'; END IF;
    resolved_snapshot_id:=gen_random_uuid(); resolved_as_of:=statement_timestamp();
    INSERT INTO bm.payout_read_snapshots
      (tenant_id,id,location_id,business_day_id,business_date,as_of,head_fence,
       actor_id,membership_id,support_grant_id,effective_limit,complete_filter,
       operations_authority_id,operations_authority_version,
       payroll_projection_authority_id,payroll_projection_authority_version,
       employee_authority_id,employee_authority_version)
    VALUES
      (context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
       requested_business_date,resolved_as_of,resolved_as_of,context.actor_id,
       context.membership_id,context.support_grant_id,requested_limit,requested_status_filter,
       authority_id,authority_version,payroll_id,payroll_version,employee_id,employee_version);
    INSERT INTO bm.payout_read_snapshot_rows
      (tenant_id,snapshot_id,location_id,business_day_id,operation_record_id,
       operation_revision_id,occurred_at)
    SELECT context.tenant_id,resolved_snapshot_id,requested_location_id,day_row.id,
           candidate.operation_record_id,candidate.revision_id,candidate.occurred_at
      FROM (
        SELECT DISTINCT ON (revision.operation_record_id)
               revision.operation_record_id,revision.id AS revision_id,
               revision.occurred_at,revision.state,revision.business_day_id
          FROM bm.operation_record_revisions AS revision
          JOIN bm.operation_records AS stable
            ON stable.tenant_id=revision.tenant_id AND stable.id=revision.operation_record_id
           AND stable.kind='payout'
         WHERE revision.tenant_id=context.tenant_id
           AND revision.location_id=requested_location_id AND revision.saved_at<=resolved_as_of
         ORDER BY revision.operation_record_id,revision.version DESC
      ) AS candidate
     WHERE candidate.business_day_id=day_row.id
       AND (requested_status_filter='all' OR candidate.state=requested_status_filter);
  ELSE
    SELECT * INTO snapshot_row FROM bm.payout_read_snapshots AS snapshot
     WHERE snapshot.tenant_id=context.tenant_id AND snapshot.id=requested_snapshot_id;
    IF NOT FOUND OR snapshot_row.location_id<>requested_location_id OR
       snapshot_row.business_date<>requested_business_date OR snapshot_row.as_of<>requested_as_of OR
       snapshot_row.actor_id<>context.actor_id OR
       snapshot_row.membership_id IS DISTINCT FROM context.membership_id OR
       snapshot_row.support_grant_id IS DISTINCT FROM context.support_grant_id OR
       snapshot_row.effective_limit<>requested_limit OR
       snapshot_row.complete_filter<>requested_status_filter OR
       snapshot_row.operations_authority_id<>authority_id OR
       snapshot_row.operations_authority_version<>authority_version OR
       snapshot_row.payroll_projection_authority_id IS DISTINCT FROM payroll_id OR
       snapshot_row.payroll_projection_authority_version IS DISTINCT FROM payroll_version OR
       snapshot_row.employee_authority_id IS DISTINCT FROM employee_id OR
       snapshot_row.employee_authority_version IS DISTINCT FROM employee_version THEN
      RAISE EXCEPTION 'payout snapshot state conflict' USING ERRCODE='BM409';
    END IF;
    resolved_snapshot_id:=requested_snapshot_id; resolved_as_of:=requested_as_of;
  END IF;
  WITH page AS (
    SELECT row.operation_record_id,row.operation_revision_id,row.occurred_at,
           row_number() OVER (ORDER BY row.occurred_at,row.operation_record_id) AS ordinal
      FROM bm.payout_read_snapshot_rows AS row
     WHERE row.tenant_id=context.tenant_id AND row.snapshot_id=resolved_snapshot_id
       AND (after_occurred_at IS NULL OR
            (row.occurred_at,row.operation_record_id)>(after_occurred_at,after_record_id))
     ORDER BY row.occurred_at,row.operation_record_id LIMIT requested_limit+1
  ), selected AS (SELECT * FROM page WHERE ordinal<=requested_limit)
  SELECT COALESCE(jsonb_agg(
           (bm.project_payout_revision(
             context.tenant_id,selected.operation_record_id,selected.operation_revision_id,
             context.actor_id,context.membership_id,context.membership_role,context.support_grant_id
           ) - 'cancellation') ORDER BY selected.ordinal
         ),'[]'::jsonb),
         (SELECT count(*)>requested_limit FROM page),
         (SELECT occurred_at FROM selected ORDER BY ordinal DESC LIMIT 1),
         (SELECT operation_record_id FROM selected ORDER BY ordinal DESC LIMIT 1)
    INTO page_items,page_has_more,next_occurred_at,next_record_id FROM selected;
  RETURN jsonb_build_object(
    'snapshotId',resolved_snapshot_id,'asOf',bm.operations_utc_text(resolved_as_of),
    'items',page_items,'hasMore',page_has_more,
    'nextKey',CASE WHEN page_has_more THEN jsonb_build_object(
      'occurredAt',bm.operations_utc_text(next_occurred_at),'recordId',next_record_id) ELSE NULL END
  );
END
$$;

ALTER FUNCTION bm.ensure_employee_operations_default() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.replace_employee_operations_default() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.discover_schedule_people(uuid,uuid,uuid,text,uuid,integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.resolve_scheduling_employee_locations(uuid,uuid,uuid,jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.safe_drop_mutation_authority(
  uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz
) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_mutation_authority(
  uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz
) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.ensure_employee_operations_default()
  FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.replace_employee_operations_default()
  FROM PUBLIC,bm_app,bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
