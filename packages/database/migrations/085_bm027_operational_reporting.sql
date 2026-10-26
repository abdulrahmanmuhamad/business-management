-- BM-027A. All earlier migrations remain byte-identical. Operational JSON only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
-- Reporting groups by retained business-day identity. Timestamp indexes alone
-- would scan all of a location's history and filter it again for every date.
CREATE INDEX reporting_safe_drop_day ON bm.safe_drop_revisions(tenant_id,location_id,business_day_id,operation_record_id,operation_revision_id)
 INCLUDE(amount_minor_units,currency,category);

CREATE TABLE bm.reporting_series (
 tenant_id uuid NOT NULL, id uuid NOT NULL, actor_id uuid NOT NULL REFERENCES bm_auth.users(id),
 session_id uuid NOT NULL, support_grant_id uuid, command jsonb NOT NULL, scope jsonb NOT NULL,
 latest_revision_id uuid, revision_pending boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,actor_id,support_grant_id,command,scope)
);
CREATE TABLE bm.reporting_requests (
 tenant_id uuid NOT NULL, id uuid NOT NULL, series_id uuid NOT NULL, accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 originating_session_id uuid NOT NULL,result_id uuid, PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,series_id) REFERENCES bm.reporting_series(tenant_id,id)
);
CREATE TABLE bm.reporting_revisions (
 tenant_id uuid NOT NULL, id uuid NOT NULL, series_id uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 supersedes_id uuid, snapshot_at timestamptz NOT NULL, generated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 summary jsonb NOT NULL, PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,series_id,version),
 FOREIGN KEY(tenant_id,series_id) REFERENCES bm.reporting_series(tenant_id,id),
 FOREIGN KEY(tenant_id,supersedes_id) REFERENCES bm.reporting_revisions(tenant_id,id)
);
CREATE TABLE bm.reporting_rows (
 tenant_id uuid NOT NULL, report_id uuid NOT NULL, ordinal integer NOT NULL CHECK(ordinal>0),
 data jsonb NOT NULL, PRIMARY KEY(tenant_id,report_id,ordinal),
 FOREIGN KEY(tenant_id,report_id) REFERENCES bm.reporting_revisions(tenant_id,id) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX reporting_requests_series ON bm.reporting_requests(tenant_id,series_id,id);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['reporting_series','reporting_requests','reporting_revisions','reporting_rows'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
  EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',t);
 END LOOP;
END $$;
GRANT UPDATE ON bm.reporting_series,bm.reporting_requests TO bm_queue_executor;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.reporting_revisions FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.reporting_rows FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

-- Explicit report grant and independent source permissions. No employee historical
-- feed or personal-pay expansion. One exact grant chain supplies each decision.
CREATE FUNCTION bm.reporting_context(sid uuid,gid uuid,loc uuid,exporting boolean DEFAULT false) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE c record; report_ok boolean; sales_ok boolean; pay_ok boolean; auth jsonb;
BEGIN
 IF current_setting('role',true)='bm_worker' THEN
  PERFORM bm.queue_worker_principal();
  SELECT s.selected_tenant_id tenant_id,s.user_id actor_id,m.id membership_id,m.role membership_role,s.selected_support_grant_id support_grant_id INTO c
   FROM bm_auth.sessions s JOIN bm_auth.users u ON u.id=s.user_id AND u.status='active'
   LEFT JOIN bm.tenant_memberships m ON m.tenant_id=s.selected_tenant_id AND m.user_id=s.user_id AND m.status='active'
   WHERE s.id=sid AND s.auth_method IN('email_otp','passkey') AND s.authenticated_at<=clock_timestamp() AND s.expires_at>clock_timestamp()
   AND s.selected_tenant_id IS NOT NULL AND s.selected_support_grant_id IS NOT DISTINCT FROM gid FOR SHARE OF s,u;
  IF NOT FOUND OR c.support_grant_id IS NULL AND c.membership_id IS NULL THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
  IF gid IS NULL AND EXISTS(SELECT 1 FROM bm_auth.platform_administrators a WHERE a.user_id=c.actor_id) THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
  auth:=bm.pnc_lock_capture_authority(c.tenant_id,c.actor_id,c.membership_id,c.membership_role,gid,loc,'view',ARRAY['operations.*'],false,clock_timestamp());
  IF NOT COALESCE((auth->>'allowed')::boolean,false) THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 ELSE
  SELECT * INTO c FROM bm.ebt_context(sid,gid,loc,'view',false,NULL,false,false);
 END IF;
 IF c.membership_role='employee' THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 -- Serialize field/report permission loss with publication. The Operations
 -- helper already locks its authority graph; these are separate features.
 PERFORM 1 FROM bm.permission_grants p WHERE p.tenant_id=c.tenant_id AND p.feature IN('financial_reports','sales_categories','payroll') ORDER BY p.id FOR SHARE;
 IF gid IS NOT NULL THEN
  SELECT EXISTS(SELECT 1 FROM bm.support_grants s WHERE s.tenant_id=c.tenant_id AND s.id=gid
   AND s.status='approved' AND s.starts_at<=clock_timestamp() AND clock_timestamp()<s.ends_at
   AND 'reports'=ANY(s.record_types) AND 'view'=ANY(s.public_actions)
   AND (NOT exporting OR 'export'=ANY(s.public_actions))
   AND 'reports.*'=ANY(s.public_fields)) INTO report_ok;
  sales_ok:=false; -- Current support contract has no sales_categories scope.
 ELSE
  report_ok:=bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'financial_reports',CASE WHEN exporting THEN 'export' ELSE 'view' END,ARRAY['reports.*']);
  sales_ok:=bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'sales_categories','view',ARRAY['operations.*']);
 END IF;
 IF NOT report_ok THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 pay_ok:=bm.payout_payroll_private_authorized(c.tenant_id,c.actor_id,c.membership_id,c.membership_role,gid,loc);
 IF gid IS NULL THEN pay_ok:=pay_ok AND bm.reporting_feature_allowed(c.tenant_id,c.membership_id,loc,'payroll','view',ARRAY['payroll.*']); END IF;
 RETURN jsonb_build_object('tenant_id',c.tenant_id,'actor_id',c.actor_id,'payroll',pay_ok,'sales',sales_ok);
END $$;

