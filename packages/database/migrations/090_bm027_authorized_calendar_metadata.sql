-- BM-027A R2: calendar storage is private unless an included authorized source
-- requires the retained day. No business, economic or immutable report data changes.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Existing restricted snapshots lack a trustworthy authorized calendar basis.
-- Keep their bytes and history, but fail closed uniformly at every read surface.
ALTER TABLE bm.reporting_revisions ADD COLUMN metadata_policy_version integer NOT NULL DEFAULT 1
 CHECK(metadata_policy_version IN(1,2));
ALTER TABLE bm.reporting_revisions ALTER COLUMN metadata_policy_version SET DEFAULT 2;

CREATE FUNCTION bm.reporting_calendar_context(tenant uuid,loc uuid,day_date date,pay_ok boolean)
RETURNS TABLE(id uuid,starts_at timestamptz,ends_at timestamptz,timezone_snapshot text,
 business_day_cutoff_snapshot time,currency_snapshot text,currency_precision_snapshot smallint,
 location_configuration_version integer,persisted boolean)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH retained AS MATERIALIZED (
  SELECT d.* FROM bm.business_days d WHERE d.tenant_id=tenant AND d.location_id=loc AND d.business_date=day_date
  AND (pay_ok
   OR EXISTS(SELECT 1 FROM bm.safe_drop_revisions x JOIN bm.operation_records h ON h.tenant_id=x.tenant_id AND h.current_revision_id=x.operation_revision_id
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND h.current_state='active')
   OR EXISTS(SELECT 1 FROM bm.payout_revisions x JOIN bm.operation_records h ON h.tenant_id=x.tenant_id AND h.current_revision_id=x.operation_revision_id
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND h.current_state='active' AND x.purpose<>'Payroll')
   OR EXISTS(SELECT 1 FROM bm.pos_reports x
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND x.is_current)
   OR EXISTS(SELECT 1 FROM bm.fuel_worksheets x JOIN bm.locations l ON l.tenant_id=x.tenant_id AND l.id=x.location_id
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND l.location_type='gas_station')
   OR EXISTS(SELECT 1 FROM bm.ebt_days x JOIN bm.ebt_settings s ON s.tenant_id=x.tenant_id AND s.location_id=x.location_id AND s.enabled
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id)
   OR EXISTS(SELECT 1 FROM bm.lottery_contributions x JOIN bm.lottery_settings s ON s.tenant_id=x.tenant_id AND s.location_id=x.location_id AND s.enabled
    WHERE x.tenant_id=tenant AND x.location_id=loc AND x.business_day_id=d.id AND x.status='active'))
 )
 SELECT d.id,d.starts_at,d.ends_at,d.timezone_snapshot,d.business_day_cutoff_snapshot,d.currency_snapshot,
  d.currency_precision_snapshot,d.location_configuration_version,true FROM retained d
 UNION ALL
 SELECT bm.operations_deterministic_uuid('business-day',tenant::text||':'||loc::text||':'||day_date::text),
  bm.operations_resolve_local(day_date,l.business_day_cutoff,l.timezone),
  bm.operations_resolve_local(day_date+1,l.business_day_cutoff,l.timezone),l.timezone,l.business_day_cutoff,
  l.currency,l.currency_precision,l.version,false FROM bm.locations l
 WHERE l.tenant_id=tenant AND l.id=loc AND NOT EXISTS(SELECT 1 FROM retained)
$$;

CREATE OR REPLACE FUNCTION bm.reporting_day(sid uuid,gid uuid,loc uuid,day_date date,scope jsonb) RETURNS jsonb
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
 SELECT * INTO d FROM bm.reporting_calendar_context(tenant,loc,day_date,pay_ok);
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
   'configuration_version',d.location_configuration_version,'persisted',d.persisted),
  'safe_drops',drops,'payouts',payouts,'pos',pos,'fuel',fuel,'ebt',ebt,'lottery',lottery,'pnc',pnc,'inputs',refs);
END $$;

CREATE OR REPLACE FUNCTION bm.reporting_read(sid uuid,gid uuid,kind text,record uuid,after_ordinal bigint DEFAULT 0,page_limit integer DEFAULT 50) RETURNS jsonb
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
 -- Policy 1 restricted materializations are uniformly unavailable, including
 -- status, regardless of hidden activity or the current reader's greater rights.
 IF kind='status' THEN SELECT * INTO r FROM bm.reporting_revisions WHERE tenant_id=q.tenant_id AND id=q.result_id; END IF;
 IF r.metadata_policy_version=1 AND EXISTS(SELECT 1 FROM jsonb_each(s.scope) x WHERE NOT (x.value->>'payroll')::boolean)
 THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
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
   AND (rr.metadata_policy_version=2 OR NOT EXISTS(SELECT 1 FROM jsonb_each(s.scope) x WHERE NOT (x.value->>'payroll')::boolean))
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

ALTER FUNCTION bm.reporting_calendar_context(uuid,uuid,date,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_calendar_context(uuid,uuid,date,boolean) FROM PUBLIC,bm_app,bm_worker;
ALTER FUNCTION bm.reporting_day(uuid,uuid,uuid,date,jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_day(uuid,uuid,uuid,date,jsonb) FROM PUBLIC,bm_app,bm_worker;
ALTER FUNCTION bm.reporting_read(uuid,uuid,text,uuid,bigint,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_read(uuid,uuid,text,uuid,bigint,integer) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.reporting_read(uuid,uuid,text,uuid,bigint,integer) TO bm_app;
ALTER FUNCTION bm.notification_allowed(bm.notification_inbox) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_allowed(bm.notification_inbox) FROM PUBLIC,bm_app,bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
