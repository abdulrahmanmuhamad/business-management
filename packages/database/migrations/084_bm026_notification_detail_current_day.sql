-- BM-026 R1 approved prerequisite: the authoritative current revision owns the day.
-- Preserve 001-083, history, command ownership/ACL and both authorization checks.
CREATE OR REPLACE FUNCTION bm.notification_detail(sid uuid,notification uuid,read_state boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; n bm.notification_inbox%ROWTYPE; result jsonb; s record; day record; sale record;
BEGIN
 SELECT * INTO ctx FROM bm.notification_context(sid);
 SELECT * INTO n FROM bm.notification_inbox i WHERE i.tenant_id=ctx.tenant_id AND i.recipient_id=ctx.membership_id AND i.id=notification FOR UPDATE;
 IF NOT FOUND OR NOT bm.notification_allowed(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='BM404'; END IF;
 IF read_state IS NOT NULL THEN UPDATE bm.notification_inbox SET read=read_state WHERE tenant_id=n.tenant_id AND id=n.id; n.read:=read_state; END IF;
 result:=bm.notification_project(n)||jsonb_build_object('href',CASE
  WHEN n.kind='report_revision' THEN NULL
  WHEN n.kind='advance' THEN '/pay'
  WHEN n.target_type IN('payout','safe_drop') AND EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id AND m.role='employee') THEN '/my-entries'
  WHEN n.kind='schedule_change' THEN '/schedule'
  WHEN n.kind='void_summary' THEN '/operations'
  ELSE '/operations' END||'?location='||n.location_id::text);
 IF n.kind='void_summary' THEN
  SELECT * INTO STRICT s FROM bm.notification_void_summaries WHERE tenant_id=n.tenant_id AND id=n.target_id;
  SELECT * INTO STRICT day FROM bm.business_days WHERE tenant_id=n.tenant_id AND id=s.business_day_id;
  SELECT * INTO sale FROM bm.evidenced_sales WHERE tenant_id=n.tenant_id AND id=s.sales_id;
  result:=result||jsonb_build_object('summary',jsonb_build_object('business_date',day.business_date,'version',s.version,
   'timezone',day.timezone_snapshot,'ends_at',bm.operations_utc_text(day.ends_at),'configuration_version',day.location_configuration_version,
   'state',CASE WHEN s.report_id IS NULL THEN 'missing_report' WHEN sale.id IS NULL OR sale.void_minor_units IS NULL THEN 'not_recorded' ELSE 'recorded' END,
   'void_total',CASE WHEN sale.void_minor_units IS NULL THEN NULL ELSE jsonb_build_object('currency',sale.void_currency,'minor_units',sale.void_minor_units::text) END));
  result:=jsonb_set(result,'{href}',to_jsonb('/operations?location='||n.location_id::text||'&date='||day.business_date::text||'&module=pos'));
 ELSIF n.target_type IN('payout','safe_drop') AND result->>'href' LIKE '/operations%' THEN
  SELECT d.* INTO day FROM bm.operation_records r
   JOIN bm.operation_record_revisions v ON v.tenant_id=r.tenant_id AND v.operation_record_id=r.id AND v.id=r.current_revision_id
   JOIN bm.business_days d ON d.tenant_id=v.tenant_id AND d.location_id=v.location_id AND d.id=v.business_day_id
   WHERE r.tenant_id=n.tenant_id AND r.id=n.target_id;
  IF FOUND THEN result:=jsonb_set(result,'{href}',to_jsonb('/operations?location='||n.location_id::text||'&date='||day.business_date::text||'&module=cash')); END IF;
 END IF;
 PERFORM bm.notification_context(sid);
 IF NOT bm.notification_allowed(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='BM404'; END IF;
 RETURN result;
END $$;