CREATE FUNCTION bm.reporting_feature_allowed(tenant uuid,member uuid,loc uuid,feature_name text,action_name text,required_fields text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH RECURSIVE candidate AS (
  SELECT p.*,m.role,m.protected_primary FROM bm.permission_grants p JOIN bm.tenant_memberships m
   ON m.tenant_id=p.tenant_id AND m.id=p.membership_id JOIN bm_auth.users u ON u.id=m.user_id AND u.status='active'
  WHERE p.tenant_id=tenant AND m.status='active' AND p.feature=feature_name AND p.revoked_at IS NULL
   AND p.starts_at<=clock_timestamp() AND (p.ends_at IS NULL OR p.ends_at>clock_timestamp())
 ), effective AS (
  SELECT * FROM candidate WHERE grant_source='role_template' AND role='primary_owner' AND protected_primary AND location_id IS NULL
  UNION
  SELECT c.* FROM candidate c JOIN effective p ON p.membership_id=c.granted_by_membership_id
   WHERE c.grant_source='owner_delegation' AND p.can_delegate AND c.actions<@p.actions
    AND ('*'=ANY(p.fields) OR c.fields<@p.fields) AND (p.location_id IS NULL OR p.location_id=c.location_id)
    AND (c.role='partner' OR EXISTS(SELECT 1 FROM bm.employee_location_assignments a JOIN bm.locations l ON l.tenant_id=a.tenant_id AND l.id=a.location_id
     WHERE a.tenant_id=tenant AND a.employee_membership_id=c.membership_id AND a.location_id=loc AND c.location_id=loc
      AND a.location_role=c.role AND a.status='active' AND a.active_from<=(statement_timestamp() AT TIME ZONE l.timezone)::date
      AND (a.active_until IS NULL OR a.active_until>=(statement_timestamp() AT TIME ZONE l.timezone)::date)))
 ) SELECT EXISTS(SELECT 1 FROM effective WHERE membership_id=member AND (location_id IS NULL OR location_id=loc)
  AND action_name=ANY(actions) AND ('*'=ANY(fields) OR required_fields<@fields))
$$;

-- Returns aggregate strings only. Individual source limits never constrain sums.
CREATE FUNCTION bm.reporting_money(currency text,amount numeric) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
 SELECT CASE WHEN amount IS NULL THEN 'null'::jsonb ELSE jsonb_build_object('currency',currency,'minor_units',amount::text) END
$$;

CREATE FUNCTION bm.reporting_day(sid uuid,gid uuid,loc uuid,day_date date,scope jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE c jsonb; tenant uuid; d record; l record; drops jsonb; payouts jsonb; pos jsonb; ebt jsonb; lottery jsonb;
 fuel jsonb:='[]'; pnc jsonb; refs jsonb:='[]'; raw jsonb; row record; w record; r record; coverage record;
 opening numeric; sold numeric; closing numeric; delivered numeric; expected numeric; difference numeric; delivery_state text;
 pay_ok boolean:=(scope->>'payroll')::boolean; sales_ok boolean:=(scope->>'sales')::boolean; amount numeric;
BEGIN
 -- Private projection helper, never granted to either runtime role. The sole
 -- generator checks/locks every report and source authority before this loop
 -- and again before publication. Repeating the whole graph for every day would
 -- make annual reports scale with days times membership/permission graph size.
 tenant:=(scope->>'tenant_id')::uuid;
 SELECT * INTO d FROM bm.operations_business_day_for_date(tenant,loc,day_date,false);
 SELECT * INTO STRICT l FROM bm.locations WHERE tenant_id=tenant AND id=loc;
 SELECT jsonb_build_object('pnc',bm.reporting_money(d.currency_snapshot,COALESCE(sum(s.amount_minor_units) FILTER(WHERE s.category='PNC Safe'),0)),
  'regular',bm.reporting_money(d.currency_snapshot,COALESCE(sum(s.amount_minor_units) FILTER(WHERE s.category='Reg Safe'),0)),
  'liquid',bm.reporting_money(d.currency_snapshot,COALESCE(sum(s.amount_minor_units) FILTER(WHERE s.category='Liquid Cash'),0)),
  'total',bm.reporting_money(d.currency_snapshot,COALESCE(sum(s.amount_minor_units),0))),
  COALESCE(jsonb_agg(jsonb_build_object('kind','safe_drop','id',h.id,'revision_id',s.operation_revision_id,'version',h.current_version) ORDER BY h.id),'[]')
 INTO drops,refs FROM bm.safe_drop_revisions s JOIN bm.operation_records h ON h.tenant_id=s.tenant_id AND h.id=s.operation_record_id
 AND h.current_revision_id=s.operation_revision_id AND h.current_state='active'
 WHERE s.tenant_id=tenant AND s.location_id=loc AND s.business_day_id=d.id;
 SELECT jsonb_build_object('scope',CASE WHEN pay_ok THEN 'all_authorized' ELSE 'non_payroll_only' END,
  'cash',bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units) FILTER(WHERE p.method='Cash'),0)),
  'check',bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units) FILTER(WHERE p.method='Check'),0)),
  'vendor',bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units) FILTER(WHERE p.purpose='Vendor'),0)),
  'owner_expense',bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units) FILTER(WHERE p.purpose='Owner Expense'),0)),
  'payroll',CASE WHEN pay_ok THEN bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units) FILTER(WHERE p.purpose='Payroll'),0)) ELSE 'null'::jsonb END,
  'total',bm.reporting_money(d.currency_snapshot,COALESCE(sum(p.amount_minor_units),0))),
  refs||COALESCE(jsonb_agg(jsonb_build_object('kind','payout','id',h.id,'revision_id',p.operation_revision_id,'version',h.current_version) ORDER BY h.id),'[]')
 INTO payouts,refs FROM bm.payout_revisions p JOIN bm.operation_records h ON h.tenant_id=p.tenant_id AND h.id=p.operation_record_id
 AND h.current_revision_id=p.operation_revision_id AND h.current_state='active'
 WHERE p.tenant_id=tenant AND p.location_id=loc AND p.business_day_id=d.id AND (pay_ok OR p.purpose<>'Payroll');
 pos:=jsonb_build_object('receipt','missing','review',NULL,'sales_state',CASE WHEN sales_ok THEN 'missing' ELSE 'unavailable' END,'gross',NULL,'void',NULL);
 SELECT * INTO r FROM bm.pos_reports p WHERE p.tenant_id=tenant AND p.location_id=loc AND p.business_date=day_date AND p.is_current;
 IF FOUND THEN
  pos:=pos||jsonb_build_object('receipt',r.receipt,'review',r.review);
  refs:=refs||jsonb_build_array(jsonb_build_object('kind','pos','id',r.id,'version',r.version));
  IF sales_ok AND r.receipt='received' THEN
   SELECT e.* INTO row FROM bm.evidenced_sales e WHERE e.tenant_id=tenant AND e.location_id=loc AND e.report_id=r.id AND e.report_version=r.version
    AND e.source_evidence_id=r.evidence_id AND e.source_evidence_object_version=r.evidence_object_version AND e.status='accepted';
   IF FOUND THEN
    pos:=pos||jsonb_build_object('sales_state','recorded','gross',bm.reporting_money(row.gross_currency,row.gross_minor_units),'void',bm.reporting_money(row.void_currency,row.void_minor_units));
    refs:=refs||jsonb_build_array(jsonb_build_object('kind','sales','id',row.id,'version',row.version));
   END IF;
  END IF;
 END IF;
 -- Full module calculations are reused; public report removes actor/reason/
 -- evidence fields and retains only values, status and source revision references.
 IF l.location_type='gas_station' THEN
  FOR w IN SELECT x.* FROM bm.fuel_worksheets x WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_date=day_date ORDER BY x.grade_id,x.tank_id LOOP
   SELECT * INTO coverage FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=tenant AND f.worksheet_id=w.id ORDER BY f.version DESC LIMIT 1;
   delivery_state:=CASE WHEN coverage.id IS NULL THEN 'unconfirmed' WHEN coverage.delivery_version=w.delivery_version THEN 'confirmed' ELSE 'stale' END;
   SELECT max(v.gallons) FILTER(WHERE x.kind='opening'),max(v.gallons) FILTER(WHERE x.kind='sold'),max(v.gallons) FILTER(WHERE x.kind='closing'),COALESCE(sum(v.gallons) FILTER(WHERE x.kind='delivery'),0)
    INTO opening,sold,closing,delivered FROM bm.fuel_contributions x JOIN bm.fuel_revisions v ON v.tenant_id=x.tenant_id AND v.contribution_id=x.id AND v.version=x.version
    WHERE x.tenant_id=tenant AND x.worksheet_id=w.id AND x.status='active';
   expected:=CASE WHEN delivery_state='confirmed' THEN opening+delivered-sold END; difference:=closing-expected;
   raw:=jsonb_build_object('id',w.id,'version',w.version,'business_date',day_date,'grade_id',w.grade_id,'tank_id',w.tank_id,
    'opening',bm.fuel_decimal(opening),'delivery_total',CASE WHEN delivery_state='confirmed' THEN bm.fuel_decimal(delivered) END,'sold',bm.fuel_decimal(sold),
    'measured_closing',bm.fuel_decimal(closing),'expected_closing',bm.fuel_decimal(expected),'over_short',bm.fuel_decimal(difference),
    'status',CASE WHEN difference IS NULL THEN 'incomplete' ELSE 'complete' END,'delivery_state',delivery_state);
   fuel:=fuel||jsonb_build_array(raw);
   IF jsonb_array_length(fuel)>1000 THEN RAISE EXCEPTION 'Report source bound exceeded' USING ERRCODE='BM422'; END IF;
   refs:=refs||jsonb_build_array(jsonb_build_object('kind','fuel','id',w.id,'version',w.version));
   SELECT refs||COALESCE(jsonb_agg(jsonb_build_object('kind','fuel_contribution','id',x.id,'version',x.version) ORDER BY x.id),'[]') INTO refs
    FROM bm.fuel_contributions x WHERE x.tenant_id=tenant AND x.worksheet_id=w.id;
   IF coverage.id IS NOT NULL THEN refs:=refs||jsonb_build_array(jsonb_build_object('kind','fuel_coverage','id',coverage.id,'version',coverage.version)); END IF;
  END LOOP;
 END IF;
 IF EXISTS(SELECT 1 FROM bm.ebt_settings s WHERE s.tenant_id=tenant AND s.location_id=loc AND s.enabled) THEN
  WITH roster AS (
   SELECT x.shift_assignment_id FROM bm.ebt_day_shifts x WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id
   UNION ALL
   SELECT a.id FROM bm.shift_assignments a JOIN bm.schedule_versions v ON v.tenant_id=a.tenant_id AND v.id=a.schedule_version_id
    WHERE a.tenant_id=tenant AND a.location_id=loc AND a.state='published' AND v.status='published' AND d.starts_at<=a.resolved_start_at AND a.resolved_start_at<d.ends_at
    AND NOT EXISTS(SELECT 1 FROM bm.ebt_days x WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id)
  ) SELECT count(*) expected,count(*) FILTER(WHERE x.id IS NULL) missing,COALESCE(sum(v.minor_units),0) subtotal,
   COALESCE(jsonb_agg(jsonb_build_object('kind','ebt_shift','id',a.shift_assignment_id,'version',1) ORDER BY a.shift_assignment_id),'[]') roster,
   COALESCE(jsonb_agg(jsonb_build_object('kind','ebt','id',x.id,'version',x.version) ORDER BY x.id) FILTER(WHERE x.id IS NOT NULL),'[]') inputs
   INTO row FROM roster a LEFT JOIN bm.ebt_contributions x ON x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND x.shift_assignment_id=a.shift_assignment_id AND x.status='active'
   LEFT JOIN bm.ebt_revisions v ON v.tenant_id=x.tenant_id AND v.contribution_id=x.id AND v.version=x.version;
  ebt:=jsonb_build_object('state',CASE WHEN row.expected=0 OR row.missing>0 THEN 'incomplete' ELSE 'complete' END,
   'subtotal',bm.reporting_money(d.currency_snapshot,row.subtotal),'expected_shifts',row.expected,'missing_shifts',row.missing);
  IF row.expected>1000 THEN RAISE EXCEPTION 'Report source bound exceeded' USING ERRCODE='BM422'; END IF;
  refs:=refs||row.inputs||row.roster;
 ELSE ebt:=jsonb_build_object('state','disabled','subtotal',NULL,'expected_shifts',NULL,'missing_shifts',NULL); END IF;
 IF EXISTS(SELECT 1 FROM bm.lottery_settings s WHERE s.tenant_id=tenant AND s.location_id=loc AND s.enabled) THEN
  -- numeric subtraction supports both input extremes without bigint overflow.
  lottery:='{}';
  FOR row IN SELECT * FROM (VALUES('Lottery Sales','lottery_sales'),('Lottery Payouts','lottery_payouts'),('Scratch-Off Sales','scratch_off_sales')) a(component,key) LOOP
   SELECT jsonb_build_object('actual',bm.reporting_money(d.currency_snapshot,max(v.minor_units) FILTER(WHERE x.field='Actual')),
    'registered',bm.reporting_money(d.currency_snapshot,max(v.minor_units) FILTER(WHERE x.field='Registered')),
    'difference',NULL) INTO raw
    FROM bm.lottery_contributions x JOIN bm.lottery_revisions v ON v.tenant_id=x.tenant_id AND v.contribution_id=x.id AND v.version=x.version
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND x.component=row.component AND x.status='active';
   raw:=raw||jsonb_build_object('difference',bm.reporting_money(d.currency_snapshot,(raw->'actual'->>'minor_units')::numeric-(raw->'registered'->>'minor_units')::numeric));
   lottery:=lottery||jsonb_build_object(row.key,raw);
  END LOOP;
  SELECT refs||COALESCE(jsonb_agg(jsonb_build_object('kind','lottery','id',x.id,'version',x.version) ORDER BY x.id),'[]') INTO refs FROM bm.lottery_contributions x
   WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND x.status='active';
 ELSE lottery:=NULL; END IF;
 pnc:='[]';
 FOR w IN SELECT x.* FROM bm.pnc_windows x WHERE x.tenant_id=tenant AND x.location_id=loc AND x.local_start_date=day_date ORDER BY x.id LOOP
  SELECT bm.pnc_comparison_project(tenant,loc,h.run_id) INTO raw FROM bm.pnc_comparison_heads h WHERE h.tenant_id=tenant AND h.window_id=w.id;
  SELECT p.id,p.version INTO r FROM bm.pnc_report_heads h JOIN bm.pnc_reports p ON p.tenant_id=h.tenant_id AND p.id=h.report_id WHERE h.tenant_id=tenant AND h.window_id=w.id;
  pnc:=pnc||jsonb_build_array(jsonb_build_object('window',bm.pnc_comparison_window(tenant,loc,w.id),'comparison',raw,
   'report_state',CASE WHEN r.id IS NULL THEN 'missing' ELSE 'received' END,'report_id',r.id,'report_version',r.version));
  IF jsonb_array_length(pnc)>1000 THEN RAISE EXCEPTION 'Report source bound exceeded' USING ERRCODE='BM422'; END IF;
  refs:=refs||jsonb_build_array(jsonb_build_object('kind','pnc_window','id',w.id,'version',w.policy_version));
  IF r.id IS NOT NULL THEN refs:=refs||jsonb_build_array(jsonb_build_object('kind','pnc_report','id',r.id,'version',r.version)); END IF;
  IF raw IS NOT NULL THEN refs:=refs||jsonb_build_array(jsonb_build_object('kind','pnc_comparison','id',raw->>'id','version',raw->'version')); END IF;
 END LOOP;
 RETURN jsonb_build_object('location_id',loc,'location_name',l.name,'location_type',l.location_type,'business_date',day_date,
  'calendar',jsonb_build_object('starts_at',bm.operations_utc_text(d.starts_at),'ends_at',bm.operations_utc_text(d.ends_at),'timezone',d.timezone_snapshot,
   'cutoff',to_char(d.business_day_cutoff_snapshot,'HH24:MI'),'currency',d.currency_snapshot,'currency_precision',d.currency_precision_snapshot,
   'configuration_version',d.location_configuration_version,'persisted',EXISTS(SELECT 1 FROM bm.business_days x WHERE x.tenant_id=tenant AND x.id=d.id)),
  'safe_drops',drops,'payouts',payouts,'pos',pos,'fuel',fuel,'ebt',ebt,'lottery',lottery,'pnc',pnc,'inputs',refs);
