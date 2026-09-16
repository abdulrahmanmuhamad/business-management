-- BM-009 Foundation contract bridge. Migrations 001-027 are immutable history.
-- This migration adds reusable location templates, persisted public draft intent,
-- and session-authorized bridge capabilities. Workforce remains responsible for
-- recurrence expansion and local-time materialization.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '028 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '028: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_shift_templates (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  local_start_time time NOT NULL,
  local_end_time time NOT NULL,
  end_day_offset smallint NOT NULL CHECK (end_day_offset IN (0,1)),
  grace_before_seconds integer NOT NULL CHECK (grace_before_seconds BETWEEN 0 AND 14400),
  grace_after_seconds integer NOT NULL CHECK (grace_after_seconds BETWEEN 0 AND 14400),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK (end_day_offset = 1 OR local_end_time > local_start_time)
);

CREATE TABLE bm.schedule_draft_intents (
  tenant_id uuid NOT NULL,
  schedule_version_id uuid NOT NULL,
  location_id uuid NOT NULL,
  from_date date NOT NULL,
  through_date date NOT NULL,
  timezone_snapshot text NOT NULL CHECK (length(btrim(timezone_snapshot)) > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, schedule_version_id),
  UNIQUE (tenant_id, location_id, schedule_version_id),
  FOREIGN KEY (tenant_id, location_id, schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (through_date >= from_date)
);

CREATE TABLE bm.schedule_draft_assignment_intents (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  schedule_version_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  location_shift_template_id uuid NOT NULL,
  weekdays smallint[] NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal >= 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, schedule_version_id, ordinal),
  UNIQUE (tenant_id, location_id, schedule_version_id, id),
  FOREIGN KEY (tenant_id, location_id, schedule_version_id)
    REFERENCES bm.schedule_draft_intents(tenant_id, location_id, schedule_version_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, location_shift_template_id)
    REFERENCES bm.location_shift_templates(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (cardinality(weekdays) BETWEEN 1 AND 7),
  CHECK (weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  CHECK (array_position(weekdays, NULL) IS NULL)
);

CREATE INDEX location_shift_templates_location_idx
  ON bm.location_shift_templates(tenant_id, location_id, created_at, id);
CREATE INDEX schedule_draft_assignment_intents_version_idx
  ON bm.schedule_draft_assignment_intents(tenant_id, schedule_version_id, ordinal);
CREATE INDEX schedule_draft_assignment_intents_subject_idx
  ON bm.schedule_draft_assignment_intents(tenant_id, location_id, subject_membership_id);

ALTER TABLE bm.shift_assignments
  ADD COLUMN source_location_shift_template_id uuid,
  ADD CONSTRAINT shift_assignments_source_location_template_fk
    FOREIGN KEY (tenant_id, location_id, source_location_shift_template_id)
    REFERENCES bm.location_shift_templates(tenant_id, location_id, id) ON DELETE RESTRICT,
  ADD CONSTRAINT shift_assignments_one_template_source_check
    CHECK (NOT (source_shift_template_id IS NOT NULL AND source_location_shift_template_id IS NOT NULL));

CREATE FUNCTION bm.reject_bm009_bridge_fact_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'BM-009 schedule bridge facts are immutable' USING ERRCODE = '55000';
END
$$;

CREATE TRIGGER location_shift_templates_immutable
BEFORE UPDATE OR DELETE ON bm.location_shift_templates
FOR EACH ROW EXECUTE FUNCTION bm.reject_bm009_bridge_fact_change();

CREATE TRIGGER schedule_draft_intents_immutable
BEFORE UPDATE OR DELETE ON bm.schedule_draft_intents
FOR EACH ROW EXECUTE FUNCTION bm.reject_bm009_bridge_fact_change();

CREATE TRIGGER schedule_draft_assignment_intents_immutable
BEFORE UPDATE OR DELETE ON bm.schedule_draft_assignment_intents
FOR EACH ROW EXECUTE FUNCTION bm.reject_bm009_bridge_fact_change();

CREATE FUNCTION bm.inherit_bm009_assignment_lineage()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  inherited_template_id uuid;
BEGIN
  IF NEW.supersedes_assignment_id IS NOT NULL THEN
    SELECT source_location_shift_template_id INTO inherited_template_id
      FROM bm.shift_assignments
     WHERE tenant_id = NEW.tenant_id
       AND location_id = NEW.location_id
       AND id = NEW.supersedes_assignment_id;
    IF FOUND AND inherited_template_id IS NOT NULL THEN
      IF NEW.source_location_shift_template_id IS NOT NULL AND
         NEW.source_location_shift_template_id <> inherited_template_id THEN
        RAISE EXCEPTION 'replacement assignment cannot change reusable template lineage'
          USING ERRCODE = 'BM422';
      END IF;
      NEW.source_location_shift_template_id := inherited_template_id;
    END IF;
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER shift_assignments_inherit_bm009_lineage
BEFORE INSERT ON bm.shift_assignments
FOR EACH ROW EXECUTE FUNCTION bm.inherit_bm009_assignment_lineage();

CREATE FUNCTION bm.preserve_bm009_override_responsibilities()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  reusable_template_id uuid;
  target_responsibilities text[];
  replacement_responsibilities text[];
BEGIN
  SELECT assignment.source_location_shift_template_id
    INTO reusable_template_id
    FROM bm.shift_assignments AS assignment
   WHERE assignment.tenant_id = NEW.tenant_id
     AND assignment.location_id = NEW.location_id
     AND assignment.id = NEW.target_assignment_id;
  IF NOT FOUND OR reusable_template_id IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(
           array_agg(DISTINCT btrim(item.responsibility) ORDER BY btrim(item.responsibility)),
           ARRAY[]::text[]
         )
    INTO target_responsibilities
    FROM bm.shift_assignment_responsibilities AS item
   WHERE item.tenant_id = NEW.tenant_id
     AND item.location_id = NEW.location_id
     AND item.shift_assignment_id = NEW.target_assignment_id;
  SELECT COALESCE(
           array_agg(DISTINCT btrim(item.responsibility) ORDER BY btrim(item.responsibility)),
           ARRAY[]::text[]
         )
    INTO replacement_responsibilities
    FROM bm.shift_assignment_responsibilities AS item
   WHERE item.tenant_id = NEW.tenant_id
     AND item.location_id = NEW.location_id
     AND item.shift_assignment_id = NEW.resulting_assignment_id;

  IF replacement_responsibilities IS DISTINCT FROM target_responsibilities THEN
    RAISE EXCEPTION 'BM-009 override responsibilities must match the target assignment'
      USING ERRCODE = 'BM422';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER schedule_overrides_preserve_bm009_responsibilities
BEFORE INSERT OR UPDATE OF tenant_id, location_id, target_assignment_id, resulting_assignment_id
ON bm.schedule_overrides
FOR EACH ROW EXECUTE FUNCTION bm.preserve_bm009_override_responsibilities();

-- Replace the MG-03 guard only to include the additive source-template column.
-- Existing assignments and all prior transition rules retain their semantics.
CREATE OR REPLACE FUNCTION bm.protect_shift_assignment_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'published shift assignments are retained' USING ERRCODE = '55000';
  END IF;
  IF ROW(
    NEW.tenant_id, NEW.id, NEW.location_id, NEW.employee_location_assignment_id,
    NEW.schedule_version_id, NEW.configuration_snapshot_id, NEW.source_shift_template_id,
    NEW.source_location_shift_template_id,
    NEW.local_assignment_date, NEW.local_start_at, NEW.local_end_at,
    NEW.resolved_start_at, NEW.resolved_end_at, NEW.timezone_snapshot,
    NEW.start_utc_offset_seconds, NEW.end_utc_offset_seconds,
    NEW.grace_before_seconds, NEW.grace_after_seconds,
    NEW.supersedes_assignment_id, NEW.created_by_actor_id,
    NEW.published_by_actor_id, NEW.published_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.id, OLD.location_id, OLD.employee_location_assignment_id,
    OLD.schedule_version_id, OLD.configuration_snapshot_id, OLD.source_shift_template_id,
    OLD.source_location_shift_template_id,
    OLD.local_assignment_date, OLD.local_start_at, OLD.local_end_at,
    OLD.resolved_start_at, OLD.resolved_end_at, OLD.timezone_snapshot,
    OLD.start_utc_offset_seconds, OLD.end_utc_offset_seconds,
    OLD.grace_before_seconds, OLD.grace_after_seconds,
    OLD.supersedes_assignment_id, OLD.created_by_actor_id,
    OLD.published_by_actor_id, OLD.published_at, OLD.created_at
  ) THEN
    RAISE EXCEPTION 'published shift assignment facts are immutable' USING ERRCODE = '55000';
  END IF;
  IF NEW.version <> OLD.version + 1 OR
     NOT (OLD.state = 'published' AND NEW.state IN ('superseded','revoked')) THEN
    RAISE EXCEPTION 'invalid shift assignment state transition' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'location_shift_templates', 'schedule_draft_intents',
    'schedule_draft_assignment_intents'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY schedule_bridge_executor_access ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)',
      table_name
    );
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT ON bm.location_shift_templates TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.schedule_draft_intents TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.schedule_draft_assignment_intents TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.schedule_location_settings TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.schedule_configuration_snapshots TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.schedule_versions TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.shift_assignments TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.shift_assignment_responsibilities TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;

