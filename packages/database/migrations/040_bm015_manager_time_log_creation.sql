-- BM-015 selected-subject general creation. Forward-only; 001-039 are immutable.
-- Acting-principal authority remains canonical operations/create. Work coverage
-- is a separate subject fact, never an employee session or an authority grant.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.lock_time_log_subject_coverage(
  context_tenant_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid, requested_starts_at timestamptz,
  requested_ends_at timestamptz, stored_basis text, stored_authority_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE employee_row record; candidate record; assignment_row record;
BEGIN
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context_tenant_id,requested_location_id,requested_employee_location_id,requested_starts_at);
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  -- Current active status, but effective dates at actual work, including the
  -- last contained instant of an overnight interval (the end is exclusive).
  PERFORM 1 FROM bm.employee_location_assignments AS relationship
   WHERE relationship.tenant_id=context_tenant_id AND relationship.id=requested_employee_location_id
     AND (relationship.active_until IS NULL OR relationship.active_until >=
       ((requested_ends_at-interval '1 microsecond') AT TIME ZONE employee_row.timezone)::date);
  IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;

  IF stored_basis IS NULL THEN
    SELECT * INTO candidate FROM (
      SELECT 'published_assignment'::text AS basis,assignment.id AS authority_id,1 AS priority
        FROM bm.shift_assignments AS assignment
        JOIN bm.schedule_versions AS schedule
          ON schedule.tenant_id=assignment.tenant_id AND schedule.location_id=assignment.location_id
         AND schedule.id=assignment.schedule_version_id
       WHERE assignment.tenant_id=context_tenant_id AND assignment.location_id=requested_location_id
         AND assignment.employee_location_assignment_id=requested_employee_location_id
         AND assignment.state='published' AND schedule.status='published'
         AND assignment.resolved_start_at<=requested_starts_at AND requested_ends_at<=assignment.resolved_end_at
      UNION ALL
      SELECT 'temporary_assignment',coverage.id,2
        FROM bm.temporary_coverage_grants AS coverage
       WHERE coverage.tenant_id=context_tenant_id AND coverage.location_id=requested_location_id
         AND coverage.employee_location_assignment_id=requested_employee_location_id
         AND coverage.status='active' AND coverage.starts_at<=requested_starts_at
         AND requested_ends_at<=coverage.ends_at AND 'create'=ANY(coverage.allowed_actions)
         AND ARRAY['operations.*']::text[]<@coverage.allowed_fields
    ) AS choices ORDER BY priority,authority_id LIMIT 1;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
    stored_basis:=candidate.basis;
    stored_authority_id:=candidate.authority_id;
  END IF;

  IF stored_basis='published_assignment' THEN
    -- Assignment then schedule agrees with revoke/override. Publication locks
    -- schedule versions but does not update the prior assignment rows.
    SELECT * INTO assignment_row FROM bm.shift_assignments AS assignment
     WHERE assignment.tenant_id=context_tenant_id AND assignment.location_id=requested_location_id
       AND assignment.id=stored_authority_id
       AND assignment.employee_location_assignment_id=requested_employee_location_id
       AND assignment.state='published' AND assignment.resolved_start_at<=requested_starts_at
       AND requested_ends_at<=assignment.resolved_end_at FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
    PERFORM 1 FROM bm.schedule_versions AS schedule
     WHERE schedule.tenant_id=context_tenant_id AND schedule.location_id=requested_location_id
       AND schedule.id=assignment_row.schedule_version_id AND schedule.status='published' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
    RETURN jsonb_build_object('basis',stored_basis,'authorityId',stored_authority_id,
      'plannedStart',assignment_row.resolved_start_at,'plannedEnd',assignment_row.resolved_end_at);
  ELSIF stored_basis='temporary_assignment' THEN
    PERFORM 1 FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id=context_tenant_id AND coverage.location_id=requested_location_id
       AND coverage.id=stored_authority_id
       AND coverage.employee_location_assignment_id=requested_employee_location_id
       AND coverage.status='active' AND coverage.starts_at<=requested_starts_at
       AND requested_ends_at<=coverage.ends_at AND 'create'=ANY(coverage.allowed_actions)
       AND ARRAY['operations.*']::text[]<@coverage.allowed_fields FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
    RETURN jsonb_build_object('basis',stored_basis,'authorityId',stored_authority_id);
  END IF;
  RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403';
