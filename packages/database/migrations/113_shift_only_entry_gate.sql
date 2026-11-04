-- Phase 2 step 3 (D-44, part 2c, database gate): when a location's shift-only switch is on, an
-- employee can enter Safe Drops, Payouts and Lottery only while on a live shift (or covered by
-- temporary coverage), judged by the one existing live-shift rule.
--  * bm.evaluate_live_subject_fact_at (migration 030) is the single "on a live shift" rule. It now
--    reads each shift's grace through bm.effective_shift_grace_seconds, so a location with the
--    switch on uses its one grace setting (migration 112); with the switch off nothing changes.
--  * bm.employee_shift_gate_blocks: true only for an employee (no support grant) at a location whose
--    switch is on and who is not live. Managers, partners, owners and support are never blocked.
--  * Gated: create_safe_drop, create_payout, and the Lottery access check (non-personal path).
--    Refusal is error 42501 with the message 'shift_required' so the screens can show the locked page.
--  * Not gated, by design: hours and pay (time logs), an employee correcting or cancelling their own
--    entry within the existing 36 hours (the personal path), fuel and EBT (already require a live shift).
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.evaluate_live_subject_fact_at(
  resolved_tenant_id uuid,
  resolved_membership_id uuid,
  requested_location_id uuid,
  requested_action text,
  normalized_fields text[],
  evaluated_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authority_row record;
  subject_user_id uuid;
  assignment_scope_authorized boolean;
BEGIN
  SELECT membership.user_id INTO subject_user_id
    FROM bm.tenant_memberships AS membership
    JOIN bm_auth.users AS identity
      ON identity.id = membership.user_id AND identity.status = 'active'
   WHERE membership.tenant_id = resolved_tenant_id
     AND membership.id = resolved_membership_id
     AND membership.status = 'active';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  assignment_scope_authorized := bm.schedule_scope_authorized(
    resolved_tenant_id, subject_user_id, resolved_membership_id, NULL,
    requested_location_id, ARRAY[requested_action]::text[], normalized_fields,
    evaluated_at, false, false
  );

  SELECT candidate.authority, candidate.authority_id,
         candidate.employee_location_assignment_id
    INTO authority_row
    FROM (
      SELECT 'published_assignment'::text AS authority,
             assignment.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             1 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.shift_assignments AS assignment
          ON assignment.tenant_id = employee_location.tenant_id
         AND assignment.location_id = employee_location.location_id
         AND assignment.employee_location_assignment_id = employee_location.id
         AND assignment.state = 'published'
        JOIN bm.schedule_versions AS schedule
          ON schedule.tenant_id = assignment.tenant_id
         AND schedule.location_id = assignment.location_id
         AND schedule.id = assignment.schedule_version_id
         AND schedule.status = 'published'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.employee_membership_id = resolved_membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (evaluated_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             (evaluated_at AT TIME ZONE location.timezone)::date)
         AND assignment_scope_authorized
         AND assignment.resolved_start_at - bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id, assignment.resolved_end_at, assignment.grace_before_seconds) * interval '1 second' <= evaluated_at
         AND evaluated_at < assignment.resolved_end_at + bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id, assignment.resolved_end_at, assignment.grace_after_seconds) * interval '1 second'
      UNION ALL
      SELECT 'temporary_coverage'::text AS authority,
             coverage.id AS authority_id,
             employee_location.id AS employee_location_assignment_id,
             2 AS priority
        FROM bm.employee_location_assignments AS employee_location
        JOIN bm.temporary_coverage_grants AS coverage
          ON coverage.tenant_id = employee_location.tenant_id
         AND coverage.location_id = employee_location.location_id
         AND coverage.employee_location_assignment_id = employee_location.id
         AND coverage.status = 'active'
        JOIN bm.locations AS location
          ON location.tenant_id = employee_location.tenant_id
         AND location.id = employee_location.location_id
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.employee_membership_id = resolved_membership_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.status = 'active'
         AND employee_location.active_from <=
             (evaluated_at AT TIME ZONE location.timezone)::date
         AND (employee_location.active_until IS NULL OR employee_location.active_until >=
             (evaluated_at AT TIME ZONE location.timezone)::date)
         AND coverage.starts_at <= evaluated_at
         AND evaluated_at < coverage.ends_at
         AND requested_action = ANY(coverage.allowed_actions)
         AND normalized_fields <@ coverage.allowed_fields
    ) AS candidate
   ORDER BY candidate.priority, candidate.authority_id
   LIMIT 1;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('allowed', false, 'authority', NULL,
      'authorityId', NULL, 'employeeLocationId', NULL);
  END IF;
  RETURN jsonb_build_object(
    'allowed', true,
    'authority', authority_row.authority,
    'authorityId', authority_row.authority_id,
    'employeeLocationId', authority_row.employee_location_assignment_id
  );
END
$$;

