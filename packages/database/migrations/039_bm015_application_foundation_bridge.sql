-- BM-015 Application/Foundation bridge. Forward-only; 001-038 remain unchanged.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Random per-scope fence values carry no row counts. Updates serialize on the
-- scope row and roll back with their originating command, including legacy paths.
CREATE TABLE bm.timekeeping_list_fences (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE CASCADE,
  scope_kind text NOT NULL CHECK (scope_kind IN ('location','subject')),
  scope_id uuid NOT NULL,
  family text NOT NULL CHECK (family IN ('time_logs','unscheduled_work','employee_locations')),
  nonce uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (tenant_id,scope_kind,scope_id,family)
);
ALTER TABLE bm.timekeeping_list_fences ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.timekeeping_list_fences FORCE ROW LEVEL SECURITY;
CREATE POLICY timekeeping_list_fence_executor ON bm.timekeeping_list_fences
  TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.timekeeping_list_fences FROM bm_app,bm_worker,PUBLIC;
GRANT SELECT,INSERT,UPDATE ON bm.timekeeping_list_fences TO bm_queue_executor;

CREATE TABLE bm.timekeeping_cursor_secret (
  singleton boolean PRIMARY KEY CHECK (singleton),
  secret uuid NOT NULL
);
INSERT INTO bm.timekeeping_cursor_secret VALUES (true,gen_random_uuid());
ALTER TABLE bm.timekeeping_cursor_secret ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.timekeeping_cursor_secret FORCE ROW LEVEL SECURITY;
CREATE POLICY timekeeping_cursor_secret_executor ON bm.timekeeping_cursor_secret
  TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.timekeeping_cursor_secret FROM bm_app,bm_worker,PUBLIC;
GRANT SELECT ON bm.timekeeping_cursor_secret TO bm_queue_executor;

-- Existing rows and their scopes are initialized without business events.
INSERT INTO bm.timekeeping_list_fences(tenant_id,scope_kind,scope_id,family)
SELECT location.tenant_id,'location',location.id,family.name
  FROM bm.locations AS location
  CROSS JOIN (VALUES ('time_logs'),('unscheduled_work'),('employee_locations')) AS family(name);
INSERT INTO bm.timekeeping_list_fences(tenant_id,scope_kind,scope_id,family)
SELECT membership.tenant_id,'subject',membership.id,family.name
  FROM bm.tenant_memberships AS membership
  CROSS JOIN (VALUES ('time_logs'),('unscheduled_work'),('employee_locations')) AS family(name);

CREATE FUNCTION bm.bump_timekeeping_fence(
  context_tenant_id uuid, requested_kind text, requested_scope_id uuid, requested_family text
)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
BEGIN
  IF requested_scope_id IS NULL THEN RETURN; END IF;
  INSERT INTO bm.timekeeping_list_fences(tenant_id,scope_kind,scope_id,family)
  VALUES(context_tenant_id,requested_kind,requested_scope_id,requested_family)
  ON CONFLICT (tenant_id,scope_kind,scope_id,family)
  DO UPDATE SET nonce=gen_random_uuid();
END
$$;



CREATE FUNCTION bm.invalidate_timekeeping_lists()
RETURNS trigger LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE relation record; family_name text; context_tenant_id uuid; context_location_id uuid; context_subject_id uuid;
BEGIN
  IF TG_TABLE_NAME IN ('time_logs','unscheduled_work') THEN
    context_tenant_id := COALESCE(NEW.tenant_id,OLD.tenant_id);
    context_location_id := COALESCE(NEW.location_id,OLD.location_id);
    context_subject_id := COALESCE(NEW.subject_membership_id,OLD.subject_membership_id);
    family_name := TG_TABLE_NAME;
    PERFORM bm.bump_timekeeping_fence(context_tenant_id,'location',context_location_id,family_name);
    PERFORM bm.bump_timekeeping_fence(context_tenant_id,'subject',context_subject_id,family_name);
  ELSIF TG_TABLE_NAME='employee_location_assignments' THEN
    context_tenant_id := COALESCE(NEW.tenant_id,OLD.tenant_id);
    context_location_id := COALESCE(NEW.location_id,OLD.location_id);
    context_subject_id := COALESCE(NEW.employee_membership_id,OLD.employee_membership_id);
    FOREACH family_name IN ARRAY ARRAY['time_logs','unscheduled_work','employee_locations'] LOOP
      PERFORM bm.bump_timekeeping_fence(context_tenant_id,'location',context_location_id,family_name);
      PERFORM bm.bump_timekeeping_fence(context_tenant_id,'subject',context_subject_id,family_name);
    END LOOP;
  ELSIF TG_TABLE_NAME='tenant_memberships' THEN
    context_tenant_id := COALESCE(NEW.tenant_id,OLD.tenant_id);
    context_subject_id := COALESCE(NEW.id,OLD.id);
    FOREACH family_name IN ARRAY ARRAY['time_logs','unscheduled_work','employee_locations'] LOOP
      FOR relation IN SELECT DISTINCT assignment.location_id
        FROM bm.employee_location_assignments AS assignment
       WHERE assignment.tenant_id=context_tenant_id
         AND assignment.employee_membership_id=context_subject_id
       ORDER BY assignment.location_id LOOP
        PERFORM bm.bump_timekeeping_fence(context_tenant_id,'location',relation.location_id,family_name);
      END LOOP;
      PERFORM bm.bump_timekeeping_fence(context_tenant_id,'subject',context_subject_id,family_name);
    END LOOP;
  ELSIF TG_TABLE_NAME='locations' THEN
    context_tenant_id := COALESCE(NEW.tenant_id,OLD.tenant_id);
    context_location_id := COALESCE(NEW.id,OLD.id);
    FOREACH family_name IN ARRAY ARRAY['time_logs','unscheduled_work','employee_locations'] LOOP
      PERFORM bm.bump_timekeeping_fence(context_tenant_id,'location',context_location_id,family_name);
      FOR relation IN SELECT DISTINCT assignment.employee_membership_id
        FROM bm.employee_location_assignments AS assignment
       WHERE assignment.tenant_id=context_tenant_id AND assignment.location_id=context_location_id
       ORDER BY assignment.employee_membership_id LOOP
        PERFORM bm.bump_timekeeping_fence(context_tenant_id,'subject',relation.employee_membership_id,family_name);
      END LOOP;
    END LOOP;
  END IF;
  RETURN COALESCE(NEW,OLD);
END
$$;

CREATE TRIGGER time_logs_list_fence AFTER INSERT OR UPDATE ON bm.time_logs
FOR EACH ROW EXECUTE FUNCTION bm.invalidate_timekeeping_lists();
CREATE TRIGGER unscheduled_work_list_fence AFTER INSERT OR UPDATE ON bm.unscheduled_work
FOR EACH ROW EXECUTE FUNCTION bm.invalidate_timekeeping_lists();
CREATE TRIGGER employee_location_list_fence AFTER INSERT OR UPDATE ON bm.employee_location_assignments
FOR EACH ROW EXECUTE FUNCTION bm.invalidate_timekeeping_lists();
CREATE TRIGGER tenant_membership_list_fence AFTER INSERT OR UPDATE ON bm.tenant_memberships
FOR EACH ROW EXECUTE FUNCTION bm.invalidate_timekeeping_lists();
CREATE TRIGGER location_list_fence AFTER INSERT OR UPDATE ON bm.locations
FOR EACH ROW EXECUTE FUNCTION bm.invalidate_timekeeping_lists();