END $$;

CREATE FUNCTION bm.reporting_claim(lease_duration_seconds integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
#variable_conflict use_variable
DECLARE
  principal text := bm.queue_worker_principal();
  job_row bm.durable_jobs%ROWTYPE;
  lease_started_at timestamptz;
  capability uuid;
  changed_rows integer;
BEGIN
  IF lease_duration_seconds NOT BETWEEN 1 AND 3600 THEN
    RAISE EXCEPTION 'Lease duration must be between 1 and 3600 seconds'
      USING ERRCODE = '22023';
  END IF;

  SELECT job.*
    INTO job_row
    FROM bm.durable_jobs AS job
   WHERE job.consumer = 'reporting-worker' AND job.job_type='internal.reporting.v1' AND job.handler_version=1
     AND (
       (job.status IN ('pending', 'retryable') AND job.available_at <= clock_timestamp()) OR
       (job.status = 'running' AND job.lease_expires_at <= clock_timestamp())
     )
   ORDER BY job.available_at, job.created_at, job.id
   FOR UPDATE SKIP LOCKED
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'idle');
  END IF;

  IF job_row.status = 'running' THEN
    UPDATE bm.job_attempts AS attempt
       SET outcome = 'lease_expired', completed_at = transaction_timestamp(),
           error_code = 'LEASE_EXPIRED',
           error_message = 'Worker lease expired before durable completion.'
     WHERE attempt.tenant_id = job_row.tenant_id AND attempt.job_id = job_row.id
       AND attempt.attempt_number = job_row.attempt_count
       AND attempt.lease_token = job_row.lease_token
       AND attempt.worker_service = job_row.claimed_by_service
       AND attempt.lease_expires_at = job_row.lease_expires_at
       AND attempt.outcome = 'running' AND attempt.lease_expires_at <= clock_timestamp();
    GET DIAGNOSTICS changed_rows = ROW_COUNT;
    IF changed_rows <> 1 THEN
      RAISE EXCEPTION 'Expired durable job is missing its active attempt'
        USING ERRCODE = '55000';
    END IF;

    IF job_row.attempt_count >= job_row.max_attempts THEN
      UPDATE bm.durable_jobs AS job
         SET status = 'quarantined', claimed_at = NULL, lease_expires_at = NULL,
             lease_token = NULL, claimed_by_service = NULL,
             failed_at = transaction_timestamp(), quarantined_at = transaction_timestamp(),
             last_error_code = 'LEASE_EXPIRED',
             last_error_message = 'Worker lease expired at the maximum attempt count.',
             version = job.version + 1
       WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
         AND job.status = 'running' AND job.version = job_row.version
         AND job.lease_token = job_row.lease_token
         AND job.lease_expires_at <= clock_timestamp();
      GET DIAGNOSTICS changed_rows = ROW_COUNT;
      IF changed_rows <> 1 THEN
        RAISE EXCEPTION 'Expired durable job changed concurrently'
          USING ERRCODE = '40001';
      END IF;
      RETURN jsonb_build_object(
        'status', 'quarantined', 'tenant_id', job_row.tenant_id,
        'job_id', job_row.id,
        'error', 'Worker lease expired at the maximum attempt count.'
      );
    END IF;

    UPDATE bm.durable_jobs AS job
       SET status = 'retryable', claimed_at = NULL, lease_expires_at = NULL,
           lease_token = NULL, claimed_by_service = NULL,
           available_at = transaction_timestamp(), failed_at = transaction_timestamp(),
           last_error_code = 'LEASE_EXPIRED',
           last_error_message = 'Worker lease expired before durable completion.',
           version = job.version + 1
     WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
       AND job.status = 'running' AND job.version = job_row.version
       AND job.lease_token = job_row.lease_token
       AND job.lease_expires_at <= clock_timestamp()
    RETURNING job.* INTO job_row;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Expired durable job changed concurrently'
        USING ERRCODE = '40001';
    END IF;
  END IF;

  lease_started_at := clock_timestamp();
  capability := gen_random_uuid();
  UPDATE bm.durable_jobs AS job
     SET status = 'running', attempt_count = job.attempt_count + 1,
         claimed_at = lease_started_at,
         lease_expires_at = lease_started_at + lease_duration_seconds * interval '1 second',
         lease_token = capability, claimed_by_service = principal,
         failed_at = NULL, quarantined_at = NULL,
         last_error_code = NULL, last_error_message = NULL,
         version = job.version + 1
   WHERE job.tenant_id = job_row.tenant_id AND job.id = job_row.id
     AND job.version = job_row.version AND job.status IN ('pending', 'retryable')
     AND job.available_at <= clock_timestamp()
  RETURNING job.* INTO job_row;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Durable job claim changed concurrently'
      USING ERRCODE = '40001';
  END IF;

  INSERT INTO bm.job_attempts
    (tenant_id, job_id, attempt_number, lease_token, worker_service,
     claimed_at, lease_expires_at)
  VALUES
    (job_row.tenant_id, job_row.id, job_row.attempt_count, capability,
     principal, job_row.claimed_at, job_row.lease_expires_at);

  RETURN jsonb_build_object('status','claimed','job_id',job_row.id,'attempt_number',job_row.attempt_count,'lease_token',capability,'job_version',job_row.version);
