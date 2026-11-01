GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- FE03-R2-QA-01: retained personal access is bound to an existing own record.
-- Do not change creation, cancellation, shared management or the shared guards.
CREATE FUNCTION bm.retained_personal_timekeeping_subject(
  requested_session_id uuid, requested_family text, requested_record_id uuid,
  requested_work_instant timestamptz
)
RETURNS TABLE (employee_location_id uuid, subject_membership_id uuid, local_date date,
  timezone text, currency text, currency_precision smallint, location_name text, payroll_state text)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; subject record;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,NULL);
  PERFORM bm.lock_personal_list_principal(requested_session_id,context.tenant_id,
    context.actor_id,context.membership_id);
  IF requested_family='time_logs' THEN
    SELECT log.location_id,log.employee_location_assignment_id,log.subject_membership_id
      INTO subject FROM bm.time_logs AS log
     WHERE log.tenant_id=context.tenant_id AND log.id=requested_record_id;
  ELSIF requested_family='unscheduled_work' THEN
    SELECT exception.location_id,exception.employee_location_assignment_id,exception.subject_membership_id
      INTO subject FROM bm.unscheduled_work AS exception
     WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_record_id;
  ELSE
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  IF subject.subject_membership_id IS DISTINCT FROM context.membership_id THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  PERFORM location.id FROM bm.locations AS location
   WHERE location.tenant_id=context.tenant_id AND location.id=subject.location_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  -- Retain the exact historical relationship, never substitute a current one.
  -- Existing effective-date checks still constrain proposed work instants.
  RETURN QUERY SELECT assignment.id,assignment.employee_membership_id,
      (requested_work_instant AT TIME ZONE location.timezone)::date,
      location.timezone,location.currency,location.currency_precision,location.name,
      COALESCE(assignment.payroll_state,'configuration_required')
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.locations AS location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
   WHERE assignment.tenant_id=context.tenant_id
     AND assignment.id=subject.employee_location_assignment_id
     AND assignment.location_id=subject.location_id
     AND assignment.employee_membership_id=context.membership_id
     AND (requested_work_instant IS NULL OR
       (assignment.active_from <= (requested_work_instant AT TIME ZONE location.timezone)::date
        AND (assignment.active_until IS NULL OR assignment.active_until >=
          (requested_work_instant AT TIME ZONE location.timezone)::date)))
   FOR SHARE OF assignment;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
END
$$;
ALTER FUNCTION bm.retained_personal_timekeeping_subject(uuid,text,uuid,timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.retained_personal_timekeeping_subject(uuid,text,uuid,timestamptz) FROM PUBLIC,bm_app,bm_worker;

CREATE OR REPLACE FUNCTION bm.get_unscheduled_work_detail(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_exception_id uuid, requested_subject_self boolean
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; current_row record; authority jsonb; personal_allowed boolean := false;
BEGIN
  IF requested_subject_self IS NULL THEN
    RAISE EXCEPTION 'invalid detail mode' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,requested_support_grant_id);
  SELECT exception.id,exception.location_id,exception.subject_membership_id,
         exception.employee_location_assignment_id,exception.current_revision_id
    INTO current_row
    FROM bm.unscheduled_work AS exception
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF requested_subject_self THEN
    IF context.support_grant_id IS NOT NULL OR
       context.membership_id IS DISTINCT FROM current_row.subject_membership_id THEN
      RETURN NULL;
    END IF;
    BEGIN
      PERFORM bm.retained_personal_timekeeping_subject(
        requested_session_id,'unscheduled_work',requested_exception_id,NULL);
      personal_allowed := true;
    EXCEPTION WHEN SQLSTATE 'BM403' THEN RETURN NULL;
    END;
  ELSIF context.support_grant_id IS NULL AND
        context.membership_id=current_row.subject_membership_id THEN
    BEGIN
      PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
        context.actor_id,context.membership_id,current_row.location_id,
        current_row.employee_location_assignment_id);
      personal_allowed := true;
    EXCEPTION WHEN SQLSTATE 'BM403' THEN personal_allowed := false;
    END;
  END IF;
  IF NOT personal_allowed THEN
    authority := bm.lock_timekeeping_replay_authority(
      requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
      context.membership_role,context.support_grant_id,current_row.location_id,
      'view',ARRAY['operations.*']::text[],false,statement_timestamp());
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  -- Re-read the exact row after locking the chosen authority. A concurrent
  -- revision may replace the head, but one statement observes one projection.
  SELECT exception.current_revision_id INTO current_row.current_revision_id
    FROM bm.unscheduled_work AS exception
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_unscheduled_work(context.tenant_id,requested_exception_id,current_row.current_revision_id);
END
$$;

