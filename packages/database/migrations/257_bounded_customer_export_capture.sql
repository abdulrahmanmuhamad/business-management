-- Bound logical database staging before inserts, using the same technical byte
-- ceiling as the worker. Historical attempts stay unmeasured (NULL); no history
-- is backfilled or deleted. Public export format and original receipts remain.
GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;
ALTER TABLE bm.customer_export_attempts ADD COLUMN maximum_bytes bigint
  CHECK(maximum_bytes BETWEEN 1 AND 1099511627776);
UPDATE bm.customer_export_registry SET columns=array_append(columns,'maximum_bytes')
 WHERE schema_name='bm' AND table_name='customer_export_attempts';

CREATE FUNCTION bm.customer_export_snapshot(requested_export uuid,capability uuid,requested_maximum_bytes bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE r bm.customer_export_requests; spec record; captured record; qualified text; predicate text;
  key_columns text; projected_columns text; query text; count_rows bigint; total_rows bigint:=0;
  total_bytes bigint:=0; original_bytes numeric; snapshot_coverage jsonb:='[]'; source_snapshot text;
BEGIN
  IF current_setting('transaction_isolation')<>'repeatable read' THEN
    RAISE EXCEPTION 'Customer export requires a consistent snapshot' USING ERRCODE='BM409'; END IF;
  r:=bm.customer_export_worker_context(requested_export,capability,false);
  IF requested_maximum_bytes IS NULL OR requested_maximum_bytes NOT BETWEEN 1 AND 1099511627776 THEN
    RAISE EXCEPTION 'Invalid customer export capture limit' USING ERRCODE='BM422'; END IF;
  PERFORM bm.customer_export_assert_coverage();
  IF EXISTS(SELECT 1 FROM bm.customer_export_attempts a WHERE a.export_id=r.id AND a.token=capability AND a.snapshot_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Customer export snapshot already captured' USING ERRCODE='BM409'; END IF;
  source_snapshot:=pg_current_snapshot()::text;
  SELECT COALESCE(sum(files.byte_size),0) INTO original_bytes FROM (
    SELECT v.byte_size FROM bm.evidence_object_versions v WHERE v.tenant_id=r.tenant_id
    UNION ALL SELECT d.byte_size FROM bm.document_objects d WHERE d.tenant_id=r.tenant_id
  ) files;
  IF original_bytes>requested_maximum_bytes THEN
    RAISE EXCEPTION 'Customer export exceeds configured capture capacity' USING ERRCODE='BM413'; END IF;
  FOR spec IN SELECT * FROM bm.customer_export_registry ORDER BY schema_name,table_name LOOP
    count_rows:=0;
    IF spec.row_scope<>'excluded' THEN
      qualified:=format('%I.%I',spec.schema_name,spec.table_name);
      predicate:=CASE spec.row_scope
        WHEN 'tenant_header' THEN 'source.id=$1'
        WHEN 'member_profiles' THEN 'EXISTS(SELECT 1 FROM bm.tenant_memberships membership WHERE membership.tenant_id=$1 AND membership.user_id=source.id)'
        WHEN 'global_reference' THEN 'true'
        WHEN 'own_user' THEN format('source.tenant_id=$1 AND source.%I=$4',spec.actor_column)
        WHEN 'own_membership' THEN format('source.tenant_id=$1 AND source.%I=$5',spec.actor_column)
        ELSE 'source.tenant_id=$1' END;
      SELECT string_agg(format('source.%I',attribute.attname),',' ORDER BY positions.ordinality) INTO key_columns
        FROM pg_index i CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY positions(attnum,ordinality)
        JOIN pg_attribute attribute ON attribute.attrelid=i.indrelid AND attribute.attnum=positions.attnum
        WHERE i.indrelid=qualified::regclass AND i.indisprimary;
      key_columns:=COALESCE(key_columns,'source.tableoid,source.ctid');
      -- The registry is the projection, even if DDL overlaps initial coverage
      -- inspection. Never expand a new unclassified field through source.*.
      SELECT string_agg(format('source.%I',entry.name),',' ORDER BY entry.position) INTO projected_columns
        FROM unnest(spec.columns) WITH ORDINALITY entry(name,position)
        WHERE NOT entry.name=ANY(spec.excluded_fields);
      IF projected_columns IS NULL THEN RAISE EXCEPTION 'Invalid customer export projection' USING ERRCODE='BM503'; END IF;
      query:=format('SELECT bm.customer_export_exact(to_jsonb(covered.*))::text AS data_text
        FROM %s source CROSS JOIN LATERAL(SELECT %s) covered WHERE %s ORDER BY %s',
        qualified,projected_columns,predicate,key_columns);
      -- PL/pgSQL consumes this cursor in bounded batches. Check before each
      -- materialized row; refusal rolls back the complete capture transaction.
      FOR captured IN EXECUTE query USING r.tenant_id,r.id,capability,r.actor_user_id,r.membership_id LOOP
        IF total_bytes+octet_length(captured.data_text)+1+original_bytes>requested_maximum_bytes THEN
          RAISE EXCEPTION 'Customer export exceeds configured capture capacity' USING ERRCODE='BM413'; END IF;
        count_rows:=count_rows+1;total_rows:=total_rows+1;
        total_bytes:=total_bytes+octet_length(captured.data_text)+1;
        INSERT INTO bm.customer_export_snapshot_rows(tenant_id,export_id,token,table_name,ordinal,data_text)
          VALUES(r.tenant_id,r.id,capability,spec.schema_name||'.'||spec.table_name,count_rows,captured.data_text);
      END LOOP;
    END IF;
    snapshot_coverage:=snapshot_coverage||jsonb_build_array(jsonb_build_object('relation',spec.schema_name||'.'||spec.table_name,
      'scope',spec.row_scope,'reason',spec.reason,'excluded_fields',spec.excluded_fields,'row_count',count_rows::text,
      'columns',(SELECT jsonb_agg(jsonb_build_object('name',a.attname,'type',format_type(a.atttypid,a.atttypmod)) ORDER BY a.attnum)
        FROM pg_attribute a WHERE a.attrelid=format('%I.%I',spec.schema_name,spec.table_name)::regclass
          AND a.attnum>0 AND NOT a.attisdropped AND a.attname=ANY(spec.columns))));
  END LOOP;
  INSERT INTO bm.customer_export_snapshot_files(tenant_id,export_id,token,kind,object_id,object_version,storage_provider,storage_key,provider_object_version,byte_size,checksum_sha256)
    SELECT r.tenant_id,r.id,capability,'evidence',v.evidence_id,v.object_version,v.storage_provider,v.storage_key,v.provider_object_version,v.byte_size,v.checksum_sha256
      FROM bm.evidence_object_versions v WHERE v.tenant_id=r.tenant_id
    UNION ALL
    SELECT r.tenant_id,r.id,capability,'document',v.id,1,'local-private',v.storage_key,v.provider_object_version,v.byte_size,v.checksum_sha256
      FROM bm.document_objects v WHERE v.tenant_id=r.tenant_id;
  PERFORM bm.customer_export_assert_coverage();
  PERFORM bm.customer_export_context(r.originating_session_id,r.tenant_id);
  UPDATE bm.customer_export_attempts SET snapshot_at=transaction_timestamp(),snapshot_id=source_snapshot,
    schema_head=(SELECT max(name) FROM bm_migrations.applied),coverage=snapshot_coverage,rows_count=total_rows,
    bytes_count=total_bytes,maximum_bytes=requested_maximum_bytes WHERE export_id=r.id AND token=capability;
  RETURN jsonb_build_object('tenant_id',r.tenant_id,'export_id',r.id,'snapshot_at',transaction_timestamp(),'snapshot_id',source_snapshot,
    'schema_head',(SELECT max(name) FROM bm_migrations.applied),'coverage',snapshot_coverage,'rows_count',total_rows::text,
    'bytes_count',total_bytes::text,'maximum_bytes',requested_maximum_bytes::text,
    'files_count',(SELECT count(*)::text FROM bm.customer_export_snapshot_files f WHERE f.export_id=r.id AND f.token=capability),
    'files_bytes',original_bytes::text,
    'migrations',(SELECT jsonb_agg(jsonb_build_object('name',name,'sha256',checksum) ORDER BY name) FROM bm_migrations.applied));
END $$;
ALTER FUNCTION bm.customer_export_snapshot(uuid,uuid,bigint) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.customer_export_snapshot(uuid,uuid,bigint) FROM PUBLIC,bm_app,bm_bootstrap_executor;
GRANT EXECUTE ON FUNCTION bm.customer_export_snapshot(uuid,uuid,bigint) TO bm_worker;
CREATE OR REPLACE FUNCTION bm.customer_export_snapshot(requested_export uuid,capability uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.customer_export_snapshot(requested_export,capability,2147483648::bigint)
$$;

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original:=pg_get_functiondef('bm.customer_export_finish(uuid,uuid,bigint,text,jsonb)'::regprocedure);
  anchor:='  IF a.snapshot_at IS NULL OR completed_manifest->>''format'' IS DISTINCT FROM ''bm-customer-export-v1''';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected export completion definition'; END IF;
  EXECUTE replace(original,anchor,'  IF a.maximum_bytes IS NOT NULL AND a.bytes_count+
    (SELECT COALESCE(sum(f.byte_size),0) FROM bm.customer_export_snapshot_files f WHERE f.export_id=r.id AND f.token=capability)>a.maximum_bytes THEN
    RAISE EXCEPTION ''Customer export exceeds configured capture capacity'' USING ERRCODE=''BM413''; END IF;
  IF completed_manifest?''maximum_payload_bytes'' AND completed_manifest->>''maximum_payload_bytes'' IS DISTINCT FROM a.maximum_bytes::text THEN
    RAISE EXCEPTION ''Export capture limit changed'' USING ERRCODE=''BM422''; END IF;
'||anchor);

  original:=pg_get_functiondef('bm.customer_export_request(uuid,uuid,text,integer)'::regprocedure);
  anchor:='    IF prior.state IN (''failed'',''authorization_lost'') AND prior.attempts<5 THEN';
  IF (length(original)-length(replace(original,anchor,'')))/length(anchor)<>1 THEN RAISE EXCEPTION 'Unexpected export recovery definition'; END IF;
  EXECUTE replace(original,anchor,anchor||'
      PERFORM pg_advisory_xact_lock(hashtextextended(a.tenant_id::text,25402));
      PERFORM bm.customer_export_context(sid,a.tenant_id);
      IF (SELECT count(*) FROM bm.customer_export_requests x WHERE x.tenant_id=a.tenant_id AND x.state IN (''queued'',''preparing''))>=3 THEN
        RAISE EXCEPTION ''Customer export request capacity reached'' USING ERRCODE=''BM429''; END IF;');
END $patch$;
REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