END
$$;

ALTER FUNCTION bm.lock_time_log_subject_coverage(uuid,uuid,uuid,timestamptz,timestamptz,text,uuid)
  OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.lock_time_log_subject_coverage(uuid,uuid,uuid,timestamptz,timestamptz,text,uuid)
  FROM PUBLIC,bm_app,bm_worker;


CREATE OR REPLACE FUNCTION bm.create_time_log_common(
  requested_session_id uuid,
  context_tenant_id uuid,
  context_actor_id uuid,
  context_actor_kind text,
  context_original_author_kind text,
  context_original_author_id uuid,
  context_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_shift_assignment_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_notes text,
  requested_unscheduled_work_id uuid,
  command_key text,
  command_domain text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  employee_row record; coverage jsonb; day_row record; prior_log record; prior_response jsonb;
  resolved_location_id uuid;
  command_payload jsonb; replay record; worked numeric; whole_minutes bigint;
  remaining_seconds numeric; planned_start timestamptz; planned_end timestamptz;
  flags text[]; schedule_authority_id uuid; record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  saved_at timestamptz := transaction_timestamp(); authorization_basis text;
BEGIN
  IF requested_starts_at IS NULL OR requested_ends_at IS NULL OR requested_ends_at <= requested_starts_at OR
     requested_source_utc_offset_minutes IS NULL OR requested_notes IS NULL OR length(requested_notes) > 4000 THEN
    RAISE EXCEPTION 'invalid time log input' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context_tenant_id, requested_location_id, requested_employee_location_id, requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = 'BM403'; END IF;
  SELECT location_id INTO resolved_location_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = context_tenant_id
     AND id = requested_employee_location_id;
  IF resolved_location_id IS NULL THEN
    RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = 'BM403';
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE = 'BM422'; END IF;
  whole_minutes := floor(worked / 60);
  remaining_seconds := worked - whole_minutes * 60;

  IF requested_unscheduled_work_id IS NULL THEN
    -- Preserve self-route policy, including replay. Only delegated creation
    -- separates command authority from the selected employee's coverage facts.
    IF context_original_author_kind='tenant_membership' AND
       context_original_author_id=employee_row.subject_membership_id THEN
      coverage:=bm.evaluate_work_coverage(requested_session_id,resolved_location_id,
        requested_starts_at,requested_ends_at,'create',ARRAY['operations.*']::text[]);
      IF COALESCE((coverage->>'covered')::boolean,false) IS NOT TRUE OR
         (coverage->>'employeeLocationId')::uuid IS DISTINCT FROM requested_employee_location_id THEN
        RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403';
      END IF;
      authorization_basis:=CASE WHEN coverage->>'authority'='published_assignment'
        THEN 'published_assignment' ELSE 'temporary_assignment' END;
      schedule_authority_id:=(coverage->>'authorityId')::uuid;
    END IF;
    -- The outer command already holds an existing command row before authority
    -- locks. Read only immutable log provenance; do not reverse correction's
    -- command/head -> authority order by locking a log head here.
    SELECT command.response INTO prior_response FROM bm.idempotency_records AS command
     WHERE command.tenant_id=context_tenant_id AND command.actor_id=context_actor_id
       AND command.operation=command_domain AND command.idempotency_key=command_key;
    IF prior_response IS NOT NULL THEN
      SELECT log.* INTO prior_log FROM bm.time_logs AS log
       WHERE log.tenant_id=context_tenant_id AND log.id=(prior_response->>'id')::uuid;
      IF NOT FOUND THEN RAISE EXCEPTION 'time log unavailable' USING ERRCODE='BM403'; END IF;
      authorization_basis:=prior_log.authorization_basis;
      schedule_authority_id:=prior_log.schedule_authority_id;
    ELSE
      coverage:=bm.lock_time_log_subject_coverage(context_tenant_id,resolved_location_id,
        requested_employee_location_id,requested_starts_at,requested_ends_at,
        authorization_basis,schedule_authority_id);
      authorization_basis:=coverage->>'basis';
      schedule_authority_id:=(coverage->>'authorityId')::uuid;
    END IF;
    IF authorization_basis='published_assignment' THEN
      IF prior_response IS NULL AND requested_shift_assignment_id IS DISTINCT FROM schedule_authority_id THEN
        RAISE EXCEPTION 'shift assignment mismatch' USING ERRCODE='BM422';
      END IF;
      planned_start:=(coverage->>'plannedStart')::timestamptz;
      planned_end:=(coverage->>'plannedEnd')::timestamptz;
    ELSE
      -- Retain the legacy temporary-basis payload normalization exactly.
      requested_shift_assignment_id:=NULL;
    END IF;
  ELSE
    authorization_basis := 'approved_exception';
    schedule_authority_id := NULL;
    requested_shift_assignment_id := NULL;
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at,
    planned_start, planned_end,
    requested_unscheduled_work_id IS NOT NULL);

  command_payload := jsonb_build_object(
    'location_id', resolved_location_id,
    'employee_location_id', requested_employee_location_id,
    'shift_assignment_id', requested_shift_assignment_id,
    'starts_at', bm.operations_utc_text(requested_starts_at),
    'ends_at', bm.operations_utc_text(requested_ends_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'breaks', requested_breaks,
    'notes', requested_notes,
    'unscheduled_work_id', requested_unscheduled_work_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context_tenant_id, context_actor_id, command_domain, command_key, command_payload
  );
  IF replay.replayed THEN
    IF requested_unscheduled_work_id IS NULL THEN
      -- A concurrent same-key winner may have arrived after the initial lookup.
      -- Its immutable basis, never a newly selected replacement, is authoritative.
      SELECT log.* INTO prior_log FROM bm.time_logs AS log
       WHERE log.tenant_id=context_tenant_id AND log.id=(replay.stored_response->>'id')::uuid
         AND log.location_id=resolved_location_id
         AND log.employee_location_assignment_id=requested_employee_location_id
         AND log.subject_membership_id=employee_row.subject_membership_id
         AND log.original_author_id=context_original_author_id
         AND log.original_author_kind=context_original_author_kind;
      IF NOT FOUND THEN RAISE EXCEPTION 'time log unavailable' USING ERRCODE='BM403'; END IF;
      PERFORM bm.lock_time_log_subject_coverage(context_tenant_id,resolved_location_id,
        requested_employee_location_id,requested_starts_at,requested_ends_at,
        prior_log.authorization_basis,prior_log.schedule_authority_id);
    END IF;
    RETURN replay.stored_response;
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context_tenant_id, resolved_location_id, requested_starts_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;

  INSERT INTO bm.time_logs
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,
     original_author_id,original_author_kind,first_saved_at,editable_until,
     current_revision_id,current_version,current_state,authorization_basis,
     schedule_authority_id,unscheduled_work_id,created_at,updated_at)
  VALUES
    (context_tenant_id,record_id,resolved_location_id,requested_employee_location_id,
     employee_row.subject_membership_id,context_original_author_id,context_original_author_kind,
     saved_at,saved_at + interval '36 hours',revision_id,1,'active',
     authorization_basis,schedule_authority_id,requested_unscheduled_work_id,saved_at,saved_at);
  INSERT INTO bm.time_log_revisions
    (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,
     version,actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,
     source_utc_offset_minutes,business_day_id,monday_week,shift_assignment_id,
     planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,
     flags,notes,change,state,command_id)
  VALUES
    (context_tenant_id,revision_id,record_id,resolved_location_id,requested_employee_location_id,
     employee_row.subject_membership_id,1,context_actor_id,context_actor_kind,context_support_grant_id,
     saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,
     day_row.id,bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),
     requested_shift_assignment_id,planned_start,planned_end,
     worked,whole_minutes,remaining_seconds,flags,requested_notes,'created','active',command_id);
  INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
  SELECT context_tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context_tenant_id,audit_id,resolved_location_id,context_actor_id,context_actor_kind,
     context_support_grant_id,'workforce.time_log.created','time_log',record_id,1,
     jsonb_build_object('record_id',record_id,'revision_id',revision_id,'employee_location_id',requested_employee_location_id,
                        'business_date',to_char(day_row.business_date,'YYYY-MM-DD'),'command_id',command_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context_tenant_id,outbox_event_id,resolved_location_id,'time_log',record_id,1,
     'workforce.time_log.changed.v1',1,
     jsonb_build_object('id',context_actor_id,'kind',context_actor_kind,'support_grant_id',context_support_grant_id),
     command_id,jsonb_build_object('time_log_id',record_id,'change','created','employee_location_id',requested_employee_location_id),
     saved_at);
  PERFORM bm.complete_operations_command(
    context_tenant_id, context_actor_id, command_domain, command_key,
    bm.project_time_log(context_tenant_id, record_id, revision_id)
  );
  RETURN bm.project_time_log(context_tenant_id, record_id, revision_id);
