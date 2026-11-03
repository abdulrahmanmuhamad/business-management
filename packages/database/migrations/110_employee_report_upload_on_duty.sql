-- Phase 2a (D-44): an employee may upload the daily POS report or the PNC report only while
-- on a published shift, with the grace period, that carries the matching report duty.
-- Before this, bm.evidence_action_authorized refused every employee (only owner, partner and
-- manager grants could create evidence), so a responsible employee could never upload.
--
-- Scope kept narrow on purpose:
--   * only evidence with sensitivity 'operational' (the POS and PNC report purposes);
--     entry attachments (sensitivity 'unknown') keep their own record-bound path;
--   * only the person who started the upload may add its content (write guard below);
--   * the duty must match the purpose (POS duty for POS reports, PNC duty for PNC reports);
--   * no view access: an employee cannot read report evidence back through RLS.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- True when the user is an active employee at the location with a published shift covering
-- p_at (including that shift's own grace before and after) that carries the requested duty.
-- A NULL purpose means either report duty.
CREATE FUNCTION bm.employee_report_duty_live(
  p_tenant uuid, p_location uuid, p_user uuid, p_purpose text, p_at timestamptz
) RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT EXISTS (
    SELECT 1
      FROM bm.tenant_memberships AS membership
      JOIN bm_auth.users AS identity
        ON identity.id = membership.user_id AND identity.status = 'active'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = membership.tenant_id
       AND employee_location.employee_membership_id = membership.id
       AND employee_location.location_id = p_location
       AND employee_location.status = 'active'
      JOIN bm.locations AS location
        ON location.tenant_id = employee_location.tenant_id
       AND location.id = employee_location.location_id
      JOIN bm.shift_assignments AS assignment
        ON assignment.tenant_id = employee_location.tenant_id
       AND assignment.location_id = employee_location.location_id
       AND assignment.employee_location_assignment_id = employee_location.id
       AND assignment.state = 'published'
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.location_id = assignment.location_id
       AND schedule.id = assignment.schedule_version_id
       AND schedule.status = 'published'
      JOIN bm.shift_assignment_responsibilities AS duty
        ON duty.tenant_id = assignment.tenant_id
       AND duty.shift_assignment_id = assignment.id
       AND duty.responsibility IN ('pos_report', 'pnc_report')
       AND (p_purpose IS NULL OR duty.responsibility = p_purpose)
     WHERE membership.tenant_id = p_tenant
       AND membership.user_id = p_user
       AND membership.role = 'employee'
       AND membership.status = 'active'
       AND p_purpose IS DISTINCT FROM 'entry_attachment'
       AND employee_location.active_from <= (p_at AT TIME ZONE location.timezone)::date
       AND (employee_location.active_until IS NULL OR
            employee_location.active_until >= (p_at AT TIME ZONE location.timezone)::date)
       AND assignment.resolved_start_at - assignment.grace_before_seconds * interval '1 second' <= p_at
       AND p_at < assignment.resolved_end_at + assignment.grace_after_seconds * interval '1 second'
  )
$function$;
ALTER FUNCTION bm.employee_report_duty_live(uuid, uuid, uuid, text, timestamptz) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.employee_report_duty_live(uuid, uuid, uuid, text, timestamptz) FROM PUBLIC, bm_worker;

-- Same body as migration 019 with one added alternative: the on-duty employee may CREATE
-- operational (report) evidence. Every other action, field and role path is unchanged.
CREATE OR REPLACE FUNCTION bm.evidence_action_authorized(
  row_tenant_id uuid,
  row_location_id uuid,
  required_action text,
  required_field text,
  row_sensitivity text
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT row_tenant_id = bm.current_tenant_id()
    AND row_location_id IS NOT NULL
    AND bm.current_actor_id() IS NOT NULL
    AND EXISTS (
      SELECT 1 FROM bm_auth.users AS identity
       WHERE identity.id = bm.current_actor_id() AND identity.status = 'active'
    )
    AND (
      (
        bm.current_support_grant_id() IS NULL
        AND (
          (
            bm.evidence_business_permission_allows(
              row_tenant_id, row_location_id, 'evidence', required_action, required_field
            )
            AND (
              required_action <> 'view' OR row_sensitivity = 'operational' OR
              (row_sensitivity IN ('payroll', 'mixed') AND
                bm.evidence_business_permission_allows(
                  row_tenant_id, row_location_id, 'payroll', 'view', required_field
                ))
            )
          ) OR (
            required_action = 'create' AND required_field = 'evidence'
            AND row_sensitivity = 'operational'
            AND bm.employee_report_duty_live(
              row_tenant_id, row_location_id, bm.current_actor_id(), NULL, statement_timestamp()
            )
          )
        )
      ) OR (
        bm.current_support_grant_id() IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM bm.support_grants AS support
           WHERE support.tenant_id = row_tenant_id
             AND support.id = bm.current_support_grant_id()
             AND support.administrator_user_id = bm.current_actor_id()
             AND support.status = 'approved'
             AND support.starts_at <= statement_timestamp()
             AND statement_timestamp() < support.ends_at
             AND row_location_id = ANY(support.locations)
             AND 'evidence' = ANY(support.features)
             AND required_action = ANY(support.actions)
             AND ('*' = ANY(support.fields) OR required_field = ANY(support.fields))
             AND (support.mode = 'FULL' OR required_action IN ('view', 'export'))
             AND (
               required_action <> 'view' OR row_sensitivity = 'operational' OR
               (row_sensitivity IN ('payroll', 'mixed') AND 'payroll' = ANY(support.features))
             )
        )
        AND bm.is_active_platform_administrator(bm.current_actor_id())
      )
    )
$$;

-- Same body as migration 019. An employee (who can only reach this function through the new
-- alternative above) may start only a report upload whose own duty is live right now.
CREATE OR REPLACE FUNCTION bm.start_evidence_intake(
  requested_location_id uuid,
  original_filename text,
  declared_media_type text,
  declared_byte_size bigint,
  declared_checksum_sha256 text,
  evidence_purpose text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  idempotency record;
  command_payload jsonb;
  created_evidence_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid();
  evidence_sensitivity text := CASE WHEN evidence_purpose = 'entry_attachment'
    THEN 'unknown' ELSE 'operational' END;
  response jsonb;
BEGIN
  SELECT * INTO STRICT context FROM bm.require_evidence_command_context(
    requested_location_id, 'create', 'evidence', evidence_sensitivity
  );
  IF EXISTS (
    SELECT 1 FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = context.tenant_id
       AND membership.user_id = context.actor_id
       AND membership.role = 'employee' AND membership.status = 'active'
  ) AND (
    context.support_grant_id IS NOT NULL OR
    evidence_purpose NOT IN ('pos_report', 'pnc_report') OR
    NOT bm.employee_report_duty_live(
      context.tenant_id, requested_location_id, context.actor_id, evidence_purpose, statement_timestamp()
    )
  ) THEN
    RAISE EXCEPTION 'Evidence command scope is not authorized' USING ERRCODE = '42501';
  END IF;
  command_payload := jsonb_build_object(
    'location_id', requested_location_id::text,
    'original_filename', original_filename,
    'declared_media_type', declared_media_type,
    'declared_byte_size', declared_byte_size,
    'declared_checksum_sha256', declared_checksum_sha256,
    'purpose', evidence_purpose
  );
  SELECT * INTO STRICT idempotency
    FROM bm.reserve_evidence_command('evidence.start_intake', command_key, command_payload);
  IF idempotency.replayed THEN
    RETURN idempotency.stored_response;
  END IF;

  INSERT INTO bm.evidence_objects
    (tenant_id, id, location_id, purpose, source_kind, sensitivity, status,
     created_by_actor_id, retention_record_type, archive_after)
  VALUES
    (context.tenant_id, created_evidence_id, requested_location_id, evidence_purpose,
     'manual_upload', evidence_sensitivity, 'awaiting_content', context.actor_id,
     'evidence', transaction_timestamp() + interval '3 years');

  INSERT INTO bm.evidence_intake_declarations
    (tenant_id, evidence_id, original_filename, declared_media_type,
     declared_byte_size, declared_checksum_sha256, created_by_actor_id)
  VALUES
    (context.tenant_id, created_evidence_id, original_filename, declared_media_type,
     declared_byte_size, declared_checksum_sha256, context.actor_id);

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, support_grant_id,
     action, record_type, record_id, record_version, details)
  VALUES
    (context.tenant_id, audit_id, requested_location_id, context.actor_id,
     CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
     context.support_grant_id, 'evidence.intake_started', 'evidence',
     created_evidence_id, 1,
     jsonb_build_object('source', 'bm-008-foundation', 'status', 'awaiting_content'));

  response := jsonb_build_object(
    'id', created_evidence_id, 'version', 1, 'state', 'awaiting_content'
  );
  PERFORM bm.complete_evidence_command('evidence.start_intake', command_key, response);
  RETURN response;
END
$$;

-- An employee may add content to a POS or PNC report upload only if they started it and their
-- duty is live. Entry attachments are not touched: they keep their own record-bound path.
CREATE FUNCTION bm.guard_employee_report_content() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF EXISTS (
    SELECT 1 FROM bm.tenant_memberships AS membership
     WHERE membership.tenant_id = NEW.tenant_id AND membership.user_id = NEW.created_by_actor_id
       AND membership.role = 'employee' AND membership.status = 'active'
  ) AND EXISTS (
    SELECT 1 FROM bm.evidence_objects AS evidence
     WHERE evidence.tenant_id = NEW.tenant_id AND evidence.id = NEW.evidence_id
       AND evidence.purpose IN ('pos_report', 'pnc_report')
  ) AND NOT EXISTS (
    SELECT 1 FROM bm.evidence_objects AS evidence
     WHERE evidence.tenant_id = NEW.tenant_id AND evidence.id = NEW.evidence_id
       AND evidence.created_by_actor_id = NEW.created_by_actor_id
       AND evidence.purpose IN ('pos_report', 'pnc_report')
       AND bm.employee_report_duty_live(
         evidence.tenant_id, evidence.location_id, NEW.created_by_actor_id, evidence.purpose,
         statement_timestamp())
  ) THEN
    RAISE EXCEPTION 'Evidence command scope is not authorized' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $function$;
ALTER FUNCTION bm.guard_employee_report_content() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.guard_employee_report_content() FROM PUBLIC, bm_worker;
CREATE TRIGGER evidence_object_versions_employee_report_guard
  BEFORE INSERT ON bm.evidence_object_versions
  FOR EACH ROW EXECUTE FUNCTION bm.guard_employee_report_content();

-- What the signed-in employee may upload right now, for the screens. Names only the duties
-- and the shift the employee holds; it reads nothing the employee could not already see.
CREATE FUNCTION bm.get_my_report_duty(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN
    RETURN jsonb_build_object('pos_report', false, 'pnc_report', false);
  END IF;
  RETURN jsonb_build_object(
    'pos_report', bm.employee_report_duty_live(context.tenant_id, requested_location_id,
      context.actor_id, 'pos_report', statement_timestamp()),
    'pnc_report', bm.employee_report_duty_live(context.tenant_id, requested_location_id,
      context.actor_id, 'pnc_report', statement_timestamp()));
END $function$;
ALTER FUNCTION bm.get_my_report_duty(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_my_report_duty(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_my_report_duty(uuid, uuid) TO bm_app;

-- The status of a report upload the signed-in employee started, so the screen can wait for the
-- file check. Status and size only: no file name, no storage location, so it cannot be
-- downloaded, and nothing about anyone else's upload.
CREATE FUNCTION bm.get_my_report_evidence_record(requested_session_id uuid, requested_evidence_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE; object bm.evidence_object_versions%ROWTYPE;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id = context.tenant_id AND item.id = requested_evidence_id
     AND item.created_by_actor_id = context.actor_id
     AND item.purpose IN ('pos_report', 'pnc_report') AND item.sensitivity = 'operational'
     AND EXISTS (SELECT 1 FROM bm.tenant_memberships AS membership
                  WHERE membership.tenant_id = item.tenant_id AND membership.id = context.membership_id
                    AND membership.role = 'employee' AND membership.status = 'active');
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id = evidence.tenant_id AND version.evidence_id = evidence.id
     AND version.object_version = evidence.current_object_version;
  RETURN jsonb_build_object(
    'id', evidence.id, 'version', evidence.version, 'locationId', evidence.location_id,
    'createdBy', evidence.created_by_actor_id, 'createdAt', evidence.created_at,
    'status', evidence.status, 'sensitivity', evidence.sensitivity, 'sourceKind', evidence.source_kind,
    'purpose', evidence.purpose, 'objectVersion', object.object_version, 'filename', NULL,
    'mediaType', object.media_type, 'byteSize', object.byte_size::text, 'sha256', object.checksum_sha256,
    'storageProvider', NULL, 'storageKey', NULL, 'providerObjectVersion', NULL,
    'declaredFilename', NULL, 'declaredMediaType', NULL, 'declaredByteSize', NULL, 'declaredSha256', NULL);
END $function$;
ALTER FUNCTION bm.get_my_report_evidence_record(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.get_my_report_evidence_record(uuid, uuid) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_my_report_evidence_record(uuid, uuid) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
