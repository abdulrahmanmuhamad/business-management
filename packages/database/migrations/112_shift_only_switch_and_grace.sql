-- Phase 2 step 2 (D-44, part 2b): the per-location shift-only switch and the single grace setting.
--  * bm.location_shift_access: one row per location. shift_only is OFF by default. grace_minutes is
--    one number (default 60) used both before and after a shift once the switch is on.
--  * Shifts already published keep their own grace while the switch is off. When the switch is
--    turned on, shifts that have not ended yet take the location grace (switched_on_at records
--    when); shifts that had already ended keep their own. Turning it off restores each shift's own.
--  * bm.effective_shift_grace_seconds is the one place that rule lives. The report-duty rule (2a)
--    and the PNC capture use it; the shift-only gate in step 3 will too.
--  * Read: any active member of the tenant. Write: primary owner or partner, with optimistic version
--    and an audit event.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_shift_access (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  shift_only boolean NOT NULL DEFAULT false,
  grace_minutes integer NOT NULL DEFAULT 60 CHECK (grace_minutes BETWEEN 0 AND 240),
  switched_on_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (shift_only = (switched_on_at IS NOT NULL))
);
ALTER TABLE bm.location_shift_access ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_shift_access FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_shift_access TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.location_shift_access TO bm_queue_executor;

CREATE FUNCTION bm.effective_shift_grace_seconds(
  p_tenant uuid, p_location uuid, p_shift_end timestamptz, p_own_seconds integer
) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE(
    (SELECT s.grace_minutes * 60 FROM bm.location_shift_access s
      WHERE s.tenant_id = p_tenant AND s.location_id = p_location
        AND s.shift_only AND p_shift_end > s.switched_on_at),
    p_own_seconds)
