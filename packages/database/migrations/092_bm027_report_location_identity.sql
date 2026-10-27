-- Report-scoped minimal navigation identity. About/settings authority is not
-- implied by Reports. Reuse the approved report/Operations scope for its label.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;
CREATE FUNCTION bm.reporting_location_identity(sid uuid,gid uuid,loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx jsonb; result jsonb;
BEGIN
 ctx:=bm.reporting_context(sid,gid,loc);
 SELECT jsonb_build_object('id',l.id,'name',l.name,'location_type',l.location_type) INTO result
  FROM bm.locations l WHERE l.tenant_id=(ctx->>'tenant_id')::uuid AND l.id=loc;
 IF result IS NULL THEN RAISE EXCEPTION 'Report unavailable' USING ERRCODE='BM404'; END IF;
 PERFORM bm.reporting_context(sid,gid,loc);
 RETURN result;
END $$;
ALTER FUNCTION bm.reporting_location_identity(uuid,uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.reporting_location_identity(uuid,uuid,uuid) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.reporting_location_identity(uuid,uuid,uuid) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