CREATE OR REPLACE FUNCTION bm.correct_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_exception_id uuid,
  expected_version integer,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; current_row record; day_row record; employee_row record; command_payload jsonb; replay record; authority jsonb; existing_command record; replay_response jsonb; request_hash text;
  log_row record; log_revision_id uuid := gen_random_uuid(); log_audit_id uuid := gen_random_uuid();
  log_outbox_event_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
  retained_personal boolean := false;
BEGIN
  IF expected_version IS NULL OR expected_version < 1 OR requested_ends_at <= requested_starts_at OR
     requested_reason IS NULL OR length(btrim(requested_reason))=0 OR length(btrim(requested_reason))>4000 THEN
    RAISE EXCEPTION 'invalid unscheduled correction' USING ERRCODE='BM422';
  END IF;
  PERFORM bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('exception_id',requested_exception_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'breaks',requested_breaks,'reason',btrim(requested_reason));

  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE='BM422';
  END IF;
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id=context.tenant_id
     AND command_record.actor_id=context.actor_id
     AND command_record.operation='timekeeping.unscheduled.correct'
     AND command_record.idempotency_key=command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  SELECT exception.*, revision.business_day_id
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='BM403'; END IF;

  IF current_setting('bm.timekeeping_personal',true) = 'on' OR
     (context.support_grant_id IS NULL AND context.membership_role='employee') THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
    IF current_setting('bm.timekeeping_personal',true) = 'on' THEN
      SELECT * INTO employee_row FROM bm.retained_personal_timekeeping_subject(
        requested_session_id,'unscheduled_work',requested_exception_id,requested_starts_at);
      retained_personal := true;
    ELSE
      PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
        context.actor_id,context.membership_id,current_row.location_id,
        current_row.employee_location_assignment_id);
    END IF;
  ELSE
    IF replay_response IS NOT NULL THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,current_row.location_id,
        'edit',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    ELSE
      authority := bm.resolve_operations_authority(
        context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
        context.support_grant_id,current_row.location_id,'edit',
        ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    END IF;
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'unscheduled correction window closed' USING ERRCODE='BM403';
  END IF;
  IF NOT retained_personal THEN
    SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
      context.tenant_id,current_row.location_id,current_row.employee_location_assignment_id,requested_starts_at
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.correct',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state = 'cancelled' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  IF current_row.approved_time_log_id IS NOT NULL THEN
    SELECT log.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes,
           revision.business_day_id, revision.monday_week, revision.shift_assignment_id,
           revision.planned_start, revision.planned_end, revision.worked_seconds,
           revision.worked_whole_minutes, revision.worked_remaining_seconds,
           revision.flags, revision.notes
      INTO log_row
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id=log.tenant_id
       AND revision.id=log.current_revision_id
     WHERE log.tenant_id=context.tenant_id
       AND log.id=current_row.approved_time_log_id
     FOR UPDATE OF log;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'linked time log unavailable' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
    END IF;
    INSERT INTO bm.time_log_revisions
      (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
       shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
    VALUES
      (context.tenant_id,log_revision_id,log_row.id,log_row.location_id,log_row.employee_location_assignment_id,
       log_row.subject_membership_id,log_row.current_version+1,log_row.current_revision_id,context.actor_id,context.actor_kind,
       context.support_grant_id,saved_at,log_row.starts_at,log_row.ends_at,log_row.source_utc_offset_minutes,
       log_row.business_day_id,log_row.monday_week,log_row.shift_assignment_id,log_row.planned_start,log_row.planned_end,
       log_row.worked_seconds,log_row.worked_whole_minutes,log_row.worked_remaining_seconds,log_row.flags,log_row.notes,
       'cancelled','cancelled',command_id);
    INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
    SELECT context.tenant_id, log_revision_id, ordinal, starts_at, ends_at
      FROM bm.time_log_breaks
     WHERE tenant_id=context.tenant_id
       AND time_log_revision_id=log_row.current_revision_id;
    UPDATE bm.time_logs
       SET current_revision_id=log_revision_id,current_version=current_version+1,current_state='cancelled',updated_at=saved_at
     WHERE tenant_id=context.tenant_id
       AND id=log_row.id
       AND current_version=log_row.current_version;
    INSERT INTO bm.audit_events
      (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
    VALUES
      (context.tenant_id,log_audit_id,log_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
       'workforce.time_log.cancelled','time_log',log_row.id,log_row.current_version+1,
       jsonb_build_object('record_id',log_row.id,'revision_id',log_revision_id,'unscheduled_work_id',current_row.id,
                          'reason','unscheduled_work_returned_to_review'));
    INSERT INTO bm.outbox_events
      (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
    VALUES
      (context.tenant_id,log_outbox_event_id,log_row.location_id,'time_log',log_row.id,log_row.current_version+1,
       'workforce.time_log.changed.v1',1,
       jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
       command_id,jsonb_build_object('time_log_id',log_row.id,'change','cancelled','unscheduled_work_id',current_row.id),saved_at);
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id,current_row.location_id,requested_starts_at,true);
  INSERT INTO bm.unscheduled_work_revisions
    (tenant_id,id,unscheduled_work_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,reason,state,change,command_id)
  VALUES
    (context.tenant_id,revision_id,current_row.id,current_row.location_id,current_row.employee_location_assignment_id,current_row.subject_membership_id,
     current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,context.support_grant_id,saved_at,
     requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,day_row.id,
     bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),btrim(requested_reason),'pending','corrected',command_id);
  INSERT INTO bm.unscheduled_work_breaks (tenant_id,unscheduled_work_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  UPDATE bm.unscheduled_work SET current_revision_id=revision_id,current_version=current_version+1,current_state='pending',
    approved_time_log_id=current_row.approved_time_log_id,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=current_row.id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,current_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
     'workforce.unscheduled_work.corrected','unscheduled_work',current_row.id,current_row.current_version+1,
     jsonb_build_object('record_id',current_row.id,'revision_id',revision_id,'approved_time_log_id',current_row.approved_time_log_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,current_row.location_id,'unscheduled_work',current_row.id,current_row.current_version+1,
     'workforce.unscheduled_work.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
     command_id,jsonb_build_object('unscheduled_work_id',current_row.id,'change','corrected','approved_time_log_id',current_row.approved_time_log_id),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.correct',command_key,
    bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id));
  RETURN bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id);
END
$$;

CREATE OR REPLACE FUNCTION bm.correct_time_log(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_time_log_id uuid,
  expected_version integer,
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
DECLARE linked_exception record; context record; current_row record; authority jsonb; employee_row record;
  coverage_row record; retained_personal boolean := false;
  day_row record; worked numeric; whole_minutes bigint; remaining_seconds numeric;
  flags text[]; command_payload jsonb; replay record; existing_command record;
  replay_response jsonb;
  request_hash text; revision_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid(); audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 THEN RAISE EXCEPTION 'expected version required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('time_log_id',requested_time_log_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'source_utc_offset_minutes',requested_source_utc_offset_minutes,'breaks',requested_breaks,'notes',COALESCE(requested_notes,''));
  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE = 'BM422';
  END IF;
  -- Identify a completed replay without disclosing it. Changed payloads retain
  -- idempotency-conflict precedence even when current authority has since ended.
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context.tenant_id
     AND command_record.actor_id = context.actor_id
     AND command_record.operation = 'timekeeping.time_log.correct'
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  -- Keep request-before-log lock order used by exception review/correction.
  SELECT exception.*, revision.reason INTO linked_exception
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision
      ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
    JOIN bm.time_logs AS log ON log.tenant_id=exception.tenant_id
      AND log.location_id=exception.location_id AND log.unscheduled_work_id=exception.id
   WHERE log.tenant_id=context.tenant_id AND log.location_id=requested_location_id
     AND log.id=requested_time_log_id
   FOR UPDATE OF exception;
  SELECT log.*, revision.planned_start, revision.planned_end, revision.shift_assignment_id
    INTO current_row
    FROM bm.time_logs AS log
    JOIN bm.time_log_revisions AS revision ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
   WHERE log.tenant_id=context.tenant_id AND log.location_id=requested_location_id AND log.id=requested_time_log_id
   FOR UPDATE OF log;
  IF NOT FOUND THEN RAISE EXCEPTION 'time log not authorized' USING ERRCODE = 'BM403'; END IF;
  IF current_setting('bm.timekeeping_personal',true) IS DISTINCT FROM 'on' THEN
    IF replay_response IS NOT NULL THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id, context.tenant_id, context.actor_id, context.membership_id,
        context.membership_role, context.support_grant_id, requested_location_id, 'edit',
        ARRAY['operations.*']::text[], true, statement_timestamp()
      );
    ELSE
      authority := bm.resolve_operations_authority(
        context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
        context.support_grant_id, requested_location_id, 'edit',
        ARRAY['operations.*']::text[], true, statement_timestamp()
      );
    END IF;
    IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403'; END IF;
  END IF;
  IF current_setting('bm.timekeeping_personal',true) = 'on' THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal time log unavailable' USING ERRCODE='BM403';
    END IF;
    SELECT * INTO employee_row FROM bm.retained_personal_timekeeping_subject(
      requested_session_id,'time_logs',requested_time_log_id,requested_starts_at);
    retained_personal := true;
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'time log correction window closed' USING ERRCODE='BM403';
  END IF;
  IF NOT retained_personal THEN
    SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
      context.tenant_id, requested_location_id, current_row.employee_location_assignment_id, requested_starts_at
    );
    IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  END IF;
  IF current_row.authorization_basis = 'approved_exception' THEN
    -- Invoke the existing exception correction policy, with its independently
    -- checked fields, support mode, original authorship and save-clock rules.
    IF replay_response IS NOT NULL AND NOT retained_personal THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,requested_location_id,'edit',
        ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
      IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
        RAISE EXCEPTION 'exception correction not authorized' USING ERRCODE='BM403';
      END IF;
    END IF;
    IF replay_response IS NOT NULL THEN
      IF retained_personal THEN
        IF linked_exception.id IS NULL OR
           linked_exception.original_author_kind <> 'tenant_membership' OR
           linked_exception.original_author_id IS DISTINCT FROM context.membership_id OR
           statement_timestamp() >= linked_exception.editable_until THEN
          RAISE EXCEPTION 'personal unscheduled work unavailable' USING ERRCODE='BM403';
        END IF;
        PERFORM bm.retained_personal_timekeeping_subject(
          requested_session_id,'unscheduled_work',linked_exception.id,requested_starts_at);
      END IF;
      RETURN replay_response;
    END IF;
    IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
      RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
    END IF;
    IF linked_exception.id IS NULL OR linked_exception.current_state <> 'approved' OR
       linked_exception.approved_time_log_id IS DISTINCT FROM requested_time_log_id THEN
      RAISE EXCEPTION 'approved exception unavailable' USING ERRCODE='BM403';
    END IF;
    SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,
      'timekeeping.time_log.correct',command_key,command_payload);
    IF replay.replayed THEN RETURN replay.stored_response; END IF;
    PERFORM bm.correct_unscheduled_work(requested_session_id,requested_support_grant_id,
      linked_exception.id,linked_exception.current_version,requested_starts_at,requested_ends_at,
      requested_source_utc_offset_minutes,requested_breaks,
      COALESCE(NULLIF(btrim(requested_notes),''),linked_exception.reason),
      'linked-log:' || encode(sha256(convert_to(command_key,'UTF8')),'hex'));
    replay_response := jsonb_build_object('id',requested_time_log_id,
      'version',current_row.current_version+1,'status','cancelled','request_id',command_id::text);
    PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,
      'timekeeping.time_log.correct',command_key,replay_response);
    RETURN replay_response;
  END IF;
  IF current_row.authorization_basis = 'published_assignment' THEN
    SELECT assignment.id INTO coverage_row
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = current_row.shift_assignment_id
       AND assignment.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND assignment.state = 'published'
       AND schedule.status = 'published'
       AND (employee_location.status = 'active' OR retained_personal)
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND assignment.resolved_start_at <= requested_starts_at
       AND requested_ends_at <= assignment.resolved_end_at
     FOR SHARE OF assignment, schedule, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  ELSIF current_row.authorization_basis = 'temporary_assignment' THEN
    SELECT coverage.id INTO coverage_row
      FROM bm.temporary_coverage_grants AS coverage
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = coverage.tenant_id
       AND employee_location.location_id = coverage.location_id
       AND employee_location.id = coverage.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.location_id = requested_location_id
       AND coverage.id = current_row.schedule_authority_id
       AND coverage.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND employee_location.employee_membership_id = current_row.subject_membership_id
       AND coverage.status = 'active'
       AND (employee_location.status = 'active' OR retained_personal)
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND coverage.starts_at <= requested_starts_at
       AND requested_ends_at <= coverage.ends_at
       AND 'create' = ANY(coverage.allowed_actions)
       AND ARRAY['operations.*']::text[] <@ coverage.allowed_fields
     FOR SHARE OF coverage, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE='BM422'; END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  whole_minutes := floor(worked / 60); remaining_seconds := worked - whole_minutes * 60;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key, command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
    RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,
    current_row.unscheduled_work_id IS NOT NULL);
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id, requested_location_id, requested_starts_at, true);
  INSERT INTO bm.time_log_revisions
    (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
     shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
  VALUES
    (context.tenant_id,revision_id,requested_time_log_id,requested_location_id,current_row.employee_location_assignment_id,
     current_row.subject_membership_id,current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,
     context.support_grant_id,saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,day_row.id,
     bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),current_row.shift_assignment_id,current_row.planned_start,
     current_row.planned_end,worked,whole_minutes,remaining_seconds,flags,COALESCE(requested_notes,''),'corrected','active',command_id);
  INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  UPDATE bm.time_logs SET current_revision_id=revision_id,current_version=current_version+1,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=requested_time_log_id AND current_version=expected_version;
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,audit_id,requested_location_id,context.actor_id,context.actor_kind,context.support_grant_id,
    'workforce.time_log.corrected','time_log',requested_time_log_id,current_row.current_version+1,
    jsonb_build_object('record_id',requested_time_log_id,'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id));
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,requested_location_id,'time_log',requested_time_log_id,current_row.current_version+1,
    'workforce.time_log.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
    command_id,jsonb_build_object('time_log_id',requested_time_log_id,'change','corrected'),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key,
    jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text));
  RETURN jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text);
END
$$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