CREATE INDEX time_logs_subject_id_bridge_idx ON bm.time_logs(tenant_id,subject_membership_id,id);
CREATE INDEX time_logs_location_id_bridge_idx ON bm.time_logs(tenant_id,location_id,id);
CREATE INDEX unscheduled_work_subject_id_bridge_idx ON bm.unscheduled_work(tenant_id,subject_membership_id,id);
CREATE INDEX unscheduled_work_location_id_bridge_idx ON bm.unscheduled_work(tenant_id,location_id,id);
CREATE INDEX employee_location_subject_id_bridge_idx
  ON bm.employee_location_assignments(tenant_id,employee_membership_id,id);
CREATE INDEX employee_location_location_id_bridge_idx
  ON bm.employee_location_assignments(tenant_id,location_id,id);

-- Personal calls use this inside their command transaction. The lock order is
-- session -> user -> location -> membership -> relationship. Correction
-- commands take their existing command/head locks before invoking it.
CREATE FUNCTION bm.assert_personal_timekeeping(
  requested_session_id uuid, context_tenant_id uuid, context_actor_id uuid,
  context_membership_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid
)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE current_context record;
BEGIN
  PERFORM session.id FROM bm_auth.sessions AS session
   WHERE session.id=requested_session_id AND session.user_id=context_actor_id
     AND session.selected_tenant_id=context_tenant_id
     AND session.selected_support_grant_id IS NULL
     AND session.auth_method IN ('email_otp','passkey')
     AND session.authenticated_at <= statement_timestamp()
     AND statement_timestamp() < session.expires_at
   FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM identity.id FROM bm_auth.users AS identity
   WHERE identity.id=context_actor_id AND identity.status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM location.id FROM bm.locations AS location
   WHERE location.tenant_id=context_tenant_id AND location.id=requested_location_id FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM membership.id FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id=context_tenant_id AND membership.id=context_membership_id
     AND membership.user_id=context_actor_id AND membership.status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM assignment.id FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id=context_tenant_id
     AND assignment.location_id=requested_location_id
     AND assignment.id=requested_employee_location_id
     AND assignment.employee_membership_id=context_membership_id
     AND assignment.status='active'
     AND assignment.active_from <= (statement_timestamp() AT TIME ZONE
       (SELECT location.timezone FROM bm.locations AS location
         WHERE location.tenant_id=context_tenant_id AND location.id=requested_location_id))::date
     AND (assignment.active_until IS NULL OR assignment.active_until >=
       (statement_timestamp() AT TIME ZONE
         (SELECT location.timezone FROM bm.locations AS location
           WHERE location.tenant_id=context_tenant_id AND location.id=requested_location_id))::date)
   FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403'; END IF;
  SELECT * INTO current_context FROM bm.timekeeping_context(requested_session_id,NULL);
  IF current_context.tenant_id IS DISTINCT FROM context_tenant_id OR
     current_context.actor_id IS DISTINCT FROM context_actor_id OR
     current_context.membership_id IS DISTINCT FROM context_membership_id OR
     current_context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
END
$$;

CREATE FUNCTION bm.create_own_time_log(
  requested_session_id uuid, requested_employee_location_id uuid,
  requested_shift_assignment_id uuid, requested_starts_at timestamptz,
  requested_ends_at timestamptz, requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb, requested_notes text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE context record; resolved_location_id uuid; authority jsonb; coverage jsonb;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,NULL);
  SELECT assignment.location_id INTO resolved_location_id
    FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id=context.tenant_id AND assignment.id=requested_employee_location_id;
  IF resolved_location_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  authority := bm.lock_timekeeping_replay_authority(
    requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
    context.membership_role,NULL,resolved_location_id,'create',
    ARRAY['operations.*']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,context.actor_id,
    context.membership_id,resolved_location_id,requested_employee_location_id);
  coverage := bm.evaluate_work_coverage(requested_session_id,resolved_location_id,
    requested_starts_at,requested_ends_at,'create',ARRAY['operations.*']::text[]);
  IF COALESCE((coverage->>'covered')::boolean,false) IS NOT TRUE OR
     NULLIF(coverage->>'employeeLocationId','')::uuid IS DISTINCT FROM requested_employee_location_id THEN
    RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403';
  END IF;
  IF coverage->>'authority'='published_assignment' THEN
    PERFORM assignment.id
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id=assignment.tenant_id
       AND schedule.location_id=assignment.location_id
       AND schedule.id=assignment.schedule_version_id
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.location_id=resolved_location_id
       AND assignment.id=requested_shift_assignment_id
       AND assignment.employee_location_assignment_id=requested_employee_location_id
       AND assignment.state='published' AND schedule.status='published'
       AND assignment.resolved_start_at<=requested_starts_at
       AND requested_ends_at<=assignment.resolved_end_at
     FOR SHARE OF assignment,schedule;
  ELSE
    PERFORM temporary.id FROM bm.temporary_coverage_grants AS temporary
     WHERE temporary.tenant_id=context.tenant_id
       AND temporary.location_id=resolved_location_id
       AND temporary.id=NULLIF(coverage->>'authorityId','')::uuid
       AND temporary.employee_location_assignment_id=requested_employee_location_id
       AND temporary.status='active'
       AND temporary.starts_at<=requested_starts_at
       AND requested_ends_at<=temporary.ends_at
       AND 'create'=ANY(temporary.allowed_actions)
       AND ARRAY['operations.*']::text[]<@temporary.allowed_fields
     FOR SHARE;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  RETURN bm.create_time_log(requested_session_id,NULL,resolved_location_id,
    requested_employee_location_id,requested_shift_assignment_id,requested_starts_at,
    requested_ends_at,requested_source_utc_offset_minutes,requested_breaks,requested_notes,command_key);
END
$$;

CREATE FUNCTION bm.correct_own_time_log(
  requested_session_id uuid, requested_time_log_id uuid, expected_version integer,
  requested_starts_at timestamptz, requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint, requested_breaks jsonb,
  requested_notes text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE context record; resolved_location_id uuid;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,NULL);
  IF context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  SELECT log.location_id INTO resolved_location_id FROM bm.time_logs AS log
   WHERE log.tenant_id=context.tenant_id AND log.id=requested_time_log_id;
  IF resolved_location_id IS NULL THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  PERFORM set_config('bm.timekeeping_personal','on',true);
  RETURN bm.correct_time_log(requested_session_id,NULL,resolved_location_id,
    requested_time_log_id,expected_version,requested_starts_at,requested_ends_at,
    requested_source_utc_offset_minutes,requested_breaks,requested_notes,command_key);
