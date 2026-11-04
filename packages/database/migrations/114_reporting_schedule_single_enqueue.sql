-- Fix a race in bm.reporting_schedule (migration 085): two schedulers running at the same time
-- could both queue the same report series. The second one's search could start before the first
-- committed, find the series' row unlocked once the first finished, lock it and queue it again,
-- because the "no active job" test was judged on its older view. The result was a duplicate
-- regeneration and another dirty series left waiting.
-- Now, after taking the row lock, the active-job test runs again as a new statement, which in
-- READ COMMITTED sees everything committed before the lock was granted; a series that already has
-- an active job is passed over and the next one is tried. Behaviour is otherwise unchanged.
-- Append-only: migration 085 is untouched.
CREATE OR REPLACE FUNCTION bm.reporting_schedule() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE s record; passed uuid[]:='{}';
BEGIN
 PERFORM bm.queue_worker_principal();
 LOOP
  SELECT x.* INTO s FROM bm.reporting_series x WHERE EXISTS(SELECT 1 FROM bm.reporting_dirty d WHERE d.tenant_id=x.tenant_id AND d.series_id=x.id)
  AND NOT x.id=ANY(passed)
  AND NOT EXISTS(SELECT 1 FROM bm.reporting_requests q JOIN bm.durable_jobs j ON j.tenant_id=q.tenant_id AND j.id=q.id
  WHERE q.tenant_id=x.tenant_id AND q.series_id=x.id AND (j.status IN('pending','running','retryable') OR j.status='quarantined'
   AND q.accepted_at>=COALESCE((SELECT r.snapshot_at FROM bm.reporting_revisions r WHERE r.tenant_id=x.tenant_id AND r.id=x.latest_revision_id),'-infinity'::timestamptz)))
  ORDER BY x.tenant_id,x.id LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','idle'); END IF;
  -- The lock is held; this fresh statement sees any job another scheduler committed meanwhile.
  IF EXISTS(SELECT 1 FROM bm.reporting_dirty d WHERE d.tenant_id=s.tenant_id AND d.series_id=s.id)
  AND NOT EXISTS(SELECT 1 FROM bm.reporting_requests q JOIN bm.durable_jobs j ON j.tenant_id=q.tenant_id AND j.id=q.id
   WHERE q.tenant_id=s.tenant_id AND q.series_id=s.id AND (j.status IN('pending','running','retryable') OR j.status='quarantined'
    AND q.accepted_at>=COALESCE((SELECT r.snapshot_at FROM bm.reporting_revisions r WHERE r.tenant_id=s.tenant_id AND r.id=s.latest_revision_id),'-infinity'::timestamptz))) THEN
   PERFORM bm.reporting_queue(s.tenant_id,s.id); RETURN jsonb_build_object('status','enqueued');
  END IF;
  passed:=passed||s.id;
 END LOOP;
END $$;