END
$$;


CREATE TABLE bm.reporting_dirty (
 tenant_id uuid NOT NULL,series_id uuid NOT NULL,event_id uuid NOT NULL,
 PRIMARY KEY(tenant_id,series_id,event_id),
 FOREIGN KEY(tenant_id,series_id) REFERENCES bm.reporting_series(tenant_id,id)
);
CREATE TABLE bm.reporting_inputs (
 tenant_id uuid NOT NULL,report_id uuid NOT NULL,ordinal bigint NOT NULL,data jsonb NOT NULL,
 PRIMARY KEY(tenant_id,report_id,ordinal),
 FOREIGN KEY(tenant_id,report_id) REFERENCES bm.reporting_revisions(tenant_id,id) DEFERRABLE INITIALLY DEFERRED
);
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['reporting_dirty','reporting_inputs'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
  EXECUTE format('GRANT SELECT,INSERT ON bm.%I TO bm_queue_executor',t);
 END LOOP;
END $$;
GRANT DELETE ON bm.reporting_dirty TO bm_queue_executor;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.reporting_inputs FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE FUNCTION bm.reporting_validate(command jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE first_day date; last_day date; period text;
BEGIN
 IF command IS NULL OR jsonb_typeof(command)<>'object' OR command-ARRAY['location_ids','period','from_date','through_date','format']<>'{}'
 OR NOT command ?& ARRAY['location_ids','period','from_date','through_date','format']
 OR EXISTS(SELECT 1 FROM jsonb_each(command) e WHERE e.key<>'location_ids' AND jsonb_typeof(e.value)<>'string')
 OR jsonb_typeof(command->'location_ids')<>'array' OR jsonb_array_length(command->'location_ids') NOT BETWEEN 1 AND 7
 OR EXISTS(SELECT 1 FROM jsonb_array_elements(command->'location_ids') x WHERE jsonb_typeof(x)<>'string' OR NOT x#>>'{}' ~ '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$')
 OR (SELECT count(DISTINCT x) FROM jsonb_array_elements(command->'location_ids') x)<>jsonb_array_length(command->'location_ids')
 OR command->>'format'<>'json' OR NOT command->>'period'=ANY(ARRAY['daily','weekly','monthly','yearly','custom'])
 OR NOT COALESCE(command->>'from_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
 OR NOT COALESCE(command->>'through_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$',false)
 THEN RAISE EXCEPTION 'Invalid report' USING ERRCODE='BM422'; END IF;
 BEGIN first_day:=(command->>'from_date')::date; last_day:=(command->>'through_date')::date;
 EXCEPTION WHEN datetime_field_overflow OR invalid_datetime_format THEN RAISE EXCEPTION 'Invalid report' USING ERRCODE='BM422'; END;
 period:=command->>'period';
 IF first_day>last_day OR last_day-first_day>365 OR first_day<'2000-01-01' OR last_day>'2199-12-31'
 OR period='daily' AND first_day<>last_day
 OR period='weekly' AND (extract(isodow FROM first_day)<>1 OR last_day<>first_day+6)
 OR period='monthly' AND (extract(day FROM first_day)<>1 OR last_day<>(first_day+interval '1 month - 1 day')::date)
 OR period='yearly' AND (to_char(first_day,'MM-DD')<>'01-01' OR last_day<>make_date(extract(year FROM first_day)::integer,12,31))
 THEN RAISE EXCEPTION 'Invalid report period' USING ERRCODE='BM422'; END IF;
END $$;

CREATE FUNCTION bm.reporting_queue(tenant uuid,series uuid) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE s bm.reporting_series%ROWTYPE; target uuid:=gen_random_uuid(); event uuid:=gen_random_uuid();
BEGIN
 SELECT * INTO STRICT s FROM bm.reporting_series WHERE tenant_id=tenant AND id=series FOR UPDATE;
 INSERT INTO bm.reporting_requests(tenant_id,id,series_id,originating_session_id) VALUES(tenant,target,series,s.session_id);
 INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
 VALUES(tenant,event,(s.command->'location_ids'->>0)::uuid,'report_request',target,1,'internal.reporting.queued.v1',1,
  jsonb_build_object('id',s.actor_id,'kind',CASE WHEN s.support_grant_id IS NULL THEN 'user' ELSE 'support' END),target,jsonb_build_object('operation_id',target));
 INSERT INTO bm.durable_jobs(tenant_id,id,location_id,source_outbox_event_id,consumer,dedup_key,job_type,handler_version,payload)
 VALUES(tenant,target,(s.command->'location_ids'->>0)::uuid,event,'reporting-worker','report:'||target,'internal.reporting.v1',1,jsonb_build_object('request_id',target));
 INSERT INTO bm.job_enqueue_receipts VALUES(tenant,event,'reporting-worker',target,clock_timestamp());
 RETURN target;
END $$;

CREATE FUNCTION bm.reporting_request(sid uuid,gid uuid,command jsonb,command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE loc uuid; ctx jsonb; scopes jsonb:='{}'; tenant uuid; actor uuid; series uuid; replay record; result jsonb;
BEGIN
 PERFORM bm.reporting_validate(command);
 FOR loc IN SELECT value::uuid FROM jsonb_array_elements_text(command->'location_ids') ORDER BY value LOOP
  ctx:=bm.reporting_context(sid,gid,loc); scopes:=scopes||jsonb_build_object(loc::text,ctx); tenant:=(ctx->>'tenant_id')::uuid; actor:=(ctx->>'actor_id')::uuid;
 END LOOP;
 SELECT * INTO replay FROM bm.reserve_operations_command(tenant,actor,'report.request',command_key,command);
 IF replay.replayed THEN RETURN replay.stored_response; END IF;
 -- Equivalent location sets have one deterministic series regardless of order.
 command:=jsonb_set(command,'{location_ids}',(SELECT jsonb_agg(value ORDER BY value) FROM jsonb_array_elements(command->'location_ids')));
 PERFORM pg_advisory_xact_lock(hashtextextended('report-series:'||tenant::text||actor::text||COALESCE(gid::text,'')||command::text||scopes::text,0));
 SELECT id INTO series FROM bm.reporting_series s WHERE s.tenant_id=tenant AND s.actor_id=actor AND s.support_grant_id IS NOT DISTINCT FROM gid AND s.command=command AND s.scope=scopes;
 IF NOT FOUND THEN
  series:=gen_random_uuid(); INSERT INTO bm.reporting_series(tenant_id,id,actor_id,session_id,support_grant_id,command,scope) VALUES(tenant,series,actor,sid,gid,command,scopes);
 ELSE UPDATE bm.reporting_series SET session_id=sid WHERE tenant_id=tenant AND id=series; END IF;
 result:=jsonb_build_object('operation_id',bm.reporting_queue(tenant,series));
 PERFORM bm.complete_operations_command(tenant,actor,'report.request',command_key,result);
 RETURN result;
END $$;

CREATE FUNCTION bm.reporting_check(s bm.reporting_series,sid uuid,gid uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE loc uuid; ctx jsonb;
BEGIN
 IF current_setting('role',true)='bm_worker' AND s.support_grant_id IS DISTINCT FROM gid THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 FOR loc IN SELECT value::uuid FROM jsonb_array_elements_text(s.command->'location_ids') ORDER BY value LOOP
  ctx:=bm.reporting_context(sid,gid,loc);
  IF ctx->>'tenant_id'<>s.tenant_id::text OR current_setting('role',true)='bm_worker' AND ctx->>'actor_id'<>s.actor_id::text
   OR (s.scope->loc::text->>'payroll')::boolean AND NOT (ctx->>'payroll')::boolean
   OR (s.scope->loc::text->>'sales')::boolean AND NOT (ctx->>'sales')::boolean THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 END LOOP;
END $$;

-- Changed-source routing is append-only and does not lock report headers. A
-- generation deletes only dirty rows visible in its repeatable-read snapshot;
-- concurrent source commits remain pending for the following immutable revision.
CREATE FUNCTION bm.reporting_invalidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE private_pay boolean:=false; sales_change boolean:=false;
BEGIN
 IF NOT (NEW.event_type=ANY(ARRAY['operation.changed.v1','pos.report.submitted.v1','pnc.report.posted.v1','pnc.reconciliation.completed.v1','location.config.changed.v1','schedule.published.v1']))
 OR NEW.event_type='operation.changed.v1' AND NEW.aggregate_type<>ALL(ARRAY['safe_drop','payout','fuel','ebt','lottery','evidenced_sales','sales']) THEN RETURN NEW; END IF;
 IF NEW.aggregate_type='payout' THEN
  SELECT NOT EXISTS(SELECT 1 FROM bm.payout_revisions p JOIN bm.operation_record_revisions v ON v.tenant_id=p.tenant_id AND v.id=p.operation_revision_id
   WHERE p.tenant_id=NEW.tenant_id AND p.operation_record_id=NEW.aggregate_id AND p.purpose<>'Payroll'
   AND v.version BETWEEN greatest(1,NEW.aggregate_version-1) AND NEW.aggregate_version) INTO private_pay;
 END IF;
 sales_change:=NEW.aggregate_type IN('evidenced_sales','sales');
 INSERT INTO bm.reporting_dirty(tenant_id,series_id,event_id)
 SELECT NEW.tenant_id,s.id,NEW.id FROM bm.reporting_series s
 WHERE s.tenant_id=NEW.tenant_id AND s.command->'location_ids' @> to_jsonb(ARRAY[NEW.location_id::text])
 AND (NOT private_pay OR (s.scope->NEW.location_id::text->>'payroll')::boolean)
 AND (NOT sales_change OR (s.scope->NEW.location_id::text->>'sales')::boolean)
 AND (COALESCE(jsonb_array_length(NEW.payload->'affected_periods'),0)=0 OR EXISTS(SELECT 1 FROM jsonb_array_elements(NEW.payload->'affected_periods') a
  WHERE a->>'business_date' BETWEEN s.command->>'from_date' AND s.command->>'through_date')) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER reporting_invalidate AFTER INSERT ON bm.outbox_events FOR EACH ROW EXECUTE FUNCTION bm.reporting_invalidate();

CREATE FUNCTION bm.reporting_schedule() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE s record;
BEGIN
 PERFORM bm.queue_worker_principal();
 SELECT x.* INTO s FROM bm.reporting_series x WHERE EXISTS(SELECT 1 FROM bm.reporting_dirty d WHERE d.tenant_id=x.tenant_id AND d.series_id=x.id)
 AND NOT EXISTS(SELECT 1 FROM bm.reporting_requests q JOIN bm.durable_jobs j ON j.tenant_id=q.tenant_id AND j.id=q.id
 WHERE q.tenant_id=x.tenant_id AND q.series_id=x.id AND (j.status IN('pending','running','retryable') OR j.status='quarantined'
  AND q.accepted_at>=COALESCE((SELECT r.snapshot_at FROM bm.reporting_revisions r WHERE r.tenant_id=x.tenant_id AND r.id=x.latest_revision_id),'-infinity'::timestamptz)))
 ORDER BY x.tenant_id,x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
 PERFORM bm.reporting_queue(s.tenant_id,s.id); RETURN jsonb_build_object('status','enqueued');
END $$;

CREATE FUNCTION bm.reporting_module_summary(tenant uuid,report uuid,loc text,currency text,timezone text,cutoff text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH rows AS MATERIALIZED (SELECT data FROM bm.reporting_rows WHERE tenant_id=tenant AND report_id=report
 AND data->>'location_id'=loc AND data->'calendar'->>'currency'=currency AND data->'calendar'->>'timezone'=timezone AND data->'calendar'->>'cutoff'=cutoff),
 lottery AS (SELECT key,count(*) FILTER(WHERE data->'lottery' IS DISTINCT FROM 'null'::jsonb) enabled_days,
 count(*) FILTER(WHERE data->'lottery'->key->'actual'<>'null'::jsonb) actual_days,
 count(*) FILTER(WHERE data->'lottery'->key->'registered'<>'null'::jsonb) registered_days,
 count(*) FILTER(WHERE data->'lottery'->key->'difference'<>'null'::jsonb) paired_days,
 sum((data->'lottery'->key->'actual'->>'minor_units')::numeric) actual,
 sum((data->'lottery'->key->'registered'->>'minor_units')::numeric) registered,
 sum((data->'lottery'->key->'difference'->>'minor_units')::numeric) difference
 FROM rows CROSS JOIN (VALUES('lottery_sales'),('lottery_payouts'),('scratch_off_sales')) v(key) GROUP BY key),
 fuel AS (SELECT f->>'grade_id' grade,f->>'tank_id' tank,count(*) worksheet_days,
 count(*) FILTER(WHERE f->>'status'='complete') complete_days,count(*) FILTER(WHERE f->'sold'<>'null'::jsonb) sold_days,
 count(*) FILTER(WHERE f->'delivery_total'<>'null'::jsonb) delivery_days,
 sum((f->>'sold')::numeric) sold,sum((f->>'delivery_total')::numeric) delivered
 FROM rows CROSS JOIN LATERAL jsonb_array_elements(data->'fuel') f GROUP BY 1,2),
 pnc AS (SELECT p->'window'->>'timezone' zone,p->'window'->>'cutoff_local_time' cutoff,p->'window'->'tolerance'->>'currency' cur,
 p->'window'->'applicable_machine_ids' machines,count(*) windows,
 count(*) FILTER(WHERE p->'comparison'->>'status' IN('matched','mismatch')) compared,
 count(*) FILTER(WHERE p->'comparison'->>'status'='matched') matched,
 count(*) FILTER(WHERE p->'comparison'->>'status'='stale') stale,
 sum((p->'comparison'->'recorded_total'->>'minor_units')::numeric) FILTER(WHERE p->'comparison'->>'status' IN('matched','mismatch')) recorded,
 sum((p->'comparison'->'machine_total'->>'minor_units')::numeric) FILTER(WHERE p->'comparison'->>'status' IN('matched','mismatch')) machine,
 sum((p->'comparison'->'difference'->>'minor_units')::numeric) FILTER(WHERE p->'comparison'->>'status' IN('matched','mismatch')) difference
 FROM rows CROSS JOIN LATERAL jsonb_array_elements(data->'pnc') p GROUP BY 1,2,3,4)
 SELECT jsonb_build_object('lottery',(SELECT jsonb_object_agg(key,jsonb_build_object('enabled_days',enabled_days,'actual_days',actual_days,'registered_days',registered_days,'paired_days',paired_days,
 'actual',bm.reporting_money(currency,actual),'registered',bm.reporting_money(currency,registered),'difference',bm.reporting_money(currency,difference))) FROM lottery),
 'fuel',COALESCE((SELECT jsonb_agg(jsonb_build_object('grade_id',grade,'tank_id',tank,'unit','US_gallon','worksheet_days',worksheet_days,'complete_days',complete_days,'sold_days',sold_days,'delivery_days',delivery_days,
 'sold',bm.fuel_decimal(sold),'delivered',bm.fuel_decimal(delivered)) ORDER BY grade,tank) FROM fuel),'[]'),
 'pnc',COALESCE((SELECT jsonb_agg(jsonb_build_object('timezone',zone,'cutoff',cutoff,'currency',cur,'machine_ids',machines,'windows',windows,'compared_windows',compared,'matched_windows',matched,'stale_windows',stale,
 'recorded',bm.reporting_money(cur,recorded),'machine',bm.reporting_money(cur,machine),'difference',bm.reporting_money(cur,difference)) ORDER BY zone,cutoff,cur,machines) FROM pnc),'[]'))
$$;

CREATE FUNCTION bm.reporting_summary(tenant uuid,report uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH rows AS (SELECT data FROM bm.reporting_rows WHERE tenant_id=tenant AND report_id=report),
 groups AS (SELECT data->>'location_id' loc,data->'calendar'->>'currency' currency,data->'calendar'->>'timezone' timezone,data->'calendar'->>'cutoff' cutoff,
 count(*) days,count(*) FILTER(WHERE data->'pos'->>'sales_state'='recorded') sales_days,
 sum((data->'pos'->'gross'->>'minor_units')::numeric) gross,sum((data->'pos'->'void'->>'minor_units')::numeric) void,
 count(*) FILTER(WHERE data->'pos'->'void'<>'null'::jsonb) void_days,
 sum((data->'safe_drops'->'total'->>'minor_units')::numeric) drops,sum((data->'payouts'->'total'->>'minor_units')::numeric) payouts,
 sum((data->'ebt'->'subtotal'->>'minor_units')::numeric) ebt,count(*) FILTER(WHERE data->'ebt'->>'state'='complete') ebt_complete_days,
 min(data->'payouts'->>'scope') payout_scope
 FROM rows GROUP BY 1,2,3,4)
 SELECT COALESCE(jsonb_agg(jsonb_build_object('location_id',loc,'currency',currency,'timezone',timezone,'cutoff',cutoff,'days',days,
 'pos_gross',bm.reporting_money(currency,gross),'pos_recorded_days',sales_days,'void',bm.reporting_money(currency,void),'void_recorded_days',void_days,
 'safe_drop_movements',bm.reporting_money(currency,drops),'payouts',bm.reporting_money(currency,payouts),'payout_scope',payout_scope,
 'ebt_tender',bm.reporting_money(currency,ebt),'ebt_complete_days',ebt_complete_days,
 'modules',bm.reporting_module_summary(tenant,report,loc,currency,timezone,cutoff)) ORDER BY loc,currency,timezone,cutoff),'[]') FROM groups
$$;

CREATE FUNCTION bm.reporting_settle(job uuid,attempt integer,token uuid,expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE principal text:=bm.queue_worker_principal(); j bm.durable_jobs%ROWTYPE; s bm.reporting_series%ROWTYPE;
 q bm.reporting_requests%ROWTYPE; target uuid:=gen_random_uuid(); ordinal integer:=0; ref_ordinal bigint:=0; loc uuid; day_date date;
 data jsonb; ref jsonb; code text; state text; prior bm.reporting_revisions%ROWTYPE; result jsonb; next_version integer;
BEGIN
 IF current_setting('transaction_isolation')<>'repeatable read' THEN RAISE EXCEPTION 'Reporting requires repeatable read' USING ERRCODE='BM409'; END IF;
 SELECT * INTO j FROM bm.durable_jobs WHERE id=job AND consumer='reporting-worker' AND job_type='internal.reporting.v1' AND handler_version=1 FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','stale'); END IF;
 IF j.status='succeeded' AND EXISTS(SELECT 1 FROM bm.job_attempts a WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=attempt AND a.lease_token=token AND a.worker_service=principal AND a.outcome='succeeded') THEN
  RETURN jsonb_build_object('status','succeeded'); END IF;
 IF j.status<>'running' OR j.attempt_count<>attempt OR j.lease_token<>token OR j.version<>expected OR j.claimed_by_service<>principal OR j.lease_expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('status','stale'); END IF;
 BEGIN
  SELECT * INTO STRICT q FROM bm.reporting_requests WHERE tenant_id=j.tenant_id AND id=j.id AND j.payload=jsonb_build_object('request_id',j.id) AND j.dedup_key='report:'||j.id;
  SELECT * INTO STRICT s FROM bm.reporting_series WHERE tenant_id=q.tenant_id AND id=q.series_id;
  PERFORM bm.reporting_check(s,q.originating_session_id,s.support_grant_id);
  FOR loc IN SELECT value::uuid FROM jsonb_array_elements_text(s.command->'location_ids') ORDER BY value LOOP
   FOR day_date IN SELECT (s.command->>'from_date')::date+n FROM generate_series(0,(s.command->>'through_date')::date-(s.command->>'from_date')::date) n LOOP
    data:=bm.reporting_day(q.originating_session_id,s.support_grant_id,loc,day_date,s.scope->loc::text); ordinal:=ordinal+1;
    INSERT INTO bm.reporting_inputs SELECT s.tenant_id,target,ref_ordinal+x.ordinality,
     x.value||jsonb_build_object('location_id',loc,'business_date',day_date) FROM jsonb_array_elements(data->'inputs') WITH ORDINALITY x;
    ref_ordinal:=ref_ordinal+jsonb_array_length(data->'inputs');
    INSERT INTO bm.reporting_rows VALUES(s.tenant_id,target,ordinal,(data-'inputs')||jsonb_build_object('input_count',jsonb_array_length(data->'inputs')));
   END LOOP;
  END LOOP;
  SELECT * INTO STRICT s FROM bm.reporting_series WHERE tenant_id=q.tenant_id AND id=q.series_id FOR UPDATE;
  SELECT * INTO prior FROM bm.reporting_revisions WHERE tenant_id=s.tenant_id AND id=s.latest_revision_id;
  next_version:=COALESCE(prior.version,0)+1;
  INSERT INTO bm.reporting_revisions(tenant_id,id,series_id,version,supersedes_id,snapshot_at,summary)
  VALUES(s.tenant_id,target,s.id,next_version,prior.id,transaction_timestamp(),bm.reporting_summary(s.tenant_id,target));
  UPDATE bm.reporting_series SET latest_revision_id=target WHERE tenant_id=s.tenant_id AND id=s.id;
  UPDATE bm.reporting_requests SET result_id=target WHERE tenant_id=q.tenant_id AND id=q.id;
  DELETE FROM bm.reporting_dirty WHERE tenant_id=s.tenant_id AND series_id=s.id;
  loc:=(s.command->'location_ids'->>0)::uuid;
   INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
   VALUES(s.tenant_id,gen_random_uuid(),loc,'operational_report',target,next_version,'report.revision.published.v1',1,
    jsonb_build_object('id',s.actor_id,'kind',CASE WHEN s.support_grant_id IS NULL THEN 'user' ELSE 'support' END),q.id,
    jsonb_build_object('report_id',target,'report_version',next_version,'supersedes_id',prior.id,'window_id',NULL,'affected_periods','[]'::jsonb));
  PERFORM bm.reporting_check(s,q.originating_session_id,s.support_grant_id);
  result:=jsonb_build_object('resource_type','report','resource_id',target);
  INSERT INTO bm.consumer_effects(tenant_id,consumer,event_id,effect) VALUES(j.tenant_id,j.consumer,j.source_outbox_event_id,jsonb_build_object('result',result));
 EXCEPTION WHEN SQLSTATE 'BM404' THEN code:='AUTHORITY_UNAVAILABLE';
 WHEN OTHERS THEN
  IF SQLSTATE IN('40001','40P01') THEN RAISE; END IF;
  RAISE LOG 'BM027 generation failure [%]: %',SQLSTATE,SQLERRM;
  code:='REPORT_GENERATION_UNAVAILABLE';
 END;
 state:=CASE WHEN code IS NULL THEN 'succeeded' ELSE 'quarantined' END;
 UPDATE bm.job_attempts a SET outcome=state,completed_at=clock_timestamp(),error_code=code,error_message=CASE WHEN code IS NULL THEN NULL ELSE 'Report unavailable.' END
 WHERE a.tenant_id=j.tenant_id AND a.job_id=j.id AND a.attempt_number=attempt AND a.lease_token=token AND a.worker_service=principal AND a.outcome='running' AND a.lease_expires_at>clock_timestamp();
 IF NOT FOUND THEN RAISE EXCEPTION 'Stale report lease' USING ERRCODE='40001'; END IF;
 UPDATE bm.durable_jobs d SET status=state,claimed_at=NULL,lease_expires_at=NULL,lease_token=NULL,claimed_by_service=NULL,
 succeeded_at=CASE WHEN code IS NULL THEN clock_timestamp() ELSE NULL END,failed_at=CASE WHEN code IS NULL THEN NULL ELSE clock_timestamp() END,
 quarantined_at=CASE WHEN code IS NULL THEN NULL ELSE clock_timestamp() END,last_error_code=code,last_error_message=CASE WHEN code IS NULL THEN NULL ELSE 'Report unavailable.' END,version=d.version+1
 WHERE d.tenant_id=j.tenant_id AND d.id=j.id AND d.version=expected AND d.lease_expires_at>clock_timestamp();
 IF NOT FOUND THEN RAISE EXCEPTION 'Stale report lease' USING ERRCODE='40001'; END IF;
 RETURN jsonb_build_object('status',state,'result',result);
END $$;

CREATE FUNCTION bm.reporting_read(sid uuid,gid uuid,kind text,record uuid,after_ordinal bigint DEFAULT 0,page_limit integer DEFAULT 50) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE ctx record; s bm.reporting_series%ROWTYPE; r bm.reporting_revisions%ROWTYPE; q bm.reporting_requests%ROWTYPE;
 j bm.durable_jobs%ROWTYPE; items jsonb; more boolean; result jsonb;
BEGIN
 IF kind IS NULL OR kind<>ALL(ARRAY['status','report','rows','inputs']) OR after_ordinal IS NULL OR after_ordinal<0 OR page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid report query' USING ERRCODE='BM422'; END IF;
 SELECT * INTO ctx FROM bm.resolve_schedule_session(sid,gid);
 IF NOT FOUND THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 IF kind='status' THEN
  SELECT * INTO q FROM bm.reporting_requests WHERE tenant_id=ctx.tenant_id AND id=record;
  SELECT * INTO s FROM bm.reporting_series WHERE tenant_id=q.tenant_id AND id=q.series_id;
 ELSE
  SELECT * INTO r FROM bm.reporting_revisions WHERE tenant_id=ctx.tenant_id AND id=record;
  SELECT * INTO s FROM bm.reporting_series WHERE tenant_id=r.tenant_id AND id=r.series_id;
 END IF;
 IF s.id IS NULL THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM bm.reporting_check(s,sid,gid);
 IF kind='status' THEN
  SELECT * INTO STRICT j FROM bm.durable_jobs WHERE tenant_id=q.tenant_id AND id=q.id;
  result:=jsonb_build_object('operation_id',q.id,'state',CASE j.status WHEN 'pending' THEN 'queued' WHEN 'retryable' THEN 'queued' WHEN 'running' THEN 'processing' WHEN 'succeeded' THEN 'available' ELSE 'failed' END,
   'report_id',CASE WHEN j.status='succeeded' THEN q.result_id ELSE NULL END);
 ELSIF kind='report' THEN
  result:=jsonb_build_object('id',r.id,'version',r.version,'supersedes_id',r.supersedes_id,'period',s.command->>'period','from_date',s.command->>'from_date','through_date',s.command->>'through_date',
   'location_ids',s.command->'location_ids','snapshot_at',bm.operations_utc_text(r.snapshot_at),'generated_at',bm.operations_utc_text(r.generated_at),'representation_version',1,
   'freshness',CASE WHEN s.latest_revision_id<>r.id THEN 'superseded' WHEN EXISTS(SELECT 1 FROM bm.reporting_dirty d WHERE d.tenant_id=s.tenant_id AND d.series_id=s.id) THEN 'revision_pending' ELSE 'current' END,'summary',r.summary);
 ELSE
  IF kind='rows' THEN
   SELECT COALESCE(jsonb_agg(data ORDER BY ordinal),'[]') INTO items FROM (SELECT data,ordinal FROM bm.reporting_rows WHERE tenant_id=r.tenant_id AND report_id=r.id AND ordinal>after_ordinal ORDER BY ordinal LIMIT page_limit) x;
   SELECT EXISTS(SELECT 1 FROM bm.reporting_rows WHERE tenant_id=r.tenant_id AND report_id=r.id AND ordinal>after_ordinal+jsonb_array_length(items)) INTO more;
  ELSE
   SELECT COALESCE(jsonb_agg(data ORDER BY ordinal),'[]') INTO items FROM (SELECT data,ordinal FROM bm.reporting_inputs WHERE tenant_id=r.tenant_id AND report_id=r.id AND ordinal>after_ordinal ORDER BY ordinal LIMIT page_limit) x;
   SELECT EXISTS(SELECT 1 FROM bm.reporting_inputs WHERE tenant_id=r.tenant_id AND report_id=r.id AND ordinal>after_ordinal+jsonb_array_length(items)) INTO more;
  END IF;
  result:=jsonb_build_object('report_id',r.id,'items',items,'next_ordinal',CASE WHEN more THEN (after_ordinal+jsonb_array_length(items))::text ELSE NULL END);
 END IF;
 PERFORM bm.reporting_check(s,sid,gid);
 RETURN result;
END $$;

DO $$ DECLARE f record; BEGIN
 FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace AND proname LIKE 'reporting_%' LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
 END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.reporting_request(uuid,uuid,jsonb,text),bm.reporting_read(uuid,uuid,text,uuid,bigint,integer) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.reporting_claim(integer),bm.reporting_settle(uuid,integer,uuid,integer),bm.reporting_schedule() TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

-- Projection-specific publication notices cannot disclose private-source activity
-- through another recipient's counts. Existing non-report routing is unchanged.
CREATE OR REPLACE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m record; advance_row record; r record;
BEGIN
 PERFORM set_config('app.tenant_id',n.tenant_id::text,true);
 SELECT t.* INTO m FROM bm.tenant_memberships t JOIN bm_auth.users u ON u.id=t.user_id AND u.status='active'
 WHERE t.tenant_id=n.tenant_id AND t.id=n.recipient_id AND t.status='active';
 IF NOT FOUND OR NOT bm.location_active_at(n.tenant_id,n.location_id,statement_timestamp()) THEN RETURN false; END IF;
 IF n.kind='report_revision' THEN
  RETURN EXISTS(SELECT 1 FROM bm.reporting_revisions rr JOIN bm.reporting_series s ON s.tenant_id=rr.tenant_id AND s.id=rr.series_id
   WHERE rr.tenant_id=n.tenant_id AND rr.id=n.target_id
   AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(s.command->'location_ids') loc
    WHERE NOT bm.location_active_at(n.tenant_id,loc::uuid,statement_timestamp())
    OR NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'financial_reports','view',ARRAY['reports.*'])
    OR NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'operations','view',ARRAY['operations.*'])
    OR (s.scope->loc->>'payroll')::boolean AND NOT (bm.payout_payroll_private_authorized(n.tenant_id,m.user_id,m.id,m.role,NULL,loc::uuid) AND bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'payroll','view',ARRAY['payroll.*']))
    OR (s.scope->loc->>'sales')::boolean AND NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'sales_categories','view',ARRAY['operations.*'])));
 END IF;
 IF n.kind='advance' THEN
  SELECT * INTO advance_row FROM bm.payroll_advances WHERE tenant_id=n.tenant_id AND id=n.target_id AND location_id=n.location_id;
  RETURN FOUND AND (advance_row.subject_membership_id=m.id OR m.role IN('primary_owner','partner')
   AND bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,'operations',ARRAY['payroll']));
 END IF;
 IF n.kind='schedule_change' AND m.role='employee' THEN
  RETURN EXISTS(SELECT 1 FROM bm.shift_assignments a JOIN bm.employee_location_assignments e
   ON e.tenant_id=a.tenant_id AND e.id=a.employee_location_assignment_id
   WHERE a.tenant_id=n.tenant_id AND a.location_id=n.location_id AND a.schedule_version_id=n.target_id
    AND e.employee_membership_id=m.id AND e.status='active');
 END IF;
 IF n.kind='schedule_change' THEN
  RETURN bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,'schedules',ARRAY['schedule']);
 END IF;
 IF n.target_type IN('payout','safe_drop') THEN
  SELECT * INTO r FROM bm.operation_records WHERE tenant_id=n.tenant_id AND id=n.target_id AND location_id=n.location_id;
  IF NOT FOUND THEN RETURN false; END IF;
  -- Restricted own-entry path: no whole-location dashboard authority is implied.
  IF r.original_author_kind='tenant_membership' AND r.original_author_id=m.id AND m.role='employee' THEN
   RETURN bm.personal_entry_record_action_allowed(n.tenant_id,m.user_id,m.id,m.role,r.id,'view',statement_timestamp());
  END IF;
  IF n.target_type='payout' AND EXISTS(SELECT 1 FROM bm.payout_revisions p WHERE p.tenant_id=n.tenant_id AND p.operation_record_id=r.id AND p.purpose='Payroll')
   AND NOT bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,'operations',ARRAY['payroll']) THEN RETURN false; END IF;
 END IF;
 IF m.role NOT IN('primary_owner','partner','manager') THEN RETURN false; END IF;
 IF n.kind='void_summary' AND NOT bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,'sales_categories',ARRAY['operations.*']) THEN RETURN false; END IF;
 RETURN bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,'operations',ARRAY['operations.*']);
END $$;

