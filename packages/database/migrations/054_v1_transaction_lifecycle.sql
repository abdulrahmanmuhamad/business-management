-- V1 transaction lifecycle: immutable safe-drop corrections/cancellations/history
-- and status-bound discovery for cancelled financial records.
-- Forward-only: migrations 001-053 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '054 requires the reviewed bm_queue_executor role';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.safe_drop_cancellations (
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

CREATE INDEX operation_records_safe_drop_head_lock_idx
  ON bm.operation_records
    (tenant_id, location_id, id, kind, current_version, current_revision_id, current_state)
  WHERE kind = 'safe_drop';
CREATE INDEX operation_revisions_safe_drop_history_idx
  ON bm.operation_record_revisions
    (tenant_id, location_id, operation_record_id, version, id)
  INCLUDE (saved_at, state, change, actor_user_id, actor_kind);
CREATE INDEX safe_drop_cancellations_record_idx
  ON bm.safe_drop_cancellations (tenant_id, operation_record_id, operation_revision_id);

CREATE TRIGGER safe_drop_cancellations_immutable
BEFORE UPDATE OR DELETE ON bm.safe_drop_cancellations
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

ALTER TABLE bm.safe_drop_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.safe_drop_cancellations FORCE ROW LEVEL SECURITY;
CREATE POLICY operations_executor_access
  ON bm.safe_drop_cancellations TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE bm.safe_drop_cancellations FROM bm_app, bm_worker, PUBLIC;
GRANT SELECT, INSERT ON bm.safe_drop_cancellations TO bm_queue_executor;
GRANT SELECT ON bm.operation_records, bm.operation_record_revisions,
  bm.operation_revision_evidence, bm.safe_drop_revisions TO bm_queue_executor;
GRANT UPDATE (current_revision_id, current_version, current_state, updated_at)
  ON bm.operation_records TO bm_queue_executor;

CREATE FUNCTION bm.safe_drop_primary_owner_authorized(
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
    SELECT 1 FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = context_tenant_id
       AND membership.id = context_membership_id
       AND membership.user_id = context_actor_id
       AND membership.status = 'active'
       AND membership.role = 'primary_owner'
       AND membership.protected_primary
       AND context_membership_role = 'primary_owner'
  )
$$;

CREATE FUNCTION bm.safe_drop_mutation_authority(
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
DECLARE authority jsonb; employee_authority jsonb;
BEGIN
  IF requested_action NOT IN ('edit','cancel') THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;
  IF requested_action = 'edit' AND authoritative_instant >= record_first_saved_at + interval '36 hours' THEN
    IF context_support_grant_id IS NULL AND bm.safe_drop_primary_owner_authorized(
         context_tenant_id, context_actor_id, context_membership_id, context_membership_role
       ) THEN
      authority := bm.resolve_operations_authority(
        context_tenant_id, context_actor_id, context_membership_id, context_membership_role,
        NULL, requested_location_id, 'edit', ARRAY['operations.*']::text[], true,
        authoritative_instant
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
    employee_authority := bm.evaluate_live_subject_fact_at(
      context_tenant_id, context_membership_id, requested_location_id,
      requested_action, ARRAY['operations.*']::text[], authoritative_instant
    );
    IF COALESCE((employee_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;
    RETURN authority || jsonb_build_object(
      'mutationRole','employee_own',
      'employeeLocationId',NULLIF(employee_authority->>'employeeLocationId','')
    );
  END IF;
  RETURN authority || jsonb_build_object(
    'mutationRole', CASE WHEN bm.safe_drop_primary_owner_authorized(
      context_tenant_id, context_actor_id, context_membership_id, context_membership_role
    ) THEN 'primary_owner' ELSE context_membership_role END
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.project_safe_drop_revision(
  resolved_tenant_id uuid,
  resolved_record_id uuid,
  resolved_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE row_data record; evidence_ids jsonb; cancellation jsonb;
BEGIN
  SELECT record.*, revision.version AS revision_version, revision.saved_at,
         revision.occurred_at, revision.asserted_shift_assignment_id, revision.state,
         revision.notes, day.business_date, safe_drop.category,
         safe_drop.amount_minor_units, safe_drop.currency, safe_drop.pnc_machine_id
    INTO row_data
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id=record.tenant_id AND revision.operation_record_id=record.id
     AND revision.id=resolved_revision_id
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
    JOIN bm.business_days AS day
      ON day.tenant_id=revision.tenant_id AND day.id=revision.business_day_id
   WHERE record.tenant_id=resolved_tenant_id AND record.id=resolved_record_id
     AND record.kind='safe_drop';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(jsonb_agg(link.evidence_id ORDER BY link.evidence_id),'[]'::jsonb)
    INTO evidence_ids FROM bm.operation_revision_evidence AS link
   WHERE link.tenant_id=resolved_tenant_id AND link.operation_revision_id=resolved_revision_id;
  SELECT jsonb_build_object(
           'cancelledAt',bm.operations_utc_text(cancelled.cancelled_at),
           'cancelledBy',cancelled.cancelled_by_actor_id,'reason',cancelled.reason)
    INTO cancellation FROM bm.safe_drop_cancellations AS cancelled
   WHERE cancelled.tenant_id=resolved_tenant_id
     AND cancelled.operation_revision_id=resolved_revision_id;
  RETURN jsonb_build_object(
    'id',row_data.id,'tenantId',row_data.tenant_id,'locationId',row_data.location_id,
    'version',row_data.revision_version,'revisionId',resolved_revision_id,
    'revisionNumber',row_data.revision_version,'originalAuthorId',row_data.original_author_id,
    'createdAt',bm.operations_utc_text(row_data.first_saved_at),
    'updatedAt',bm.operations_utc_text(row_data.saved_at),
    'occurredAt',bm.operations_utc_text(row_data.occurred_at),
    'businessDate',to_char(row_data.business_date,'YYYY-MM-DD'),
    'shiftAssignmentId',row_data.asserted_shift_assignment_id,
    'editableUntil',bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'correctionDeadlineAt',bm.operations_utc_text(row_data.first_saved_at + interval '36 hours'),
    'sourceKind',row_data.source_kind,'status',row_data.state,
    'isActiveForOperationalTotals',row_data.state='active',
    'economicEventId',row_data.economic_event_id,'notes',row_data.notes,
    'evidenceIds',evidence_ids,'category',row_data.category,
    'amount',jsonb_build_object('currency',row_data.currency,
                                'minorUnits',row_data.amount_minor_units::text),
    'pncMachineId',row_data.pnc_machine_id
  ) || jsonb_strip_nulls(jsonb_build_object('cancellation',cancellation));
END
$$;

CREATE FUNCTION bm.safe_drop_mutation_revision(
  context_tenant_id uuid,
  requested_record_id uuid,
  requested_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE row_data record; projected jsonb;
BEGIN
  SELECT revision.id,revision.version,revision.saved_at,revision.change,
         revision.actor_user_id,revision.actor_kind
    INTO row_data FROM bm.operation_record_revisions AS revision
   WHERE revision.tenant_id=context_tenant_id
     AND revision.operation_record_id=requested_record_id
     AND revision.id=requested_revision_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  projected := bm.project_safe_drop_revision(
    context_tenant_id,requested_record_id,requested_revision_id
  );
  IF projected IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'revision_id',row_data.id,'revision_number',row_data.version,
    'version',row_data.version,'committed_at',bm.operations_utc_text(row_data.saved_at),
    'transition',row_data.change,
    'actor',jsonb_build_object('id',row_data.actor_user_id,'kind',row_data.actor_kind),
    'safe_drop',projected
  );
END
$$;

CREATE FUNCTION bm.correct_safe_drop(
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
  context record; current_row record; authority jsonb; day_row record; machine_row record;
  replay record; command_payload jsonb; normalized_evidence_ids uuid[];
  normalized_notes text := COALESCE(requested_notes,''); amount_value bigint;
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  resolved_actor_kind text; permission_grant_id uuid; permission_grant_version integer;
  employee_location_id uuid; work_authority_kind text; work_authority_id uuid;
  work_authority_version integer; violated_constraint text; prior_day date;
  prior_machine_id uuid; projected jsonb; revision_json jsonb;
BEGIN
  IF (expected_version IS NULL) = (expected_revision_id IS NULL) OR
     requested_occurred_at IS NULL OR requested_source_utc_offset_minutes IS NULL OR
     requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR
     requested_currency IS NULL OR requested_currency !~ '^[A-Z]{3}$' OR
     requested_amount_minor_units IS NULL OR requested_amount_minor_units !~ '^[1-9][0-9]{0,18}$' OR
     length(normalized_notes)>4000 OR requested_evidence_ids IS NULL OR
     cardinality(requested_evidence_ids)>20 OR array_position(requested_evidence_ids,NULL) IS NOT NULL OR
     (requested_category='PNC Safe')<>(requested_pnc_machine_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid safe drop correction input' USING ERRCODE='BM422';
  END IF;
  BEGIN amount_value := requested_amount_minor_units::bigint;
  EXCEPTION WHEN numeric_value_out_of_range THEN
    RAISE EXCEPTION 'safe drop amount exceeds bigint range' USING ERRCODE='BM422';
  END;
  IF amount_value<=0 THEN RAISE EXCEPTION 'safe drop amount must be positive' USING ERRCODE='BM422'; END IF;
  SELECT COALESCE(array_agg(evidence_id ORDER BY evidence_id),ARRAY[]::uuid[])
    INTO normalized_evidence_ids
    FROM (SELECT DISTINCT unnest(requested_evidence_ids) AS evidence_id) AS normalized;
  IF cardinality(normalized_evidence_ids)<>cardinality(requested_evidence_ids) THEN
    RAISE EXCEPTION 'safe drop evidence ids must be unique' USING ERRCODE='BM422';
  END IF;

  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id,requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id,requested_location_id,statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
  END IF;
  SELECT record.*,revision.business_day_id AS current_business_day_id,
         revision.occurred_at AS current_occurred_at,
         revision.asserted_shift_assignment_id,
         safe_drop.pnc_machine_id AS current_pnc_machine_id
    INTO current_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
     AND revision.operation_record_id=record.id
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.id=requested_record_id AND record.kind='safe_drop'
   FOR UPDATE OF record;
  IF NOT FOUND THEN RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501'; END IF;
  authority := bm.safe_drop_mutation_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,current_row.original_author_kind,
    current_row.original_author_id,current_row.first_saved_at,'edit',statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
  END IF;

  command_payload := jsonb_build_object(
    'record_id',requested_record_id,'expected_version',expected_version,
    'expected_revision_id',expected_revision_id,
    'occurred_at',bm.operations_utc_text(requested_occurred_at),
    'source_utc_offset_minutes',requested_source_utc_offset_minutes,
    'notes',normalized_notes,'evidence_ids',to_jsonb(normalized_evidence_ids),
    'category',requested_category,'currency',requested_currency,
    'amount_minor_units',requested_amount_minor_units,'pnc_machine_id',requested_pnc_machine_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.correct',command_key,command_payload
  );
  IF replay.replayed THEN
    projected := bm.project_safe_drop_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    revision_json := bm.safe_drop_mutation_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    IF projected IS NULL OR revision_json IS NULL THEN
      RAISE EXCEPTION 'safe drop correction not authorized' USING ERRCODE='42501';
    END IF;
    RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
  END IF;
  IF current_row.current_state<>'active' OR
     (expected_version IS NOT NULL AND current_row.current_version<>expected_version) OR
     (expected_revision_id IS NOT NULL AND current_row.current_revision_id<>expected_revision_id) THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context.tenant_id,requested_location_id,requested_occurred_at,true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE='BM503'; END IF;
  IF requested_currency<>day_row.currency_snapshot THEN
    RAISE EXCEPTION 'safe drop currency does not match business day currency' USING ERRCODE='BM422';
  END IF;
  IF requested_category='PNC Safe' THEN
    SELECT machine.id,machine.version,machine.label,machine.external_reference,
           machine.active_from,machine.active_until
      INTO machine_row FROM bm.pnc_machines AS machine
     WHERE machine.tenant_id=context.tenant_id AND machine.location_id=requested_location_id
       AND machine.id=requested_pnc_machine_id AND machine.active_from<=requested_occurred_at
       AND (machine.active_until IS NULL OR requested_occurred_at<machine.active_until);
    IF NOT FOUND THEN
      RAISE EXCEPTION 'PNC machine is unavailable for this occurrence' USING ERRCODE='BM422';
    END IF;
  ELSE
    SELECT NULL::uuid AS id,NULL::integer AS version,NULL::text AS label,
           NULL::text AS external_reference,NULL::timestamptz AS active_from,
           NULL::timestamptz AS active_until
      INTO machine_row;
  END IF;
  IF cardinality(normalized_evidence_ids)>0 AND (
    SELECT count(*) FROM bm.evidence_objects AS evidence
    JOIN bm.evidence_object_versions AS version
      ON version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version
    WHERE evidence.tenant_id=context.tenant_id AND evidence.location_id=requested_location_id
      AND evidence.id=ANY(normalized_evidence_ids) AND evidence.purpose='entry_attachment'
      AND evidence.sensitivity='operational' AND evidence.status='clean'
  )<>cardinality(normalized_evidence_ids) THEN
    RAISE EXCEPTION 'evidence is unavailable for this operation' USING ERRCODE='BM404';
  END IF;

  resolved_actor_kind := CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END;
  permission_grant_id := NULLIF(authority->>'authorityId','')::uuid;
  permission_grant_version := NULLIF(authority->>'authorityVersion','')::integer;
  employee_location_id := NULLIF(authority->>'employeeLocationId','')::uuid;
  work_authority_kind := CASE WHEN context.support_grant_id IS NULL THEN 'operations_permission' ELSE 'support_grant' END;
  work_authority_id := COALESCE(context.support_grant_id,permission_grant_id);
  work_authority_version := COALESCE(permission_grant_version,1);
  IF context.support_grant_id IS NOT NULL THEN permission_grant_id:=NULL; permission_grant_version:=NULL; END IF;

  BEGIN
    INSERT INTO bm.operation_record_revisions
      (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
       occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
       permission_grant_id,permission_grant_version,work_authority_kind,work_authority_id,
       work_authority_version,asserted_shift_assignment_id,command_id,notes)
    VALUES
      (context.tenant_id,revision_id,requested_location_id,requested_record_id,
       current_row.current_version+1,current_row.current_revision_id,context.actor_id,
       resolved_actor_kind,context.support_grant_id,transaction_timestamp(),'active','corrected',
       day_row.id,requested_occurred_at,requested_source_utc_offset_minutes,
       employee_location_id,permission_grant_id,permission_grant_version,
       work_authority_kind,work_authority_id,work_authority_version,
       current_row.asserted_shift_assignment_id,command_id,normalized_notes);
    INSERT INTO bm.safe_drop_revisions
      (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
       category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
       pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
       pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
    VALUES
      (context.tenant_id,revision_id,requested_record_id,requested_location_id,day_row.id,
       requested_category,amount_value,requested_currency,requested_occurred_at,
       machine_row.id,machine_row.version,machine_row.label,machine_row.external_reference,
       machine_row.active_from,machine_row.active_until);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint=CONSTRAINT_NAME;
    IF violated_constraint='operation_record_revisions_tenant_id_operation_record_id_version_key' THEN
      RAISE EXCEPTION 'safe drop current head conflict'
        USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
    END IF;
    RAISE;
  END;
  INSERT INTO bm.operation_revision_evidence
    (tenant_id,location_id,operation_revision_id,evidence_id,evidence_object_version)
  SELECT context.tenant_id,requested_location_id,revision_id,evidence.id,
         evidence.current_object_version
    FROM bm.evidence_objects AS evidence
   WHERE evidence.tenant_id=context.tenant_id AND evidence.id=ANY(normalized_evidence_ids)
   ORDER BY evidence.id;
  UPDATE bm.operation_records SET current_revision_id=revision_id,
         current_version=current_version+1,current_state='active',updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_record_id
     AND current_revision_id=current_row.current_revision_id
     AND current_version=current_row.current_version AND current_state='active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;
  SELECT business_date INTO prior_day FROM bm.business_days
   WHERE tenant_id=context.tenant_id AND id=current_row.current_business_day_id;
  prior_machine_id := current_row.current_pnc_machine_id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,
     record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,resolved_actor_kind,
     context.support_grant_id,'operations.safe_drop.corrected','safe_drop',requested_record_id,
     current_row.current_version+1,jsonb_build_object(
       'actual_actor_id',context.actor_id,'actor_kind',resolved_actor_kind,
       'support_grant_id',context.support_grant_id,'tenant_id',context.tenant_id,
       'location_id',requested_location_id,'record_id',requested_record_id,
       'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id,
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'command_id',command_id,
       'idempotency_key_hash',encode(sha256(convert_to(command_key,'UTF8')),'hex')));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,
     schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,requested_location_id,'safe_drop',requested_record_id,
     current_row.current_version+1,'operation.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',resolved_actor_kind,
                        'support_grant_id',context.support_grant_id),command_id,
     jsonb_build_object('record_id',requested_record_id,'record_kind','safe_drop',
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'affected_periods',jsonb_build_array(
         jsonb_build_object('location_id',requested_location_id,
           'business_date',to_char(prior_day,'YYYY-MM-DD'),'pnc_window_id',NULL,
           'pnc_machine_ids',CASE WHEN prior_machine_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(prior_machine_id) END),
         jsonb_build_object('location_id',requested_location_id,
           'business_date',to_char(day_row.business_date,'YYYY-MM-DD'),'pnc_window_id',NULL,
           'pnc_machine_ids',CASE WHEN requested_pnc_machine_id IS NULL THEN '[]'::jsonb ELSE jsonb_build_array(requested_pnc_machine_id) END)),
       'change','corrected'),transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.correct',command_key,
    jsonb_build_object('recordId',requested_record_id,'revisionId',revision_id,
      'auditId',audit_id,'outboxEventId',outbox_event_id,'commandId',command_id)
  );
  projected := bm.project_safe_drop_revision(context.tenant_id,requested_record_id,revision_id);
  revision_json := bm.safe_drop_mutation_revision(context.tenant_id,requested_record_id,revision_id);
  RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
END
$$;

CREATE FUNCTION bm.cancel_safe_drop(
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
  normalized_reason text:=NULLIF(btrim(requested_reason),'');
  revision_id uuid:=gen_random_uuid(); resolved_command_id uuid:=gen_random_uuid();
  audit_id uuid:=gen_random_uuid(); outbox_event_id uuid:=gen_random_uuid();
  resolved_actor_kind text; resolved_permission_grant_id uuid;
  resolved_permission_grant_version integer; resolved_employee_location_id uuid;
  resolved_work_authority_kind text; resolved_work_authority_id uuid;
  resolved_work_authority_version integer; violated_constraint text; projected jsonb;
  revision_json jsonb; prior_day date; prior_machine_id uuid; command_payload jsonb;
BEGIN
  IF (expected_version IS NULL)=(expected_revision_id IS NULL) OR
     normalized_reason IS NULL OR length(normalized_reason)>4000 THEN
    RAISE EXCEPTION 'invalid safe drop cancellation input' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(
    requested_session_id,requested_support_grant_id
  );
  IF NOT FOUND OR NOT bm.location_active_at(
       context.tenant_id,requested_location_id,statement_timestamp()
     ) THEN
    RAISE EXCEPTION 'safe drop cancellation not authorized' USING ERRCODE='42501';
  END IF;
  SELECT record.*,revision.business_day_id AS current_business_day_id,
         safe_drop.pnc_machine_id AS current_pnc_machine_id
    INTO current_row
    FROM bm.operation_records AS record
    JOIN bm.operation_record_revisions AS revision
      ON revision.tenant_id=record.tenant_id AND revision.id=record.current_revision_id
     AND revision.operation_record_id=record.id
    JOIN bm.safe_drop_revisions AS safe_drop
      ON safe_drop.tenant_id=revision.tenant_id AND safe_drop.operation_revision_id=revision.id
   WHERE record.tenant_id=context.tenant_id AND record.location_id=requested_location_id
     AND record.id=requested_record_id AND record.kind='safe_drop'
   FOR UPDATE OF record;
  IF NOT FOUND THEN RAISE EXCEPTION 'safe drop cancellation not authorized' USING ERRCODE='42501'; END IF;
  authority := bm.safe_drop_mutation_authority(
    context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,current_row.original_author_kind,
    current_row.original_author_id,current_row.first_saved_at,'cancel',statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'safe drop cancellation not authorized' USING ERRCODE='42501';
  END IF;
  command_payload:=jsonb_build_object(
    'record_id',requested_record_id,'expected_version',expected_version,
    'expected_revision_id',expected_revision_id,'reason',normalized_reason
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.cancel',command_key,command_payload
  );
  IF replay.replayed THEN
    projected:=bm.project_safe_drop_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    revision_json:=bm.safe_drop_mutation_revision(
      context.tenant_id,requested_record_id,(replay.stored_response->>'revisionId')::uuid
    );
    IF projected IS NULL OR revision_json IS NULL THEN
      RAISE EXCEPTION 'safe drop cancellation not authorized' USING ERRCODE='42501';
    END IF;
    RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
  END IF;
  IF current_row.current_state<>'active' OR
     (expected_version IS NOT NULL AND current_row.current_version<>expected_version) OR
     (expected_revision_id IS NOT NULL AND current_row.current_revision_id<>expected_revision_id) THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;

  resolved_actor_kind:=CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END;
  resolved_permission_grant_id:=NULLIF(authority->>'authorityId','')::uuid;
  resolved_permission_grant_version:=NULLIF(authority->>'authorityVersion','')::integer;
  resolved_employee_location_id:=NULLIF(authority->>'employeeLocationId','')::uuid;
  resolved_work_authority_kind:=CASE WHEN context.support_grant_id IS NULL THEN 'operations_permission' ELSE 'support_grant' END;
  resolved_work_authority_id:=COALESCE(context.support_grant_id,resolved_permission_grant_id);
  resolved_work_authority_version:=COALESCE(resolved_permission_grant_version,1);
  IF context.support_grant_id IS NOT NULL THEN resolved_permission_grant_id:=NULL; resolved_permission_grant_version:=NULL; END IF;
  BEGIN
    INSERT INTO bm.operation_record_revisions
      (tenant_id,id,location_id,operation_record_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,state,change,business_day_id,
       occurred_at,source_utc_offset_minutes,employee_location_assignment_id,
       permission_grant_id,permission_grant_version,work_authority_kind,work_authority_id,
       work_authority_version,asserted_shift_assignment_id,command_id,notes)
    SELECT context.tenant_id,revision_id,requested_location_id,requested_record_id,
           current_row.current_version+1,current_row.current_revision_id,context.actor_id,
           resolved_actor_kind,context.support_grant_id,transaction_timestamp(),'cancelled','cancelled',
           revision.business_day_id,revision.occurred_at,revision.source_utc_offset_minutes,
           resolved_employee_location_id,resolved_permission_grant_id,
           resolved_permission_grant_version,resolved_work_authority_kind,
           resolved_work_authority_id,resolved_work_authority_version,
           revision.asserted_shift_assignment_id,resolved_command_id,revision.notes
      FROM bm.operation_record_revisions AS revision
     WHERE revision.tenant_id=context.tenant_id AND revision.id=current_row.current_revision_id;
    INSERT INTO bm.safe_drop_revisions
      (tenant_id,operation_revision_id,operation_record_id,location_id,business_day_id,
       category,amount_minor_units,currency,occurred_at,pnc_machine_id,pnc_machine_version,
       pnc_machine_label_snapshot,pnc_machine_external_reference_snapshot,
       pnc_machine_active_from_snapshot,pnc_machine_active_until_snapshot)
    SELECT safe_drop.tenant_id,revision_id,safe_drop.operation_record_id,safe_drop.location_id,
           safe_drop.business_day_id,safe_drop.category,safe_drop.amount_minor_units,
           safe_drop.currency,safe_drop.occurred_at,safe_drop.pnc_machine_id,
           safe_drop.pnc_machine_version,safe_drop.pnc_machine_label_snapshot,
           safe_drop.pnc_machine_external_reference_snapshot,
           safe_drop.pnc_machine_active_from_snapshot,safe_drop.pnc_machine_active_until_snapshot
      FROM bm.safe_drop_revisions AS safe_drop
     WHERE safe_drop.tenant_id=context.tenant_id
       AND safe_drop.operation_revision_id=current_row.current_revision_id;
    INSERT INTO bm.operation_revision_evidence
      (tenant_id,location_id,operation_revision_id,evidence_id,evidence_object_version)
    SELECT link.tenant_id,link.location_id,revision_id,link.evidence_id,link.evidence_object_version
      FROM bm.operation_revision_evidence AS link
     WHERE link.tenant_id=context.tenant_id
       AND link.operation_revision_id=current_row.current_revision_id;
    INSERT INTO bm.safe_drop_cancellations
      (tenant_id,operation_revision_id,operation_record_id,location_id,cancelled_at,
       cancelled_by_actor_id,actor_kind,support_grant_id,reason)
    VALUES
      (context.tenant_id,revision_id,requested_record_id,requested_location_id,
       transaction_timestamp(),context.actor_id,resolved_actor_kind,context.support_grant_id,
       normalized_reason);
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS violated_constraint=CONSTRAINT_NAME;
    IF violated_constraint IN (
      'operation_record_revisions_tenant_id_operation_record_id_version_key',
      'safe_drop_cancellations_tenant_id_operation_record_id_key'
    ) THEN
      RAISE EXCEPTION 'safe drop current head conflict'
        USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
    END IF;
    RAISE;
  END;
  UPDATE bm.operation_records SET current_revision_id=revision_id,
         current_version=current_version+1,current_state='cancelled',updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_record_id
     AND current_revision_id=current_row.current_revision_id
     AND current_version=current_row.current_version AND current_state='active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'safe drop current head conflict'
      USING ERRCODE='BM409',CONSTRAINT='safe_drop_current_head_state_conflict';
  END IF;
  SELECT business_date INTO prior_day FROM bm.business_days
   WHERE tenant_id=context.tenant_id AND id=current_row.current_business_day_id;
  prior_machine_id:=current_row.current_pnc_machine_id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,
     record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,requested_location_id,context.actor_id,resolved_actor_kind,
     context.support_grant_id,'operations.safe_drop.cancelled','safe_drop',requested_record_id,
     current_row.current_version+1,jsonb_build_object(
       'actual_actor_id',context.actor_id,'actor_kind',resolved_actor_kind,
       'support_grant_id',context.support_grant_id,'tenant_id',context.tenant_id,
       'location_id',requested_location_id,'record_id',requested_record_id,
       'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id,
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'command_id',resolved_command_id,
       'idempotency_key_hash',encode(sha256(convert_to(command_key,'UTF8')),'hex')));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,
     schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,requested_location_id,'safe_drop',requested_record_id,
     current_row.current_version+1,'operation.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',resolved_actor_kind,
                        'support_grant_id',context.support_grant_id),resolved_command_id,
     jsonb_build_object('record_id',requested_record_id,'record_kind','safe_drop',
       'previous_version',current_row.current_version,'new_version',current_row.current_version+1,
       'affected_periods',jsonb_build_array(jsonb_build_object(
         'location_id',requested_location_id,'business_date',to_char(prior_day,'YYYY-MM-DD'),
         'pnc_window_id',NULL,'pnc_machine_ids',CASE WHEN prior_machine_id IS NULL
           THEN '[]'::jsonb ELSE jsonb_build_array(prior_machine_id) END)),
       'change','cancelled'),transaction_timestamp());
  PERFORM bm.complete_operations_command(
    context.tenant_id,context.actor_id,'operations.safe_drop.cancel',command_key,
    jsonb_build_object('recordId',requested_record_id,'revisionId',revision_id,
      'auditId',audit_id,'outboxEventId',outbox_event_id,'commandId',resolved_command_id)
  );
  projected:=bm.project_safe_drop_revision(context.tenant_id,requested_record_id,revision_id);
  revision_json:=bm.safe_drop_mutation_revision(context.tenant_id,requested_record_id,revision_id);
  RETURN jsonb_build_object('safeDrop',projected,'revision',revision_json);
END
$$;

CREATE FUNCTION bm.list_safe_drop_revisions(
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
DECLARE context record; authority jsonb; live_authority jsonb; record_row record;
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
  IF context.support_grant_id IS NULL AND context.membership_role='employee' THEN
    live_authority:=bm.evaluate_live_subject_fact_at(
      context.tenant_id,context.membership_id,requested_location_id,'view',
      ARRAY['operations.*']::text[],statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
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
DECLARE context record; authority jsonb; live_authority jsonb; record_row record;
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
  IF context.support_grant_id IS NULL AND context.membership_role='employee' THEN
    live_authority:=bm.evaluate_live_subject_fact_at(
      context.tenant_id,context.membership_id,requested_location_id,'view',
      ARRAY['operations.*']::text[],statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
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

CREATE FUNCTION bm.list_safe_drops(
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
  context record; authority jsonb; live_authority jsonb; day_row record;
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
    live_authority:=bm.evaluate_live_subject_fact_at(
      context.tenant_id,context.membership_id,requested_location_id,'view',
      ARRAY['operations.*']::text[],statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE='42501';
    END IF;
    policy_fence:=policy_fence||':'||COALESCE(live_authority->>'authorityId','');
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

CREATE FUNCTION bm.list_payouts_frozen(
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
  context record; authority jsonb; live_authority jsonb; snapshot_row record; day_row record;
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
    live_authority:=bm.evaluate_live_subject_fact_at(
      context.tenant_id,context.membership_id,requested_location_id,'view',
      ARRAY['operations.*']::text[],statement_timestamp()
    );
    IF COALESCE((live_authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'current live access required' USING ERRCODE='42501';
    END IF;
    employee_id:=NULLIF(live_authority->>'authorityId','')::uuid;
    employee_version:=COALESCE(NULLIF(live_authority->>'authorityVersion','')::integer,1);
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

ALTER FUNCTION bm.safe_drop_primary_owner_authorized(uuid,uuid,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.safe_drop_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_safe_drop_revision(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.safe_drop_mutation_revision(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.cancel_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_safe_drop_revisions(uuid,uuid,uuid,uuid,integer,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_safe_drop(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) OWNER TO bm_queue_executor;

REVOKE ALL ON FUNCTION bm.safe_drop_primary_owner_authorized(uuid,uuid,uuid,text) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.safe_drop_mutation_authority(uuid,uuid,uuid,text,uuid,uuid,text,uuid,timestamptz,text,timestamptz) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.project_safe_drop_revision(uuid,uuid,uuid) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.safe_drop_mutation_revision(uuid,uuid,uuid) FROM PUBLIC,bm_app,bm_worker;
REVOKE ALL ON FUNCTION bm.correct_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,uuid,text) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.cancel_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,text,text) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.list_safe_drop_revisions(uuid,uuid,uuid,uuid,integer,integer) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.get_safe_drop(uuid,uuid,uuid,uuid) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) FROM PUBLIC,bm_worker;
REVOKE ALL ON FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) FROM PUBLIC,bm_worker;

GRANT EXECUTE ON FUNCTION bm.correct_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,timestamptz,smallint,text,uuid[],text,text,text,uuid,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.cancel_safe_drop(uuid,uuid,uuid,uuid,integer,uuid,text,text) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_safe_drop_revisions(uuid,uuid,uuid,uuid,integer,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.get_safe_drop(uuid,uuid,uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.list_payouts_frozen(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
