-- Additive bounded overview projection. Historical migrations001-094 remain frozen.
-- Only this public boundary can call the private day projector. Reuse existing
-- source arithmetic; omit redundant graph traversal for every absent source/day.
-- There is no cache or caller-supplied tenant/authority, and no Payroll access.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.dashboard_period_day(sid uuid,gid uuid,loc uuid,requested_date date,scope jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; l bm.locations%ROWTYPE; pos jsonb; pnc jsonb; fuel jsonb; ebt jsonb; lottery jsonb;
 raw jsonb; row record; win record; current_run jsonb; result jsonb; components jsonb; state text;
BEGIN
 IF requested_date IS NULL OR NOT isfinite(requested_date) THEN RAISE EXCEPTION 'Invalid date' USING ERRCODE='BM422'; END IF;
 -- Amended current-assignment Operations View, including current/prior day for
 -- employees; no historical personal entitlement or blanket live-shift gate.
 SELECT (scope->>'tenant_id')::uuid tenant_id INTO ctx;
 SELECT * INTO l FROM bm.locations x WHERE x.tenant_id=ctx.tenant_id AND x.id=loc;
 IF NOT FOUND THEN RAISE EXCEPTION 'Dashboard unavailable' USING ERRCODE='BM404'; END IF;
 pos:=jsonb_build_object('state','unavailable');
 IF (scope->>'pos_allowed')::boolean THEN
  SELECT jsonb_build_object('state',CASE WHEN r.receipt='rejected' THEN 'incomplete' ELSE 'complete' END,
   'receipt',r.receipt,'review',r.review,'version',r.version,'updated_at',bm.operations_utc_text(r.submitted_at)) INTO pos
   FROM bm.pos_reports r WHERE r.tenant_id=ctx.tenant_id AND r.location_id=loc AND r.business_date=requested_date AND r.is_current;
  pos:=COALESCE(pos,jsonb_build_object('state','missing'));
 END IF;
 -- Explicit PNC local-start date; never relabel this as the business interval.
 pnc:=jsonb_build_object('state','missing');
 SELECT count(*) AS n INTO row FROM (SELECT w.id FROM bm.pnc_windows w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND w.local_start_date=requested_date LIMIT 3) w;
 IF row.n>1 THEN pnc:=jsonb_build_object('state','unavailable');
 ELSE
  SELECT w.* INTO win FROM bm.pnc_windows w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND w.local_start_date=requested_date LIMIT 1;
  IF FOUND THEN
   SELECT bm.pnc_comparison_project(ctx.tenant_id,loc,h.run_id) INTO current_run FROM bm.pnc_comparison_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=win.id;
   pnc:=jsonb_build_object('state',CASE WHEN current_run IS NULL THEN 'incomplete' WHEN current_run->>'status'='stale' THEN 'stale' WHEN current_run->>'status'='matched' THEN 'complete' ELSE 'incomplete' END,
    'starts_at',bm.operations_utc_text(win.starts_at),'ends_at',bm.operations_utc_text(win.ends_at),
    'report_state',CASE WHEN EXISTS(SELECT 1 FROM bm.pnc_report_heads h WHERE h.tenant_id=ctx.tenant_id AND h.window_id=win.id) THEN 'received' ELSE 'missing' END,
    'comparison',current_run->>'status','difference',current_run->'difference');
  END IF;
 END IF;
 -- Fuel calculation is performed by the authoritative module. A denied or
 -- bounded-out component is explicitly unavailable, never an invented zero.
 fuel:=jsonb_build_object('state',CASE WHEN l.location_type='restaurant' THEN 'not_applicable' ELSE 'missing' END,'items','[]'::jsonb);
 IF l.location_type='gas_station' AND EXISTS(SELECT 1 FROM bm.fuel_worksheets w WHERE w.tenant_id=ctx.tenant_id AND w.location_id=loc AND w.business_date=requested_date AND w.created_at<=statement_timestamp()) THEN
  BEGIN
   raw:=bm.fuel_discover(sid,gid,loc,'worksheets',requested_date,NULL,NULL,100,NULL,NULL,NULL,NULL);
   IF raw->>'next' IS NOT NULL THEN fuel:=jsonb_build_object('state','unavailable','items','[]'::jsonb);
   ELSE
    components:='[]'::jsonb;
    FOR row IN SELECT value AS item FROM jsonb_array_elements(raw->'items') LOOP
     raw:=bm.fuel_read_worksheet(sid,gid,loc,requested_date,(row.item->>'grade_id')::uuid,(row.item->>'tank_id')::uuid);
     components:=components||jsonb_build_array(jsonb_build_object('id',raw->'id','version',raw->'version','state',raw->>'status','over_short',raw->'over_short','delivery_state',raw->'delivery_coverage'->>'state'));
    END LOOP;
    state:=CASE WHEN jsonb_array_length(components)=0 THEN 'missing' WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'delivery_state'='stale') THEN 'stale'
     WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state'<>'complete') THEN 'incomplete' ELSE 'complete' END;
    -- Existing worksheets alone cannot prove coverage of configured tanks.
    IF state='complete' AND (SELECT count(*) FROM bm.fuel_tanks t WHERE t.tenant_id=ctx.tenant_id AND t.location_id=loc)>jsonb_array_length(components) THEN state:='incomplete'; END IF;
    fuel:=jsonb_build_object('state',state,'items',components);
   END IF;
  EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN fuel:=jsonb_build_object('state','unavailable','items','[]'::jsonb); END;
 END IF;
 ebt:=jsonb_build_object('state','unavailable');
 BEGIN
  IF NOT EXISTS(SELECT 1 FROM bm.ebt_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled) THEN ebt:=jsonb_build_object('state','disabled');
  ELSE
   raw:=bm.ebt_read_day(sid,gid,loc,requested_date);
   state:=CASE WHEN jsonb_array_length(raw->'expected_shift_ids')=0 THEN 'missing' WHEN jsonb_array_length(raw->'missing_shift_ids')>0 THEN 'incomplete' ELSE 'complete' END;
   ebt:=jsonb_build_object('state',state,'subtotal',raw->'subtotal');
  END IF;
 EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN ebt:=jsonb_build_object('state','unavailable'); END;
 lottery:=jsonb_build_object('state','unavailable');
 BEGIN
  IF NOT EXISTS(SELECT 1 FROM bm.lottery_settings s WHERE s.tenant_id=ctx.tenant_id AND s.location_id=loc AND s.enabled) THEN lottery:=jsonb_build_object('state','disabled');
  ELSE
   raw:=bm.lottery_read_day(sid,gid,loc,requested_date); components:='{}'::jsonb; state:='complete';
   FOR row IN SELECT key,value FROM jsonb_each(raw) WHERE key IN('lottery_sales','lottery_payouts','scratch_off_sales') LOOP
    IF row.value->>'status'<>'complete' THEN state:='incomplete'; END IF;
    components:=components||jsonb_build_object(row.key,jsonb_build_object('state',row.value->>'status','difference',row.value->'difference'));
   END LOOP;
   lottery:=jsonb_build_object('state',state,'rows',components);
  END IF;
 EXCEPTION WHEN SQLSTATE 'BM404' OR SQLSTATE 'BM422' THEN lottery:=jsonb_build_object('state','unavailable'); END;
 components:=jsonb_build_array(pos,pnc,fuel,ebt,lottery);
 result:=jsonb_build_object('location_id',loc,'name',l.name,'type',l.location_type,'business_date',requested_date,'pnc_local_start_date',requested_date,
  'as_of',bm.operations_utc_text(clock_timestamp()),'pos',pos,'pnc',pnc,'fuel',fuel,'ebt',ebt,'lottery',lottery,
  'completeness',CASE WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state'='unavailable') THEN 'unavailable'
   WHEN EXISTS(SELECT 1 FROM jsonb_array_elements(components) c WHERE c->>'state' NOT IN('complete','disabled','not_applicable')) THEN 'incomplete' ELSE 'complete' END);
 RETURN result;
