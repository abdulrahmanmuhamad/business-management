-- BM-026 / MG-07. References only; original monetary/source history stays authoritative.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.notification_inbox (
 tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 sequence bigint NOT NULL CHECK(sequence>0), recipient_id uuid NOT NULL,
 location_id uuid NOT NULL, source_key text NOT NULL, event_id uuid,
 kind text NOT NULL CHECK(kind IN('correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure','schedule_change','import')),
 target_type text NOT NULL, target_id uuid NOT NULL, actor jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), read boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,recipient_id,source_key), UNIQUE(tenant_id,recipient_id,sequence),
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES bm.tenant_memberships(tenant_id,id),
 FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id),
 FOREIGN KEY(tenant_id,event_id) REFERENCES bm.outbox_events(tenant_id,id)
);
CREATE INDEX notification_personal_page ON bm.notification_inbox(tenant_id,recipient_id,sequence DESC);
CREATE INDEX notification_outbox_available ON bm.outbox_deliveries(available_at,event_id) WHERE consumer='notifications-v1' AND status IN('pending','retryable');
CREATE TABLE bm.notification_preferences (
 tenant_id uuid NOT NULL, recipient_id uuid NOT NULL, version integer NOT NULL DEFAULT 1 CHECK(version>0),
 push_opt_in boolean NOT NULL DEFAULT false, email_fallback boolean NOT NULL DEFAULT true,
 PRIMARY KEY(tenant_id,recipient_id), FOREIGN KEY(tenant_id,recipient_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE TABLE bm.notification_subscriptions (
 tenant_id uuid NOT NULL, recipient_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 endpoint text NOT NULL CHECK(length(endpoint) BETWEEN 1 AND 2048),
 p256dh text NOT NULL CHECK(length(p256dh) BETWEEN 80 AND 100), auth text NOT NULL CHECK(length(auth) BETWEEN 20 AND 30),
 session_id uuid REFERENCES bm_auth.sessions(id) ON DELETE SET NULL,
 active boolean NOT NULL DEFAULT true, PRIMARY KEY(tenant_id,id), UNIQUE(endpoint),
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES bm.tenant_memberships(tenant_id,id)
);
CREATE TABLE bm.notification_dispatches (
 tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), notification_id uuid NOT NULL,
 channel text NOT NULL CHECK(channel IN('push','email')), subscription_id uuid,
 status text NOT NULL DEFAULT 'queued' CHECK(status IN('queued','attempted','accepted','unknown','failed','suppressed')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 3),
 available_at timestamptz NOT NULL DEFAULT clock_timestamp(), lease_token uuid, lease_expires_at timestamptz,
 worker_principal text, outcome_code text, PRIMARY KEY(tenant_id,id),
 UNIQUE NULLS NOT DISTINCT(tenant_id,notification_id,channel,subscription_id),
 FOREIGN KEY(tenant_id,notification_id) REFERENCES bm.notification_inbox(tenant_id,id),
 FOREIGN KEY(tenant_id,subscription_id) REFERENCES bm.notification_subscriptions(tenant_id,id)
);
CREATE INDEX notification_dispatch_available ON bm.notification_dispatches(available_at,id) WHERE status IN('queued','attempted');
CREATE INDEX notification_dispatch_terminal ON bm.notification_dispatches(id) WHERE status IN('unknown','failed');
CREATE TABLE bm.notification_attempts (
 tenant_id uuid NOT NULL, dispatch_id uuid NOT NULL, attempt integer NOT NULL,
 lease_token uuid NOT NULL, worker_principal text NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(), outcome text NOT NULL DEFAULT 'attempted',
 PRIMARY KEY(tenant_id,dispatch_id,attempt), FOREIGN KEY(tenant_id,dispatch_id) REFERENCES bm.notification_dispatches(tenant_id,id)
);
CREATE TABLE bm.notification_void_summaries (
 tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL,
 business_day_id uuid NOT NULL, version integer NOT NULL, report_id uuid, sales_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), PRIMARY KEY(tenant_id,id),
 UNIQUE(tenant_id,business_day_id,version),
 FOREIGN KEY(tenant_id,location_id,business_day_id) REFERENCES bm.business_days(tenant_id,location_id,id),
 FOREIGN KEY(tenant_id,location_id,report_id) REFERENCES bm.pos_reports(tenant_id,location_id,id),
 FOREIGN KEY(tenant_id,location_id,sales_id) REFERENCES bm.evidenced_sales(tenant_id,location_id,id)
);
CREATE TABLE bm.notification_calendars (
 tenant_id uuid NOT NULL, location_id uuid NOT NULL, next_date date NOT NULL,
 PRIMARY KEY(tenant_id,location_id), FOREIGN KEY(tenant_id,location_id) REFERENCES bm.locations(tenant_id,id)
);
CREATE TABLE bm.notification_void_dirty (
 tenant_id uuid NOT NULL, business_day_id uuid NOT NULL, available_at timestamptz NOT NULL,
 PRIMARY KEY(tenant_id,business_day_id), FOREIGN KEY(tenant_id,business_day_id) REFERENCES bm.business_days(tenant_id,id)
);
CREATE INDEX notification_void_due ON bm.notification_void_dirty(available_at,business_day_id);
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE ON bm.notification_void_summaries FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();
DO $rls$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['notification_inbox','notification_preferences','notification_subscriptions','notification_dispatches','notification_attempts','notification_void_summaries','notification_calendars','notification_void_dirty'] LOOP
  EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING(true) WITH CHECK(true)',t);
  EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC,bm_app,bm_worker',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON bm.%I TO bm_queue_executor',t);
 END LOOP;
