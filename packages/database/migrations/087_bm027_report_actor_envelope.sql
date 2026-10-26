-- Preserve 001-086 and all historical event bytes. Normalize future reporting
-- actors from their protected request/series, including the actual support grant.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.reporting_actor_envelope() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE origin record;
BEGIN
 IF NEW.event_type='internal.reporting.queued.v1' AND NEW.aggregate_type='report_request' THEN
  SELECT s.actor_id,s.support_grant_id INTO origin FROM bm.reporting_requests q JOIN bm.reporting_series s ON s.tenant_id=q.tenant_id AND s.id=q.series_id
   WHERE q.tenant_id=NEW.tenant_id AND q.id=NEW.aggregate_id AND s.command->'location_ids' @> to_jsonb(ARRAY[NEW.location_id::text]);
 ELSIF NEW.event_type='report.revision.published.v1' AND NEW.aggregate_type='operational_report' THEN
  SELECT s.actor_id,s.support_grant_id INTO origin FROM bm.reporting_revisions r JOIN bm.reporting_series s ON s.tenant_id=r.tenant_id AND s.id=r.series_id
   WHERE r.tenant_id=NEW.tenant_id AND r.id=NEW.aggregate_id AND r.version=NEW.aggregate_version AND s.command->'location_ids' @> to_jsonb(ARRAY[NEW.location_id::text]);
 ELSE RETURN NEW;
 END IF;
 IF NOT FOUND OR NEW.actor->>'id' IS DISTINCT FROM origin.actor_id::text
  OR NEW.actor->>'kind' IS DISTINCT FROM (CASE WHEN origin.support_grant_id IS NULL THEN 'user' ELSE 'support' END) THEN
  RAISE EXCEPTION 'Report actor unavailable' USING ERRCODE='BM422';
 END IF;
 NEW.actor:=jsonb_build_object('id',origin.actor_id,'kind',CASE WHEN origin.support_grant_id IS NULL THEN 'user' ELSE 'support' END,'support_grant_id',origin.support_grant_id);
 RETURN NEW;
END $$;
ALTER FUNCTION bm.reporting_actor_envelope() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_actor_envelope() FROM PUBLIC,bm_app,bm_worker;
CREATE TRIGGER reporting_actor_envelope BEFORE INSERT ON bm.outbox_events FOR EACH ROW EXECUTE FUNCTION bm.reporting_actor_envelope();
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
