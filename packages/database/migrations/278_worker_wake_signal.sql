-- Security and performance review M3 (20 Dec 2026): the worker checked about 20 queues every second even with
-- nothing to do. It now slows to one check every few seconds when idle, and this signal wakes it at once when new
-- work arrives: any committed insert into the outbox (every business command that needs worker follow-up writes
-- one) or the durable job queue. NOTIFY is sent at commit, once per transaction, and carries no data.

CREATE FUNCTION bm.worker_wake_signal() RETURNS trigger
  LANGUAGE plpgsql SET search_path = pg_catalog
AS $wake$
BEGIN
  PERFORM pg_notify('bm_worker_wake', '');
  RETURN NULL;
END
$wake$;
REVOKE ALL ON FUNCTION bm.worker_wake_signal() FROM PUBLIC;

CREATE TRIGGER outbox_events_worker_wake AFTER INSERT ON bm.outbox_events
  FOR EACH STATEMENT EXECUTE FUNCTION bm.worker_wake_signal();
CREATE TRIGGER durable_jobs_worker_wake AFTER INSERT ON bm.durable_jobs
  FOR EACH STATEMENT EXECUTE FUNCTION bm.worker_wake_signal();