CREATE FUNCTION bm.create_location_shift_template(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_name text,
  requested_local_start_time time,
  requested_local_end_time time,
  requested_end_day_offset smallint,
  requested_grace_before_minutes integer,
  requested_grace_after_minutes integer,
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
  command_state record;
  template_id uuid := gen_random_uuid();
  grace_before_seconds integer;
  grace_after_seconds integer;
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'create', true
  ) THEN
    RAISE EXCEPTION 'location shift template access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_name IS NULL OR length(btrim(requested_name)) NOT BETWEEN 1 AND 100 OR
     requested_local_start_time IS NULL OR requested_local_end_time IS NULL OR
     requested_end_day_offset NOT IN (0,1) OR
     (requested_end_day_offset = 0 AND requested_local_end_time <= requested_local_start_time) OR
     requested_grace_before_minutes NOT BETWEEN 0 AND 240 OR
     requested_grace_after_minutes NOT BETWEEN 0 AND 240 THEN
    RAISE EXCEPTION 'invalid location shift template' USING ERRCODE = 'BM422';
  END IF;
  grace_before_seconds := requested_grace_before_minutes * 60;
  grace_after_seconds := requested_grace_after_minutes * 60;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.location_template.create', command_key,
    jsonb_build_object(
      'locationId', requested_location_id, 'name', btrim(requested_name),
      'localStartTime', requested_local_start_time,
      'localEndTime', requested_local_end_time,
      'endDayOffset', requested_end_day_offset,
      'graceBeforeMinutes', requested_grace_before_minutes,
      'graceAfterMinutes', requested_grace_after_minutes
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  PERFORM 1 FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule location not found' USING ERRCODE = 'BM404';
  END IF;

  INSERT INTO bm.location_shift_templates (
    tenant_id, id, location_id, name, local_start_time, local_end_time,
    end_day_offset, grace_before_seconds, grace_after_seconds, created_by_actor_id
  ) VALUES (
    context.tenant_id, template_id, requested_location_id, btrim(requested_name),
    requested_local_start_time, requested_local_end_time, requested_end_day_offset,
    grace_before_seconds, grace_after_seconds, context.actor_id
  );

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.location_template.created', 'location_shift_template', template_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'grace_before_seconds', grace_before_seconds,
       'grace_after_seconds', grace_after_seconds
     ));

  result := jsonb_build_object(
    'locationShiftTemplateId', template_id, 'version', 1,
    'locationId', requested_location_id, 'name', btrim(requested_name),
    'localStartTime', requested_local_start_time,
    'localEndTime', requested_local_end_time,
    'endDayOffset', requested_end_day_offset,
    'graceBeforeSeconds', grace_before_seconds,
    'graceAfterSeconds', grace_after_seconds
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.location_template.create', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.canonical_schedule_draft_assignments(requested_assignments jsonb)
RETURNS jsonb
LANGUAGE plpgsql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  item jsonb;
  parsed_subject_id uuid;
  parsed_template_id uuid;
  parsed_weekdays smallint[];
  normalized jsonb := '[]'::jsonb;
BEGIN
  IF jsonb_typeof(requested_assignments) <> 'array' OR
     jsonb_array_length(requested_assignments) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid schedule draft assignments' USING ERRCODE = 'BM422';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(requested_assignments) LOOP
    IF jsonb_typeof(item) <> 'object' OR
       item - ARRAY['subjectMembershipId','locationShiftTemplateId','weekdays']::text[] <> '{}'::jsonb OR
       NOT (item ?& ARRAY['subjectMembershipId','locationShiftTemplateId','weekdays']::text[]) OR
       jsonb_typeof(item->'weekdays') <> 'array' THEN
      RAISE EXCEPTION 'malformed draft assignment intent' USING ERRCODE = 'BM422';
    END IF;
    BEGIN
      parsed_subject_id := (item->>'subjectMembershipId')::uuid;
      parsed_template_id := (item->>'locationShiftTemplateId')::uuid;
      SELECT COALESCE(array_agg(value::smallint ORDER BY value::smallint), ARRAY[]::smallint[])
        INTO parsed_weekdays
        FROM jsonb_array_elements_text(item->'weekdays') AS day(value);
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed draft assignment intent values' USING ERRCODE = 'BM422';
    END;
    IF cardinality(parsed_weekdays) NOT BETWEEN 1 AND 7 OR
       NOT parsed_weekdays <@ ARRAY[1,2,3,4,5,6,7]::smallint[] OR
       (SELECT count(*) FROM unnest(parsed_weekdays) AS day) <>
         (SELECT count(DISTINCT day) FROM unnest(parsed_weekdays) AS day) THEN
      RAISE EXCEPTION 'draft weekdays must be unique ISO weekdays' USING ERRCODE = 'BM422';
    END IF;
    normalized := normalized || jsonb_build_array(jsonb_build_object(
      'subjectMembershipId', parsed_subject_id,
      'locationShiftTemplateId', parsed_template_id,
      'weekdays', parsed_weekdays
    ));
  END LOOP;
  SELECT jsonb_agg(entry ORDER BY entry->>'subjectMembershipId',
                   entry->>'locationShiftTemplateId', entry->'weekdays'::text)
    INTO normalized FROM jsonb_array_elements(normalized) AS value(entry);
  RETURN normalized;
END
$$;

CREATE FUNCTION bm.create_schedule_draft_intent(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_from_date date,
  requested_through_date date,
  requested_timezone text,
  requested_assignments jsonb,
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
  command_state record;
  location_row bm.locations%ROWTYPE;
  settings_row bm.schedule_location_settings%ROWTYPE;
  based_on_published_id uuid;
  snapshot_id uuid := gen_random_uuid();
  schedule_id uuid := gen_random_uuid();
  assignment_intent_id uuid;
  item jsonb;
  canonical_assignments jsonb;
  subject_membership_id uuid;
  location_template_id uuid;
  weekdays smallint[];
  item_ordinal integer := 0;
  assignment_results jsonb := '[]'::jsonb;
  internal_label text;
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'create', true
  ) THEN
    RAISE EXCEPTION 'schedule draft access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_from_date IS NULL OR requested_through_date IS NULL OR
     requested_through_date < requested_from_date OR
     requested_timezone IS NULL OR length(btrim(requested_timezone)) = 0 OR
     jsonb_typeof(requested_assignments) <> 'array' OR
     jsonb_array_length(requested_assignments) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid schedule draft intent' USING ERRCODE = 'BM422';
  END IF;

  canonical_assignments := bm.canonical_schedule_draft_assignments(requested_assignments);

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.create', command_key,
    jsonb_build_object(
      'locationId', requested_location_id,
      'fromDate', requested_from_date, 'throughDate', requested_through_date,
      'timezone', requested_timezone, 'assignments', canonical_assignments
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT * INTO location_row FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule location not found' USING ERRCODE = 'BM404';
  END IF;
  IF requested_timezone <> location_row.timezone THEN
    RAISE EXCEPTION 'schedule timezone does not match location timezone' USING ERRCODE = 'BM422';
  END IF;

  -- Validate the full public intent before creating any schedule facts.
  FOR item IN SELECT value FROM jsonb_array_elements(canonical_assignments) LOOP
    subject_membership_id := (item->>'subjectMembershipId')::uuid;
    location_template_id := (item->>'locationShiftTemplateId')::uuid;
    IF NOT EXISTS (
      SELECT 1 FROM bm.location_shift_templates AS template
       WHERE template.tenant_id = context.tenant_id
         AND template.location_id = requested_location_id
         AND template.id = location_template_id
    ) THEN
      RAISE EXCEPTION 'draft template is inaccessible' USING ERRCODE = 'BM404';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM bm.tenant_memberships AS membership
       WHERE membership.tenant_id = context.tenant_id
         AND membership.id = subject_membership_id
         AND membership.status = 'active'
         AND EXISTS (
           SELECT 1 FROM bm.employee_location_assignments AS assignment
            WHERE assignment.tenant_id = membership.tenant_id
              AND assignment.employee_membership_id = membership.id
              AND assignment.location_id = requested_location_id
              AND assignment.status = 'active'
              AND assignment.active_from <= requested_through_date
              AND (assignment.active_until IS NULL OR assignment.active_until >= requested_from_date)
         )
    ) THEN
      RAISE EXCEPTION 'draft subject is inaccessible' USING ERRCODE = 'BM404';
    END IF;
  END LOOP;

  SELECT * INTO settings_row FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id AND location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bm.schedule_location_settings
      (tenant_id, location_id, updated_by_actor_id)
    VALUES
      (context.tenant_id, requested_location_id, context.actor_id)
    RETURNING * INTO settings_row;
  END IF;
  SELECT id INTO based_on_published_id FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id AND status = 'published';

  INSERT INTO bm.schedule_configuration_snapshots (
    tenant_id, id, location_id, timezone, location_version, settings_version,
    grace_before_seconds, grace_after_seconds, created_by_actor_id
  ) VALUES (
    context.tenant_id, snapshot_id, requested_location_id, location_row.timezone,
    location_row.version, settings_row.version,
    settings_row.default_grace_before_seconds, settings_row.default_grace_after_seconds,
    context.actor_id
  );
  internal_label := left(
    'BM-009 draft ' || requested_from_date::text || '..' || requested_through_date::text,
    200
  );
  INSERT INTO bm.schedule_versions (
    tenant_id, id, location_id, configuration_snapshot_id,
    based_on_published_schedule_version_id, label, created_by_actor_id
  ) VALUES (
    context.tenant_id, schedule_id, requested_location_id, snapshot_id,
    based_on_published_id, internal_label, context.actor_id
  );
  INSERT INTO bm.schedule_draft_intents (
    tenant_id, schedule_version_id, location_id, from_date, through_date,
    timezone_snapshot, created_by_actor_id
  ) VALUES (
    context.tenant_id, schedule_id, requested_location_id, requested_from_date,
    requested_through_date, location_row.timezone, context.actor_id
  );

  item_ordinal := 0;
  FOR item IN SELECT value FROM jsonb_array_elements(canonical_assignments) LOOP
    subject_membership_id := (item->>'subjectMembershipId')::uuid;
    location_template_id := (item->>'locationShiftTemplateId')::uuid;
    SELECT array_agg(value::smallint ORDER BY value::smallint)
      INTO weekdays FROM jsonb_array_elements_text(item->'weekdays') AS day(value);
    assignment_intent_id := gen_random_uuid();
    INSERT INTO bm.schedule_draft_assignment_intents (
      tenant_id, id, location_id, schedule_version_id, subject_membership_id,
      location_shift_template_id, weekdays, ordinal
    ) VALUES (
      context.tenant_id, assignment_intent_id, requested_location_id, schedule_id,
      subject_membership_id, location_template_id, weekdays, item_ordinal
    );
    assignment_results := assignment_results || jsonb_build_array(jsonb_build_object(
      'assignmentIntentId', assignment_intent_id,
      'subjectMembershipId', subject_membership_id,
      'locationShiftTemplateId', location_template_id,
      'weekdays', weekdays
    ));
    item_ordinal := item_ordinal + 1;
  END LOOP;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.draft_intent.created', 'schedule_version', schedule_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'configuration_snapshot_id', snapshot_id,
       'assignment_intent_count', jsonb_array_length(assignment_results)
     ));

  result := jsonb_build_object(
    'scheduleVersionId', schedule_id, 'version', 1, 'state', 'draft',
    'fromDate', requested_from_date, 'throughDate', requested_through_date,
    'timezone', location_row.timezone, 'assignmentIntents', assignment_results
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.create', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_schedule_draft_intent(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  schedule_row bm.schedule_versions%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'view', false
  ) THEN RETURN NULL; END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id
     AND schedule_version_id = schedule_row.id
     AND location_id = schedule_row.location_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  RETURN jsonb_build_object(
    'scheduleVersionId', schedule_row.id,
    'locationId', schedule_row.location_id,
    'version', schedule_row.version,
    'state', schedule_row.status,
    'fromDate', draft_row.from_date,
    'throughDate', draft_row.through_date,
    'timezone', draft_row.timezone_snapshot,
    'assignmentIntents', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'assignmentIntentId', intent.id,
        'subjectMembershipId', intent.subject_membership_id,
        'locationShiftTemplateId', intent.location_shift_template_id,
        'weekdays', intent.weekdays,
        'template', jsonb_build_object(
          'name', template.name,
          'localStartTime', template.local_start_time,
          'localEndTime', template.local_end_time,
          'endDayOffset', template.end_day_offset,
          'graceBeforeSeconds', template.grace_before_seconds,
          'graceAfterSeconds', template.grace_after_seconds,
          'version', template.version
        )
      ) ORDER BY intent.ordinal)
        FROM bm.schedule_draft_assignment_intents AS intent
        JOIN bm.location_shift_templates AS template
          ON template.tenant_id = intent.tenant_id
         AND template.location_id = intent.location_id
         AND template.id = intent.location_shift_template_id
       WHERE intent.tenant_id = schedule_row.tenant_id
         AND intent.schedule_version_id = schedule_row.id
    ), '[]'::jsonb)
  );
