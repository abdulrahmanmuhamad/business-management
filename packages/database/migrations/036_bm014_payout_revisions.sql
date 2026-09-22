-- BM-014 payout corrections, immutable revision history and cancellation.
-- Forward-only: migrations 001-035 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '036 requires the reviewed executor role';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.operation_record_revisions
  ADD CONSTRAINT operation_record_revisions_payout_version_lineage
  CHECK (version = 1 OR predecessor_revision_id IS NOT NULL) NOT VALID;
ALTER TABLE bm.operation_record_revisions
  VALIDATE CONSTRAINT operation_record_revisions_payout_version_lineage;

CREATE TABLE bm.payout_cancellations (
  tenant_id uuid NOT NULL,
  operation_revision_id uuid NOT NULL,
  operation_record_id uuid NOT NULL,
  location_id uuid NOT NULL,
  cancelled_at timestamptz NOT NULL,
  cancelled_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','support')),
  support_grant_id uuid,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 4000),
  PRIMARY KEY (tenant_id, operation_revision_id),
  UNIQUE (tenant_id, operation_record_id),
  FOREIGN KEY (tenant_id, location_id, operation_revision_id)
    REFERENCES bm.operation_record_revisions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, operation_record_id)
    REFERENCES bm.operation_records(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((actor_kind = 'support') = (support_grant_id IS NOT NULL))
);

CREATE INDEX operation_records_payout_head_lock_idx
  ON bm.operation_records
    (tenant_id, location_id, id, kind, current_version, current_revision_id, current_state)
  WHERE kind = 'payout';
CREATE INDEX operation_revisions_payout_history_idx
  ON bm.operation_record_revisions
    (tenant_id, location_id, operation_record_id, version, id)
  INCLUDE (saved_at, state, change, actor_user_id, actor_kind);
CREATE INDEX payout_cancellations_record_idx
  ON bm.payout_cancellations (tenant_id, operation_record_id, operation_revision_id);

CREATE TRIGGER payout_cancellations_immutable
BEFORE UPDATE OR DELETE ON bm.payout_cancellations
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

ALTER TABLE bm.payout_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.payout_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY operations_executor_access
  ON bm.payout_cancellations TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE bm.payout_cancellations FROM bm_app, bm_worker, PUBLIC;
GRANT SELECT, INSERT ON bm.payout_cancellations TO bm_queue_executor;
GRANT SELECT ON bm.operation_records, bm.operation_record_revisions,
  bm.operation_revision_evidence, bm.payout_revisions TO bm_queue_executor;
GRANT UPDATE (current_revision_id, current_version, current_state, updated_at)
  ON bm.operation_records TO bm_queue_executor;

CREATE FUNCTION bm.payout_primary_owner_authorized(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = context_tenant_id
       AND membership.id = context_membership_id
       AND membership.user_id = context_actor_id
       AND membership.status = 'active'
       AND membership.role = 'primary_owner'
       AND membership.protected_primary
       AND context_membership_role = 'primary_owner'
  )
$$;