END
$$;

CREATE FUNCTION bm.submit_own_unscheduled_work(
  requested_session_id uuid, requested_employee_location_id uuid,
  requested_starts_at timestamptz, requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint, requested_breaks jsonb,
  requested_reason text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE context record; resolved_location_id uuid;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,NULL);
  SELECT assignment.location_id INTO resolved_location_id
    FROM bm.employee_location_assignments AS assignment
   WHERE assignment.tenant_id=context.tenant_id AND assignment.id=requested_employee_location_id;
  IF resolved_location_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal timekeeping unavailable' USING ERRCODE='BM403';
  END IF;
  PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,context.actor_id,
    context.membership_id,resolved_location_id,requested_employee_location_id);
  RETURN bm.submit_unscheduled_work(requested_session_id,NULL,resolved_location_id,
    requested_employee_location_id,requested_starts_at,requested_ends_at,
    requested_source_utc_offset_minutes,requested_breaks,requested_reason,command_key);
END
$$;

CREATE FUNCTION bm.correct_own_unscheduled_work(
  requested_session_id uuid, requested_exception_id uuid, expected_version integer,
  requested_starts_at timestamptz, requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint, requested_breaks jsonb,
  requested_reason text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM set_config('bm.timekeeping_personal','on',true);
  RETURN bm.correct_unscheduled_work(requested_session_id,NULL,requested_exception_id,
    expected_version,requested_starts_at,requested_ends_at,
    requested_source_utc_offset_minutes,requested_breaks,requested_reason,command_key);
END
$$;

CREATE FUNCTION bm.cancel_own_unscheduled_work(
  requested_session_id uuid, requested_exception_id uuid, expected_version integer,
  requested_notes text, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
  PERFORM set_config('bm.timekeeping_personal','on',true);
  RETURN bm.cancel_unscheduled_work(requested_session_id,NULL,requested_exception_id,
    expected_version,requested_notes,command_key);
END
$$;

-- Exact-ID detail never exposes the projection helper itself to the app role.
CREATE FUNCTION bm.get_unscheduled_work_detail(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_exception_id uuid, requested_subject_self boolean
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; current_row record; authority jsonb; personal_allowed boolean := false;
BEGIN
  IF requested_subject_self IS NULL THEN
    RAISE EXCEPTION 'invalid detail mode' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,requested_support_grant_id);
  SELECT exception.id,exception.location_id,exception.subject_membership_id,
         exception.employee_location_assignment_id,exception.current_revision_id
    INTO current_row
    FROM bm.unscheduled_work AS exception
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF requested_subject_self THEN
    IF context.support_grant_id IS NOT NULL OR
       context.membership_id IS DISTINCT FROM current_row.subject_membership_id THEN
      RETURN NULL;
    END IF;
    BEGIN
      PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
        context.actor_id,context.membership_id,current_row.location_id,
        current_row.employee_location_assignment_id);
      personal_allowed := true;
    EXCEPTION WHEN SQLSTATE 'BM403' THEN RETURN NULL;
    END;
  ELSIF context.support_grant_id IS NULL AND
        context.membership_id=current_row.subject_membership_id THEN
    BEGIN
      PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
        context.actor_id,context.membership_id,current_row.location_id,
        current_row.employee_location_assignment_id);
      personal_allowed := true;
    EXCEPTION WHEN SQLSTATE 'BM403' THEN personal_allowed := false;
    END;
  END IF;
  IF NOT personal_allowed THEN
    authority := bm.lock_timekeeping_replay_authority(
      requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
      context.membership_role,context.support_grant_id,current_row.location_id,
      'view',ARRAY['operations.*']::text[],false,statement_timestamp());
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  -- Re-read the exact row after locking the chosen authority. A concurrent
  -- revision may replace the head, but one statement observes one projection.
  SELECT exception.current_revision_id INTO current_row.current_revision_id
    FROM bm.unscheduled_work AS exception
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN bm.project_unscheduled_work(context.tenant_id,requested_exception_id,current_row.current_revision_id);
END
$$;

CREATE FUNCTION bm.lock_personal_list_principal(
  requested_session_id uuid, context_tenant_id uuid, context_actor_id uuid,
  context_membership_id uuid
)
RETURNS void LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE current_context record;
BEGIN
  PERFORM session.id FROM bm_auth.sessions AS session
   WHERE session.id=requested_session_id AND session.user_id=context_actor_id
     AND session.selected_tenant_id=context_tenant_id
     AND session.selected_support_grant_id IS NULL
     AND session.auth_method IN ('email_otp','passkey')
     AND session.authenticated_at<=statement_timestamp()
     AND statement_timestamp()<session.expires_at FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal list unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM identity.id FROM bm_auth.users AS identity
   WHERE identity.id=context_actor_id AND identity.status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal list unavailable' USING ERRCODE='BM403'; END IF;
  PERFORM membership.id FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id=context_tenant_id AND membership.id=context_membership_id
     AND membership.user_id=context_actor_id AND membership.status='active' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'personal list unavailable' USING ERRCODE='BM403'; END IF;
  SELECT * INTO current_context FROM bm.timekeeping_context(requested_session_id,NULL);
  IF current_context.tenant_id IS DISTINCT FROM context_tenant_id OR
     current_context.actor_id IS DISTINCT FROM context_actor_id OR
     current_context.membership_id IS DISTINCT FROM context_membership_id OR
     current_context.support_grant_id IS NOT NULL THEN
    RAISE EXCEPTION 'personal list unavailable' USING ERRCODE='BM403';
  END IF;
END
$$;

CREATE FUNCTION bm.seal_timekeeping_continuation(payload jsonb)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT encode(sha256(convert_to(payload::text || secret.secret::text,'UTF8')),'hex')
    FROM bm.timekeeping_cursor_secret AS secret WHERE singleton=true
$$;

CREATE FUNCTION bm.list_timekeeping_bridge(
  requested_session_id uuid, requested_support_grant_id uuid,
  requested_family text, requested_mode text, requested_location_id uuid,
  requested_continuation jsonb, requested_limit integer
)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE
  context record; location_item uuid; permitted_locations uuid[] := ARRAY[]::uuid[];
  authority jsonb; selected_authority jsonb; scope_before text; scope_after text;
  fence_value text; seal_value text; principal_value text; prior_payload jsonb; current_after uuid;
  page_items jsonb; has_more boolean; last_id uuid; next_payload jsonb;
  include_subject boolean; membership_version integer;
