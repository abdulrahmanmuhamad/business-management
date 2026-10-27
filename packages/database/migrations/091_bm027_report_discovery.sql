-- BM-027B: user-authorized narrow Foundation extension. No source/schema rewrite.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Reuse the authoritative read, including policy-1 quarantine and every source
-- right. Only an expected nondisclosing denial becomes an absent catalog item.
CREATE FUNCTION bm.reporting_visible_revision(sid uuid,gid uuid,revision uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
 RETURN bm.reporting_read(sid,gid,'report',revision,0,50);
EXCEPTION WHEN SQLSTATE 'BM404' THEN RETURN NULL;
END $$;

CREATE FUNCTION bm.reporting_discover(sid uuid,gid uuid,loc uuid,anchor uuid,after_id uuid,page_limit integer DEFAULT 20) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
#variable_conflict use_variable
DECLARE ctx record; series uuid; item jsonb; items jsonb:='[]'; last_id uuid; candidate record; more boolean:=false;
BEGIN
 IF loc IS NULL OR page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 THEN
  RAISE EXCEPTION 'Invalid report query' USING ERRCODE='BM422'; END IF;
 SELECT * INTO ctx FROM bm.resolve_schedule_session(sid,gid);
 IF NOT FOUND OR ctx.membership_role='employee' THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM bm.reporting_context(sid,gid,loc);
 IF anchor IS NOT NULL THEN
  item:=bm.reporting_read(sid,gid,'report',anchor,0,50);
  IF NOT (item->'location_ids' @> jsonb_build_array(loc)) THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
  SELECT r.series_id INTO series FROM bm.reporting_revisions r WHERE r.tenant_id=ctx.tenant_id AND r.id=anchor;
 END IF;
 -- Filter complete authorized projections before LIMIT. No hidden counts,
 -- skipped-record pages, raw series IDs, or legacy metadata are returned.
 FOR candidate IN
  SELECT r.id,visible.data FROM bm.reporting_revisions r
   JOIN bm.reporting_series s ON s.tenant_id=r.tenant_id AND s.id=r.series_id
   CROSS JOIN LATERAL (SELECT bm.reporting_visible_revision(sid,gid,r.id) data OFFSET 0) visible
   WHERE r.tenant_id=ctx.tenant_id AND s.command->'location_ids' @> jsonb_build_array(loc)
    AND (anchor IS NULL AND r.id=s.latest_revision_id OR anchor IS NOT NULL AND s.id=series)
    AND (after_id IS NULL OR r.id>after_id) AND visible.data IS NOT NULL
   ORDER BY r.id LIMIT page_limit+1
 LOOP
  IF jsonb_array_length(items)=page_limit THEN more:=true; EXIT; END IF;
  items:=items||jsonb_build_array(candidate.data);last_id:=candidate.id;
 END LOOP;
 -- Time-based expiry must still fail after enumeration, even with held locks.
 PERFORM bm.reporting_context(sid,gid,loc);
 FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
  PERFORM bm.reporting_read(sid,gid,'report',(item->>'id')::uuid,0,50);
 END LOOP;
 RETURN jsonb_build_object('items',items,'next_id',CASE WHEN more THEN last_id ELSE NULL END);
END $$;
ALTER FUNCTION bm.reporting_visible_revision(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_visible_revision(uuid,uuid,uuid),bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer) FROM PUBLIC,bm_app,bm_worker;
GRANT EXECUTE ON FUNCTION bm.reporting_discover(uuid,uuid,uuid,uuid,uuid,integer) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
