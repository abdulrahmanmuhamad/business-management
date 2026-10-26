-- BM-026: retain logout receipts while reclaiming the active-device quota.
-- 080 was already applied to the synthetic review DB; preserve that identity.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.notification_subscription_detach() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 IF NEW.session_id IS NULL THEN NEW.active:=false; END IF;
 RETURN NEW;
END $$;
ALTER FUNCTION bm.notification_subscription_detach() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_subscription_detach() FROM PUBLIC,bm_app,bm_worker;
CREATE TRIGGER notification_subscription_detach BEFORE UPDATE OF session_id ON bm.notification_subscriptions
 FOR EACH ROW EXECUTE FUNCTION bm.notification_subscription_detach();
-- These were already undeliverable. Keep keys, endpoint identity and receipts.
SET LOCAL ROLE bm_queue_executor;
UPDATE bm.notification_subscriptions SET active=false WHERE session_id IS NULL AND active;
RESET ROLE;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