END
$$;

CREATE FUNCTION bm.resolve_scheduling_employee_locations(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_subjects jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  item jsonb;
  subject_membership_id uuid;
  local_date date;
  employee_location_id uuid;
  results jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR
     (context.support_grant_id IS NULL AND context.membership_role NOT IN ('primary_owner','partner','manager')) OR
     NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id,
       context.support_grant_id, requested_location_id, 'view', false
     ) THEN RETURN NULL; END IF;
  IF jsonb_typeof(requested_subjects) <> 'array' OR
     jsonb_array_length(requested_subjects) NOT BETWEEN 1 AND 1000 THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.locations
     WHERE tenant_id = context.tenant_id AND id = requested_location_id
  ) THEN RETURN NULL; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(requested_subjects) LOOP
    IF jsonb_typeof(item) <> 'object' OR
       item - ARRAY['subjectMembershipId','localDate']::text[] <> '{}'::jsonb OR
       NOT (item ?& ARRAY['subjectMembershipId','localDate']::text[]) THEN
      RETURN NULL;
    END IF;
    BEGIN
      subject_membership_id := (item->>'subjectMembershipId')::uuid;
      local_date := (item->>'localDate')::date;
    EXCEPTION WHEN OTHERS THEN
      RETURN NULL;
    END;
    SELECT assignment.id INTO employee_location_id
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id
       AND membership.id = assignment.employee_membership_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.employee_membership_id = subject_membership_id
       AND assignment.status = 'active'
       AND assignment.active_from <= local_date
       AND (assignment.active_until IS NULL OR assignment.active_until >= local_date)
       AND membership.status = 'active';
    IF NOT FOUND THEN RETURN NULL; END IF;
    results := results || jsonb_build_array(jsonb_build_object(
      'subjectMembershipId', subject_membership_id,
      'localDate', local_date,
      'employeeLocationId', employee_location_id
    ));
  END LOOP;
  RETURN results;