CREATE FUNCTION bm.payout_mutation_authority(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid,
  requested_location_id uuid,
  record_original_author_kind text,
  record_original_author_id uuid,
  record_first_saved_at timestamptz,
  requested_action text,
  authoritative_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authority jsonb;
  employee_authority jsonb;
BEGIN
  IF requested_action = 'edit' AND authoritative_instant >= record_first_saved_at + interval '36 hours' THEN
    IF bm.payout_primary_owner_authorized(
         context_tenant_id, context_actor_id, context_membership_id, context_membership_role
       ) THEN
      authority := bm.resolve_operations_authority(
        context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
        context_support_grant_id, requested_location_id, 'edit',
        ARRAY['operations.*']::text[], true, authoritative_instant
      );
      IF COALESCE((authority->>'allowed')::boolean, false) THEN
        RETURN authority || jsonb_build_object('mutationRole','primary_owner_after_window');
      END IF;
    END IF;
    RETURN jsonb_build_object('allowed', false);
  END IF;

  authority := bm.resolve_operations_authority(
    context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
    context_support_grant_id, requested_location_id, requested_action,
    ARRAY['operations.*']::text[], true, authoritative_instant
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  IF context_support_grant_id IS NULL AND context_membership_role = 'employee' THEN
    IF record_original_author_kind <> 'tenant_membership' OR
       record_original_author_id IS DISTINCT FROM context_membership_id THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;
    IF requested_action = 'edit' AND authoritative_instant >= record_first_saved_at + interval '36 hours' THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;
    employee_authority := bm.evaluate_live_subject_fact_at(
      context_tenant_id, context_membership_id, requested_location_id,
      requested_action, ARRAY['operations.*']::text[], authoritative_instant
    );
    IF COALESCE((employee_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;
    RETURN authority || jsonb_build_object(
      'mutationRole','employee_own',
      'employeeLocationId', NULLIF(employee_authority->>'employeeLocationId','')
    );
  END IF;

  IF requested_action = 'edit' AND authoritative_instant >= record_first_saved_at + interval '36 hours' THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;
  RETURN authority || jsonb_build_object('mutationRole', context_membership_role);
END
$$;

CREATE FUNCTION bm.payout_validate_payload(
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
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
  requested_pay_subject_id uuid
)
RETURNS TABLE (
  normalized_notes text,
  normalized_evidence_ids uuid[],
  normalized_other_vendor_name text,
  normalized_invoice_number text,
  normalized_check_number text,
  amount_value bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  normalized_notes := COALESCE(requested_notes, '');
  normalized_other_vendor_name := NULLIF(btrim(requested_other_vendor_name), '');
  normalized_invoice_number := NULLIF(btrim(requested_invoice_number), '');
  normalized_check_number := NULLIF(btrim(requested_check_number), '');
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
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.payout_validate_evidence(
  context_tenant_id uuid,
  context_actor_id uuid,
  context_support_grant_id uuid,
  requested_location_id uuid,
  normalized_evidence_ids uuid[]
)
RETURNS TABLE (evidence_id uuid, evidence_object_version integer)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  prior_actor_setting text;
  prior_tenant_setting text;
  prior_support_setting text;
BEGIN
  prior_actor_setting := current_setting('app.actor_id', true);
  prior_tenant_setting := current_setting('app.tenant_id', true);
  prior_support_setting := current_setting('app.support_grant_id', true);
  PERFORM set_config('app.actor_id', context_actor_id::text, true);
  PERFORM set_config('app.tenant_id', context_tenant_id::text, true);
  PERFORM set_config('app.support_grant_id', COALESCE(context_support_grant_id::text, ''), true);
  RETURN QUERY
    SELECT evidence.id, evidence.current_object_version
      FROM bm.evidence_objects AS evidence
      JOIN bm.evidence_object_versions AS version
        ON version.tenant_id = evidence.tenant_id
       AND version.evidence_id = evidence.id
       AND version.object_version = evidence.current_object_version
     WHERE evidence.tenant_id = context_tenant_id
       AND evidence.location_id = requested_location_id
       AND evidence.id = ANY(normalized_evidence_ids)
       AND evidence.purpose = 'entry_attachment'
       AND evidence.sensitivity IN ('operational','payroll','mixed')
       AND evidence.status = 'clean'
       AND bm.evidence_action_authorized(
             evidence.tenant_id, evidence.location_id,
             'view', 'evidence', evidence.sensitivity
           )
     ORDER BY evidence.id;
  PERFORM set_config('app.actor_id', COALESCE(prior_actor_setting, ''), true);
  PERFORM set_config('app.tenant_id', COALESCE(prior_tenant_setting, ''), true);
  PERFORM set_config('app.support_grant_id', COALESCE(prior_support_setting, ''), true);
END
$$;

CREATE FUNCTION bm.payout_mutation_revision(
  context_tenant_id uuid,
  requested_record_id uuid,
  requested_revision_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE row_data record; projected jsonb;
BEGIN
  SELECT revision.id, revision.version, revision.saved_at, revision.change,
         revision.actor_user_id, revision.actor_kind
    INTO row_data
    FROM bm.operation_record_revisions AS revision
   WHERE revision.tenant_id = context_tenant_id
     AND revision.operation_record_id = requested_record_id
     AND revision.id = requested_revision_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  projected := bm.project_payout_revision(
    context_tenant_id, requested_record_id, requested_revision_id,
    context_actor_id, context_membership_id, context_membership_role,
    context_support_grant_id
  );
  IF projected IS NULL OR projected->>'projection' = 'restricted' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_build_object(
    'revision_id', row_data.id,
    'revision_number', row_data.version,
    'version', row_data.version,
    'committed_at', bm.operations_utc_text(row_data.saved_at),
    'transition', row_data.change,
    'actor', jsonb_build_object('id', row_data.actor_user_id, 'kind', row_data.actor_kind),
    'payout', projected
  );
END
$$;

CREATE FUNCTION bm.correct_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid,
  expected_version integer,
  expected_revision_id uuid,
  requested_occurred_at timestamptz,
  requested_source_utc_offset_minutes smallint,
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
  context record; current_row record; validation record; authority jsonb;
  day_row record; replay record; command_payload jsonb; projected jsonb;
  revision_json jsonb; result jsonb; check_required boolean;
  validated_count integer; revision_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid(); audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid(); resolved_actor_kind text;
  permission_grant_id uuid; permission_grant_version integer;
  employee_location_id uuid; work_authority_kind text; work_authority_id uuid;
  work_authority_version integer; violated_constraint text;
BEGIN
  IF (expected_version IS NULL) = (expected_revision_id IS NULL) THEN
    RAISE EXCEPTION 'exactly one payout current precondition is required' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO validation FROM bm.payout_validate_payload(
    requested_occurred_at, requested_source_utc_offset_minutes, requested_notes,
    requested_evidence_ids, requested_method, requested_purpose, requested_currency,
    requested_amount_minor_units, requested_vendor_id, requested_other_vendor_name,
    requested_invoice_number, requested_check_number, requested_pay_subject_id
  );
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'payout correction not authorized' USING ERRCODE = '42501';
  END IF;

  SELECT record.*, revision.business_day_id AS current_business_day_id,
         revision.occurred_at AS current_occurred_at
    INTO current_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.id = record.current_revision_id
     AND revision.operation_record_id = record.id
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'payout'
   FOR UPDATE OF record;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout correction not authorized' USING ERRCODE = '42501';
  END IF;

  authority := bm.payout_mutation_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, current_row.original_author_kind,
    current_row.original_author_id, current_row.first_saved_at, 'edit', statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'payout correction not authorized' USING ERRCODE = '42501';
  END IF;

  command_payload := jsonb_build_object(
    'record_id', requested_record_id, 'expected_version', expected_version,
    'expected_revision_id', expected_revision_id,
    'occurred_at', bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'notes', validation.normalized_notes,
    'evidence_ids', to_jsonb(validation.normalized_evidence_ids),
    'method', requested_method, 'purpose', requested_purpose,
    'currency', requested_currency, 'amount_minor_units', requested_amount_minor_units,
    'vendor_id', requested_vendor_id,
    'other_vendor_name', validation.normalized_other_vendor_name,
    'invoice_number', validation.normalized_invoice_number,
    'check_number', validation.normalized_check_number,
    'pay_subject_id', requested_pay_subject_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.correct',
    command_key, command_payload
  );
  IF replay.replayed THEN
    projected := bm.project_payout_revision(
      context.tenant_id, requested_record_id,
      (replay.stored_response->>'revisionId')::uuid, context.actor_id,
      context.membership_id, context.membership_role, context.support_grant_id
    );
    IF projected IS NULL THEN RAISE EXCEPTION 'payout correction not authorized' USING ERRCODE = '42501'; END IF;
    revision_json := bm.payout_mutation_revision(
      context.tenant_id, requested_record_id, (replay.stored_response->>'revisionId')::uuid,
      context.actor_id, context.membership_id, context.membership_role, context.support_grant_id
    );
    RETURN jsonb_build_object('payout', projected, 'revision', revision_json);
  END IF;

  IF current_row.current_state <> 'active' OR
     (expected_version IS NOT NULL AND current_row.current_version <> expected_version) OR
     (expected_revision_id IS NOT NULL AND current_row.current_revision_id <> expected_revision_id) THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;

  SELECT count(*) INTO validated_count FROM bm.payout_validate_evidence(
    context.tenant_id, context.actor_id, context.support_grant_id,
    requested_location_id, validation.normalized_evidence_ids
  );
  IF validated_count <> cardinality(validation.normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE = 'BM404';
  END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id, requested_location_id, requested_occurred_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;
  IF requested_currency <> day_row.currency_snapshot THEN
    RAISE EXCEPTION 'payout currency does not match business day currency' USING ERRCODE = 'BM422';
  END IF;
  SELECT COALESCE(policy.check_number_required, false) INTO check_required
    FROM (SELECT 1) AS singleton
    LEFT JOIN bm.location_payout_policies AS policy
      ON policy.tenant_id = context.tenant_id AND policy.location_id = requested_location_id;
  IF requested_method = 'Check' AND check_required AND validation.normalized_check_number IS NULL THEN
    RAISE EXCEPTION 'location policy requires a check number' USING ERRCODE = 'BM422';
  END IF;
  IF requested_vendor_id IS NOT NULL AND NOT bm.permanent_vendor_binding_active_at(
       context.tenant_id, requested_vendor_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'vendor is unavailable for this location' USING ERRCODE = 'BM404';
  END IF;

  resolved_actor_kind := CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END;
  permission_grant_id := NULLIF(authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(authority->>'employeeLocationId','')::uuid;
  work_authority_kind := CASE WHEN context.support_grant_id IS NULL THEN 'operations_permission' ELSE 'support_grant' END;
  work_authority_id := COALESCE(context.support_grant_id, permission_grant_id);
  work_authority_version := COALESCE(permission_grant_version, 1);
  IF context.support_grant_id IS NOT NULL THEN
    permission_grant_id := NULL; permission_grant_version := NULL;
  END IF;

  BEGIN
    INSERT INTO bm.operation_record_revisions
      (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
       occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
       permission_grant_id,permission_grant_version,work_authority_kind,
       work_authority_id,work_authority_version,asserted_shift_assignment_id,
       command_id,notes)
    VALUES
      (context.tenant_id, revision_id, requested_location_id, requested_record_id,
       current_row.current_version + 1, current_row.current_revision_id,
       context.actor_id, resolved_actor_kind, context.support_grant_id, transaction_timestamp(),
       'active', 'corrected', day_row.id, requested_occurred_at,
       requested_source_utc_offset_minutes, employee_location_id,
       permission_grant_id, permission_grant_version, work_authority_kind,
       work_authority_id, work_authority_version, NULL, command_id,
       validation.normalized_notes);
    INSERT INTO bm.payout_revisions
      (tenant_id,operation_revision_id,operation_record_id,location_id,
       business_day_id,occurred_at,method,purpose,amount_minor_units,currency,
       vendor_id,other_vendor_name_snapshot,invoice_number,check_number,pay_subject_id)
    VALUES
      (context.tenant_id, revision_id, requested_record_id, requested_location_id,
       day_row.id, requested_occurred_at, requested_method, requested_purpose,
       validation.amount_value, requested_currency, requested_vendor_id,
       validation.normalized_other_vendor_name, validation.normalized_invoice_number,
       validation.normalized_check_number, requested_pay_subject_id);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint = 'operation_record_revisions_tenant_id_operation_record_id_version_key' THEN
      RAISE EXCEPTION 'payout current head conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
    END IF;
    RAISE;
  END;
  INSERT INTO bm.operation_revision_evidence
    (tenant_id, location_id, operation_revision_id, evidence_id, evidence_object_version)
  SELECT context.tenant_id, requested_location_id, revision_id,
         evidence.evidence_id, evidence.evidence_object_version
    FROM bm.payout_validate_evidence(
      context.tenant_id, context.actor_id, context.support_grant_id,
      requested_location_id, validation.normalized_evidence_ids
    ) AS evidence;
  UPDATE bm.operation_records
     SET current_revision_id = revision_id,
         current_version = current_version + 1,
         current_state = 'active',
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id
     AND id = requested_record_id
     AND current_revision_id = current_row.current_revision_id
     AND current_version = current_row.current_version
     AND current_state = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,resolved_actor_kind,
     context.support_grant_id,'operations.payout.corrected','payout',
     requested_record_id,current_row.current_version + 1,
     jsonb_build_object('actual_actor_id',context.actor_id,'actor_kind',resolved_actor_kind,
       'support_grant_id',context.support_grant_id,'tenant_id',context.tenant_id,
       'location_id',requested_location_id,'record_id',requested_record_id,
       'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id,
       'previous_version',current_row.current_version,
       'new_version',current_row.current_version + 1,'command_id',command_id,
       'idempotency_key_hash',encode(sha256(convert_to(command_key,'UTF8')),'hex')));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
     event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,requested_location_id,'payout',
     requested_record_id,current_row.current_version + 1,'operation.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',resolved_actor_kind,
                        'support_grant_id',context.support_grant_id),
     command_id,
     jsonb_build_object('record_id',requested_record_id,'record_kind','payout',
       'previous_version',current_row.current_version,
       'new_version',current_row.current_version + 1,
       'affected_periods',jsonb_build_array(
          jsonb_build_object('location_id',requested_location_id,
            'business_date',(SELECT to_char(business_date,'YYYY-MM-DD') FROM bm.business_days WHERE tenant_id=context.tenant_id AND id=current_row.current_business_day_id),
            'pnc_window_id',NULL,'pnc_machine_ids','[]'::jsonb),
          jsonb_build_object('location_id',requested_location_id,
            'business_date',to_char(day_row.business_date,'YYYY-MM-DD'),
            'pnc_window_id',NULL,'pnc_machine_ids','[]'::jsonb)),
       'change','corrected'), transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.correct', command_key,
    jsonb_build_object('recordId', requested_record_id, 'revisionId', revision_id,
                       'auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', command_id)
  );
  projected := bm.project_payout_revision(
    context.tenant_id, requested_record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  revision_json := bm.payout_mutation_revision(
    context.tenant_id, requested_record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  result := jsonb_build_object('payout', projected, 'revision', revision_json);
  RETURN result;
END
$$;

CREATE FUNCTION bm.cancel_payout(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_record_id uuid,
  expected_version integer,
  expected_revision_id uuid,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record; current_row record; authority jsonb; replay record;
  command_payload jsonb; projected jsonb; revision_json jsonb;
  normalized_reason text := NULLIF(btrim(requested_reason), '');
  revision_id uuid := gen_random_uuid(); resolved_command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  resolved_actor_kind text; resolved_permission_grant_id uuid;
  resolved_permission_grant_version integer; resolved_employee_location_id uuid;
  resolved_work_authority_kind text; resolved_work_authority_id uuid;
  resolved_work_authority_version integer; result jsonb; violated_constraint text;
BEGIN
  IF (expected_version IS NULL) = (expected_revision_id IS NULL) OR
     normalized_reason IS NULL OR length(normalized_reason) > 4000 THEN
    RAISE EXCEPTION 'invalid payout cancellation input' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'payout cancellation not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT record.*, revision.business_day_id AS current_business_day_id,
         revision.occurred_at AS current_occurred_at
    INTO current_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.id = record.current_revision_id
     AND revision.operation_record_id = record.id
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'payout'
   FOR UPDATE OF record;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout cancellation not authorized' USING ERRCODE = '42501';
  END IF;
  authority := bm.payout_mutation_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id, current_row.original_author_kind,
    current_row.original_author_id, current_row.first_saved_at, 'cancel', statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'payout cancellation not authorized' USING ERRCODE = '42501';
  END IF;
  command_payload := jsonb_build_object(
    'record_id', requested_record_id, 'expected_version', expected_version,
    'expected_revision_id', expected_revision_id, 'reason', normalized_reason
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.cancel',
    command_key, command_payload
  );
  IF replay.replayed THEN
    projected := bm.project_payout_revision(
      context.tenant_id, requested_record_id, (replay.stored_response->>'revisionId')::uuid,
      context.actor_id, context.membership_id, context.membership_role, context.support_grant_id
    );
    IF projected IS NULL THEN RAISE EXCEPTION 'payout cancellation not authorized' USING ERRCODE = '42501'; END IF;
    revision_json := bm.payout_mutation_revision(
      context.tenant_id, requested_record_id, (replay.stored_response->>'revisionId')::uuid,
      context.actor_id, context.membership_id, context.membership_role, context.support_grant_id
    );
    RETURN jsonb_build_object('payout', projected, 'revision', revision_json);
  END IF;
  IF current_row.current_state <> 'active' OR
     (expected_version IS NOT NULL AND current_row.current_version <> expected_version) OR
     (expected_revision_id IS NOT NULL AND current_row.current_revision_id <> expected_revision_id) THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;

  resolved_actor_kind := CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END;
  resolved_permission_grant_id := NULLIF(authority->>'authorityId','')::uuid;
  resolved_permission_grant_version := NULLIF(authority->>'authorityVersion','')::integer;
  resolved_employee_location_id := NULLIF(authority->>'employeeLocationId','')::uuid;
  resolved_work_authority_kind := CASE WHEN context.support_grant_id IS NULL THEN 'operations_permission' ELSE 'support_grant' END;
  resolved_work_authority_id := COALESCE(context.support_grant_id, resolved_permission_grant_id);
  resolved_work_authority_version := COALESCE(resolved_permission_grant_version, 1);
  IF context.support_grant_id IS NOT NULL THEN
    resolved_permission_grant_id := NULL; resolved_permission_grant_version := NULL;
  END IF;

  BEGIN
    INSERT INTO bm.operation_record_revisions
      (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
       occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
       permission_grant_id,permission_grant_version,work_authority_kind,
       work_authority_id,work_authority_version,asserted_shift_assignment_id,
       command_id,notes)
    SELECT context.tenant_id, revision_id, requested_location_id, requested_record_id,
           current_row.current_version + 1, current_row.current_revision_id,
           context.actor_id, resolved_actor_kind, context.support_grant_id, transaction_timestamp(),
           'cancelled', 'cancelled', revision.business_day_id, revision.occurred_at,
           revision.source_utc_offset_minutes, resolved_employee_location_id,
           resolved_permission_grant_id, resolved_permission_grant_version,
           resolved_work_authority_kind, resolved_work_authority_id,
           resolved_work_authority_version, revision.asserted_shift_assignment_id,
           resolved_command_id, revision.notes
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id = context.tenant_id
       AND revision.id = current_row.current_revision_id;
    INSERT INTO bm.payout_revisions
      (tenant_id,operation_revision_id,operation_record_id,location_id,
       business_day_id,occurred_at,method,purpose,amount_minor_units,currency,
       vendor_id,other_vendor_name_snapshot,invoice_number,check_number,pay_subject_id)
    SELECT payout.tenant_id, revision_id, payout.operation_record_id, payout.location_id,
           payout.business_day_id, payout.occurred_at, payout.method, payout.purpose,
           payout.amount_minor_units, payout.currency, payout.vendor_id,
           payout.other_vendor_name_snapshot, payout.invoice_number,
           payout.check_number, payout.pay_subject_id
      FROM bm.payout_revisions AS payout
     WHERE payout.tenant_id = context.tenant_id
       AND payout.operation_revision_id = current_row.current_revision_id;
    INSERT INTO bm.operation_revision_evidence
      (tenant_id, location_id, operation_revision_id, evidence_id, evidence_object_version)
    SELECT link.tenant_id, link.location_id, revision_id, link.evidence_id,
           link.evidence_object_version
      FROM bm.operation_revision_evidence AS link
     WHERE link.tenant_id = context.tenant_id
       AND link.operation_revision_id = current_row.current_revision_id;
    INSERT INTO bm.payout_cancellations
      (tenant_id,operation_revision_id,operation_record_id,location_id,cancelled_at,
       cancelled_by_actor_id,actor_kind,support_grant_id,reason)
    VALUES
      (context.tenant_id, revision_id, requested_record_id, requested_location_id,
       transaction_timestamp(), context.actor_id, resolved_actor_kind, context.support_grant_id,
       normalized_reason);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint = CONSTRAINT_NAME;
    IF violated_constraint IN (
      'operation_record_revisions_tenant_id_operation_record_id_version_key',
      'payout_cancellations_tenant_id_operation_record_id_key'
    ) THEN
      RAISE EXCEPTION 'payout current head conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
    END IF;
    RAISE;
  END;
  UPDATE bm.operation_records
     SET current_revision_id = revision_id,
         current_version = current_version + 1,
         current_state = 'cancelled',
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id
     AND id = requested_record_id
     AND current_revision_id = current_row.current_revision_id
     AND current_version = current_row.current_version
     AND current_state = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'payout current head conflict'
      USING ERRCODE = 'BM409', CONSTRAINT = 'payout_current_head_state_conflict';
  END IF;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,
     action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,resolved_actor_kind,
     context.support_grant_id,'operations.payout.cancelled','payout',
     requested_record_id,current_row.current_version + 1,
     jsonb_build_object('actual_actor_id',context.actor_id,'actor_kind',resolved_actor_kind,
       'support_grant_id',context.support_grant_id,'tenant_id',context.tenant_id,
       'location_id',requested_location_id,'record_id',requested_record_id,
       'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id,
       'previous_version',current_row.current_version,
       'new_version',current_row.current_version + 1,'command_id',resolved_command_id,
       'idempotency_key_hash',encode(sha256(convert_to(command_key,'UTF8')),'hex')));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
     event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,requested_location_id,'payout',
     requested_record_id,current_row.current_version + 1,'operation.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',resolved_actor_kind,
                        'support_grant_id',context.support_grant_id),
     resolved_command_id,
     jsonb_build_object('record_id',requested_record_id,'record_kind','payout',
       'previous_version',current_row.current_version,
       'new_version',current_row.current_version + 1,
       'affected_periods',jsonb_build_array(jsonb_build_object(
          'location_id',requested_location_id,
          'business_date',(SELECT to_char(business_date,'YYYY-MM-DD') FROM bm.business_days WHERE tenant_id=context.tenant_id AND id=current_row.current_business_day_id),
          'pnc_window_id',NULL,'pnc_machine_ids','[]'::jsonb)),
       'change','cancelled'), transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'operations.payout.cancel', command_key,
    jsonb_build_object('recordId', requested_record_id, 'revisionId', revision_id,
                       'auditId', audit_id, 'outboxEventId', outbox_event_id,
                       'commandId', resolved_command_id)
  );
  projected := bm.project_payout_revision(
    context.tenant_id, requested_record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  revision_json := bm.payout_mutation_revision(
    context.tenant_id, requested_record_id, revision_id, context.actor_id,
    context.membership_id, context.membership_role, context.support_grant_id
  );
  result := jsonb_build_object('payout', projected, 'revision', revision_json);
  RETURN result;
END
$$;

CREATE FUNCTION bm.list_payout_revisions(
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
DECLARE
  context record; authority jsonb; record_row record; payroll_probe jsonb;
  page_items jsonb; next_revision_number integer;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 OR
     (after_revision_number IS NOT NULL AND after_revision_number < 1) THEN
    RAISE EXCEPTION 'invalid payout revision page request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id, requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id, requested_location_id, statement_timestamp()
     ) THEN RETURN NULL; END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id,
    context.membership_role, context.support_grant_id, requested_location_id,
    'view', ARRAY['operations.*']::text[], false, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RETURN NULL; END IF;
  SELECT record.id, record.current_revision_id INTO record_row
    FROM bm.operation_records AS record
   WHERE record.tenant_id = context.tenant_id
     AND record.location_id = requested_location_id
     AND record.id = requested_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;
  payroll_probe := bm.project_payout_revision(
    context.tenant_id, requested_record_id, record_row.current_revision_id,
    context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id
  );
  IF payroll_probe IS NULL OR payroll_probe->>'projection' = 'restricted' THEN
    RETURN NULL;
  END IF;

  WITH page AS (
    SELECT revision.id, revision.version, revision.saved_at, revision.change,
           revision.actor_user_id, revision.actor_kind,
           row_number() OVER (ORDER BY revision.version) AS ordinal
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id = context.tenant_id
       AND revision.location_id = requested_location_id
       AND revision.operation_record_id = requested_record_id
       AND (after_revision_number IS NULL OR revision.version > after_revision_number)
     ORDER BY revision.version
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT * FROM page WHERE ordinal <= requested_limit
  )
  SELECT COALESCE(jsonb_agg(
           jsonb_build_object(
             'revision_id', selected.id,
             'revision_number', selected.version,
             'version', selected.version,
             'committed_at', bm.operations_utc_text(selected.saved_at),
             'transition', selected.change,
             'actor', jsonb_build_object('id', selected.actor_user_id, 'kind', selected.actor_kind),
             'payout', bm.project_payout_revision(
               context.tenant_id, requested_record_id, selected.id,
               context.actor_id, context.membership_id, context.membership_role,
               context.support_grant_id
             )
           ) ORDER BY selected.version
         ), '[]'::jsonb),
         CASE WHEN (SELECT count(*) FROM page) > requested_limit
              THEN (SELECT version FROM selected ORDER BY version DESC LIMIT 1)
              ELSE NULL END
    INTO page_items, next_revision_number
    FROM selected;
  RETURN jsonb_build_object('items', page_items, 'nextRevisionNumber', next_revision_number);
END
$$;

CREATE OR REPLACE FUNCTION bm.project_payout_revision(
  resolved_tenant_id uuid,
  resolved_record_id uuid,
  resolved_revision_id uuid,
  context_actor_id uuid,
  context_membership_id uuid,
  context_membership_role text,
  context_support_grant_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  row_data record;
  evidence_ids jsonb;
  private_allowed boolean;
  common jsonb;
  cancellation jsonb;
BEGIN
  SELECT record.*, revision.version AS revision_version,
         revision.saved_at, revision.occurred_at,
         revision.asserted_shift_assignment_id, revision.state,
         revision.notes, day.business_date, payout.method, payout.purpose,
         payout.amount_minor_units, payout.currency, payout.vendor_id,
         payout.other_vendor_name_snapshot, payout.invoice_number,
         payout.check_number, payout.pay_subject_id
    INTO row_data
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id = record.tenant_id
     AND revision.operation_record_id = record.id
     AND revision.id = resolved_revision_id
    JOIN bm.payout_revisions AS payout
      ON payout.tenant_id = revision.tenant_id
     AND payout.operation_revision_id = revision.id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.id = revision.business_day_id
   WHERE record.tenant_id = resolved_tenant_id
     AND record.id = resolved_record_id
     AND record.kind = 'payout';
  IF NOT FOUND THEN RETURN NULL; END IF;

  IF row_data.purpose = 'Payroll' THEN
    private_allowed := bm.payout_payroll_private_authorized(
      resolved_tenant_id, context_actor_id, context_membership_id,
      context_membership_role, context_support_grant_id, row_data.location_id
    );
    IF NOT private_allowed AND row_data.original_author_kind = 'tenant_membership' AND
       row_data.original_author_id = context_membership_id THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'tenantId', row_data.tenant_id,
        'locationId', row_data.location_id, 'version', row_data.revision_version,
        'revisionId', resolved_revision_id,
        'revisionNumber', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'createdAt', bm.operations_utc_text(row_data.first_saved_at),
        'updatedAt', bm.operations_utc_text(row_data.saved_at),
        'occurredAt', bm.operations_utc_text(row_data.occurred_at),
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'shiftAssignmentId', row_data.asserted_shift_assignment_id,
        'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
        'correctionDeadlineAt', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
        'sourceKind', row_data.source_kind, 'status', row_data.state,
        'isActiveForOperationalTotals', row_data.state = 'active',
        'economicEventId', row_data.economic_event_id,
        'method', row_data.method,
        'amount', jsonb_build_object('currency', row_data.currency,
                                     'minorUnits', row_data.amount_minor_units::text),
        'purpose', 'Payroll', 'projection', 'creator_amount'
      );
    ELSIF NOT private_allowed THEN
      RETURN jsonb_build_object(
        'id', row_data.id, 'version', row_data.revision_version,
        'originalAuthorId', row_data.original_author_id,
        'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
        'status', row_data.state, 'purpose', 'Payroll',
        'projection', 'restricted'
      );
    END IF;
  END IF;

  SELECT COALESCE(jsonb_agg(link.evidence_id ORDER BY link.evidence_id), '[]'::jsonb)
    INTO evidence_ids
    FROM bm.operation_revision_evidence AS link
   WHERE link.tenant_id = resolved_tenant_id
     AND link.operation_revision_id = resolved_revision_id;
  SELECT jsonb_build_object(
           'cancelledAt', bm.operations_utc_text(cancelled.cancelled_at),
           'cancelledBy', cancelled.cancelled_by_actor_id,
           'reason', cancelled.reason
         )
    INTO cancellation
    FROM bm.payout_cancellations AS cancelled
   WHERE cancelled.tenant_id = resolved_tenant_id
     AND cancelled.operation_revision_id = resolved_revision_id;
  common := jsonb_build_object(
    'id', row_data.id, 'tenantId', row_data.tenant_id,
    'locationId', row_data.location_id, 'version', row_data.revision_version,
    'revisionId', resolved_revision_id,
    'revisionNumber', row_data.revision_version,
    'originalAuthorId', row_data.original_author_id,
    'createdAt', bm.operations_utc_text(row_data.first_saved_at),
    'updatedAt', bm.operations_utc_text(row_data.saved_at),
    'occurredAt', bm.operations_utc_text(row_data.occurred_at),
    'businessDate', to_char(row_data.business_date, 'YYYY-MM-DD'),
    'shiftAssignmentId', row_data.asserted_shift_assignment_id,
    'editableUntil', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'correctionDeadlineAt', bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'sourceKind', row_data.source_kind, 'status', row_data.state,
    'isActiveForOperationalTotals', row_data.state = 'active',
    'economicEventId', row_data.economic_event_id,
    'notes', row_data.notes, 'evidenceIds', evidence_ids,
    'method', row_data.method, 'purpose', row_data.purpose,
    'amount', jsonb_build_object('currency', row_data.currency,
                                 'minorUnits', row_data.amount_minor_units::text),
    'projection', 'authorized'
  );
  RETURN common || jsonb_strip_nulls(jsonb_build_object(
    'vendor', CASE
      WHEN row_data.vendor_id IS NOT NULL THEN jsonb_build_object('vendorId', row_data.vendor_id)
      WHEN row_data.other_vendor_name_snapshot IS NOT NULL THEN
        jsonb_build_object('otherName', row_data.other_vendor_name_snapshot)
      ELSE NULL END,
    'invoiceNumber', row_data.invoice_number,
    'checkNumber', row_data.check_number,
    'paySubjectId', row_data.pay_subject_id,
    'cancellation', cancellation
  ));
END
$$;

ALTER FUNCTION bm.payout_primary_owner_authorized(uuid,uuid,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_validate_payload(timestamptz,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_validate_evidence(uuid,uuid,uuid,uuid,uuid[]) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.payout_mutation_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_payout(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.cancel_payout(uuid,uuid,uuid,uuid,integer,uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_payout_revisions(uuid,uuid,uuid,uuid,integer,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_payout_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.payout_primary_owner_authorized(uuid,uuid,uuid,text) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.payout_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.payout_validate_payload(timestamptz,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.payout_validate_evidence(uuid,uuid,uuid,uuid,uuid[]) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.payout_mutation_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.correct_payout(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid,text) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.cancel_payout(uuid,uuid,uuid,uuid,integer,uuid,text,text) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.list_payout_revisions(uuid,uuid,uuid,uuid,integer,integer) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.project_payout_revision(uuid,uuid,uuid,uuid,uuid,text,uuid) FROM PUBLIC, bm_app, bm_worker;

GRANT EXECUTE ON FUNCTION bm.correct_payout(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,text,uuid,text,text,text,uuid,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.cancel_payout(uuid,uuid,uuid,uuid,integer,uuid,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_payout_revisions(uuid,uuid,uuid,uuid,integer,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
