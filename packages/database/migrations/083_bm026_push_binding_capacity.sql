-- BM-026 R1: every inactive-to-active transition consumes a recipient slot.
-- Preserve 001-082 and all existing bindings, including legacy over-limit rows.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.notification_subscription_capacity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NOT NEW.active THEN RETURN NEW; END IF;
 IF TG_OP='UPDATE' THEN
  IF OLD.active AND (OLD.tenant_id,OLD.recipient_id)=(NEW.tenant_id,NEW.recipient_id) THEN RETURN NEW; END IF;
 END IF;
 -- A fixed snapshot cannot refresh the count after waiting for an advisory lock.
 -- Refuse growth under that isolation rather than admit a stale-snapshot slot.
 IF current_setting('transaction_isolation')<>'read committed' THEN
  RAISE EXCEPTION 'Subscription activation requires read committed isolation' USING ERRCODE='BM409';
 END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('push-recipient:'||NEW.tenant_id::text||':'||NEW.recipient_id::text,0));
 IF (SELECT count(*) FROM bm.notification_subscriptions
     WHERE tenant_id=NEW.tenant_id AND recipient_id=NEW.recipient_id AND active)>10 THEN
  RAISE EXCEPTION 'Subscription limit' USING ERRCODE='BM422';
 END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION bm.notification_subscription_capacity() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_subscription_capacity() FROM PUBLIC,bm_app,bm_worker;
-- AFTER sees the final upsert action: an already-active replay does not grow
-- the set. An exception rolls back the complete command, including key/session changes.
CREATE TRIGGER notification_subscription_capacity AFTER INSERT OR UPDATE OF active,tenant_id,recipient_id
 ON bm.notification_subscriptions FOR EACH ROW EXECUTE FUNCTION bm.notification_subscription_capacity();

CREATE OR REPLACE FUNCTION bm.notification_subscription(sid uuid,command jsonb,remove boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; endpoint_value text:=command->>'endpoint';
BEGIN
 SELECT * INTO ctx FROM bm.notification_context(sid);
 -- Recipient lock precedes endpoint/row locks, including disable commands.
 PERFORM pg_advisory_xact_lock(hashtextextended('push-recipient:'||ctx.tenant_id::text||':'||ctx.membership_id::text,0));
 -- Resolve authority again after a competing command releases the lock.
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
  INSERT INTO bm.notification_subscriptions(tenant_id,recipient_id,endpoint,p256dh,auth,session_id) VALUES(ctx.tenant_id,ctx.membership_id,endpoint_value,command->>'p256dh',command->>'auth',sid)
   ON CONFLICT(endpoint) DO UPDATE SET active=true,p256dh=EXCLUDED.p256dh,auth=EXCLUDED.auth,session_id=EXCLUDED.session_id;
 END IF;
 RETURN jsonb_build_object('active',NOT remove);
END $$;


REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