CREATE FUNCTION bm.employee_shift_gate_blocks(
  p_tenant uuid, p_membership uuid, p_role text, p_support_grant uuid,
  p_location uuid, p_action text, p_at timestamptz
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT p_role = 'employee' AND p_support_grant IS NULL
     AND EXISTS (SELECT 1 FROM bm.location_shift_access s
                  WHERE s.tenant_id = p_tenant AND s.location_id = p_location AND s.shift_only)
     AND COALESCE((bm.evaluate_live_subject_fact_at(
           p_tenant, p_membership, p_location, p_action, ARRAY['operations.*']::text[], p_at
         )->>'allowed')::boolean, false) IS NOT TRUE
$function$;
ALTER FUNCTION bm.employee_shift_gate_blocks(uuid,uuid,text,uuid,uuid,text,timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.employee_shift_gate_blocks(uuid,uuid,text,uuid,uuid,text,timestamptz) FROM PUBLIC, bm_worker;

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
     (requested_category <> 'PNC Safe' AND requested_pnc_machine_id IS NOT NULL) THEN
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
  IF bm.employee_shift_gate_blocks(context.tenant_id, context.membership_id, context.membership_role,
       context.support_grant_id, requested_location_id, 'create', statement_timestamp()) THEN
    RAISE EXCEPTION 'shift_required' USING ERRCODE = '42501';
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
    SELECT * INTO machine_row FROM bm.pnc_single_safe(context.tenant_id,requested_location_id,requested_occurred_at);
    IF requested_pnc_machine_id IS NOT NULL AND requested_pnc_machine_id<>machine_row.id THEN
      RAISE EXCEPTION 'PNC configuration required' USING ERRCODE='BM422';
    END IF;
    requested_pnc_machine_id:=machine_row.id;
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
  IF bm.employee_shift_gate_blocks(context.tenant_id, context.membership_id, context.membership_role,
       context.support_grant_id, requested_location_id, 'create', statement_timestamp()) THEN
    RAISE EXCEPTION 'shift_required' USING ERRCODE = '42501';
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

CREATE OR REPLACE FUNCTION bm.lottery_context(session_id uuid,support_id uuid,loc uuid,action text,
  mutation boolean,requested_date date DEFAULT NULL,personal boolean DEFAULT false,check_enabled boolean DEFAULT true)
RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid,membership_role text,support_grant_id uuid,authority jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; auth jsonb; today date;
BEGIN
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,support_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF ctx.support_grant_id IS NULL AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=ctx.actor_id) THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF personal AND ctx.membership_role='employee' THEN
    IF ctx.membership_id IS NULL OR ctx.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm_auth.sessions s WHERE s.id=session_id FOR SHARE;
    PERFORM 1 FROM bm_auth.users u WHERE u.id=ctx.actor_id AND u.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id=ctx.tenant_id AND m.id=ctx.membership_id AND m.status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id ORDER BY p.id FOR SHARE;
    auth:=bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,loc,action,ARRAY['operations.*'],clock_timestamp());
  ELSE
    auth:=bm.lock_timekeeping_replay_authority(session_id,ctx.tenant_id,ctx.actor_id,ctx.membership_id,
      ctx.membership_role,ctx.support_grant_id,loc,action,ARRAY['operations.*'],mutation,clock_timestamp());
  END IF;
  IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  IF check_enabled THEN
    PERFORM 1 FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
  END IF;
  IF NOT EXISTS(SELECT 1 FROM bm_auth.sessions s WHERE s.id=session_id AND s.expires_at>clock_timestamp()) OR
    ctx.support_grant_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=ctx.tenant_id AND s.id=ctx.support_grant_id
      AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at AND s.status='approved') THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404';
  END IF;
  IF EXISTS(SELECT 1 FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND
      p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath')) AND
      (p.revoked_at IS NOT NULL OR p.starts_at>clock_timestamp() OR p.ends_at<=clock_timestamp())) THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404';
  END IF;
  auth:=auth||jsonb_build_object('permission_versions',(SELECT jsonb_agg(jsonb_build_array(p.id,p.version) ORDER BY p.id)
    FROM bm.permission_grants p WHERE p.tenant_id=ctx.tenant_id AND p.id IN(SELECT value::uuid FROM jsonb_array_elements_text(auth->'authorityPath'))));
  IF ctx.support_grant_id IS NULL AND ctx.membership_role='employee' AND NOT personal THEN
    SELECT day.business_date INTO today FROM bm.operations_business_day_for_instant(ctx.tenant_id,loc,clock_timestamp(),false) day;
    IF requested_date IS NOT NULL AND requested_date NOT IN(today,today-1) THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;

  END IF;
  IF NOT personal AND bm.employee_shift_gate_blocks(ctx.tenant_id,ctx.membership_id,ctx.membership_role,
       ctx.support_grant_id,loc,action,statement_timestamp()) THEN
    RAISE EXCEPTION 'shift_required' USING ERRCODE='42501';
  END IF;
  RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,ctx.support_grant_id,auth;
END $$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