$function$;
ALTER FUNCTION bm.effective_shift_grace_seconds(uuid,uuid,timestamptz,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.effective_shift_grace_seconds(uuid,uuid,timestamptz,integer) FROM PUBLIC, bm_worker;

CREATE FUNCTION bm.get_location_shift_access(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; row_value record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'shift access is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT a.shift_only, a.grace_minutes, a.version INTO row_value FROM bm.location_shift_access a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id;
  RETURN jsonb_build_object('location_id', requested_location_id,
    'shift_only', COALESCE(row_value.shift_only, false),
    'grace_minutes', COALESCE(row_value.grace_minutes, 60),
    'version', COALESCE(row_value.version, 0),
    'can_edit', context.membership_role IN ('primary_owner','partner') AND context.support_grant_id IS NULL);
END $function$;

CREATE FUNCTION bm.set_location_shift_access(
  requested_session_id uuid, requested_location_id uuid, requested_shift_only boolean,
  requested_grace_minutes integer, expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; current_row record; new_version integer; was_on boolean; on_at timestamptz;
BEGIN
  IF requested_shift_only IS NULL OR requested_grace_minutes IS NULL OR requested_grace_minutes < 0
     OR requested_grace_minutes > 240 OR expected_version IS NULL OR expected_version < 0 THEN
    RAISE EXCEPTION 'invalid shift access' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_role NOT IN ('primary_owner','partner') OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'shift access is not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 112112));
  SELECT a.version, a.shift_only, a.switched_on_at INTO current_row FROM bm.location_shift_access a
   WHERE a.tenant_id = context.tenant_id AND a.location_id = requested_location_id FOR UPDATE;
  IF COALESCE(current_row.version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale shift access' USING ERRCODE = 'BM409', CONSTRAINT = 'shift_access_state_conflict';
  END IF;
  was_on := COALESCE(current_row.shift_only, false);
  -- The moment of switching on is kept while it stays on; a change of grace alone does not move it.
  on_at := CASE WHEN NOT requested_shift_only THEN NULL
                WHEN was_on THEN current_row.switched_on_at
                ELSE transaction_timestamp() END;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.location_shift_access (tenant_id, location_id, shift_only, grace_minutes, switched_on_at, version, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_shift_only, requested_grace_minutes, on_at, new_version, context.actor_id);
  ELSE
    UPDATE bm.location_shift_access
       SET shift_only = requested_shift_only, grace_minutes = requested_grace_minutes, switched_on_at = on_at,
           version = new_version, updated_by_actor_id = context.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'settings.shift_access.changed', 'location', requested_location_id, new_version,
          jsonb_build_object('actor_kind','user','shift_only', requested_shift_only, 'grace_minutes', requested_grace_minutes));
  RETURN jsonb_build_object('location_id', requested_location_id, 'shift_only', requested_shift_only,
    'grace_minutes', requested_grace_minutes, 'version', new_version, 'can_edit', true);
END $function$;

ALTER FUNCTION bm.get_location_shift_access(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_location_shift_access(uuid,uuid,boolean,integer,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_location_shift_access(uuid,uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.set_location_shift_access(uuid,uuid,boolean,integer,integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_location_shift_access(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_location_shift_access(uuid,uuid,boolean,integer,integer) TO bm_app;
GRANT INSERT ON bm.audit_events TO bm_queue_executor;

-- The two existing rules that read a shift's grace now go through the one rule above.
CREATE OR REPLACE FUNCTION bm.employee_report_duty_live(
  p_tenant uuid, p_location uuid, p_user uuid, p_purpose text, p_at timestamptz
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS membership
      JOIN bm_auth.users AS identity
        ON identity.id = membership.user_id AND identity.status = 'active'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = membership.tenant_id
       AND employee_location.employee_membership_id = membership.id
       AND employee_location.location_id = p_location
       AND employee_location.status = 'active'
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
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
      JOIN bm.shift_assignment_responsibilities AS duty
        ON duty.tenant_id = assignment.tenant_id
       AND duty.shift_assignment_id = assignment.id
       AND duty.responsibility IN ('pos_report', 'pnc_report')
       AND (p_purpose IS NULL OR duty.responsibility = p_purpose)
     WHERE membership.tenant_id = p_tenant
       AND membership.user_id = p_user
       AND membership.role = 'employee'
       AND membership.status = 'active'
       AND p_purpose IS DISTINCT FROM 'entry_attachment'
       AND employee_location.active_from <= (p_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR
            employee_location.active_until >= (p_at AT TIME ZONE location.timezone)::date)
       AND assignment.resolved_start_at - bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id, assignment.resolved_end_at, assignment.grace_before_seconds) * interval '1 second' <= p_at
       AND p_at < assignment.resolved_end_at + bm.effective_shift_grace_seconds(assignment.tenant_id, assignment.location_id, assignment.resolved_end_at, assignment.grace_after_seconds) * interval '1 second'
  )
$function$;

CREATE OR REPLACE FUNCTION bm.pnc_capture(session_id uuid,support_id uuid,loc uuid,evidence uuid,evidence_version integer,assignment uuid,
  replaces uuid,expected_replaced integer,override_note text,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; replay record; source bm.pnc_source_revisions%ROWTYPE; m bm.pnc_machines%ROWTYPE; checksum text; target uuid:=gen_random_uuid(); result jsonb; event_id uuid; job_id uuid:=gen_random_uuid();
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc:'||loc::text,0));
  SELECT * INTO ctx FROM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true);
  IF evidence IS NULL OR evidence_version IS NULL OR evidence_version<1 OR (replaces IS NULL)<>(expected_replaced IS NULL) OR expected_replaced<1 OR
    (assignment IS NULL)<>(override_note IS NOT NULL) OR override_note IS NOT NULL AND length(btrim(override_note)) NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'invalid PNC capture' USING ERRCODE='BM422'; END IF;
  IF assignment IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.shift_assignments a JOIN bm.schedule_versions s ON s.tenant_id=a.tenant_id AND s.id=a.schedule_version_id
    JOIN bm.shift_assignment_responsibilities r ON r.tenant_id=a.tenant_id AND r.shift_assignment_id=a.id AND r.responsibility='pnc_report'
    JOIN bm.employee_location_assignments e ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id
    WHERE a.tenant_id=ctx.tenant_id AND a.location_id=loc AND a.id=assignment AND a.state='published' AND s.status='published'
      AND e.status='active' AND e.employee_membership_id=ctx.membership_id AND a.resolved_start_at-bm.effective_shift_grace_seconds(a.tenant_id,a.location_id,a.resolved_end_at,a.grace_before_seconds)*interval '1 second'<=clock_timestamp()
      AND clock_timestamp()<a.resolved_end_at+bm.effective_shift_grace_seconds(a.tenant_id,a.location_id,a.resolved_end_at,a.grace_after_seconds)*interval '1 second') THEN RAISE EXCEPTION 'PNC responsible assignment unavailable' USING ERRCODE='BM404'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.capture',command_key,jsonb_build_object(
    'location',loc,'evidence',evidence,'evidence_version',evidence_version,'assignment',assignment,'replaces',replaces,'expected_replaced',expected_replaced,'override_note',override_note));
  IF replay.replayed THEN PERFORM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true); RETURN replay.stored_response; END IF;
  m:=bm.pnc_single_safe(ctx.tenant_id,loc,clock_timestamp());
  SELECT * INTO source FROM bm.pnc_source_revisions s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc ORDER BY s.version DESC LIMIT 1;
  IF NOT FOUND OR source.machine_id<>m.id OR source.machine_version<>m.version THEN RAISE EXCEPTION 'PNC source configuration required' USING ERRCODE='BM422'; END IF;
  checksum:=bm.pnc_evidence(ctx.tenant_id,loc,evidence,evidence_version);
  IF replaces IS NOT NULL AND NOT EXISTS(SELECT 1 FROM bm.pnc_reports p JOIN bm.pnc_report_heads h ON h.tenant_id=p.tenant_id AND h.report_id=p.id
    WHERE p.tenant_id=ctx.tenant_id AND p.location_id=loc AND p.id=replaces AND p.version=expected_replaced) THEN
    RAISE EXCEPTION 'PNC report head conflict' USING ERRCODE='BM409'; END IF;
  SELECT c.id INTO target FROM bm.pnc_candidates c WHERE c.tenant_id=ctx.tenant_id AND c.location_id=loc AND c.evidence_id=evidence AND c.evidence_version=pnc_capture.evidence_version;
  IF FOUND THEN
    IF EXISTS(SELECT 1 FROM bm.pnc_candidates c WHERE c.tenant_id=ctx.tenant_id AND c.id=target AND
      (c.replaces_report_id,c.expected_replaced_version) IS DISTINCT FROM (replaces,expected_replaced)) THEN
      RAISE EXCEPTION 'PNC evidence identity conflict' USING ERRCODE='BM409'; END IF;
  ELSE
    target:=gen_random_uuid();
    INSERT INTO bm.pnc_candidates VALUES(ctx.tenant_id,target,loc,source.version,evidence,evidence_version,checksum,ctx.actor_id,clock_timestamp(),assignment,replaces,expected_replaced,override_note);
    INSERT INTO bm.pnc_candidate_revisions VALUES(ctx.tenant_id,target,1,'queued',jsonb_build_object('report_identifier',NULL,'machine_identifier',NULL,'starts_at',NULL,'ends_at',NULL,'total',NULL,
      'coverage_evidence',jsonb_build_object('claim','UNRESOLVED','source_machine_identifiers','[]'::jsonb,'source_statement',NULL)),'[]'::jsonb,
      ARRAY['missing_interval','unreadable_total','machine_scope_unknown'],ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
      ctx.support_grant_id,'foundation-capture-only','0.2.0',gen_random_uuid(),NULL,clock_timestamp());
    PERFORM bm.pnc_emit(ctx.tenant_id,ctx.actor_id,ctx.support_grant_id,loc,'candidate',target,1,'internal.pnc.captured.v1',jsonb_build_object('candidate_id',target,'evidence_id',evidence,'evidence_version',evidence_version));
    SELECT e.id INTO STRICT event_id FROM bm.outbox_events e WHERE e.tenant_id=ctx.tenant_id AND e.aggregate_id=target
      AND e.event_type='internal.pnc.captured.v1' AND e.aggregate_version=1;
    INSERT INTO bm.durable_jobs(tenant_id,id,location_id,source_outbox_event_id,consumer,dedup_key,job_type,handler_version,payload,evidence_id,evidence_object_version)
      VALUES(ctx.tenant_id,job_id,loc,event_id,'pnc-foundation-worker','candidate:'||target::text||':foundation:v1','internal.pnc.foundation.v1',1,
        jsonb_build_object('candidate_id',target,'session_id',session_id,'support_id',support_id,'action',CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END),evidence,evidence_version);
    INSERT INTO bm.job_enqueue_receipts VALUES(ctx.tenant_id,event_id,'pnc-foundation-worker',job_id,clock_timestamp());
  END IF;
  result:=bm.pnc_project_candidate(ctx.tenant_id,target);
  PERFORM bm.pnc_context(session_id,support_id,loc,CASE WHEN assignment IS NULL THEN 'approve' ELSE 'create' END,true);
  PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'pnc.capture',command_key,result);
  RETURN result;
END $$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