END $rls$;
GRANT DELETE ON bm.notification_void_dirty TO bm_queue_executor;

-- Resolve a single grant chain at the exact location. Never union fields/actions.
CREATE FUNCTION bm.notification_feature_allowed(tenant uuid,member uuid,loc uuid,feature_name text,required_fields text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 WITH RECURSIVE candidate AS (
  SELECT p.*,m.role,m.protected_primary FROM bm.permission_grants p JOIN bm.tenant_memberships m
   ON m.tenant_id=p.tenant_id AND m.id=p.membership_id JOIN bm_auth.users u ON u.id=m.user_id AND u.status='active'
  WHERE p.tenant_id=tenant AND m.status='active' AND p.feature=feature_name AND p.revoked_at IS NULL
   AND p.starts_at<=statement_timestamp() AND (p.ends_at IS NULL OR p.ends_at>statement_timestamp())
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
  AND 'view'=ANY(actions) AND ('*'=ANY(fields) OR required_fields<@fields))
$$;

CREATE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m record; advance_row record; r record;
BEGIN
 PERFORM set_config('app.tenant_id',n.tenant_id::text,true);
 SELECT t.* INTO m FROM bm.tenant_memberships t JOIN bm_auth.users u ON u.id=t.user_id AND u.status='active'
 WHERE t.tenant_id=n.tenant_id AND t.id=n.recipient_id AND t.status='active';
 IF NOT FOUND OR NOT bm.location_active_at(n.tenant_id,n.location_id,statement_timestamp()) THEN RETURN false; END IF;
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

CREATE FUNCTION bm.notification_context(sid uuid) RETURNS TABLE(tenant_id uuid,actor_id uuid,membership_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record;
BEGIN
 SELECT * INTO ctx FROM bm.resolve_schedule_session(sid,NULL);
 IF NOT FOUND OR ctx.support_grant_id IS NOT NULL OR ctx.membership_id IS NULL THEN RAISE EXCEPTION 'Inbox unavailable' USING ERRCODE='BM404'; END IF;
 RETURN QUERY SELECT ctx.tenant_id,ctx.actor_id,ctx.membership_id;
END $$;

CREATE FUNCTION bm.notification_project(n bm.notification_inbox) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object('id',n.id,'created_at',bm.operations_utc_text(n.created_at),'kind',n.kind,
 'title',CASE n.kind WHEN 'advance' THEN 'Private advance update' WHEN 'correction' THEN 'An entry was corrected' WHEN 'import' THEN 'An imported source is available'
 WHEN 'void_summary' THEN 'End-of-day Void summary' WHEN 'pnc_issue' THEN 'PNC comparison needs attention'
 WHEN 'fuel_issue' THEN 'Fuel worksheet needs attention' WHEN 'report_revision' THEN 'Report revision available'
 WHEN 'schedule_change' THEN 'Schedule updated' ELSE 'Source needs attention' END,'read',n.read,'target_id',n.target_id)
$$;

CREATE FUNCTION bm.notification_queue(n bm.notification_inbox) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE p bm.notification_preferences%ROWTYPE; s record; push_count integer:=0;
BEGIN
 IF NOT bm.notification_allowed(n) THEN RETURN; END IF;
 SELECT * INTO p FROM bm.notification_preferences WHERE tenant_id=n.tenant_id AND recipient_id=n.recipient_id;
 IF p.push_opt_in THEN
  FOR s IN SELECT t.id FROM bm.notification_subscriptions t JOIN bm_auth.sessions x ON x.id=t.session_id
   WHERE t.tenant_id=n.tenant_id AND t.recipient_id=n.recipient_id AND t.active AND x.expires_at>clock_timestamp()
    AND x.selected_tenant_id=n.tenant_id AND x.selected_support_grant_id IS NULL LOOP
   INSERT INTO bm.notification_dispatches(tenant_id,notification_id,channel,subscription_id) VALUES(n.tenant_id,n.id,'push',s.id) ON CONFLICT DO NOTHING;
   push_count:=push_count+1;
  END LOOP;
 END IF;
 -- Proposed default: important events fall back immediately when no usable push
 -- exists; failed/unknown push falls back at settlement. Owner routing is mandatory.
 IF push_count=0 AND n.kind<>'schedule_change' AND (COALESCE(p.email_fallback,true) OR EXISTS(
  SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id AND m.role='primary_owner')) THEN
  INSERT INTO bm.notification_dispatches(tenant_id,notification_id,channel) VALUES(n.tenant_id,n.id,'email') ON CONFLICT DO NOTHING;
 END IF;
END $$;

CREATE FUNCTION bm.notification_fanout(tenant uuid,loc uuid,source text,event uuid,kind_name text,target_type_name text,target uuid,actor_value jsonb)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE m record; n bm.notification_inbox%ROWTYPE;
BEGIN
 FOR m IN SELECT id FROM bm.tenant_memberships WHERE tenant_id=tenant AND status='active' ORDER BY id LOOP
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

CREATE FUNCTION bm.notification_outbox_enqueue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.schema_version=1 AND NEW.location_id IS NOT NULL AND NEW.event_type IN(
 'operation.changed.v1','advance.changed.v1','candidate.attention.v1','pnc.report.posted.v1','pnc.reconciliation.completed.v1','report.revision.published.v1','schedule.published.v1') THEN
  IF NEW.event_type<>'operation.changed.v1' OR NEW.payload->>'previous_version' IS NOT NULL OR NEW.aggregate_type='fuel'
   OR EXISTS(SELECT 1 FROM bm.operation_records r WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.aggregate_id AND r.source_kind='validated_import') THEN
   INSERT INTO bm.outbox_deliveries(tenant_id,event_id,consumer) VALUES(NEW.tenant_id,NEW.id,'notifications-v1') ON CONFLICT DO NOTHING;
  END IF;
 END IF; RETURN NEW;
END $$;
CREATE TRIGGER notification_outbox_enqueue AFTER INSERT ON bm.outbox_events FOR EACH ROW EXECUTE FUNCTION bm.notification_outbox_enqueue();
-- No historical resubscription/backfill: only committed post-activation events.

-- Earlier request code emitted an abbreviated advance payload. Normalize only
-- new events to the canonical private reference contract, using immutable actor
-- revision identity and authoritative state. Historical events are not rewritten.
CREATE FUNCTION bm.notification_advance_envelope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a record; r record; projection jsonb;
BEGIN
 IF NEW.event_type<>'advance.changed.v1' THEN RETURN NEW; END IF;
 PERFORM set_config('app.tenant_id',NEW.tenant_id::text,true);
 SELECT * INTO STRICT a FROM bm.payroll_advances WHERE tenant_id=NEW.tenant_id AND id=NEW.aggregate_id AND location_id=NEW.location_id;
 SELECT * INTO STRICT r FROM bm.payroll_advance_revisions WHERE tenant_id=NEW.tenant_id AND advance_id=a.id AND version=NEW.aggregate_version;
 IF NEW.actor->>'id' IS DISTINCT FROM r.actor_user_id::text THEN RAISE EXCEPTION 'Advance actor mismatch' USING ERRCODE='BM422'; END IF;
 projection:=bm.payroll_project_advance(NEW.tenant_id,a.id);
 NEW.payload:=jsonb_build_object('advance_id',a.id,'version',r.version,'subject_membership_id',a.subject_membership_id,
  'state',a.state,'payment_status',projection->>'payment_status','employee_location_id',a.employee_location_assignment_id);
 RETURN NEW;
END $$;
CREATE TRIGGER notification_advance_envelope BEFORE INSERT ON bm.outbox_events FOR EACH ROW EXECUTE FUNCTION bm.notification_advance_envelope();

CREATE FUNCTION bm.notification_advance_event() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE a record;
BEGIN
 IF NEW.action='requested' THEN RETURN NEW; END IF; -- existing producer owns request event
 SELECT * INTO a FROM bm.payroll_advances WHERE tenant_id=NEW.tenant_id AND id=NEW.advance_id;
 INSERT INTO bm.outbox_events(tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload)
 VALUES(NEW.tenant_id,gen_random_uuid(),a.location_id,'payroll_advance',a.id,NEW.version,'advance.changed.v1',1,
  jsonb_build_object('id',NEW.actor_user_id,'kind',NEW.actor_kind),NEW.id,jsonb_build_object('advance_id',a.id,'change',NEW.action));
 RETURN NEW;
END $$;
CREATE TRIGGER notification_advance_event AFTER INSERT ON bm.payroll_advance_revisions FOR EACH ROW EXECUTE FUNCTION bm.notification_advance_event();

CREATE FUNCTION bm.notification_fuel_mismatch(tenant uuid,record uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE w record; coverage record; opening numeric; sold numeric; closing numeric; delivered numeric;
BEGIN
 SELECT * INTO w FROM bm.fuel_worksheets f WHERE f.tenant_id=tenant AND (f.id=record OR f.id=(SELECT c.worksheet_id FROM bm.fuel_contributions c WHERE c.tenant_id=tenant AND c.id=record)
  OR f.id=(SELECT c.worksheet_id FROM bm.fuel_coverage_revisions c WHERE c.tenant_id=tenant AND c.id=record));
 IF NOT FOUND THEN RETURN false; END IF;
 SELECT * INTO coverage FROM bm.fuel_coverage_revisions f WHERE f.tenant_id=tenant AND f.worksheet_id=w.id ORDER BY f.version DESC LIMIT 1;
 IF NOT FOUND OR coverage.delivery_version<>w.delivery_version THEN RETURN false; END IF;
 SELECT max(r.gallons) FILTER(WHERE c.kind='opening'),max(r.gallons) FILTER(WHERE c.kind='sold'),max(r.gallons) FILTER(WHERE c.kind='closing'),
  COALESCE(sum(r.gallons) FILTER(WHERE c.kind='delivery'),0) INTO opening,sold,closing,delivered
 FROM bm.fuel_contributions c JOIN bm.fuel_revisions r ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id AND r.version=c.version
 WHERE c.tenant_id=tenant AND c.worksheet_id=w.id AND c.status='active';
 RETURN COALESCE(closing-(opening+delivered-sold)<>0,false);
END $$;

CREATE FUNCTION bm.notification_process_event() RETURNS jsonb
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
  IF kind_name IS NOT NULL THEN PERFORM bm.notification_fanout(e.tenant_id,e.location_id,'event:'||e.id::text,e.id,kind_name,target_type_name,target,actual_actor); END IF;
  IF e.event_type='operation.changed.v1' AND e.aggregate_type='fuel' AND bm.notification_fuel_mismatch(e.tenant_id,e.aggregate_id) THEN
   PERFORM bm.notification_fanout(e.tenant_id,e.location_id,'fuel-issue:'||e.id::text,e.id,'fuel_issue','fuel',e.aggregate_id,actual_actor);
  END IF;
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

CREATE FUNCTION bm.notification_list(sid uuid,after_id uuid,page_snapshot bigint,page_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; n bm.notification_inbox%ROWTYPE; items jsonb:='[]'; watermark bigint; last_sequence bigint; last_id uuid; more boolean:=false; unread integer;
BEGIN
 IF page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid limit' USING ERRCODE='BM422'; END IF;
 SELECT * INTO ctx FROM bm.notification_context(sid);
 PERFORM pg_advisory_xact_lock(hashtextextended('inbox:'||ctx.membership_id::text,0));
 SELECT COALESCE(max(sequence),0) INTO watermark FROM bm.notification_inbox WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id;
 watermark:=COALESCE(page_snapshot,watermark);
 IF watermark<0 THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='BM422'; END IF;
 IF after_id IS NOT NULL THEN
  SELECT sequence INTO last_sequence FROM bm.notification_inbox WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id AND id=after_id AND sequence<=watermark;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE='BM422'; END IF;
 END IF;
 FOR n IN SELECT * FROM bm.notification_inbox i WHERE i.tenant_id=ctx.tenant_id AND i.recipient_id=ctx.membership_id
  AND i.sequence<=watermark AND (last_sequence IS NULL OR i.sequence<last_sequence) AND bm.notification_allowed(i)
  ORDER BY i.sequence DESC LIMIT page_limit+1 LOOP
  IF jsonb_array_length(items)=page_limit THEN more:=true; EXIT; END IF;
  items:=items||jsonb_build_array(bm.notification_project(n)); last_id:=n.id;
 END LOOP;
 SELECT count(*) INTO unread FROM(SELECT 1 FROM bm.notification_inbox i WHERE i.tenant_id=ctx.tenant_id AND i.recipient_id=ctx.membership_id AND NOT i.read AND bm.notification_allowed(i) LIMIT 100) x;
 RETURN jsonb_build_object('items',items,'next_id',CASE WHEN more THEN last_id ELSE NULL END,'snapshot',watermark::text,'unread_count',unread,'unread_capped',unread=100);
END $$;

CREATE FUNCTION bm.notification_detail(sid uuid,notification uuid,read_state boolean DEFAULT NULL) RETURNS jsonb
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
  SELECT d.* INTO day FROM bm.business_days d JOIN bm.operation_records r ON r.tenant_id=d.tenant_id AND r.current_business_day_id=d.id
   WHERE r.tenant_id=n.tenant_id AND r.id=n.target_id;
  IF FOUND THEN result:=jsonb_set(result,'{href}',to_jsonb('/operations?location='||n.location_id::text||'&date='||day.business_date::text||'&module=cash')); END IF;
 END IF;
 PERFORM bm.notification_context(sid);
 IF NOT bm.notification_allowed(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE='BM404'; END IF;
 RETURN result;
END $$;

CREATE FUNCTION bm.notification_preferences_command(sid uuid,command jsonb,command_key text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; p bm.notification_preferences%ROWTYPE; replay record; result jsonb;
BEGIN
 SELECT * INTO ctx FROM bm.notification_context(sid);
 INSERT INTO bm.notification_preferences(tenant_id,recipient_id) VALUES(ctx.tenant_id,ctx.membership_id) ON CONFLICT DO NOTHING;
 SELECT * INTO p FROM bm.notification_preferences WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id FOR UPDATE;
 IF command IS NOT NULL THEN
  IF jsonb_typeof(command)<>'object' OR command-ARRAY['expected_version','push_opt_in','email_fallback']<>'{}'::jsonb
   OR jsonb_typeof(command->'expected_version') IS DISTINCT FROM 'number' OR jsonb_typeof(command->'push_opt_in') IS DISTINCT FROM 'boolean'
   OR jsonb_typeof(command->'email_fallback') IS DISTINCT FROM 'boolean' THEN RAISE EXCEPTION 'Invalid preferences' USING ERRCODE='BM422'; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(ctx.tenant_id,ctx.actor_id,'notifications.preferences',command_key,command);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF (command->>'expected_version')::integer<>p.version THEN RAISE EXCEPTION 'Preferences changed' USING ERRCODE='BM409'; END IF;
  UPDATE bm.notification_preferences SET version=version+1,push_opt_in=(command->>'push_opt_in')::boolean,email_fallback=(command->>'email_fallback')::boolean
   WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id RETURNING * INTO p;
 END IF;
 result:=jsonb_build_object('version',p.version,'push_opt_in',p.push_opt_in,'email_fallback',p.email_fallback);
 IF command IS NOT NULL THEN PERFORM bm.complete_operations_command(ctx.tenant_id,ctx.actor_id,'notifications.preferences',command_key,result); END IF;
 RETURN result;
END $$;

CREATE FUNCTION bm.notification_subscription(sid uuid,command jsonb,remove boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; endpoint_value text:=command->>'endpoint'; count_active integer;
BEGIN
 SELECT * INTO ctx FROM bm.notification_context(sid);
 IF endpoint_value IS NULL OR length(endpoint_value)>2048 OR endpoint_value !~ '^https://[^/@[:space:]]+/' THEN RAISE EXCEPTION 'Invalid subscription' USING ERRCODE='BM422'; END IF;
 IF remove THEN
  UPDATE bm.notification_subscriptions SET active=false WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id AND endpoint=endpoint_value;
 ELSE
  IF command-ARRAY['endpoint','p256dh','auth']<>'{}'::jsonb OR command->>'p256dh' !~ '^[A-Za-z0-9_-]{87}$' OR command->>'auth' !~ '^[A-Za-z0-9_-]{22}$'
   OR command->>'p256dh' IS NULL OR command->>'auth' IS NULL THEN RAISE EXCEPTION 'Invalid subscription' USING ERRCODE='BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('push:'||endpoint_value,0));
  IF EXISTS(SELECT 1 FROM bm.notification_subscriptions WHERE endpoint=endpoint_value AND (tenant_id<>ctx.tenant_id OR recipient_id<>ctx.membership_id)) THEN
   RAISE EXCEPTION 'Subscription unavailable; unsubscribe this browser before switching accounts' USING ERRCODE='BM409';
  END IF;
  SELECT count(*) INTO count_active FROM bm.notification_subscriptions WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id AND active;
  IF count_active>=10 AND NOT EXISTS(SELECT 1 FROM bm.notification_subscriptions WHERE tenant_id=ctx.tenant_id AND recipient_id=ctx.membership_id AND endpoint=endpoint_value) THEN RAISE EXCEPTION 'Subscription limit' USING ERRCODE='BM422'; END IF;
  INSERT INTO bm.notification_subscriptions(tenant_id,recipient_id,endpoint,p256dh,auth,session_id) VALUES(ctx.tenant_id,ctx.membership_id,endpoint_value,command->>'p256dh',command->>'auth',sid)
   ON CONFLICT(endpoint) DO UPDATE SET active=true,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,session_id=EXCLUDED.session_id;
 END IF;
 RETURN jsonb_build_object('active',NOT remove);
END $$;

-- Snapshot existing calendars at activation. Do not fabricate historical dates.
INSERT INTO bm.notification_calendars(tenant_id,location_id,next_date)
 SELECT tenant_id,id,((clock_timestamp() AT TIME ZONE timezone)-(business_day_cutoff-time '00:00'))::date-1 FROM bm.locations;
CREATE FUNCTION bm.notification_calendar_init() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO bm.notification_calendars VALUES(NEW.tenant_id,NEW.id,((clock_timestamp() AT TIME ZONE NEW.timezone)-(NEW.business_day_cutoff-time '00:00'))::date);
 RETURN NEW;
END $$;
CREATE TRIGGER notification_calendar_init AFTER INSERT ON bm.locations FOR EACH ROW EXECUTE FUNCTION bm.notification_calendar_init();

CREATE FUNCTION bm.notification_void_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO bm.notification_void_dirty(tenant_id,business_day_id,available_at)
  SELECT d.tenant_id,d.id,d.ends_at FROM bm.business_days d WHERE d.tenant_id=NEW.tenant_id AND d.id=NEW.business_day_id
  ON CONFLICT(tenant_id,business_day_id) DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_void_changed AFTER INSERT OR UPDATE OF is_current ON bm.pos_reports FOR EACH ROW EXECUTE FUNCTION bm.notification_void_changed();
CREATE TRIGGER notification_void_changed AFTER INSERT ON bm.evidenced_sales FOR EACH ROW EXECUTE FUNCTION bm.notification_void_changed();
CREATE FUNCTION bm.notification_business_day_init() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 INSERT INTO bm.notification_void_dirty VALUES(NEW.tenant_id,NEW.id,NEW.ends_at) ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER notification_business_day_init AFTER INSERT ON bm.business_days FOR EACH ROW EXECUTE FUNCTION bm.notification_business_day_init();
INSERT INTO bm.notification_void_dirty SELECT tenant_id,id,ends_at FROM bm.business_days WHERE ends_at>=clock_timestamp() ON CONFLICT DO NOTHING;

CREATE FUNCTION bm.notification_schedule_void() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c record; dirty record; day record; r record; sale record; prior record; summary_id uuid;
BEGIN
 PERFORM bm.queue_worker_principal();
 -- One calendar step per call; persisted next_date makes downtime catch-up bounded.
 SELECT s.* INTO c FROM bm.notification_calendars s JOIN bm.locations l ON l.tenant_id=s.tenant_id AND l.id=s.location_id
  WHERE (s.next_date<((clock_timestamp() AT TIME ZONE l.timezone)-(l.business_day_cutoff-time '00:00'))::date
   OR EXISTS(SELECT 1 FROM bm.business_days d WHERE d.tenant_id=s.tenant_id AND d.location_id=s.location_id AND d.business_date=s.next_date AND d.ends_at<=clock_timestamp()))
   AND bm.location_active_at(l.tenant_id,l.id,clock_timestamp()) ORDER BY s.next_date,s.location_id LIMIT 1 FOR UPDATE OF s SKIP LOCKED;
 IF FOUND THEN
  PERFORM set_config('app.tenant_id',c.tenant_id::text,true);
  SELECT * INTO day FROM bm.operations_business_day_for_date(c.tenant_id,c.location_id,c.next_date,true);
  IF day.ends_at<=clock_timestamp() THEN
   INSERT INTO bm.notification_void_dirty VALUES(day.tenant_id,day.id,day.ends_at) ON CONFLICT DO NOTHING;
   UPDATE bm.notification_calendars SET next_date=next_date+1 WHERE tenant_id=c.tenant_id AND location_id=c.location_id;
  END IF;
 END IF;
 -- Dirty references are queued atomically by source mutations; no history scan.
 SELECT * INTO dirty FROM bm.notification_void_dirty q WHERE q.available_at<=clock_timestamp()
  ORDER BY q.available_at,q.business_day_id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
 PERFORM set_config('app.tenant_id',dirty.tenant_id::text,true);
 SELECT * INTO STRICT day FROM bm.business_days d WHERE d.tenant_id=dirty.tenant_id AND d.id=dirty.business_day_id;
 SELECT * INTO r FROM bm.pos_reports p WHERE p.tenant_id=day.tenant_id AND p.location_id=day.location_id AND p.business_date=day.business_date AND p.is_current;
 SELECT * INTO sale FROM bm.evidenced_sales e WHERE e.tenant_id=day.tenant_id AND e.report_id=r.id;
 SELECT * INTO prior FROM bm.notification_void_summaries s WHERE s.tenant_id=day.tenant_id AND s.business_day_id=day.id ORDER BY version DESC LIMIT 1;
 DELETE FROM bm.notification_void_dirty WHERE tenant_id=dirty.tenant_id AND business_day_id=dirty.business_day_id;
 IF prior.id IS NOT NULL AND prior.report_id IS NOT DISTINCT FROM r.id AND prior.sales_id IS NOT DISTINCT FROM sale.id THEN RETURN jsonb_build_object('status','processed'); END IF;
 INSERT INTO bm.notification_void_summaries(tenant_id,location_id,business_day_id,version,report_id,sales_id)
 VALUES(day.tenant_id,day.location_id,day.id,COALESCE(prior.version,0)+1,r.id,sale.id) RETURNING id INTO summary_id;
 PERFORM bm.notification_fanout(day.tenant_id,day.location_id,'void:'||summary_id::text,NULL,'void_summary','void_summary',summary_id,jsonb_build_object('kind','service','service','notifications-v1'));
 RETURN jsonb_build_object('status','processed');
END $$;

CREATE FUNCTION bm.notification_dispatch_claim() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); d bm.notification_dispatches%ROWTYPE; n bm.notification_inbox%ROWTYPE; s bm.notification_subscriptions%ROWTYPE; email_value text; pref record;
BEGIN
 SELECT * INTO d FROM bm.notification_dispatches q WHERE q.status IN('queued','attempted') AND q.available_at<=clock_timestamp()
  AND (q.status='queued' OR q.lease_expires_at<=clock_timestamp()) ORDER BY q.available_at,q.id LIMIT 1 FOR UPDATE SKIP LOCKED;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
 SELECT * INTO STRICT n FROM bm.notification_inbox WHERE tenant_id=d.tenant_id AND id=d.notification_id;
 IF d.status='attempted' THEN
  UPDATE bm.notification_attempts SET outcome='unknown' WHERE tenant_id=d.tenant_id AND dispatch_id=d.id AND attempt=d.attempts;
  UPDATE bm.notification_dispatches SET status='unknown',outcome_code='ACK_UNCERTAIN' WHERE tenant_id=d.tenant_id AND id=d.id;
  IF d.channel='push' THEN PERFORM bm.notification_email_fallback(n); END IF;
  RETURN jsonb_build_object('status','unknown'); -- Never blindly resend an uncertain send.
 END IF;
 SELECT * INTO pref FROM bm.notification_preferences WHERE tenant_id=n.tenant_id AND recipient_id=n.recipient_id;
 IF NOT bm.notification_allowed(n) OR d.channel='push' AND COALESCE(pref.push_opt_in,false)=false
  OR d.channel='email' AND COALESCE(pref.email_fallback,true)=false AND NOT EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id AND m.role='primary_owner') THEN
  UPDATE bm.notification_dispatches SET status='suppressed',outcome_code='AUTHORITY_OR_PREFERENCE' WHERE tenant_id=d.tenant_id AND id=d.id;
  RETURN jsonb_build_object('status','suppressed');
 END IF;
 IF d.channel='push' THEN
  SELECT t.* INTO s FROM bm.notification_subscriptions t JOIN bm_auth.sessions x ON x.id=t.session_id AND x.expires_at>clock_timestamp()
   JOIN bm.tenant_memberships m ON m.tenant_id=t.tenant_id AND m.id=t.recipient_id AND x.user_id=m.user_id
   WHERE t.tenant_id=d.tenant_id AND t.id=d.subscription_id AND t.active AND x.selected_tenant_id=d.tenant_id AND x.selected_support_grant_id IS NULL;
  IF NOT FOUND THEN
   UPDATE bm.notification_dispatches SET status='suppressed',outcome_code='SUBSCRIPTION_UNAVAILABLE' WHERE tenant_id=d.tenant_id AND id=d.id;
   PERFORM bm.notification_email_fallback(n); RETURN jsonb_build_object('status','suppressed');
  END IF;
 ELSE SELECT u.email INTO email_value FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id=m.user_id WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id; END IF;
 UPDATE bm.notification_dispatches SET status='attempted',attempts=attempts+1,lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '60 seconds',worker_principal=principal
  WHERE tenant_id=d.tenant_id AND id=d.id RETURNING * INTO d;
 INSERT INTO bm.notification_attempts(tenant_id,dispatch_id,attempt,lease_token,worker_principal) VALUES(d.tenant_id,d.id,d.attempts,d.lease_token,principal);
 RETURN jsonb_build_object('status','claimed','id',d.id,'token',d.lease_token,'channel',d.channel,'email',email_value,
  'subscription',CASE WHEN d.channel='push' THEN jsonb_build_object('endpoint',s.endpoint,'keys',jsonb_build_object('p256dh',s.p256dh,'auth',s.auth)) ELSE NULL END);
END $$;

CREATE FUNCTION bm.notification_email_fallback(n bm.notification_inbox) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF n.kind<>'schedule_change' AND bm.notification_allowed(n) AND (COALESCE((SELECT email_fallback FROM bm.notification_preferences WHERE tenant_id=n.tenant_id AND recipient_id=n.recipient_id),true)
  OR EXISTS(SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id=n.tenant_id AND m.id=n.recipient_id AND m.role='primary_owner')) THEN
 INSERT INTO bm.notification_dispatches(tenant_id,notification_id,channel) VALUES(n.tenant_id,n.id,'email') ON CONFLICT DO NOTHING; END IF;
END $$;

CREATE FUNCTION bm.notification_dispatch_settle(dispatch uuid,token uuid,outcome text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE principal text:=bm.queue_worker_principal(); d bm.notification_dispatches%ROWTYPE; n bm.notification_inbox%ROWTYPE; state text;
BEGIN
 IF outcome IS NULL OR outcome NOT IN('accepted','retryable','invalid_endpoint','unknown','unconfigured') THEN RAISE EXCEPTION 'Invalid outcome' USING ERRCODE='BM422'; END IF;
 SELECT * INTO d FROM bm.notification_dispatches WHERE id=dispatch AND lease_token=token AND worker_principal=principal FOR UPDATE;
 IF NOT FOUND THEN RETURN false; END IF;
 IF d.status<>'attempted' THEN RETURN d.outcome_code=outcome; END IF;
 IF d.lease_expires_at<=clock_timestamp() THEN RETURN false; END IF;
 state:=CASE WHEN outcome='accepted' THEN 'accepted' WHEN outcome='unknown' THEN 'unknown' WHEN outcome='retryable' AND d.attempts<3 THEN 'queued' ELSE 'failed' END;
 UPDATE bm.notification_attempts SET outcome=notification_dispatch_settle.outcome WHERE tenant_id=d.tenant_id AND dispatch_id=d.id AND attempt=d.attempts;
 UPDATE bm.notification_dispatches SET status=state,outcome_code=outcome,available_at=clock_timestamp()+make_interval(secs=>power(2,d.attempts)::integer)
  WHERE tenant_id=d.tenant_id AND id=d.id;
 IF outcome='invalid_endpoint' THEN UPDATE bm.notification_subscriptions SET active=false WHERE tenant_id=d.tenant_id AND id=d.subscription_id; END IF;
 IF d.channel='push' AND state IN('unknown','failed') THEN
  SELECT * INTO n FROM bm.notification_inbox WHERE tenant_id=d.tenant_id AND id=d.notification_id; PERFORM bm.notification_email_fallback(n);
 END IF;
 RETURN true;
END $$;

CREATE FUNCTION bm.notification_dispatch_healthy() RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 PERFORM bm.queue_worker_principal();
 RETURN NOT EXISTS(SELECT 1 FROM bm.notification_dispatches WHERE status IN('unknown','failed'))
  AND NOT EXISTS(SELECT 1 FROM bm.outbox_deliveries WHERE consumer='notifications-v1' AND status='quarantined');
END $$;

DO $acl$ DECLARE f record; BEGIN
 FOR f IN SELECT p.oid::regprocedure AS signature FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='bm' AND p.proname LIKE 'notification_%' LOOP
  EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
  EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
 END LOOP;
END $acl$;
GRANT EXECUTE ON FUNCTION bm.notification_list(uuid,uuid,bigint,integer),bm.notification_detail(uuid,uuid,boolean),bm.notification_preferences_command(uuid,jsonb,text),bm.notification_subscription(uuid,jsonb,boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.notification_process_event(),bm.notification_schedule_void(),bm.notification_dispatch_claim(),bm.notification_dispatch_settle(uuid,uuid,text),bm.notification_dispatch_healthy() TO bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
