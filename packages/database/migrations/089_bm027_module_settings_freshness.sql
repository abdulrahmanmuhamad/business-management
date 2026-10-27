-- BM-027A R1: live module enablement affects every report date at the location.
-- Keep immutable snapshots and use the existing append-only dirty/worker lifecycle.
CREATE OR REPLACE FUNCTION bm.lottery_configuration(session_id uuid,support_id uuid,loc uuid,enabled boolean,expected integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; prior bm.lottery_settings%ROWTYPE; replay record; result jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.lottery_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,
    enabled IS NOT NULL,NULL,false,false);
  IF enabled IS NOT NULL THEN
    IF ctx.membership_role='employee' OR expected IS NULL OR expected<0 THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text||loc::text||'lottery-settings',0));
    BEGIN
      SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.settings',command_key,
        jsonb_build_object('location',loc,'enabled',enabled,'expected_version',expected));
    EXCEPTION WHEN SQLSTATE 'BM409' THEN RAISE EXCEPTION 'Lottery idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='lottery_idempotency_conflict'; END;
    IF replay.replayed THEN
      PERFORM bm.lottery_context(session_id,support_id,loc,'settings',true,NULL,false,false);
      RETURN replay.stored_response;
    END IF;
    SELECT * INTO prior FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc FOR UPDATE;
    IF COALESCE(prior.version,0)<>expected THEN RAISE EXCEPTION 'Lottery version conflict' USING ERRCODE='BM409'; END IF;
    INSERT INTO bm.lottery_settings VALUES(ctx.tenant_id,loc,enabled,expected+1)
      ON CONFLICT(tenant_id,location_id) DO UPDATE SET enabled=EXCLUDED.enabled,version=EXCLUDED.version;
    INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
      VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
        ctx.support_grant_id,'lottery.settings','lottery',loc,expected+1,jsonb_build_object('enabled',enabled));
    IF COALESCE(prior.enabled,false) IS DISTINCT FROM enabled THEN
      INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
      VALUES(ctx.tenant_id,gen_random_uuid(),loc,'lottery_settings',loc,expected+1,'internal.reporting.settings.changed.v1',1,
        jsonb_build_object('id',ctx.actor_id,'kind',CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',ctx.support_grant_id),
        NULL::uuid,jsonb_build_object('affected_periods','[]'::jsonb));
    END IF;
  END IF;
  SELECT jsonb_build_object('enabled',COALESCE(s.enabled,false),'version',COALESCE(s.version,0)) INTO result
    FROM (SELECT 1) dummy LEFT JOIN bm.lottery_settings s ON s.tenant_id=ctx.tenant_id AND s.location_id=loc;
  IF enabled IS NOT NULL THEN PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'lottery.settings',command_key,result); END IF;
  PERFORM bm.lottery_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,enabled IS NOT NULL,NULL,false,false);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION bm.ebt_configuration(session_id uuid,support_id uuid,loc uuid,enabled boolean,expected integer,command_key text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; prior bm.ebt_settings%ROWTYPE; replay record; result jsonb;
BEGIN
  SELECT * INTO ctx FROM bm.ebt_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,
    enabled IS NOT NULL,NULL,false,false);
  IF enabled IS NOT NULL THEN
    IF ctx.membership_role='employee' OR expected IS NULL OR expected<0 THEN RAISE EXCEPTION 'EBT unavailable' USING ERRCODE='BM404'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text||loc::text||'ebt-settings',0));
    SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'ebt.settings',command_key,
      jsonb_build_object('location',loc,'enabled',enabled,'expected_version',expected));
    IF replay.replayed THEN
      PERFORM bm.ebt_context(session_id,support_id,loc,'settings',true,NULL,false,false);
      RETURN replay.stored_response;
    END IF;
    SELECT * INTO prior FROM bm.ebt_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc FOR UPDATE;
    IF COALESCE(prior.version,0)<>expected THEN RAISE EXCEPTION 'EBT version conflict' USING ERRCODE='BM409'; END IF;
    INSERT INTO bm.ebt_settings VALUES(ctx.tenant_id,loc,enabled,expected+1)
      ON CONFLICT(tenant_id,location_id) DO UPDATE SET enabled=EXCLUDED.enabled,version=EXCLUDED.version;
    INSERT INTO bm.audit_events(tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
      VALUES(ctx.tenant_id,gen_random_uuid(),loc,ctx.actor_id,CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
        ctx.support_grant_id,'ebt.settings','ebt',loc,expected+1,jsonb_build_object('enabled',enabled));
    IF COALESCE(prior.enabled,false) IS DISTINCT FROM enabled THEN
      INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
      VALUES(ctx.tenant_id,gen_random_uuid(),loc,'ebt_settings',loc,expected+1,'internal.reporting.settings.changed.v1',1,
        jsonb_build_object('id',ctx.actor_id,'kind',CASE WHEN ctx.support_grant_id IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',ctx.support_grant_id),
        NULL::uuid,jsonb_build_object('affected_periods','[]'::jsonb));
    END IF;
  END IF;
  SELECT jsonb_build_object('enabled',COALESCE(s.enabled,false),'version',COALESCE(s.version,0)) INTO result
    FROM (SELECT 1) dummy LEFT JOIN bm.ebt_settings s ON s.tenant_id=ctx.tenant_id AND s.location_id=loc;
  IF enabled IS NOT NULL THEN PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'ebt.settings',command_key,result); END IF;
  PERFORM bm.ebt_context(session_id,support_id,loc,CASE WHEN enabled IS NULL THEN 'view' ELSE 'settings' END,enabled IS NOT NULL,NULL,false,false);
  RETURN result;
END $$;

CREATE OR REPLACE FUNCTION bm.reporting_invalidate() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE private_pay boolean:=false; sales_change boolean:=false;
BEGIN
 IF NOT (NEW.event_type=ANY(ARRAY['internal.reporting.settings.changed.v1','operation.changed.v1','pos.report.submitted.v1','pnc.report.posted.v1','pnc.reconciliation.completed.v1','location.config.changed.v1','schedule.published.v1']))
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
  WHERE a->>'business_date' BETWEEN s.command->>'from_date' AND s.command->>'through_date')
  -- BM-019 intentionally invalidates comparison epochs at location scope,
  -- independently of ordinary business dates and Safe Drop categories. A stored
  -- non-stale comparison therefore becomes affected even when the source event
  -- labels another business day. Already-stale frozen comparisons need no
  -- additional identical revision merely for an unrelated date's epoch bump.
  OR NEW.aggregate_type='safe_drop' AND EXISTS(SELECT 1 FROM bm.reporting_rows rr
   WHERE rr.tenant_id=s.tenant_id AND rr.report_id=s.latest_revision_id
    AND rr.data->>'location_id'=NEW.location_id::text
    AND EXISTS(SELECT 1 FROM jsonb_array_elements(rr.data->'pnc') p
     WHERE p->'comparison'->>'status' IS NOT NULL AND p->'comparison'->>'status'<>'stale')))
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;

