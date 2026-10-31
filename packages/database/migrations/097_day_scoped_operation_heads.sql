-- Day filtering must not precede historical head selection: an entry may move
-- between days. First select candidate record IDs with a revision on that day,
-- then choose their globally latest visible revision and filter its day again.
-- The existing snapshot fence, cursor, totals, field and authority checks stay
-- unchanged. This is an indexed private read helper, not a data cache.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE INDEX operation_revision_day_heads ON bm.operation_record_revisions
 (tenant_id,location_id,business_day_id,operation_record_id,saved_at);
CREATE FUNCTION bm.operation_visible_day_heads_at(tid uuid,loc uuid,day_id uuid,snapshot_at timestamptz,use_current boolean)
RETURNS TABLE(operation_record_id uuid,revision_id uuid,version integer,state text,business_day_id uuid,occurred_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT h.id,r.id,r.version,r.state,r.business_day_id,r.occurred_at
 FROM bm.operation_record_revisions r JOIN bm.operation_records h
  ON h.tenant_id=r.tenant_id AND h.id=r.operation_record_id
  AND h.current_revision_id=r.id AND h.current_version=r.version
 WHERE use_current AND r.tenant_id=tid AND r.location_id=loc AND h.location_id=loc AND r.business_day_id=day_id
 UNION ALL
 SELECT x.operation_record_id,x.revision_id,x.version,x.state,x.business_day_id,x.occurred_at
 FROM (
  SELECT DISTINCT ON(h.id) h.id operation_record_id,r.id revision_id,r.version,r.state,r.business_day_id,r.occurred_at
  FROM (SELECT DISTINCT c.operation_record_id FROM bm.operation_record_revisions c
    WHERE NOT use_current AND c.tenant_id=tid AND c.location_id=loc AND c.business_day_id=day_id AND c.saved_at<=snapshot_at) candidates
  JOIN bm.operation_records h ON h.tenant_id=tid AND h.id=candidates.operation_record_id AND h.location_id=loc
  JOIN bm.operation_record_revisions r ON r.tenant_id=h.tenant_id AND r.operation_record_id=h.id
  WHERE r.saved_at<=snapshot_at
  ORDER BY h.id,r.version DESC,r.id DESC
 )x WHERE x.business_day_id=day_id
$$;
ALTER FUNCTION bm.operation_visible_day_heads_at(uuid,uuid,uuid,timestamptz,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.operation_visible_day_heads_at(uuid,uuid,uuid,timestamptz,boolean) FROM PUBLIC,bm_app,bm_worker;
DO $migration$
DECLARE definition text; needle text:='bm.operation_visible_heads_at(';
 arguments text:='context.tenant_id,requested_location_id,snapshot_as_of,use_authoritative_current';
BEGIN
 definition:=pg_get_functiondef('bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer)'::regprocedure);
 IF (length(definition)-length(replace(definition,needle,'')))/length(needle)<>3
  OR (length(definition)-length(replace(definition,arguments,'')))/length(arguments)<>3 THEN
  RAISE EXCEPTION 'Unexpected Safe Drop snapshot definition';
 END IF;
 definition:=replace(definition,needle,'bm.operation_visible_day_heads_at(');
 definition:=replace(definition,arguments,'context.tenant_id,requested_location_id,day_row.id,snapshot_as_of,use_authoritative_current');
 EXECUTE definition;
END
$migration$;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