END
$$;

CREATE FUNCTION bm.publish_schedule_draft_intent(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  expected_schedule_version integer,
  requested_assignments jsonb,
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
  command_state record;
  schedule_row bm.schedule_versions%ROWTYPE;
  current_schedule_row bm.schedule_versions%ROWTYPE;
  snapshot_row bm.schedule_configuration_snapshots%ROWTYPE;
  draft_row bm.schedule_draft_intents%ROWTYPE;
  template_row bm.location_shift_templates%ROWTYPE;
  item jsonb;
  assignment_id uuid;
  materialized_subject_membership_id uuid;
  employee_location_id uuid;
  location_template_id uuid;
  local_date date;
  local_start timestamp;
  local_end timestamp;
  resolved_start timestamptz;
  resolved_end timestamptz;
  start_offset integer;
  end_offset integer;
  overlap_approved boolean;
  assignment_ids jsonb := '[]'::jsonb;
  affected_periods jsonb := '[]'::jsonb;
  resulting_schedule_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule version not found' USING ERRCODE = 'BM404';
  END IF;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'schedule publication access denied' USING ERRCODE = '42501';
  END IF;
  IF jsonb_typeof(requested_assignments) <> 'array' OR
     jsonb_array_length(requested_assignments) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'publish requires one to 1000 assignments' USING ERRCODE = 'BM422';
  END IF;

  PERFORM 1 FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule location settings not found' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id FOR UPDATE;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.publish', command_key,
    jsonb_build_object(
      'scheduleVersionId', requested_schedule_version_id,
      'expectedScheduleVersion', expected_schedule_version,
      'assignments', requested_assignments
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;
  IF schedule_row.status <> 'draft' OR schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale or non-draft schedule version' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO draft_row FROM bm.schedule_draft_intents
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
     AND schedule_version_id = schedule_row.id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'persisted schedule draft intent not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT * INTO snapshot_row FROM bm.schedule_configuration_snapshots
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
     AND id = schedule_row.configuration_snapshot_id;
  IF NOT FOUND OR snapshot_row.timezone <> draft_row.timezone_snapshot THEN
    RAISE EXCEPTION 'schedule configuration snapshot mismatch' USING ERRCODE = 'BM409';
  END IF;
  SELECT * INTO current_schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
     AND status = 'published'
   FOR UPDATE;
  IF current_schedule_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'draft is not based on the current published schedule' USING ERRCODE = 'BM409';
  END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(requested_assignments) LOOP
    IF jsonb_typeof(item) <> 'object' OR
       item - ARRAY[
         'subjectMembershipId','employeeLocationId','locationShiftTemplateId',
         'localDate','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
         'startUtcOffsetSeconds','endUtcOffsetSeconds','overlapApproved'
       ]::text[] <> '{}'::jsonb OR
       NOT (item ?& ARRAY[
         'subjectMembershipId','employeeLocationId','locationShiftTemplateId',
         'localDate','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
         'startUtcOffsetSeconds','endUtcOffsetSeconds','overlapApproved'
       ]::text[]) OR jsonb_typeof(item->'overlapApproved') <> 'boolean' THEN
      RAISE EXCEPTION 'malformed published draft assignment' USING ERRCODE = 'BM422';
    END IF;
    BEGIN
      materialized_subject_membership_id := (item->>'subjectMembershipId')::uuid;
      employee_location_id := (item->>'employeeLocationId')::uuid;
      location_template_id := (item->>'locationShiftTemplateId')::uuid;
      local_date := (item->>'localDate')::date;
      local_start := (item->>'localStartAt')::timestamp;
      local_end := (item->>'localEndAt')::timestamp;
      resolved_start := (item->>'resolvedStartAt')::timestamptz;
      resolved_end := (item->>'resolvedEndAt')::timestamptz;
      start_offset := (item->>'startUtcOffsetSeconds')::integer;
      end_offset := (item->>'endUtcOffsetSeconds')::integer;
      overlap_approved := (item->>'overlapApproved')::boolean;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed published draft assignment values' USING ERRCODE = 'BM422';
    END;
    IF local_date NOT BETWEEN draft_row.from_date AND draft_row.through_date OR
       NOT EXISTS (
         SELECT 1 FROM bm.schedule_draft_assignment_intents AS intent
          WHERE intent.tenant_id = context.tenant_id
            AND intent.schedule_version_id = schedule_row.id
            AND intent.subject_membership_id = materialized_subject_membership_id
            AND intent.location_shift_template_id = location_template_id
            AND extract(isodow FROM local_date)::smallint = ANY(intent.weekdays)
       ) THEN
      RAISE EXCEPTION 'assignment does not match persisted draft intent' USING ERRCODE = 'BM422';
    END IF;
    SELECT * INTO template_row FROM bm.location_shift_templates
     WHERE tenant_id = context.tenant_id
       AND location_id = schedule_row.location_id
       AND id = location_template_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'location shift template not found' USING ERRCODE = 'BM422';
    END IF;
    IF local_start::date <> local_date OR
       local_start::time <> template_row.local_start_time OR
       local_end::date <> local_date + template_row.end_day_offset OR
       local_end::time <> template_row.local_end_time OR
       local_end <= local_start OR
       start_offset NOT BETWEEN -50400 AND 50400 OR
       end_offset NOT BETWEEN -50400 AND 50400 OR
       NOT bm.schedule_interval_is_explicit(
         draft_row.timezone_snapshot, local_start, local_end,
         resolved_start, resolved_end, start_offset, end_offset
       ) THEN
      RAISE EXCEPTION 'published interval does not match reusable template' USING ERRCODE = 'BM422';
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id
       AND membership.id = assignment.employee_membership_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = schedule_row.location_id
       AND assignment.id = employee_location_id
       AND assignment.employee_membership_id = materialized_subject_membership_id
       AND assignment.status = 'active'
       AND assignment.active_from <= local_date
       AND (assignment.active_until IS NULL OR assignment.active_until >= local_date)
       AND membership.status = 'active'
    ) THEN
      RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
    END IF;
    IF EXISTS (
      SELECT 1 FROM bm.shift_assignments AS existing
       WHERE existing.tenant_id = context.tenant_id
         AND existing.employee_location_assignment_id = employee_location_id
         AND existing.schedule_version_id = schedule_row.id
         AND existing.state = 'published'
         AND existing.resolved_start_at < resolved_end
         AND resolved_start < existing.resolved_end_at
    ) OR EXISTS (
      SELECT 1 FROM bm.temporary_coverage_grants AS coverage
       WHERE coverage.tenant_id = context.tenant_id
         AND coverage.employee_location_assignment_id = employee_location_id
         AND coverage.status = 'active'
         AND coverage.starts_at < resolved_end
         AND resolved_start < coverage.ends_at
    ) THEN
      IF NOT overlap_approved THEN
        RAISE EXCEPTION 'schedule overlap requires explicit approval' USING ERRCODE = 'BM409';
      END IF;
    END IF;

    assignment_id := gen_random_uuid();
    INSERT INTO bm.shift_assignments (
      tenant_id, id, location_id, employee_location_assignment_id,
      schedule_version_id, configuration_snapshot_id,
      source_location_shift_template_id,
      local_assignment_date, local_start_at, local_end_at,
      resolved_start_at, resolved_end_at, timezone_snapshot,
      start_utc_offset_seconds, end_utc_offset_seconds,
      grace_before_seconds, grace_after_seconds,
      overlap_approved_by_actor_id, overlap_approved_at,
      created_by_actor_id, published_by_actor_id
    ) VALUES (
      context.tenant_id, assignment_id, schedule_row.location_id,
      employee_location_id, schedule_row.id, snapshot_row.id,
      location_template_id,
      local_date, local_start, local_end, resolved_start, resolved_end,
      draft_row.timezone_snapshot, start_offset, end_offset,
      template_row.grace_before_seconds, template_row.grace_after_seconds,
      CASE WHEN overlap_approved THEN context.actor_id ELSE NULL END,
      CASE WHEN overlap_approved THEN transaction_timestamp() ELSE NULL END,
      context.actor_id, context.actor_id
    );
    assignment_ids := assignment_ids || jsonb_build_array(assignment_id);
    IF NOT affected_periods @> jsonb_build_array(jsonb_build_object(
      'location_id', schedule_row.location_id,
      'business_date', local_date,
      'pnc_window_id', NULL,
      'pnc_machine_ids', jsonb_build_array()
    )) THEN
      affected_periods := affected_periods || jsonb_build_array(jsonb_build_object(
        'location_id', schedule_row.location_id,
        'business_date', local_date,
        'pnc_window_id', NULL,
        'pnc_machine_ids', jsonb_build_array()
      ));
    END IF;
  END LOOP;

  UPDATE bm.schedule_versions
     SET status = 'superseded', superseded_by_schedule_version_id = schedule_row.id,
         version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
     AND id <> schedule_row.id AND status = 'published';
  BEGIN
    UPDATE bm.schedule_versions
       SET status = 'published', published_by_actor_id = context.actor_id,
           published_at = transaction_timestamp(), version = version + 1,
           updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = schedule_row.id
     RETURNING version INTO resulting_schedule_version;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'current schedule publication conflict' USING ERRCODE = 'BM409';
  END;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), schedule_row.location_id, context.actor_id,
     'schedule.version.published', 'schedule_version', schedule_row.id,
     resulting_schedule_version,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'assignment_count', jsonb_array_length(assignment_ids),
       'assignment_ids', assignment_ids,
       'source', 'bm009_persisted_draft_intent'
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, schedule_row.location_id, 'schedule', schedule_row.id,
     resulting_schedule_version, 'schedule.published.v1', 1,
     jsonb_build_object(
       'record_id', schedule_row.id, 'record_kind', 'schedule',
       'previous_version', expected_schedule_version,
       'new_version', resulting_schedule_version,
       'affected_periods', affected_periods, 'change', 'published'
     ));

  result := jsonb_build_object(
    'scheduleVersionId', schedule_row.id,
    'version', resulting_schedule_version, 'status', 'published',
    'assignmentIds', assignment_ids, 'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.draft_intent.publish', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_schedule_assignment_context(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_schedule_version_id uuid,
  requested_assignment_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  assignment_row bm.shift_assignments%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  subject_membership_id uuid;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'view', false
  ) THEN RETURN NULL; END IF;

  SELECT assignment.* INTO assignment_row
    FROM bm.shift_assignments AS assignment
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.schedule_version_id = requested_schedule_version_id
     AND assignment.id = requested_assignment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT employee_location.employee_membership_id INTO subject_membership_id
    FROM bm.employee_location_assignments AS employee_location
   WHERE employee_location.tenant_id = assignment_row.tenant_id
     AND employee_location.location_id = assignment_row.location_id
     AND employee_location.id = assignment_row.employee_location_assignment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND id = requested_schedule_version_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  RETURN jsonb_build_object(
    'assignmentId', assignment_row.id,
    'version', assignment_row.version,
    'state', assignment_row.state,
    'scheduleVersionId', schedule_row.id,
    'scheduleVersion', schedule_row.version,
    'scheduleState', schedule_row.status,
    'locationId', assignment_row.location_id,
    'subjectMembershipId', subject_membership_id,
    'employeeLocationId', assignment_row.employee_location_assignment_id,
    'localDate', assignment_row.local_assignment_date,
    'localStartAt', assignment_row.local_start_at,
    'localEndAt', assignment_row.local_end_at,
    'resolvedStartAt', assignment_row.resolved_start_at,
    'resolvedEndAt', assignment_row.resolved_end_at,
    'timezone', assignment_row.timezone_snapshot,
    'startUtcOffsetSeconds', assignment_row.start_utc_offset_seconds,
    'endUtcOffsetSeconds', assignment_row.end_utc_offset_seconds,
    'graceBeforeSeconds', assignment_row.grace_before_seconds,
    'graceAfterSeconds', assignment_row.grace_after_seconds,
    'sourceShiftTemplateId', assignment_row.source_shift_template_id,
    'sourceLocationShiftTemplateId', assignment_row.source_location_shift_template_id,
    'responsibilities', COALESCE((
      SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
        FROM bm.shift_assignment_responsibilities AS item
       WHERE item.tenant_id = assignment_row.tenant_id
         AND item.shift_assignment_id = assignment_row.id
    ), '[]'::jsonb)
  );
END
$$;

ALTER FUNCTION bm.reject_bm009_bridge_fact_change() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.inherit_bm009_assignment_lineage() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.preserve_bm009_override_responsibilities() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_location_shift_template(uuid, uuid, uuid, text, time, time, smallint, integer, integer, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.canonical_schedule_draft_assignments(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_schedule_draft_intent(uuid, uuid, uuid, date, date, text, jsonb, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_schedule_draft_intent(uuid, uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.resolve_scheduling_employee_locations(uuid, uuid, uuid, jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.publish_schedule_draft_intent(uuid, uuid, uuid, integer, jsonb, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid)
  OWNER TO bm_queue_executor;

REVOKE ALL ON TABLE
  bm.location_shift_templates, bm.schedule_draft_intents,
  bm.schedule_draft_assignment_intents
  FROM PUBLIC, bm_app, bm_worker;

REVOKE EXECUTE ON FUNCTION
  bm.reject_bm009_bridge_fact_change(),
  bm.inherit_bm009_assignment_lineage(),
  bm.preserve_bm009_override_responsibilities(),
  bm.canonical_schedule_draft_assignments(jsonb),
  bm.create_location_shift_template(uuid, uuid, uuid, text, time, time, smallint, integer, integer, text),
  bm.create_schedule_draft_intent(uuid, uuid, uuid, date, date, text, jsonb, text),
  bm.get_schedule_draft_intent(uuid, uuid, uuid),
  bm.resolve_scheduling_employee_locations(uuid, uuid, uuid, jsonb),
  bm.publish_schedule_draft_intent(uuid, uuid, uuid, integer, jsonb, text),
  bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.create_location_shift_template(uuid, uuid, uuid, text, time, time, smallint, integer, integer, text),
  bm.create_schedule_draft_intent(uuid, uuid, uuid, date, date, text, jsonb, text),
  bm.get_schedule_draft_intent(uuid, uuid, uuid),
  bm.resolve_scheduling_employee_locations(uuid, uuid, uuid, jsonb),
  bm.publish_schedule_draft_intent(uuid, uuid, uuid, integer, jsonb, text),
  bm.get_schedule_assignment_context(uuid, uuid, uuid, uuid, uuid)
  TO bm_app;

REVOKE ALL ON FUNCTION
  bm.reject_bm009_bridge_fact_change(),
  bm.inherit_bm009_assignment_lineage(),
  bm.preserve_bm009_override_responsibilities(),
  bm.canonical_schedule_draft_assignments(jsonb)
  FROM bm_app, bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