ALTER FUNCTION bm.reporting_invalidate() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_invalidate() FROM PUBLIC,bm_app,bm_worker;

ALTER FUNCTION bm.lottery_configuration(uuid,uuid,uuid,boolean,integer,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.lottery_configuration(uuid,uuid,uuid,boolean,integer,text) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.lottery_configuration(uuid,uuid,uuid,boolean,integer,text) TO bm_app;

ALTER FUNCTION bm.ebt_configuration(uuid,uuid,uuid,boolean,integer,text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.ebt_configuration(uuid,uuid,uuid,boolean,integer,text) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.ebt_configuration(uuid,uuid,uuid,boolean,integer,text) TO bm_app;

-- One internal routing event per affected location; no business/source mutation.
INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
SELECT l.tenant_id,gen_random_uuid(),l.id,'report_settings_repair',l.id,l.version,'internal.reporting.settings.changed.v1',1,
 jsonb_build_object('id',l.id,'kind','system'),NULL::uuid,jsonb_build_object('affected_periods','[]'::jsonb)
FROM bm.locations l WHERE EXISTS(
 SELECT 1 FROM bm.reporting_series s JOIN bm.reporting_rows r ON r.tenant_id=s.tenant_id AND r.report_id=s.latest_revision_id
 WHERE s.tenant_id=l.tenant_id AND r.data->>'location_id'=l.id::text AND (
  (r.data->'lottery' IS DISTINCT FROM 'null'::jsonb) IS DISTINCT FROM COALESCE((SELECT enabled FROM bm.lottery_settings WHERE tenant_id=l.tenant_id AND location_id=l.id),false)
  OR (r.data->'ebt'->>'state'<>'disabled') IS DISTINCT FROM COALESCE((SELECT enabled FROM bm.ebt_settings WHERE tenant_id=l.tenant_id AND location_id=l.id),false)));