END
$$;

CREATE OR REPLACE FUNCTION bm.create_time_log(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_shift_assignment_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; resolved_location_id uuid;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT location_id INTO resolved_location_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = context.tenant_id
     AND id = requested_employee_location_id
     AND (requested_location_id IS NULL OR location_id = requested_location_id);
  IF resolved_location_id IS NULL THEN
    RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = 'BM403';
  END IF;
  -- Existing keys are locked before authority, consistently for both routes.
  PERFORM 1 FROM bm.idempotency_records AS command
   WHERE command.tenant_id=context.tenant_id AND command.actor_id=context.actor_id
     AND command.operation='timekeeping.time_log.create' AND command.idempotency_key=command_key
   FOR UPDATE;
  authority := bm.lock_timekeeping_replay_authority(
    requested_session_id,context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, resolved_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'time log create not authorized' USING ERRCODE = 'BM403';
  END IF;
  IF current_setting('bm.timekeeping_personal',true)='on' OR
     (context.support_grant_id IS NULL AND context.membership_role='employee') THEN
    IF context.support_grant_id IS NOT NULL THEN
      RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,context.actor_id,
      context.membership_id,resolved_location_id,requested_employee_location_id);
  END IF;
  RETURN bm.create_time_log_common(
    requested_session_id, context.tenant_id, context.actor_id, context.actor_kind,
    context.original_author_kind, context.original_author_id, context.support_grant_id,
    resolved_location_id, requested_employee_location_id, requested_shift_assignment_id,
    requested_starts_at, requested_ends_at, requested_source_utc_offset_minutes,
    requested_breaks, COALESCE(requested_notes,''), NULL, command_key, 'timekeeping.time_log.create'
  );
END
$$;

CREATE OR REPLACE FUNCTION bm.create_own_time_log(
  requested_session_id uuid, requested_employee_location_id uuid,
  requested_shift_assignment_id uuid, requested_starts_at timestamptz,
  requested_ends_at timestamptz, requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb, requested_notes text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  -- Enforce self inside the shared command, before any replay disclosure, and
  -- avoid 039's authority-before-command ordering against the general route.
  PERFORM set_config('bm.timekeeping_personal','on',true);
  RETURN bm.create_time_log(requested_session_id,NULL,NULL,
    requested_employee_location_id,requested_shift_assignment_id,requested_starts_at,
    requested_ends_at,requested_source_utc_offset_minutes,requested_breaks,requested_notes,command_key);
END
$$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
