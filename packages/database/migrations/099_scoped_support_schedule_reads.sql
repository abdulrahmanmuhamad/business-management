-- Scoped support reads for the existing schedule UI. 001-098 remain immutable.
-- Resolve the currently selected grant within the same statement; never clear or
-- impersonate a session. Existing schedule_action_authorized enforces scope,
-- READ_ONLY/FULL, expiry and revocation. Mutation functions are unchanged.
DO $migration$
DECLARE original text; definition text;
BEGIN
  original := pg_get_functiondef('bm.page_location_shift_templates(uuid,uuid,uuid,integer)'::regprocedure);
  IF (length(original)-length(replace(original,
    'bm.resolve_schedule_session(requested_session_id, NULL)', '')))
    / length('bm.resolve_schedule_session(requested_session_id, NULL)') <> 1 THEN
    RAISE EXCEPTION 'Unexpected shift-template read context';
  END IF;
  definition := replace(original,
    'bm.resolve_schedule_session(requested_session_id, NULL)',
    'bm.resolve_schedule_session(requested_session_id, (SELECT s.selected_support_grant_id FROM bm_auth.sessions s WHERE s.id = requested_session_id))');
  EXECUTE definition;
END
$migration$;

CREATE OR REPLACE FUNCTION bm.discover_schedule_people(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_query text, after_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; authority jsonb; items jsonb; has_more boolean;
  normalized_query text:=NULLIF(lower(btrim(requested_query)),'');
BEGIN
  IF requested_limit IS NULL OR requested_limit<1 OR requested_limit>50 OR
     requested_query IS NULL OR length(requested_query)>100 THEN
    RAISE EXCEPTION 'invalid discovery request' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(
    requested_session_id,requested_support_grant_id
  );
  IF context.support_grant_id IS NOT NULL THEN
    -- A scheduling support grant is not an operations grant. Expose only the
    -- existing bounded schedule-person projection, with explicit name scope.
    IF NOT bm.schedule_action_authorized(context.tenant_id,context.actor_id,
      context.membership_id,context.support_grant_id,requested_location_id,'view',false)
      OR NOT EXISTS (SELECT 1 FROM bm.support_grants g
        WHERE g.tenant_id=context.tenant_id AND g.id=context.support_grant_id
          AND ('name'=ANY(g.public_fields) OR '*'=ANY(g.public_fields)))
    THEN RETURN NULL; END IF;
  ELSE
  authority:=bm.resolve_operations_authority(
    context.tenant_id,context.actor_id,context.membership_id,
    context.membership_role,context.support_grant_id,requested_location_id,
    'view',ARRAY['operations.*']::text[],false,statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  WITH location_context AS (
    SELECT (statement_timestamp() AT TIME ZONE location.timezone)::date AS local_date
      FROM bm.locations AS location
     WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id
  ), eligible_members AS (
    SELECT membership.id AS membership_id,identity.name AS label,membership.role
      FROM bm.tenant_memberships AS membership
      JOIN bm_auth.users AS identity ON identity.id=membership.user_id
     WHERE membership.tenant_id=context.tenant_id
       AND membership.status='active' AND identity.status='active'
       AND EXISTS (
         SELECT 1 FROM bm.employee_location_assignments AS assignment
         CROSS JOIN location_context
          WHERE assignment.tenant_id=membership.tenant_id
            AND assignment.employee_membership_id=membership.id
            AND assignment.location_id=requested_location_id
            AND assignment.status='active'
            AND (assignment.active_until IS NULL OR
                 assignment.active_until>=location_context.local_date)
       )
       AND (normalized_query IS NULL OR lower(identity.name) LIKE '%'||normalized_query||'%')
       AND (after_id IS NULL OR membership.id>after_id)
     ORDER BY membership.id LIMIT requested_limit+1
  ), page AS (
    SELECT eligible.*,representative.id AS assignment_id,
           representative.version,representative.location_role,
           representative.status,representative.active_from,representative.active_until,
           row_number() OVER(ORDER BY eligible.membership_id) AS ordinal
      FROM eligible_members AS eligible
      CROSS JOIN LATERAL (
        SELECT assignment.id,assignment.version,assignment.location_role,
               assignment.status,assignment.active_from,assignment.active_until
          FROM bm.employee_location_assignments AS assignment
         WHERE assignment.tenant_id=context.tenant_id
           AND assignment.location_id=requested_location_id
           AND assignment.employee_membership_id=eligible.membership_id
           AND assignment.status='active'
           AND (assignment.active_until IS NULL OR assignment.active_until >= (
             SELECT local_date FROM location_context
           ))
         ORDER BY assignment.active_from DESC,assignment.id DESC LIMIT 1
      ) AS representative
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'id',membership_id,'employee_location_id',assignment_id,
           'membership_id',membership_id,'version',version,'label',label,
           'role',role,'location_role',location_role,'status',status,
           'active_from',active_from,'active_until',active_until
         ) ORDER BY membership_id) FILTER(WHERE ordinal<=requested_limit),'[]'::jsonb),
         count(*)>requested_limit
    INTO items,has_more FROM page;
  RETURN jsonb_build_object(
    'items',items,
    'next_key',CASE WHEN has_more
      THEN items->(jsonb_array_length(items)-1)->>'membership_id' ELSE NULL END
  );
END
$$;