BEGIN
  IF requested_limit IS NULL OR requested_limit<1 OR requested_limit>100 OR
     requested_family NOT IN ('time_logs','unscheduled_work','employee_locations') OR
     requested_mode NOT IN ('self','location','reviewable') OR
     (requested_family='unscheduled_work' AND requested_mode='location') OR
     (requested_family<>'unscheduled_work' AND requested_mode='reviewable') OR
     (requested_mode='location' AND requested_location_id IS NULL) OR
     (requested_mode<>'location' AND requested_location_id IS NOT NULL) THEN
    RAISE EXCEPTION 'invalid workforce list input' USING ERRCODE='BM422';
  END IF;
  IF requested_continuation IS NOT NULL AND (
       jsonb_typeof(requested_continuation)<>'object' OR
       NOT (requested_continuation ?& ARRAY['v','family','mode','tenant','principal',
         'scope','fence','limit','after','seal']) OR
       jsonb_typeof(requested_continuation->'v')<>'number' OR
       jsonb_typeof(requested_continuation->'limit')<>'number' OR
       jsonb_typeof(requested_continuation->'family')<>'string' OR
       jsonb_typeof(requested_continuation->'mode')<>'string' OR
       jsonb_typeof(requested_continuation->'principal')<>'string' OR
       jsonb_typeof(requested_continuation->'scope')<>'string' OR
       jsonb_typeof(requested_continuation->'fence')<>'string' OR
       jsonb_typeof(requested_continuation->'after')<>'string' OR
       jsonb_typeof(requested_continuation->'seal')<>'string' OR
       requested_continuation->>'after' !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' OR
       requested_continuation->>'seal' !~ '^[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'malformed workforce continuation' USING ERRCODE='BM422';
  END IF;

  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id,requested_support_grant_id);
  principal_value := bm.seal_timekeeping_continuation(jsonb_build_object(
    'tenant',context.tenant_id,'actor',context.actor_id,
    'session',requested_session_id,'membership',context.membership_id,
    'support',context.support_grant_id));
  include_subject := requested_mode='self' OR
    (requested_mode='reviewable' AND context.support_grant_id IS NULL AND context.membership_id IS NOT NULL);
  IF requested_mode='self' THEN
    IF context.support_grant_id IS NOT NULL OR context.membership_id IS NULL THEN
      RAISE EXCEPTION 'personal list unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.lock_personal_list_principal(requested_session_id,context.tenant_id,
      context.actor_id,context.membership_id);
  ELSE
    IF requested_mode='location' THEN
      permitted_locations := ARRAY[requested_location_id];
    ELSE
      SELECT COALESCE(array_agg(location.id ORDER BY location.id),ARRAY[]::uuid[])
        INTO permitted_locations
        FROM bm.locations AS location
       WHERE location.tenant_id=context.tenant_id
         AND COALESCE((bm.resolve_operations_authority(
           context.tenant_id,context.actor_id,context.membership_id,
           context.membership_role,context.support_grant_id,location.id,
           'view',ARRAY['operations.*']::text[],false,statement_timestamp()
         )->>'allowed')::boolean,false);
    END IF;
    FOREACH location_item IN ARRAY permitted_locations LOOP
      selected_authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,location_item,'view',
        ARRAY['operations.*']::text[],false,statement_timestamp());
      IF COALESCE((selected_authority->>'allowed')::boolean,false) IS NOT TRUE THEN
        IF requested_mode='location' AND requested_continuation IS NULL THEN RETURN NULL; END IF;
        RAISE EXCEPTION 'workforce scope changed' USING ERRCODE='BM409',
          CONSTRAINT='timekeeping_continuation_conflict';
      END IF;
    END LOOP;
    IF include_subject THEN
      PERFORM bm.lock_personal_list_principal(requested_session_id,context.tenant_id,
        context.actor_id,context.membership_id);
    END IF;
  END IF;

  SELECT membership.version INTO membership_version
    FROM bm.tenant_memberships AS membership
   WHERE membership.tenant_id=context.tenant_id AND membership.id=context.membership_id;
  SELECT encode(sha256(convert_to(
    jsonb_build_object('locations',permitted_locations,'membership_version',membership_version,
      'membership_role',context.membership_role,'subject',CASE WHEN include_subject THEN context.membership_id ELSE NULL END,
      'authorities',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',location.id,
          'authority',bm.resolve_operations_authority(context.tenant_id,context.actor_id,
            context.membership_id,context.membership_role,context.support_grant_id,
            location.id,'view',ARRAY['operations.*']::text[],false,statement_timestamp()))
          ORDER BY location.id)
        FROM bm.locations AS location
       WHERE location.tenant_id=context.tenant_id
         AND location.id=ANY(permitted_locations)),'[]'::jsonb))::text,'UTF8')),'hex')
    INTO scope_before;
  IF requested_mode='reviewable' THEN
    SELECT COALESCE(array_agg(location.id ORDER BY location.id),ARRAY[]::uuid[])
      INTO permitted_locations
      FROM bm.locations AS location
     WHERE location.tenant_id=context.tenant_id
       AND COALESCE((bm.resolve_operations_authority(
         context.tenant_id,context.actor_id,context.membership_id,
         context.membership_role,context.support_grant_id,location.id,
         'view',ARRAY['operations.*']::text[],false,statement_timestamp()
       )->>'allowed')::boolean,false);
    SELECT encode(sha256(convert_to(
      jsonb_build_object('locations',permitted_locations,'membership_version',membership_version,
        'membership_role',context.membership_role,'subject',CASE WHEN include_subject THEN context.membership_id ELSE NULL END,
        'authorities',COALESCE((SELECT jsonb_agg(jsonb_build_object('id',location.id,
            'authority',bm.resolve_operations_authority(context.tenant_id,context.actor_id,
              context.membership_id,context.membership_role,context.support_grant_id,
              location.id,'view',ARRAY['operations.*']::text[],false,statement_timestamp()))
            ORDER BY location.id)
          FROM bm.locations AS location
         WHERE location.tenant_id=context.tenant_id
           AND location.id=ANY(permitted_locations)),'[]'::jsonb))::text,'UTF8')),'hex')
      INTO scope_after;
    IF scope_after<>scope_before THEN
      RAISE EXCEPTION 'workforce scope changed' USING ERRCODE='BM409',
        CONSTRAINT='timekeeping_continuation_conflict';
    END IF;
  END IF;

  INSERT INTO bm.timekeeping_list_fences(tenant_id,scope_kind,scope_id,family)
  SELECT context.tenant_id,'location',item,requested_family
    FROM unnest(permitted_locations) AS item
  ON CONFLICT DO NOTHING;
  IF include_subject THEN
    INSERT INTO bm.timekeeping_list_fences(tenant_id,scope_kind,scope_id,family)
    VALUES(context.tenant_id,'subject',context.membership_id,requested_family)
    ON CONFLICT DO NOTHING;
  END IF;
  SELECT encode(sha256(convert_to(COALESCE(jsonb_agg(
    jsonb_build_object('kind',locked.scope_kind,'id',locked.scope_id,'nonce',locked.nonce)
    ORDER BY locked.scope_kind,locked.scope_id)::text,'[]'),'UTF8')),'hex')
    INTO fence_value
    FROM (
      SELECT fence.scope_kind,fence.scope_id,fence.nonce
        FROM bm.timekeeping_list_fences AS fence
       WHERE fence.tenant_id=context.tenant_id AND fence.family=requested_family
         AND ((fence.scope_kind='location' AND fence.scope_id=ANY(permitted_locations)) OR
              (include_subject AND fence.scope_kind='subject' AND fence.scope_id=context.membership_id))
       ORDER BY fence.scope_kind,fence.scope_id FOR SHARE
    ) AS locked;
  IF requested_continuation IS NOT NULL THEN
    prior_payload := requested_continuation - 'seal';
    seal_value := bm.seal_timekeeping_continuation(prior_payload);
    IF seal_value IS DISTINCT FROM requested_continuation->>'seal' OR
       requested_continuation->>'v'<>'1' OR
       requested_continuation->>'family'<>requested_family OR
       requested_continuation->>'mode'<>requested_mode OR
       requested_continuation->>'tenant'<>context.tenant_id::text OR
       requested_continuation->>'principal'<>principal_value OR
       requested_continuation->>'location' IS DISTINCT FROM requested_location_id::text OR
       requested_continuation->>'scope'<>scope_before OR
       requested_continuation->>'fence'<>fence_value OR
       requested_continuation->>'limit'<>requested_limit::text THEN
      RAISE EXCEPTION 'workforce continuation stale' USING ERRCODE='BM409',
        CONSTRAINT='timekeeping_continuation_conflict';
    END IF;
    current_after := (requested_continuation->>'after')::uuid;
  END IF;

  IF requested_family='time_logs' THEN
    WITH candidates AS (
      SELECT log.id,log.current_revision_id
        FROM bm.time_logs AS log
       WHERE log.tenant_id=context.tenant_id AND log.current_state='active'
         AND (current_after IS NULL OR log.id>current_after)
         AND (CASE WHEN include_subject THEN log.subject_membership_id=context.membership_id
                   ELSE log.location_id=ANY(permitted_locations) END)
       ORDER BY log.id LIMIT requested_limit+1
    ), page AS (SELECT *,row_number() OVER (ORDER BY id) AS ordinal FROM candidates)
    SELECT COALESCE(jsonb_agg(bm.project_time_log(context.tenant_id,id,current_revision_id)
             ORDER BY id) FILTER (WHERE ordinal<=requested_limit),'[]'::jsonb),
           count(*)>requested_limit,
           (SELECT id FROM page WHERE ordinal=requested_limit)
      INTO page_items,has_more,last_id FROM page;
  ELSIF requested_family='unscheduled_work' THEN
    WITH candidates AS (
      SELECT exception.id,exception.current_revision_id
        FROM bm.unscheduled_work AS exception
       WHERE exception.tenant_id=context.tenant_id
         AND (current_after IS NULL OR exception.id>current_after)
         AND (exception.location_id=ANY(permitted_locations) OR
              (include_subject AND exception.subject_membership_id=context.membership_id))
       ORDER BY exception.id LIMIT requested_limit+1
    ), page AS (SELECT *,row_number() OVER (ORDER BY id) AS ordinal FROM candidates)
    SELECT COALESCE(jsonb_agg(bm.project_unscheduled_work(context.tenant_id,id,current_revision_id)
             ORDER BY id) FILTER (WHERE ordinal<=requested_limit),'[]'::jsonb),
           count(*)>requested_limit,
           (SELECT id FROM page WHERE ordinal=requested_limit)
      INTO page_items,has_more,last_id FROM page;
  ELSE
    WITH candidates AS (
      SELECT assignment.*,location.name,location.timezone
        FROM bm.employee_location_assignments AS assignment
        JOIN bm.locations AS location
          ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
       WHERE assignment.tenant_id=context.tenant_id
         AND (current_after IS NULL OR assignment.id>current_after)
         AND (CASE WHEN include_subject THEN assignment.employee_membership_id=context.membership_id
                   ELSE assignment.location_id=ANY(permitted_locations) END)
       ORDER BY assignment.id LIMIT requested_limit+1
    ), page AS (SELECT *,row_number() OVER (ORDER BY id) AS ordinal FROM candidates)
    SELECT COALESCE(jsonb_agg(CASE WHEN include_subject THEN
             jsonb_build_object('id',id,'location_id',location_id,'location_name',name,
               'timezone',timezone,'status',status)
           ELSE
             jsonb_build_object('id',id,'tenant_id',tenant_id,'location_id',location_id,
               'subject_membership_id',employee_membership_id,'version',version,
               'status',status,'payroll_state',COALESCE(payroll_state,'configuration_required'),
               'employer_workweek_group_id',employer_workweek_group_id)
           END ORDER BY id) FILTER (WHERE ordinal<=requested_limit),'[]'::jsonb),
           count(*)>requested_limit,
           (SELECT id FROM page WHERE ordinal=requested_limit)
      INTO page_items,has_more,last_id FROM page;
  END IF;
  IF has_more THEN
    next_payload := jsonb_build_object('v',1,'family',requested_family,'mode',requested_mode,
      'tenant',context.tenant_id,'principal',principal_value,
      'location',requested_location_id,'scope',scope_before,'fence',fence_value,
      'limit',requested_limit,'after',last_id);
    next_payload := next_payload || jsonb_build_object('seal',bm.seal_timekeeping_continuation(next_payload));
  END IF;
  RETURN jsonb_build_object('items',page_items,'continuation',next_payload);
