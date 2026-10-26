-- BM-027A: preserve applied 001-085; report freshness follows BM-019's
-- independent location comparison epoch as well as ordinary business dates.
CREATE OR REPLACE FUNCTION bm.reporting_invalidate() RETURNS trigger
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
