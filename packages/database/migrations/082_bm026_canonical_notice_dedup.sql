-- BM-026: one source-event/recipient/channel intent, without rewriting history.
-- Quiesce notification workers while applying this forward-only migration.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE OR REPLACE FUNCTION bm.notification_process_event() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE d record; e bm.outbox_events%ROWTYPE; kind_name text; target_type_name text; target uuid; actual_actor jsonb;
BEGIN
 PERFORM bm.queue_worker_principal();
 SELECT q.* INTO d FROM bm.outbox_deliveries q WHERE q.consumer='notifications-v1' AND q.status IN('pending','retryable')
  AND q.available_at<=clock_timestamp() ORDER BY q.available_at,q.event_id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
 BEGIN
  SELECT * INTO STRICT e FROM bm.outbox_events WHERE tenant_id=d.tenant_id AND id=d.event_id;
  PERFORM set_config('app.tenant_id',e.tenant_id::text,true);
  actual_actor:=e.actor;
  IF actual_actor IS NULL AND e.event_type='schedule.published.v1' THEN
   SELECT CASE WHEN count(DISTINCT a.actor_id)=1 AND count(DISTINCT COALESCE(a.details->>'actor_kind',a.actor_kind))=1
    THEN jsonb_agg(jsonb_build_object('id',a.actor_id,'kind',COALESCE(a.details->>'actor_kind',a.actor_kind)))->0 ELSE NULL END INTO actual_actor
    FROM bm.audit_events a WHERE a.tenant_id=e.tenant_id AND a.location_id=e.location_id AND a.recorded_at=e.occurred_at
     AND a.action IN('schedule.version.published','schedule.override.applied','schedule.assignment.revoked')
     AND (a.record_id=e.aggregate_id AND a.record_version=e.aggregate_version OR a.details->>'schedule_version'=e.aggregate_version::text)
    ;
  END IF;
  IF actual_actor IS NULL THEN RAISE EXCEPTION 'Source actor unavailable' USING ERRCODE='BM422'; END IF;
  target:=e.aggregate_id; target_type_name:=e.aggregate_type;
  CASE e.event_type
   WHEN 'advance.changed.v1' THEN kind_name:='advance'; target:=(e.payload->>'advance_id')::uuid;
   WHEN 'candidate.attention.v1' THEN kind_name:='source_failure';
   WHEN 'pnc.report.posted.v1' THEN kind_name:='import';
   WHEN 'pnc.reconciliation.completed.v1' THEN IF e.payload->>'status' IN('mismatch','needs_attention') THEN kind_name:='pnc_issue'; END IF;
   WHEN 'report.revision.published.v1' THEN kind_name:='report_revision';
   WHEN 'schedule.published.v1' THEN kind_name:='schedule_change';
   WHEN 'operation.changed.v1' THEN
    IF e.payload->>'previous_version' IS NOT NULL AND e.aggregate_type IN('payout','safe_drop','fuel','ebt','lottery') THEN kind_name:='correction'; END IF;
    IF kind_name IS NULL AND e.aggregate_type IN('payout','safe_drop') AND EXISTS(SELECT 1 FROM bm.operation_records r WHERE r.tenant_id=e.tenant_id AND r.id=e.aggregate_id AND r.source_kind='validated_import') THEN kind_name:='import'; END IF;
   ELSE NULL;
  END CASE;
  -- One canonical notice per event/recipient. A live Fuel mismatch is the
  -- actionable notice when that same event also represents a correction.
  IF e.event_type='operation.changed.v1' AND e.aggregate_type='fuel' AND bm.notification_fuel_mismatch(e.tenant_id,e.aggregate_id) THEN
   kind_name:='fuel_issue';
  END IF;
  IF kind_name IS NOT NULL THEN PERFORM bm.notification_fanout(e.tenant_id,e.location_id,'event:'||e.id::text,e.id,kind_name,target_type_name,target,actual_actor); END IF;
  INSERT INTO bm.consumer_effects(tenant_id,consumer,event_id,effect) VALUES(e.tenant_id,'notifications-v1',e.id,jsonb_build_object('handled',true)) ON CONFLICT DO NOTHING;
  UPDATE bm.outbox_deliveries SET status='processed',processed_at=clock_timestamp(),attempt_count=attempt_count+1 WHERE tenant_id=d.tenant_id AND event_id=d.event_id AND consumer=d.consumer;
  RETURN jsonb_build_object('status','processed');
 EXCEPTION WHEN OTHERS THEN
  UPDATE bm.outbox_deliveries SET attempt_count=attempt_count+1,status=CASE WHEN attempt_count+1>=max_attempts THEN 'quarantined' ELSE 'retryable' END,
   available_at=clock_timestamp()+make_interval(secs=>power(2,attempt_count+1)::integer),last_error='NOTIFICATION_PROCESSING_FAILED',
   quarantined_at=CASE WHEN attempt_count+1>=max_attempts THEN clock_timestamp() ELSE NULL END
   WHERE tenant_id=d.tenant_id AND event_id=d.event_id AND consumer=d.consumer RETURNING status INTO kind_name;
  RETURN jsonb_build_object('status',kind_name);
 END;
END $$;

ALTER FUNCTION bm.notification_process_event() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_process_event() FROM PUBLIC,bm_app;
GRANT EXECUTE ON FUNCTION bm.notification_process_event() TO bm_worker;

-- Keep every inbox/attempt/accepted/unknown fact. Suppress only queued duplicate
-- intents from the earlier dual-kind rule. An already attempted send wins over
-- a queued duplicate; no exactly-once historical transport claim is inferred.
SET LOCAL ROLE bm_queue_executor;
WITH ranked AS (
 SELECT d.tenant_id,d.id,row_number() OVER (
  PARTITION BY i.tenant_id,i.recipient_id,i.event_id,d.channel,d.subscription_id
  ORDER BY CASE WHEN d.status IN('accepted','attempted','unknown') THEN 0 WHEN d.status='queued' THEN 1 ELSE 2 END,
   (i.kind='fuel_issue') DESC,d.available_at,d.id) position
 FROM bm.notification_dispatches d JOIN bm.notification_inbox i ON i.tenant_id=d.tenant_id AND i.id=d.notification_id
 WHERE i.event_id IS NOT NULL
)
UPDATE bm.notification_dispatches d SET status='suppressed',outcome_code='DUPLICATE_SOURCE'
 FROM ranked r WHERE r.tenant_id=d.tenant_id AND r.id=d.id AND r.position>1 AND d.status='queued';
RESET ROLE;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