END
$$;

CREATE FUNCTION bm.list_time_logs_bridge(uuid,uuid,uuid,boolean,jsonb,integer)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.list_timekeeping_bridge($1,$2,'time_logs',
    CASE WHEN $4 THEN 'self' ELSE 'location' END,$3,$5,$6)
$$;
CREATE FUNCTION bm.list_unscheduled_work_bridge(uuid,uuid,boolean,jsonb,integer)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.list_timekeeping_bridge($1,$2,'unscheduled_work',
    CASE WHEN $3 THEN 'self' ELSE 'reviewable' END,NULL,$4,$5)
$$;
CREATE FUNCTION bm.list_employee_locations_bridge(uuid,uuid,uuid,boolean,jsonb,integer)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT bm.list_timekeeping_bridge($1,$2,'employee_locations',
    CASE WHEN $4 THEN 'self' ELSE 'location' END,$3,$5,$6)
$$;

-- Compatible command replacements: same signatures and operation namespaces.
CREATE OR REPLACE FUNCTION bm.correct_time_log(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_time_log_id uuid,
  expected_version integer,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; current_row record; authority jsonb; employee_row record;
  coverage_row record;
  day_row record; worked numeric; whole_minutes bigint; remaining_seconds numeric;
  flags text[]; command_payload jsonb; replay record; existing_command record;
  replay_response jsonb;
  request_hash text; revision_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid(); audit_id uuid := gen_random_uuid();
  outbox_event_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 THEN RAISE EXCEPTION 'expected version required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('time_log_id',requested_time_log_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'source_utc_offset_minutes',requested_source_utc_offset_minutes,'breaks',requested_breaks,'notes',COALESCE(requested_notes,''));
  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE = 'BM422';
  END IF;
  -- Identify a completed replay without disclosing it. Changed payloads retain
  -- idempotency-conflict precedence even when current authority has since ended.
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context.tenant_id
     AND command_record.actor_id = context.actor_id
     AND command_record.operation = 'timekeeping.time_log.correct'
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE = 'BM409', CONSTRAINT = 'operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  SELECT log.*, revision.planned_start, revision.planned_end, revision.shift_assignment_id
    INTO current_row
    FROM bm.time_logs AS log
    JOIN bm.time_log_revisions AS revision ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
   WHERE log.tenant_id=context.tenant_id AND log.location_id=requested_location_id AND log.id=requested_time_log_id
   FOR UPDATE OF log;
  IF NOT FOUND THEN RAISE EXCEPTION 'time log not authorized' USING ERRCODE = 'BM403'; END IF;
  IF replay_response IS NOT NULL OR current_setting('bm.timekeeping_personal',true) = 'on' THEN
    authority := bm.lock_timekeeping_replay_authority(
      requested_session_id, context.tenant_id, context.actor_id, context.membership_id,
      context.membership_role, context.support_grant_id, requested_location_id, 'edit',
      ARRAY['operations.*']::text[], true, statement_timestamp()
    );
  ELSE
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, requested_location_id, 'edit',
      ARRAY['operations.*']::text[], true, statement_timestamp()
    );
  END IF;
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403'; END IF;
  IF current_setting('bm.timekeeping_personal',true) = 'on' THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal time log unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
      context.actor_id,context.membership_id,requested_location_id,
      current_row.employee_location_assignment_id);
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='BM403';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'time log correction window closed' USING ERRCODE='BM403';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context.tenant_id, requested_location_id, current_row.employee_location_assignment_id, requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  IF current_row.authorization_basis = 'published_assignment' THEN
    SELECT assignment.id INTO coverage_row
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.id = current_row.shift_assignment_id
       AND assignment.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND assignment.state = 'published'
       AND schedule.status = 'published'
       AND employee_location.status = 'active'
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND assignment.resolved_start_at <= requested_starts_at
       AND requested_ends_at <= assignment.resolved_end_at
     FOR SHARE OF assignment, schedule, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  ELSIF current_row.authorization_basis = 'temporary_assignment' THEN
    SELECT coverage.id INTO coverage_row
      FROM bm.temporary_coverage_grants AS coverage
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = coverage.tenant_id
       AND employee_location.location_id = coverage.location_id
       AND employee_location.id = coverage.employee_location_assignment_id
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = employee_location.tenant_id
       AND membership.id = employee_location.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.location_id = requested_location_id
       AND coverage.id = current_row.schedule_authority_id
       AND coverage.employee_location_assignment_id = current_row.employee_location_assignment_id
       AND employee_location.employee_membership_id = current_row.subject_membership_id
       AND coverage.status = 'active'
       AND employee_location.status = 'active'
       AND membership.status = 'active'
       AND employee_location.active_from <= (requested_starts_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR employee_location.active_until >=
           ((requested_ends_at - interval '1 microsecond') AT TIME ZONE location.timezone)::date)
       AND coverage.starts_at <= requested_starts_at
       AND requested_ends_at <= coverage.ends_at
       AND 'create' = ANY(coverage.allowed_actions)
       AND ARRAY['operations.*']::text[] <@ coverage.allowed_fields
     FOR SHARE OF coverage, employee_location, membership;
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='BM403'; END IF;
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE='BM422'; END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  whole_minutes := floor(worked / 60); remaining_seconds := worked - whole_minutes * 60;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key, command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
    RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,
    current_row.unscheduled_work_id IS NOT NULL);
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id, requested_location_id, requested_starts_at, true);
  INSERT INTO bm.time_log_revisions
    (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
     shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
  VALUES
    (context.tenant_id,revision_id,requested_time_log_id,requested_location_id,current_row.employee_location_assignment_id,
     current_row.subject_membership_id,current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,
     context.support_grant_id,saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,day_row.id,
     bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),current_row.shift_assignment_id,current_row.planned_start,
     current_row.planned_end,worked,whole_minutes,remaining_seconds,flags,COALESCE(requested_notes,''),'corrected','active',command_id);
  INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  UPDATE bm.time_logs SET current_revision_id=revision_id,current_version=current_version+1,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=requested_time_log_id AND current_version=expected_version;
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,audit_id,requested_location_id,context.actor_id,context.actor_kind,context.support_grant_id,
    'workforce.time_log.corrected','time_log',requested_time_log_id,current_row.current_version+1,
    jsonb_build_object('record_id',requested_time_log_id,'revision_id',revision_id,'previous_revision_id',current_row.current_revision_id));
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,requested_location_id,'time_log',requested_time_log_id,current_row.current_version+1,
    'workforce.time_log.changed.v1',1,jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
    command_id,jsonb_build_object('time_log_id',requested_time_log_id,'change','corrected'),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key,
    jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text));
  RETURN jsonb_build_object('id',requested_time_log_id,'version',current_row.current_version+1,'status','active','request_id',command_id::text);
