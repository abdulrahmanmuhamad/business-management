-- Name-only scheduling selector. It intentionally omits payroll state.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.discover_schedule_people(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_query text, after_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; authority jsonb; items jsonb; has_more boolean;
  normalized_query text:=NULLIF(lower(btrim(requested_query)),'');
BEGIN
  IF requested_limit IS NULL OR requested_limit<1 OR requested_limit>50 OR requested_query IS NULL OR length(requested_query)>100 THEN
    RAISE EXCEPTION 'invalid discovery request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,requested_support_grant_id);
  authority:=bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,
    context.membership_role,context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],false,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  WITH page AS (
    SELECT assignment.id,assignment.version,assignment.employee_membership_id AS membership_id,
           identity.name AS label,membership.role,assignment.location_role,assignment.status
      FROM bm.employee_location_assignments assignment
      JOIN bm.tenant_memberships membership ON membership.tenant_id=assignment.tenant_id AND membership.id=assignment.employee_membership_id
      JOIN bm_auth.users identity ON identity.id=membership.user_id
     WHERE assignment.tenant_id=context.tenant_id AND assignment.location_id=requested_location_id
       AND membership.status='active' AND identity.status='active'
       AND (normalized_query IS NULL OR lower(identity.name) LIKE '%'||normalized_query||'%')
       AND (after_id IS NULL OR assignment.id>after_id)
     ORDER BY assignment.id LIMIT requested_limit+1
  ), numbered AS (SELECT *,row_number() OVER(ORDER BY id) ordinal FROM page)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id',id,'employee_location_id',id,'membership_id',membership_id,
           'version',version,'label',label,'role',role,'location_role',location_role,'status',status) ORDER BY id)
           FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),count(*)>requested_limit INTO items,has_more FROM numbered;
  RETURN jsonb_build_object('items',items,'next_key',CASE WHEN has_more THEN items->(jsonb_array_length(items)-1)->>'id' ELSE NULL END);
END
$$;

ALTER FUNCTION bm.discover_schedule_people(uuid,uuid,uuid,text,uuid,integer) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.discover_schedule_people(uuid,uuid,uuid,text,uuid,integer) FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION bm.discover_schedule_people(uuid,uuid,uuid,text,uuid,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
