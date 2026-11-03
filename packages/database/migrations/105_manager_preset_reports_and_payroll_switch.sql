-- Phase 1b: the manager preset adds Reports view/export, and the owner can apply it without
-- Payroll and pay rates (kind 'manager_no_payroll'). Same signature as 057/101.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.apply_location_operations_preset(
  requested_session_id uuid,
  requested_location_id uuid,
  requested_membership_id uuid,
  requested_kind text,
  requested_include_cancel boolean,
  expected_assignment_version integer,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  auth_context record;
  assignment_row record;
  target_row record;
  command_state record;
  operations_actions text[];
  operations_fields text[];
  base_kind text;
  with_payroll boolean;
  extra_defs jsonb;
  extra_def jsonb;
  extra_grant_id uuid;
  schedules_actions text[];
  schedules_fields text[];
  preset_can_delegate boolean;
  operations_grant_id uuid;
  schedules_grant_id uuid;
  inserted_ids uuid[] := ARRAY[]::uuid[];
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  IF requested_kind NOT IN ('employee','manager','manager_no_payroll') OR requested_include_cancel IS NULL OR
     expected_assignment_version IS NULL OR expected_assignment_version < 1 THEN
    RAISE EXCEPTION 'invalid Operations preset request' USING ERRCODE = 'BM422';
  END IF;
  base_kind := CASE WHEN requested_kind = 'manager_no_payroll' THEN 'manager' ELSE requested_kind END;
  with_payroll := requested_kind <> 'manager_no_payroll';
  SELECT * INTO auth_context
    FROM bm.resolve_location_access_setup(requested_session_id, requested_location_id);
  IF auth_context.context_membership_role = 'manager' AND requested_kind <> 'employee' THEN
    RAISE EXCEPTION 'location Operations preset is not authorized' USING ERRCODE = '42501';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(
    auth_context.context_tenant_id::text || ':' || requested_location_id::text || ':' ||
    requested_membership_id::text, 57057
  ));
  SELECT assignment.id, assignment.version, assignment.status,
         assignment.location_role, assignment.active_from, assignment.active_until
    INTO assignment_row
    FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id = auth_context.context_tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.employee_membership_id = requested_membership_id
   ORDER BY assignment.active_from DESC, assignment.id DESC
   LIMIT 1
   FOR UPDATE;
  SELECT membership.role, membership.status, membership.protected_primary
    INTO target_row
    FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id = auth_context.context_tenant_id
     AND membership.id = requested_membership_id
   FOR SHARE;
  IF NOT FOUND OR assignment_row.id IS NULL OR target_row.protected_primary OR
     target_row.status <> 'active' OR target_row.role <> base_kind OR
     assignment_row.status <> 'active' OR assignment_row.location_role <> base_kind OR
     assignment_row.active_from >
       (statement_timestamp() AT TIME ZONE (
         SELECT timezone FROM bm.locations
          WHERE tenant_id = auth_context.context_tenant_id AND id = requested_location_id
       ))::date OR
     (assignment_row.active_until IS NOT NULL AND assignment_row.active_until <
       (statement_timestamp() AT TIME ZONE (
         SELECT timezone FROM bm.locations
          WHERE tenant_id = auth_context.context_tenant_id AND id = requested_location_id
       ))::date) THEN
    RAISE EXCEPTION 'active exact-location target assignment is required' USING ERRCODE = 'BM422';
  END IF;

  operations_actions := ARRAY['view','create','edit']::text[] ||
    CASE WHEN requested_include_cancel THEN ARRAY['cancel']::text[] ELSE ARRAY[]::text[] END ||
    CASE WHEN base_kind = 'manager' THEN ARRAY['approve']::text[] ELSE ARRAY[]::text[] END;
  -- Store managers receive Payroll and employee-rate authority by default; the owner may switch it off later.
  operations_fields := CASE WHEN base_kind = 'manager' AND with_payroll
    THEN ARRAY['operations.*','payroll']::text[] ELSE ARRAY['operations.*']::text[] END;
  extra_defs := CASE WHEN base_kind = 'manager' THEN
      jsonb_build_array(
        jsonb_build_object('feature','evidence','actions',jsonb_build_array('view','create'),'fields',jsonb_build_array('evidence')),
        jsonb_build_object('feature','financial_reports','actions',jsonb_build_array('view','export'),'fields',jsonb_build_array('reports.*'))
      ) || CASE WHEN with_payroll THEN jsonb_build_array(
        jsonb_build_object('feature','employee_rates','actions',jsonb_build_array('view','edit'),'fields',jsonb_build_array('payroll.*'))
      ) ELSE '[]'::jsonb END
    ELSE '[]'::jsonb END;
  schedules_actions := ARRAY['view','create','edit','cancel']::text[] ||
    CASE WHEN base_kind = 'manager' THEN ARRAY['approve']::text[] ELSE ARRAY[]::text[] END;
  schedules_fields := CASE WHEN base_kind = 'manager'
    THEN ARRAY['schedule','operations.*']::text[] ELSE ARRAY['operations.*']::text[] END;
  preset_can_delegate := base_kind = 'manager';

  SELECT * INTO command_state FROM bm.reserve_operations_command(
    auth_context.context_tenant_id, auth_context.context_actor_id,
    'access.location_operations_preset.apply', command_key,
    jsonb_build_object(
      'locationId', requested_location_id, 'membershipId', requested_membership_id,
      'kind', requested_kind, 'includeCancel', requested_include_cancel,
      'expectedAssignmentVersion', expected_assignment_version
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;
  IF assignment_row.version <> expected_assignment_version THEN
    RAISE EXCEPTION 'stale target assignment version'
      USING ERRCODE = 'BM409', CONSTRAINT = 'operations_preset_state_conflict';
  END IF;

  UPDATE bm.permission_grants AS permission
     SET revoked_at = transaction_timestamp(), version = permission.version + 1
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.operations_preset
     AND permission.revoked_at IS NULL
     AND (
       (permission.feature = 'operations' AND (
         permission.actions <> operations_actions OR
         permission.fields <> operations_fields OR
         permission.can_delegate <> preset_can_delegate
       )) OR
       (permission.feature = 'schedules' AND (
         permission.actions <> schedules_actions OR
         permission.fields <> schedules_fields OR
         permission.can_delegate <> preset_can_delegate
       ))
     );

  SELECT permission.id INTO operations_grant_id
    FROM bm.permission_grants AS permission
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.feature = 'operations'
     AND permission.operations_preset
     AND permission.actions = operations_actions
     AND permission.fields = operations_fields
     AND permission.can_delegate = preset_can_delegate
     AND permission.revoked_at IS NULL
     AND permission.starts_at <= statement_timestamp()
     AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
   ORDER BY permission.id LIMIT 1;
  IF operations_grant_id IS NULL THEN
    operations_grant_id := gen_random_uuid();
    INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
       granted_by_membership_id,grant_source,operations_preset)
    VALUES
      (auth_context.context_tenant_id,operations_grant_id,requested_membership_id,
       requested_location_id,'operations',operations_actions,operations_fields,
       preset_can_delegate,auth_context.context_membership_id,'owner_delegation',true);
    inserted_ids := array_append(inserted_ids, operations_grant_id);
  END IF;

  SELECT permission.id INTO schedules_grant_id
    FROM bm.permission_grants AS permission
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.feature = 'schedules'
     AND permission.operations_preset
     AND permission.actions = schedules_actions
     AND permission.fields = schedules_fields
     AND permission.can_delegate = preset_can_delegate
     AND permission.revoked_at IS NULL
     AND permission.starts_at <= statement_timestamp()
     AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
   ORDER BY permission.id LIMIT 1;
  IF schedules_grant_id IS NULL THEN
    schedules_grant_id := gen_random_uuid();
    INSERT INTO bm.permission_grants
      (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
       granted_by_membership_id,grant_source,operations_preset)
    VALUES
      (auth_context.context_tenant_id,schedules_grant_id,requested_membership_id,
       requested_location_id,'schedules',schedules_actions,schedules_fields,
       preset_can_delegate,auth_context.context_membership_id,'owner_delegation',true);
    inserted_ids := array_append(inserted_ids, schedules_grant_id);
  END IF;

  UPDATE bm.permission_grants AS permission
     SET revoked_at = transaction_timestamp(), version = permission.version + 1
   WHERE permission.tenant_id = auth_context.context_tenant_id
     AND permission.membership_id = requested_membership_id
     AND permission.location_id = requested_location_id
     AND permission.operations_preset
     AND permission.feature IN ('evidence','financial_reports','employee_rates')
     AND permission.revoked_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(extra_defs) AS wanted
                      WHERE wanted->>'feature' = permission.feature);

  FOR extra_def IN SELECT * FROM jsonb_array_elements(extra_defs) LOOP
    SELECT permission.id INTO extra_grant_id
      FROM bm.permission_grants AS permission
     WHERE permission.tenant_id = auth_context.context_tenant_id
       AND permission.membership_id = requested_membership_id
       AND permission.location_id = requested_location_id
       AND permission.feature = extra_def->>'feature'
       AND permission.operations_preset
       AND permission.revoked_at IS NULL
     ORDER BY permission.id LIMIT 1;
    IF extra_grant_id IS NULL THEN
      extra_grant_id := gen_random_uuid();
      INSERT INTO bm.permission_grants
        (tenant_id,id,membership_id,location_id,feature,actions,fields,can_delegate,
         granted_by_membership_id,grant_source,operations_preset)
      VALUES
        (auth_context.context_tenant_id,extra_grant_id,requested_membership_id,
         requested_location_id,extra_def->>'feature',
         ARRAY(SELECT jsonb_array_elements_text(extra_def->'actions')),
         ARRAY(SELECT jsonb_array_elements_text(extra_def->'fields')),
         false,auth_context.context_membership_id,'owner_delegation',true);
      inserted_ids := array_append(inserted_ids, extra_grant_id);
    END IF;
    extra_grant_id := NULL;
  END LOOP;

  IF cardinality(inserted_ids) > 0 THEN
    INSERT INTO bm.audit_events
      (tenant_id,id,location_id,actor_id,action,record_type,record_id,record_version,details)
    VALUES
      (auth_context.context_tenant_id,gen_random_uuid(),requested_location_id,
       auth_context.context_actor_id,'permission.operations_preset.applied','access',
       requested_membership_id,assignment_row.version,
       jsonb_build_object('actor_kind','user','preset_kind',requested_kind,
         'include_cancel',requested_include_cancel,'grant_ids',to_jsonb(inserted_ids)));
    INSERT INTO bm.outbox_events
      (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,
       event_type,schema_version,payload)
    VALUES
      (auth_context.context_tenant_id,event_id,requested_location_id,'access',event_id,1,
       'access.changed.v1',1,jsonb_build_object(
         'record_id',requested_membership_id,'record_kind','access',
         'previous_version',NULL,'new_version',assignment_row.version,
         'affected_periods',jsonb_build_array(),'change','created'));
  END IF;

  result := jsonb_build_object(
    'locationId', requested_location_id, 'membershipId', requested_membership_id,
    'assignmentId', assignment_row.id, 'assignmentVersion', assignment_row.version,
    'kind', requested_kind, 'includeCancel', requested_include_cancel,
    'operationsGrantId', operations_grant_id, 'schedulesGrantId', schedules_grant_id,
    'createdGrantIds', to_jsonb(inserted_ids)
  );
  PERFORM bm.complete_operations_command(
    auth_context.context_tenant_id, auth_context.context_actor_id,
    'access.location_operations_preset.apply', command_key, result
  );
  RETURN result;
END
$$;

ALTER FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text)
  OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.apply_location_operations_preset(uuid,uuid,uuid,text,boolean,integer,text) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