END
$$;

CREATE OR REPLACE FUNCTION bm.correct_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_exception_id uuid,
  expected_version integer,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_reason text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; current_row record; day_row record; employee_row record; command_payload jsonb; replay record; authority jsonb; existing_command record; replay_response jsonb; request_hash text;
  log_row record; log_revision_id uuid := gen_random_uuid(); log_audit_id uuid := gen_random_uuid();
  log_outbox_event_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 OR requested_ends_at <= requested_starts_at OR
     requested_reason IS NULL OR length(btrim(requested_reason))=0 OR length(btrim(requested_reason))>4000 THEN
    RAISE EXCEPTION 'invalid unscheduled correction' USING ERRCODE='BM422';
  END IF;
  PERFORM bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('exception_id',requested_exception_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'breaks',requested_breaks,'reason',btrim(requested_reason));

  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE='BM422';
  END IF;
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id=context.tenant_id
     AND command_record.actor_id=context.actor_id
     AND command_record.operation='timekeeping.unscheduled.correct'
     AND command_record.idempotency_key=command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  SELECT exception.*, revision.business_day_id
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='BM403'; END IF;

  IF current_setting('bm.timekeeping_personal',true) = 'on' OR
     (context.support_grant_id IS NULL AND context.membership_role='employee') THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
      context.actor_id,context.membership_id,current_row.location_id,
      current_row.employee_location_assignment_id);
  ELSE
    IF replay_response IS NOT NULL THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,current_row.location_id,
        'edit',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    ELSE
      authority := bm.resolve_operations_authority(
        context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
        context.support_grant_id,current_row.location_id,'edit',
        ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    END IF;
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'unscheduled correction window closed' USING ERRCODE='BM403';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context.tenant_id,current_row.location_id,current_row.employee_location_assignment_id,requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM403'; END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.correct',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state = 'cancelled' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  IF current_row.approved_time_log_id IS NOT NULL THEN
    SELECT log.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes,
           revision.business_day_id, revision.monday_week, revision.shift_assignment_id,
           revision.planned_start, revision.planned_end, revision.worked_seconds,
           revision.worked_whole_minutes, revision.worked_remaining_seconds,
           revision.flags, revision.notes
      INTO log_row
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id=log.tenant_id
       AND revision.id=log.current_revision_id
     WHERE log.tenant_id=context.tenant_id
       AND log.id=current_row.approved_time_log_id
     FOR UPDATE OF log;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'linked time log unavailable' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
    END IF;
    INSERT INTO bm.time_log_revisions
      (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
       actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
       shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
    VALUES
      (context.tenant_id,log_revision_id,log_row.id,log_row.location_id,log_row.employee_location_assignment_id,
       log_row.subject_membership_id,log_row.current_version+1,log_row.current_revision_id,context.actor_id,context.actor_kind,
       context.support_grant_id,saved_at,log_row.starts_at,log_row.ends_at,log_row.source_utc_offset_minutes,
       log_row.business_day_id,log_row.monday_week,log_row.shift_assignment_id,log_row.planned_start,log_row.planned_end,
       log_row.worked_seconds,log_row.worked_whole_minutes,log_row.worked_remaining_seconds,log_row.flags,log_row.notes,
       'cancelled','cancelled',command_id);
    INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
    SELECT context.tenant_id, log_revision_id, ordinal, starts_at, ends_at
      FROM bm.time_log_breaks
     WHERE tenant_id=context.tenant_id
       AND time_log_revision_id=log_row.current_revision_id;
    UPDATE bm.time_logs
       SET current_revision_id=log_revision_id,current_version=current_version+1,current_state='cancelled',updated_at=saved_at
     WHERE tenant_id=context.tenant_id
       AND id=log_row.id
       AND current_version=log_row.current_version;
    INSERT INTO bm.audit_events
      (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
    VALUES
      (context.tenant_id,log_audit_id,log_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
       'workforce.time_log.cancelled','time_log',log_row.id,log_row.current_version+1,
       jsonb_build_object('record_id',log_row.id,'revision_id',log_revision_id,'unscheduled_work_id',current_row.id,
                          'reason','unscheduled_work_returned_to_review'));
    INSERT INTO bm.outbox_events
      (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
    VALUES
      (context.tenant_id,log_outbox_event_id,log_row.location_id,'time_log',log_row.id,log_row.current_version+1,
       'workforce.time_log.changed.v1',1,
       jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
       command_id,jsonb_build_object('time_log_id',log_row.id,'change','cancelled','unscheduled_work_id',current_row.id),saved_at);
  END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id,current_row.location_id,requested_starts_at,true);
  INSERT INTO bm.unscheduled_work_revisions
    (tenant_id,id,unscheduled_work_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,reason,state,change,command_id)
  VALUES
    (context.tenant_id,revision_id,current_row.id,current_row.location_id,current_row.employee_location_assignment_id,current_row.subject_membership_id,
     current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,context.support_grant_id,saved_at,
     requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,day_row.id,
     bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),btrim(requested_reason),'pending','corrected',command_id);
  INSERT INTO bm.unscheduled_work_breaks (tenant_id,unscheduled_work_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  UPDATE bm.unscheduled_work SET current_revision_id=revision_id,current_version=current_version+1,current_state='pending',
    approved_time_log_id=current_row.approved_time_log_id,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=current_row.id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,current_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
     'workforce.unscheduled_work.corrected','unscheduled_work',current_row.id,current_row.current_version+1,
     jsonb_build_object('record_id',current_row.id,'revision_id',revision_id,'approved_time_log_id',current_row.approved_time_log_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,current_row.location_id,'unscheduled_work',current_row.id,current_row.current_version+1,
     'workforce.unscheduled_work.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
     command_id,jsonb_build_object('unscheduled_work_id',current_row.id,'change','corrected','approved_time_log_id',current_row.approved_time_log_id),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.correct',command_key,
    bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id));
  RETURN bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id);
END
$$;

CREATE OR REPLACE FUNCTION bm.cancel_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_exception_id uuid,
  expected_version integer,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; current_row record; command_payload jsonb; replay record; authority jsonb; existing_command record; replay_response jsonb; request_hash text;
  log_row record; log_revision_id uuid := gen_random_uuid(); log_audit_id uuid := gen_random_uuid();
  log_outbox_event_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 THEN RAISE EXCEPTION 'expected version required' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  command_payload := jsonb_build_object('exception_id',requested_exception_id,'expected_version',expected_version,'notes',COALESCE(requested_notes,''));

  request_hash := bm.operations_command_hash(command_payload);
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid operations idempotency key' USING ERRCODE='BM422';
  END IF;
  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing_command
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id=context.tenant_id
     AND command_record.actor_id=context.actor_id
     AND command_record.operation='timekeeping.unscheduled.cancel'
     AND command_record.idempotency_key=command_key
   FOR UPDATE;
  IF FOUND THEN
    IF existing_command.prior_hash <> request_hash OR existing_command.response IS NULL THEN
      RAISE EXCEPTION 'operations idempotency conflict'
        USING ERRCODE='BM409', CONSTRAINT='operations_idempotency_conflict';
    END IF;
    replay_response := existing_command.response;
  END IF;
  SELECT exception.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes, revision.business_day_id,
         revision.monday_week, revision.reason
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='BM403'; END IF;

  IF current_setting('bm.timekeeping_personal',true) = 'on' OR
     (context.support_grant_id IS NULL AND context.membership_role='employee') THEN
    IF context.support_grant_id IS NOT NULL OR
       current_row.subject_membership_id IS DISTINCT FROM context.membership_id OR
       current_row.original_author_kind <> 'tenant_membership' OR
       current_row.original_author_id IS DISTINCT FROM context.membership_id OR
       statement_timestamp() >= current_row.editable_until THEN
      RAISE EXCEPTION 'personal unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
    PERFORM bm.assert_personal_timekeeping(requested_session_id,context.tenant_id,
      context.actor_id,context.membership_id,current_row.location_id,
      current_row.employee_location_assignment_id);
  ELSE
    IF replay_response IS NOT NULL THEN
      authority := bm.lock_timekeeping_replay_authority(
        requested_session_id,context.tenant_id,context.actor_id,context.membership_id,
        context.membership_role,context.support_grant_id,current_row.location_id,
        'cancel',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    ELSE
      authority := bm.resolve_operations_authority(
        context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
        context.support_grant_id,current_row.location_id,'cancel',
        ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
    END IF;
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled work unavailable' USING ERRCODE='BM403';
    END IF;
  END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.cancel',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state = 'cancelled' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  IF current_row.approved_time_log_id IS NOT NULL THEN
    SELECT log.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes,
           revision.business_day_id, revision.monday_week, revision.shift_assignment_id,
           revision.planned_start, revision.planned_end, revision.worked_seconds,
           revision.worked_whole_minutes, revision.worked_remaining_seconds,
           revision.flags, revision.notes
      INTO log_row
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id=log.tenant_id
       AND revision.id=log.current_revision_id
     WHERE log.tenant_id=context.tenant_id
       AND log.id=current_row.approved_time_log_id
     FOR UPDATE OF log;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'linked time log unavailable' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
    END IF;
    IF log_row.current_state <> 'cancelled' THEN
      INSERT INTO bm.time_log_revisions
        (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
         actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
         shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
      VALUES
        (context.tenant_id,log_revision_id,log_row.id,log_row.location_id,log_row.employee_location_assignment_id,
         log_row.subject_membership_id,log_row.current_version+1,log_row.current_revision_id,context.actor_id,context.actor_kind,
         context.support_grant_id,saved_at,log_row.starts_at,log_row.ends_at,log_row.source_utc_offset_minutes,
         log_row.business_day_id,log_row.monday_week,log_row.shift_assignment_id,log_row.planned_start,log_row.planned_end,
         log_row.worked_seconds,log_row.worked_whole_minutes,log_row.worked_remaining_seconds,log_row.flags,log_row.notes,
         'cancelled','cancelled',command_id);
      INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
      SELECT context.tenant_id, log_revision_id, ordinal, starts_at, ends_at
        FROM bm.time_log_breaks
       WHERE tenant_id=context.tenant_id
         AND time_log_revision_id=log_row.current_revision_id;
      UPDATE bm.time_logs
         SET current_revision_id=log_revision_id,current_version=current_version+1,current_state='cancelled',updated_at=saved_at
       WHERE tenant_id=context.tenant_id
         AND id=log_row.id
         AND current_version=log_row.current_version;
      INSERT INTO bm.audit_events
        (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
      VALUES
        (context.tenant_id,log_audit_id,log_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
         'workforce.time_log.cancelled','time_log',log_row.id,log_row.current_version+1,
         jsonb_build_object('record_id',log_row.id,'revision_id',log_revision_id,'unscheduled_work_id',current_row.id,
                            'reason','unscheduled_work_cancelled'));
      INSERT INTO bm.outbox_events
        (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
      VALUES
        (context.tenant_id,log_outbox_event_id,log_row.location_id,'time_log',log_row.id,log_row.current_version+1,
         'workforce.time_log.changed.v1',1,
         jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
         command_id,jsonb_build_object('time_log_id',log_row.id,'change','cancelled','unscheduled_work_id',current_row.id),saved_at);
    END IF;
  END IF;
  INSERT INTO bm.unscheduled_work_revisions
    (tenant_id,id,unscheduled_work_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,reason,state,change,command_id)
  VALUES
    (context.tenant_id,revision_id,current_row.id,current_row.location_id,current_row.employee_location_assignment_id,current_row.subject_membership_id,
     current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,context.support_grant_id,saved_at,
     current_row.starts_at,current_row.ends_at,current_row.source_utc_offset_minutes,current_row.business_day_id,current_row.monday_week,
     current_row.reason,'cancelled','cancelled',command_id);
  INSERT INTO bm.unscheduled_work_breaks (tenant_id,unscheduled_work_revision_id,ordinal,starts_at,ends_at)
  SELECT tenant_id, revision_id, ordinal, starts_at, ends_at FROM bm.unscheduled_work_breaks
   WHERE tenant_id=context.tenant_id AND unscheduled_work_revision_id=current_row.current_revision_id;
  UPDATE bm.unscheduled_work SET current_revision_id=revision_id,current_version=current_version+1,current_state='cancelled',
    approved_time_log_id=current_row.approved_time_log_id,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=current_row.id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,current_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
     'workforce.unscheduled_work.cancelled','unscheduled_work',current_row.id,current_row.current_version+1,
     jsonb_build_object('record_id',current_row.id,'revision_id',revision_id,'approved_time_log_id',current_row.approved_time_log_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,current_row.location_id,'unscheduled_work',current_row.id,current_row.current_version+1,
     'workforce.unscheduled_work.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
     command_id,jsonb_build_object('unscheduled_work_id',current_row.id,'change','cancelled','approved_time_log_id',current_row.approved_time_log_id),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.cancel',command_key,
    jsonb_build_object('id',current_row.id,'version',current_row.current_version+1,'status','cancelled','request_id',command_id::text));
  RETURN jsonb_build_object('id',current_row.id,'version',current_row.current_version+1,'status','cancelled','request_id',command_id::text);
END
$$;

ALTER TABLE bm.timekeeping_list_fences OWNER TO bm_queue_executor;
ALTER TABLE bm.timekeeping_cursor_secret OWNER TO bm_queue_executor;
ALTER FUNCTION bm.bump_timekeeping_fence(uuid,text,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.invalidate_timekeeping_lists() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.assert_personal_timekeeping(uuid,uuid,uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_own_time_log(uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_own_time_log(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.submit_own_unscheduled_work(uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_own_unscheduled_work(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.cancel_own_unscheduled_work(uuid,uuid,integer,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_unscheduled_work_detail(uuid,uuid,uuid,boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.lock_personal_list_principal(uuid,uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.seal_timekeeping_continuation(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_timekeeping_bridge(uuid,uuid,text,text,uuid,jsonb,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_time_logs_bridge(uuid,uuid,uuid,boolean,jsonb,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_unscheduled_work_bridge(uuid,uuid,boolean,jsonb,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_employee_locations_bridge(uuid,uuid,uuid,boolean,jsonb,integer) OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION
  bm.bump_timekeeping_fence(uuid,text,uuid,text),
  bm.invalidate_timekeeping_lists(),
  bm.assert_personal_timekeeping(uuid,uuid,uuid,uuid,uuid,uuid),
  bm.create_own_time_log(uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_own_time_log(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.submit_own_unscheduled_work(uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_own_unscheduled_work(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.cancel_own_unscheduled_work(uuid,uuid,integer,text,text),
  bm.get_unscheduled_work_detail(uuid,uuid,uuid,boolean),
  bm.lock_personal_list_principal(uuid,uuid,uuid,uuid),
  bm.seal_timekeeping_continuation(jsonb),
  bm.list_timekeeping_bridge(uuid,uuid,text,text,uuid,jsonb,integer),
  bm.list_time_logs_bridge(uuid,uuid,uuid,boolean,jsonb,integer),
  bm.list_unscheduled_work_bridge(uuid,uuid,boolean,jsonb,integer),
  bm.list_employee_locations_bridge(uuid,uuid,uuid,boolean,jsonb,integer)
FROM PUBLIC,bm_worker;
GRANT EXECUTE ON FUNCTION
  bm.create_own_time_log(uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_own_time_log(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.submit_own_unscheduled_work(uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_own_unscheduled_work(uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.cancel_own_unscheduled_work(uuid,uuid,integer,text,text),
  bm.get_unscheduled_work_detail(uuid,uuid,uuid,boolean),
  bm.list_time_logs_bridge(uuid,uuid,uuid,boolean,jsonb,integer),
  bm.list_unscheduled_work_bridge(uuid,uuid,boolean,jsonb,integer),
  bm.list_employee_locations_bridge(uuid,uuid,uuid,boolean,jsonb,integer)
TO bm_app;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
