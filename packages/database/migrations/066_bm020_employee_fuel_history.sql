-- BM-020 R1: ownership-only history. The approved historical head remains 064.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE INDEX fuel_personal_page ON bm.fuel_contributions(tenant_id,original_author_id,id);

CREATE FUNCTION bm.fuel_preserve_authorship() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
  IF (NEW.tenant_id,NEW.location_id,NEW.id,NEW.worksheet_id,NEW.kind,NEW.original_author_id)
     IS DISTINCT FROM
     (OLD.tenant_id,OLD.location_id,OLD.id,OLD.worksheet_id,OLD.kind,OLD.original_author_id) THEN
    RAISE EXCEPTION 'immutable Fuel identity' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fuel_authorship_immutable BEFORE UPDATE ON bm.fuel_contributions
  FOR EACH ROW EXECUTE FUNCTION bm.fuel_preserve_authorship();

-- Evaluate commands independently; this helper neither grants nor performs a write.
CREATE FUNCTION bm.fuel_personal_can_mutate(session_id uuid,tenant uuid,record uuid,action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE c bm.fuel_contributions%ROWTYPE; ctx record;
BEGIN
  SELECT * INTO c FROM bm.fuel_contributions f WHERE f.tenant_id=tenant AND f.id=record;
  IF NOT FOUND OR c.status<>'active' OR action NOT IN('edit','cancel') THEN RETURN false; END IF;
  SELECT * INTO ctx FROM bm.fuel_context(session_id,NULL,c.location_id,action,true,NULL,true);
  RETURN ctx.tenant_id=tenant AND ctx.actor_id=c.original_author_id AND
    (ctx.membership_role IN('primary_owner','partner') OR clock_timestamp()<c.first_saved_at+interval '36 hours');
EXCEPTION WHEN SQLSTATE 'BM404' THEN RETURN false;
END $$;

CREATE FUNCTION bm.fuel_project_personal(session_id uuid,tenant uuid,record uuid,revision integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('id',c.id,'kind',c.kind,'business_date',w.business_date,
    'location',jsonb_build_object('id',l.id,'name',l.name),
    'grade_id',w.grade_id,'tank_id',w.tank_id,'gallons',bm.fuel_decimal(r.gallons),
    'status',r.status,'version',r.version,'author_id',c.original_author_id,'actor_id',r.actor_id,
    'source',r.source,'created_at',bm.operations_utc_text(c.first_saved_at),
    'occurred_at',bm.operations_utc_text(r.occurred_at),'recorded_at',bm.operations_utc_text(r.recorded_at),
    'editable_until',bm.operations_utc_text(c.first_saved_at+interval '36 hours'),
    'capabilities',jsonb_build_object('can_view_history',true,
      'can_correct',r.version=c.version AND bm.fuel_personal_can_mutate(session_id,tenant,record,'edit'),
      'can_cancel',r.version=c.version AND bm.fuel_personal_can_mutate(session_id,tenant,record,'cancel')))
  FROM bm.fuel_contributions c JOIN bm.fuel_revisions r
    ON r.tenant_id=c.tenant_id AND r.contribution_id=c.id AND r.version=revision
  JOIN bm.fuel_worksheets w ON w.tenant_id=c.tenant_id AND w.id=c.worksheet_id
  JOIN bm.locations l ON l.tenant_id=c.tenant_id AND l.id=c.location_id
  WHERE c.tenant_id=tenant AND c.id=record
$$;

-- Only the session is caller-provided identity. Tenant, actor and membership are
-- resolved in PostgreSQL. No support/assignment/location/author override exists.
CREATE FUNCTION bm.fuel_personal_discover(session_id uuid,collection text,record uuid,
  page_limit integer,after_id uuid,after_version integer,snapshot_at timestamptz,
  authority_fence text,head_version integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE ctx record; final_ctx record; fence text; final_fence text;
  as_of timestamptz:=COALESCE(snapshot_at,statement_timestamp());
  c bm.fuel_contributions%ROWTYPE; rows jsonb; last_id uuid; last_version integer;
  has_more boolean; head integer;
BEGIN
  IF collection IS NULL OR collection NOT IN('contributions','detail','revisions') OR
    page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 OR
    as_of>statement_timestamp() OR as_of<statement_timestamp()-interval '15 minutes' OR
    (snapshot_at IS NULL)<>(authority_fence IS NULL) OR
    (snapshot_at IS NULL AND (after_id IS NOT NULL OR after_version IS NOT NULL OR head_version IS NOT NULL)) OR
    (collection='contributions' AND (record IS NOT NULL OR after_version IS NOT NULL OR head_version IS NOT NULL)) OR
    (collection<>'contributions' AND record IS NULL) OR
    (after_version IS NOT NULL AND after_version<1) OR (head_version IS NOT NULL AND head_version<1) THEN
    RAISE EXCEPTION 'invalid personal Fuel request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO ctx FROM bm.resolve_schedule_session(session_id,NULL);
  IF NOT FOUND OR ctx.membership_id IS NULL OR ctx.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal Fuel unavailable' USING ERRCODE='BM404';
  END IF;
  fence:=bm.personal_operations_authority_fence(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,clock_timestamp());
  IF snapshot_at IS NOT NULL AND authority_fence IS DISTINCT FROM fence THEN
    RAISE EXCEPTION 'personal Fuel authority changed' USING ERRCODE='BM409';
  END IF;
  IF collection<>'contributions' THEN
    SELECT * INTO c FROM bm.fuel_contributions f WHERE f.tenant_id=ctx.tenant_id
      AND f.original_author_id=ctx.actor_id AND f.id=record;
    IF NOT FOUND OR NOT COALESCE((bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,
      ctx.membership_id,ctx.membership_role,c.location_id,'view',ARRAY['operations.*'],clock_timestamp())->>'allowed')::boolean,false) THEN
      RAISE EXCEPTION 'personal Fuel unavailable' USING ERRCODE='BM404';
    END IF;
    head:=COALESCE(head_version,c.version);
    IF head>c.version THEN RAISE EXCEPTION 'invalid personal Fuel head' USING ERRCODE='BM422'; END IF;
  END IF;
  IF collection='detail' THEN
    rows:=bm.fuel_project_personal(session_id,ctx.tenant_id,c.id,c.version);
  ELSIF collection='contributions' THEN
    WITH page AS MATERIALIZED (
      SELECT f.id,s.version FROM bm.fuel_contributions f
      CROSS JOIN LATERAL (SELECT r.version FROM bm.fuel_revisions r
        WHERE r.tenant_id=f.tenant_id AND r.contribution_id=f.id AND r.recorded_at<=as_of
        ORDER BY r.version DESC LIMIT 1) s
      WHERE f.tenant_id=ctx.tenant_id AND f.original_author_id=ctx.actor_id
        AND f.first_saved_at<=as_of AND (after_id IS NULL OR f.id>after_id)
        AND COALESCE((bm.resolve_personal_operations_authority(ctx.tenant_id,ctx.actor_id,
          ctx.membership_id,ctx.membership_role,f.location_id,'view',ARRAY['operations.*'],clock_timestamp())->>'allowed')::boolean,false)
      ORDER BY f.id LIMIT page_limit+1
    ), bounded AS(SELECT * FROM page ORDER BY id LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.fuel_project_personal(session_id,ctx.tenant_id,id,version) ORDER BY id) FROM bounded),'[]'::jsonb),
      (SELECT id FROM bounded ORDER BY id DESC LIMIT 1),(SELECT count(*)>page_limit FROM page)
      INTO rows,last_id,has_more;
  ELSE
    WITH page AS MATERIALIZED (SELECT r.version FROM bm.fuel_revisions r
      WHERE r.tenant_id=ctx.tenant_id AND r.contribution_id=c.id AND r.version<=head
        AND r.recorded_at<=as_of AND (after_version IS NULL OR r.version>after_version)
      ORDER BY r.version LIMIT page_limit+1), bounded AS(SELECT * FROM page ORDER BY version LIMIT page_limit)
    SELECT COALESCE((SELECT jsonb_agg(bm.fuel_project_personal(session_id,ctx.tenant_id,c.id,version) ORDER BY version) FROM bounded),'[]'::jsonb),
      (SELECT version FROM bounded ORDER BY version DESC LIMIT 1),(SELECT count(*)>page_limit FROM page)
      INTO rows,last_version,has_more;
    last_id:=c.id;
  END IF;
  -- Recheck the current session and the canonical permission graph before return.
  SELECT * INTO final_ctx FROM bm.resolve_schedule_session(session_id,NULL);
  IF NOT FOUND OR final_ctx.membership_id IS DISTINCT FROM ctx.membership_id OR
    final_ctx.tenant_id IS DISTINCT FROM ctx.tenant_id OR final_ctx.actor_id IS DISTINCT FROM ctx.actor_id OR
    final_ctx.support_grant_id IS NOT NULL THEN RAISE EXCEPTION 'personal Fuel unavailable' USING ERRCODE='BM404'; END IF;
  final_fence:=bm.personal_operations_authority_fence(ctx.tenant_id,ctx.actor_id,ctx.membership_id,ctx.membership_role,clock_timestamp());
  IF final_fence IS DISTINCT FROM fence THEN RAISE EXCEPTION 'personal Fuel authority changed' USING ERRCODE='BM409'; END IF;
  IF collection='detail' THEN RETURN rows; END IF;
  RETURN jsonb_build_object('items',rows,'next',CASE WHEN has_more THEN last_id ELSE NULL END,
    'last_version',last_version,'as_of',bm.operations_utc_text(as_of),'authority',fence,'head_version',head);
END $$;

DO $$ DECLARE f record; BEGIN
  FOR f IN SELECT oid::regprocedure AS signature FROM pg_proc WHERE pronamespace='bm'::regnamespace
    AND proname IN('fuel_preserve_authorship','fuel_personal_can_mutate','fuel_project_personal','fuel_personal_discover') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor',f.signature);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC,bm_app,bm_worker',f.signature);
  END LOOP;
END $$;
GRANT EXECUTE ON FUNCTION bm.fuel_personal_discover(uuid,text,uuid,integer,uuid,integer,timestamptz,text,integer) TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
