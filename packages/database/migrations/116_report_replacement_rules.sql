-- Phase 2 step 5a (D-44 report replacement, database part).
--  * Notice kind 'report_replaced': when a POS report is replaced, or a replacement PNC candidate is
--    captured, the original submitter and the managers/owners who can see operations at the location
--    get an in-app notice. The person who made the replacement is not notified of their own action.
--  * POS: an employee may replace the current report only while on a shift that carries the POS duty,
--    and only until the report has been reviewed or sales have been recorded from it. Managers and
--    owners keep replacing at any time (unchanged).
--  * PNC: a replacement stays a candidate until it is posted (unchanged); capturing it now notifies.
--  * bm.list_pos_report_versions: every version of the POS report for a business date with who
--    submitted it and when, which version it replaced, and whether it was reviewed or had sales recorded.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced'));

DO $patch$
DECLARE original text; definition text;
BEGIN
  -- Recipient authority: an employee only when they submitted the report that was replaced.
  -- Managers and owners fall through to the existing operations-visibility rule.
  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  IF (length(original) - length(replace(original, ' IF n.kind=''owner_confirmation'' THEN', ''))) / length(' IF n.kind=''owner_confirmation'' THEN') <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  definition := replace(original, ' IF n.kind=''owner_confirmation'' THEN',
    ' IF n.kind=''report_replaced'' AND m.role=''employee'' THEN
  RETURN CASE n.target_type
   WHEN ''pos_report'' THEN EXISTS(SELECT 1 FROM bm.pos_reports np JOIN bm.pos_reports op
      ON op.tenant_id=np.tenant_id AND op.id=np.supersedes_id
     WHERE np.tenant_id=n.tenant_id AND np.id=n.target_id AND np.location_id=n.location_id AND op.submitted_by_actor_id=m.user_id)
   WHEN ''pnc_candidate'' THEN EXISTS(SELECT 1 FROM bm.pnc_candidates nc JOIN bm.pnc_reports pr
      ON pr.tenant_id=nc.tenant_id AND pr.id=nc.replaces_report_id
     JOIN bm.pnc_candidates oc ON oc.tenant_id=pr.tenant_id AND oc.id=pr.candidate_id
     WHERE nc.tenant_id=n.tenant_id AND nc.id=n.target_id AND nc.location_id=n.location_id AND oc.submitted_by=m.user_id)
   ELSE false END;
 END IF;
 IF n.kind=''owner_confirmation'' THEN');
  EXECUTE definition;

  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  IF position('WHEN ''owner_confirmation'' THEN ''Something is waiting for your confirmation''' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  definition := replace(original, 'WHEN ''owner_confirmation'' THEN ''Something is waiting for your confirmation''',
    'WHEN ''owner_confirmation'' THEN ''Something is waiting for your confirmation'' WHEN ''report_replaced'' THEN ''A report was replaced''');
  EXECUTE definition;

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF position('WHEN n.kind=''owner_confirmation'' THEN ''/''' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  definition := replace(original, 'WHEN n.kind=''owner_confirmation'' THEN ''/''',
    'WHEN n.kind=''owner_confirmation'' THEN ''/'' WHEN n.kind=''report_replaced'' THEN CASE WHEN n.target_type=''pos_report'' THEN ''/pos'' ELSE ''/operations'' END');
  EXECUTE definition;
END
$patch$;

-- Same as bm.notification_fanout (migration 080) with one membership left out.
CREATE FUNCTION bm.notification_fanout_except(tenant uuid,loc uuid,source text,event uuid,kind_name text,target_type_name text,target uuid,actor_value jsonb,skip_member uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m record; n bm.notification_inbox%ROWTYPE;
BEGIN
 FOR m IN SELECT id FROM bm.tenant_memberships WHERE tenant_id=tenant AND status='active' AND id IS DISTINCT FROM skip_member ORDER BY id LOOP
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox:'||m.id::text,0));
  n:=NULL; n.tenant_id:=tenant; n.recipient_id:=m.id; n.location_id:=loc; n.kind:=kind_name; n.target_type:=target_type_name; n.target_id:=target;
  IF NOT bm.notification_allowed(n) THEN CONTINUE; END IF;
  INSERT INTO bm.notification_inbox(tenant_id,recipient_id,location_id,source_key,event_id,kind,target_type,target_id,actor,sequence)
   VALUES(tenant,m.id,loc,source,event,kind_name,target_type_name,target,actor_value,
    (SELECT COALESCE(max(i.sequence),0)+1 FROM bm.notification_inbox i WHERE i.tenant_id=tenant AND i.recipient_id=m.id))
   ON CONFLICT DO NOTHING RETURNING * INTO n;
  IF FOUND THEN PERFORM bm.notification_queue(n); END IF;
 END LOOP;
END $$;
ALTER FUNCTION bm.notification_fanout_except(uuid,uuid,text,uuid,text,text,uuid,jsonb,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_fanout_except(uuid,uuid,text,uuid,text,text,uuid,jsonb,uuid) FROM PUBLIC, bm_worker, bm_app;

CREATE OR REPLACE FUNCTION bm.submit_pos_report(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_business_date date,
  requested_shift_assignment_id uuid,
  requested_evidence_id uuid,
  requested_evidence_version integer,
  requested_replaces_report_id uuid,
  requested_override_note text,
  requested_expected_replaced_version integer,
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
  day_row record;
  evidence_row record;
  assignment_row record;
  replaced_row bm.pos_reports%ROWTYPE;
  replay record;
  command_payload jsonb;
  report_row bm.pos_reports%ROWTYPE;
  report_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid();
  submitted_at timestamptz := transaction_timestamp();
  next_version integer := 1;
  result jsonb;
BEGIN
  IF requested_business_date IS NULL OR requested_evidence_id IS NULL OR
     requested_evidence_version IS NULL OR requested_evidence_version < 1 OR
     (requested_replaces_report_id IS NULL) <> (requested_expected_replaced_version IS NULL) THEN
    RAISE EXCEPTION 'invalid POS report input' USING ERRCODE = 'BM422';
  END IF;
  IF requested_shift_assignment_id IS NULL AND
     (requested_override_note IS NULL OR length(btrim(requested_override_note)) = 0 OR
      length(requested_override_note) > 4000) THEN
    RAISE EXCEPTION 'override note is required without a responsible shift assignment'
      USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report session not authorized' USING ERRCODE = '42501'; END IF;

  IF NOT bm.pos_report_context_authorized(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, requested_location_id,
    CASE WHEN requested_shift_assignment_id IS NULL THEN 'approve' ELSE 'create' END
  ) THEN
    RAISE EXCEPTION 'POS report submission not authorized' USING ERRCODE = '42501';
  END IF;

  command_payload := jsonb_build_object(
    'location_id', requested_location_id,
    'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
    'shift_assignment_id', requested_shift_assignment_id,
    'evidence_id', requested_evidence_id,
    'evidence_version', requested_evidence_version,
    'replaces_report_id', requested_replaces_report_id,
    'override_note', requested_override_note,
    'expected_replaced_version', requested_expected_replaced_version
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'pos_report.submit', command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;

  SELECT * INTO day_row FROM bm.operations_business_day_for_date(
    context.tenant_id, requested_location_id, requested_business_date, true
  );

  SELECT evidence.*, version.object_version INTO evidence_row
    FROM bm.evidence_objects AS evidence
    JOIN bm.evidence_object_versions AS version
      ON version.tenant_id = evidence.tenant_id
     AND version.evidence_id = evidence.id
     AND version.object_version = requested_evidence_version
   WHERE evidence.tenant_id = context.tenant_id
     AND evidence.location_id = requested_location_id
     AND evidence.id = requested_evidence_id
     AND evidence.current_object_version = requested_evidence_version
     AND evidence.purpose = 'pos_report'
     AND evidence.sensitivity = 'operational'
     AND evidence.status = 'clean'
   FOR UPDATE OF evidence;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report evidence unavailable' USING ERRCODE = 'BM404'; END IF;

  IF requested_shift_assignment_id IS NOT NULL THEN
    SELECT assignment.* INTO assignment_row
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
      JOIN bm.shift_assignment_responsibilities AS responsibility
        ON responsibility.tenant_id = assignment.tenant_id
       AND responsibility.shift_assignment_id = assignment.id
       AND responsibility.responsibility = 'pos_report'
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = requested_shift_assignment_id
       AND assignment.local_assignment_date = requested_business_date
       AND assignment.state = 'published'
       AND schedule.status = 'published'
     FOR UPDATE OF assignment;
    IF NOT FOUND THEN RAISE EXCEPTION 'responsible POS shift unavailable' USING ERRCODE = '42501'; END IF;
    IF context.support_grant_id IS NULL THEN
      IF NOT EXISTS (
        SELECT 1 FROM bm.employee_location_assignments AS employee_location
         WHERE employee_location.tenant_id = context.tenant_id
           AND employee_location.location_id = requested_location_id
           AND employee_location.id = assignment_row.employee_location_assignment_id
           AND employee_location.employee_membership_id = context.membership_id
      ) THEN
        RAISE EXCEPTION 'actor is not the responsible POS assignee' USING ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  IF requested_replaces_report_id IS NOT NULL THEN
    SELECT * INTO replaced_row
      FROM bm.pos_reports AS report
     WHERE report.tenant_id = context.tenant_id
       AND report.location_id = requested_location_id
       AND report.id = requested_replaces_report_id
       AND report.is_current
     FOR NO KEY UPDATE;
    IF NOT FOUND OR replaced_row.version <> requested_expected_replaced_version OR
       replaced_row.business_date <> requested_business_date THEN
      RAISE EXCEPTION 'POS report current head conflict' USING ERRCODE = 'BM409';
    END IF;
    -- An employee replaces only while on a shift that carries the POS duty, and only until the report
    -- has been reviewed or sales have been recorded from it; after that only managers and owners can.
    IF context.support_grant_id IS NULL AND context.membership_role = 'employee' THEN
      IF NOT bm.employee_report_duty_live(context.tenant_id, requested_location_id, context.actor_id,
                                          'pos_report', statement_timestamp()) THEN
        RAISE EXCEPTION 'POS report replacement requires an on-duty report shift' USING ERRCODE = '42501';
      END IF;
      IF replaced_row.review <> 'not_reviewed' OR EXISTS (
        SELECT 1 FROM bm.evidenced_sales AS sales
         WHERE sales.tenant_id = context.tenant_id AND sales.location_id = requested_location_id
           AND sales.report_id = replaced_row.id
      ) THEN
        RAISE EXCEPTION 'POS report can no longer be replaced' USING ERRCODE = 'BM409';
      END IF;
    END IF;
    next_version := replaced_row.version + 1;
    UPDATE bm.pos_reports
       SET is_current = false, receipt = 'replaced'
     WHERE tenant_id = context.tenant_id
       AND location_id = requested_location_id
       AND id = replaced_row.id;
  ELSIF EXISTS (
    SELECT 1 FROM bm.pos_reports AS report
     WHERE report.tenant_id = context.tenant_id
       AND report.location_id = requested_location_id
       AND report.business_date = requested_business_date
       AND report.is_current
     FOR UPDATE
  ) THEN
    RAISE EXCEPTION 'POS report current head already exists' USING ERRCODE = 'BM409';
  END IF;

  INSERT INTO bm.pos_reports
    (tenant_id, id, location_id, business_day_id, business_date, version,
     evidence_id, evidence_object_version, submitted_by_actor_id, submitted_at,
     shift_assignment_id, supersedes_id, receipt, review, is_current,
     override_note, command_id)
  VALUES
    (context.tenant_id, report_id, requested_location_id, day_row.id,
     requested_business_date, next_version, requested_evidence_id,
     requested_evidence_version, context.actor_id, submitted_at,
     requested_shift_assignment_id, requested_replaces_report_id, 'received',
     'not_reviewed', true, NULLIF(btrim(requested_override_note), ''), command_id)
  RETURNING * INTO report_row;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'pos.report.submitted', 'pos_report',
     report_id, next_version,
     jsonb_build_object(
       'tenant_id', context.tenant_id,
       'location_id', requested_location_id,
       'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
       'report_id', report_id,
       'report_version', next_version,
       'evidence_id', requested_evidence_id,
       'evidence_version', requested_evidence_version,
       'supersedes_id', requested_replaces_report_id,
       'shift_assignment_id', requested_shift_assignment_id,
       'override_note_present', requested_shift_assignment_id IS NULL
     ));

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, actor, causation_id, payload, occurred_at)
  VALUES
    (context.tenant_id, outbox_event_id, requested_location_id, 'pos_report',
     report_id, next_version, 'pos.report.submitted.v1', 1,
     jsonb_build_object('id', context.actor_id,
       'kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id),
     command_id,
     jsonb_build_object(
       'report_id', report_id,
       'report_version', next_version,
       'supersedes_id', requested_replaces_report_id,
       'window_id', NULL,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', requested_location_id,
         'business_date', to_char(requested_business_date, 'YYYY-MM-DD'),
         'pnc_window_id', NULL,
         'pnc_machine_ids', '[]'::jsonb
       ))
     ), submitted_at);
  INSERT INTO bm.outbox_deliveries (tenant_id, event_id, consumer)
  VALUES (context.tenant_id, outbox_event_id, 'foundation-worker');

  IF requested_replaces_report_id IS NOT NULL THEN
    PERFORM bm.notification_fanout_except(context.tenant_id, requested_location_id,
      'report-replaced:' || report_id::text, NULL, 'report_replaced', 'pos_report', report_id,
      jsonb_build_object('kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
                         'id', context.membership_id), context.membership_id);
  END IF;

  result := bm.project_pos_report(report_row);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'pos_report.submit', command_key, result
  );
  RETURN result;
END
$$;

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
    -- A replacement is only a candidate until it is posted; tell the original submitter and the managers.
    IF replaces IS NOT NULL THEN
      PERFORM bm.notification_fanout_except(ctx.tenant_id,loc,'report-replaced:'||target::text,NULL,'report_replaced','pnc_candidate',target,
        jsonb_build_object('kind',CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,'id',ctx.membership_id),ctx.membership_id);
    END IF;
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

-- Every version of the POS report for one business date, newest first, with attribution.
-- Readable by whoever may view POS reports at the location, and by any employee currently on a shift
-- that carries the POS duty (so the second person on duty sees who uploaded the first report).
CREATE FUNCTION bm.list_pos_report_versions(requested_session_id uuid, requested_location_id uuid, requested_business_date date)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; allowed boolean;
BEGIN
  IF requested_business_date IS NULL THEN RAISE EXCEPTION 'invalid business date' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN RETURN NULL; END IF;
  allowed := bm.pos_report_context_authorized(context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, requested_location_id, 'view')
    OR (context.membership_role = 'employee' AND context.support_grant_id IS NULL AND
        bm.employee_report_duty_live(context.tenant_id, requested_location_id, context.actor_id, 'pos_report', statement_timestamp()));
  IF NOT allowed THEN RETURN NULL; END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'id', report.id, 'version', report.version, 'is_current', report.is_current,
      'submitted_at', bm.operations_utc_text(report.submitted_at),
      'submitted_by', jsonb_build_object('id', report.submitted_by_actor_id, 'name', submitter.name),
      'replaces_version', previous.version, 'review', report.review,
      'sales_recorded', EXISTS (SELECT 1 FROM bm.evidenced_sales AS sales
        WHERE sales.tenant_id = report.tenant_id AND sales.location_id = report.location_id AND sales.report_id = report.id)
    ) ORDER BY report.version DESC)
      FROM bm.pos_reports AS report
      JOIN bm_auth.users AS submitter ON submitter.id = report.submitted_by_actor_id
      LEFT JOIN bm.pos_reports AS previous
        ON previous.tenant_id = report.tenant_id AND previous.id = report.supersedes_id
     WHERE report.tenant_id = context.tenant_id AND report.location_id = requested_location_id
       AND report.business_date = requested_business_date
  ), '[]'::jsonb);
END $function$;
ALTER FUNCTION bm.list_pos_report_versions(uuid,uuid,date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.list_pos_report_versions(uuid,uuid,date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.list_pos_report_versions(uuid,uuid,date) TO bm_app;

GRANT SELECT ON bm.evidenced_sales, bm.pos_reports, bm.pnc_reports, bm.pnc_candidates TO bm_queue_executor;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