END $$;

CREATE FUNCTION bm.dashboard_location_period(sid uuid,gid uuid,loc uuid,from_date date,through_date date) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE first_ctx record; last_ctx record; final_ctx record; scope jsonb; items jsonb:='[]'; day date;
BEGIN
 IF from_date IS NULL OR through_date IS NULL OR NOT isfinite(from_date) OR NOT isfinite(through_date)
  OR from_date<date '0001-01-01' OR through_date>date '9999-12-31' OR through_date-from_date NOT BETWEEN 0 AND 30
 THEN RAISE EXCEPTION 'Invalid dashboard period' USING ERRCODE='BM422'; END IF;
 -- Contiguous dates are all authorized iff both endpoints pass the existing
 -- current/prior-day employee rule. Other roles have no additional date gate.
 -- Existing graph/session/location locks serialize revocation through commit.
 SELECT * INTO first_ctx FROM bm.ebt_context(sid,gid,loc,'view',false,from_date,false,false);
 SELECT * INTO last_ctx FROM bm.ebt_context(sid,gid,loc,'view',false,through_date,false,false);
 IF first_ctx.authority IS DISTINCT FROM last_ctx.authority THEN RAISE EXCEPTION 'Authority changed' USING ERRCODE='BM409'; END IF;
 scope:=jsonb_build_object('tenant_id',first_ctx.tenant_id,'pos_allowed',bm.pos_report_context_authorized(first_ctx.tenant_id,first_ctx.actor_id,first_ctx.membership_id,first_ctx.membership_role,gid,loc,'view'));
 FOR day IN SELECT from_date+n FROM generate_series(0,through_date-from_date) n LOOP
  items:=items||jsonb_build_array(bm.dashboard_period_day(sid,gid,loc,day,scope));
 END LOOP;
 SELECT * INTO final_ctx FROM bm.ebt_context(sid,gid,loc,'view',false,from_date,false,false);
 IF final_ctx.authority IS DISTINCT FROM first_ctx.authority THEN RAISE EXCEPTION 'Authority changed' USING ERRCODE='BM409'; END IF;
 SELECT * INTO final_ctx FROM bm.ebt_context(sid,gid,loc,'view',false,through_date,false,false);
 IF final_ctx.authority IS DISTINCT FROM first_ctx.authority THEN RAISE EXCEPTION 'Authority changed' USING ERRCODE='BM409'; END IF;
 RETURN jsonb_build_object('from_date',from_date,'through_date',through_date,'items',items);
END $$;
ALTER FUNCTION bm.dashboard_period_day(uuid,uuid,uuid,date,jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.dashboard_location_period(uuid,uuid,uuid,date,date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.dashboard_period_day(uuid,uuid,uuid,date,jsonb),bm.dashboard_location_period(uuid,uuid,uuid,date,date) FROM PUBLIC,bm_app,bm_worker;
GRANT EXECUTE ON FUNCTION bm.dashboard_location_period(uuid,uuid,uuid,date,date) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
