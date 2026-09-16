-- MG-03 Schedule Foundation. Migrations 001-026 are immutable history.
-- This migration provides storage and authenticated database capabilities only;
-- BM-009 owns recurrence/materialization behavior and BM-010 owns live-window
-- evaluation.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '027 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '027: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Extend the existing BM-007 feature vocabulary instead of creating a second
-- permission system. Existing partners/managers are deliberately not seeded;
-- scheduling is delegated for those roles. Protected primary owners receive
-- the tenant-wide root grant needed to delegate exact-location schedule scope.
ALTER TABLE bm.permission_grants
  DROP CONSTRAINT permission_grants_feature_check;
ALTER TABLE bm.permission_grants
  ADD CONSTRAINT permission_grants_feature_check CHECK (feature IN (
    'about', 'profitability', 'margins', 'payroll', 'employee_rates', 'bank_card_data',
    'financial_reports', 'tax_review_flags', 'integration_settings', 'support_grants',
    'memberships', 'location_assignments', 'permissions', 'evidence', 'schedules'
  ));

INSERT INTO bm.permission_grants (
  tenant_id, id, membership_id, location_id, feature, actions, fields,
  can_delegate, granted_by_membership_id, grant_source
)
SELECT membership.tenant_id, gen_random_uuid(), membership.id, NULL, 'schedules',
       ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
       ARRAY['*']::text[], true, membership.id, 'role_template'
  FROM bm.tenant_memberships AS membership
 WHERE membership.role = 'primary_owner'
   AND membership.protected_primary
   AND membership.status = 'active'
   AND NOT EXISTS (
     SELECT 1 FROM bm.permission_grants AS existing
      WHERE existing.tenant_id = membership.tenant_id
        AND existing.membership_id = membership.id
        AND existing.feature = 'schedules'
        AND existing.revoked_at IS NULL
   );

CREATE FUNCTION bm.seed_primary_owner_schedule_grant()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.role = 'primary_owner' AND NEW.protected_primary AND NEW.status = 'active' THEN
    INSERT INTO bm.permission_grants (
      tenant_id, id, membership_id, location_id, feature, actions, fields,
      can_delegate, granted_by_membership_id, grant_source
    ) VALUES (
      NEW.tenant_id, gen_random_uuid(), NEW.id, NULL, 'schedules',
      ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
      ARRAY['*']::text[], true, NEW.id, 'role_template'
    );
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER tenant_memberships_seed_schedule_grant
AFTER INSERT ON bm.tenant_memberships
FOR EACH ROW EXECUTE FUNCTION bm.seed_primary_owner_schedule_grant();

-- This key permits exact-location employee references from every schedule row.
ALTER TABLE bm.employee_location_assignments
  ADD CONSTRAINT employee_location_assignments_tenant_location_id_key
  UNIQUE (tenant_id, location_id, id);

CREATE TABLE bm.schedule_location_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  default_grace_before_seconds integer NOT NULL DEFAULT 1800
    CHECK (default_grace_before_seconds BETWEEN 0 AND 86400),
  default_grace_after_seconds integer NOT NULL DEFAULT 3600
    CHECK (default_grace_after_seconds BETWEEN 0 AND 86400),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.schedule_configuration_snapshots (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  timezone text NOT NULL CHECK (length(btrim(timezone)) > 0),
  location_version integer NOT NULL CHECK (location_version > 0),
  settings_version integer NOT NULL CHECK (settings_version > 0),
  grace_before_seconds integer NOT NULL CHECK (grace_before_seconds BETWEEN 0 AND 86400),
  grace_after_seconds integer NOT NULL CHECK (grace_after_seconds BETWEEN 0 AND 86400),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.schedule_versions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  configuration_snapshot_id uuid NOT NULL,
  based_on_published_schedule_version_id uuid,
  label text NOT NULL CHECK (length(btrim(label)) > 0),
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','superseded')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  superseded_by_schedule_version_id uuid,
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  published_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, configuration_snapshot_id)
    REFERENCES bm.schedule_configuration_snapshots(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, based_on_published_schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, superseded_by_schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'draft') = (published_at IS NULL AND published_by_actor_id IS NULL)),
  CHECK ((status = 'superseded') = (superseded_by_schedule_version_id IS NOT NULL))
);

CREATE TABLE bm.shift_templates (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  schedule_version_id uuid NOT NULL,
  label text NOT NULL CHECK (length(btrim(label)) > 0),
  role_label text,
  local_start_time time NOT NULL,
  local_end_time time NOT NULL,
  end_day_offset smallint NOT NULL DEFAULT 0 CHECK (end_day_offset IN (0,1)),
  recurrence_days smallint[] NOT NULL,
  recurrence_start_date date NOT NULL,
  recurrence_end_date date NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (role_label IS NULL OR length(btrim(role_label)) > 0),
  CHECK (cardinality(recurrence_days) BETWEEN 1 AND 7),
  CHECK (recurrence_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
  CHECK (array_position(recurrence_days, NULL) IS NULL),
  CHECK (recurrence_end_date >= recurrence_start_date),
  CHECK (end_day_offset = 1 OR local_end_time > local_start_time)
);

CREATE TABLE bm.shift_template_responsibilities (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  shift_template_id uuid NOT NULL,
  responsibility text NOT NULL CHECK (length(btrim(responsibility)) > 0),
  PRIMARY KEY (tenant_id, shift_template_id, responsibility),
  FOREIGN KEY (tenant_id, location_id, shift_template_id)
    REFERENCES bm.shift_templates(tenant_id, location_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.shift_assignments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  schedule_version_id uuid NOT NULL,
  configuration_snapshot_id uuid NOT NULL,
  source_shift_template_id uuid,
  local_assignment_date date NOT NULL,
  local_start_at timestamp NOT NULL,
  local_end_at timestamp NOT NULL,
  resolved_start_at timestamptz NOT NULL,
  resolved_end_at timestamptz NOT NULL,
  timezone_snapshot text NOT NULL CHECK (length(btrim(timezone_snapshot)) > 0),
  start_utc_offset_seconds integer NOT NULL CHECK (start_utc_offset_seconds BETWEEN -50400 AND 50400),
  end_utc_offset_seconds integer NOT NULL CHECK (end_utc_offset_seconds BETWEEN -50400 AND 50400),
  grace_before_seconds integer NOT NULL CHECK (grace_before_seconds BETWEEN 0 AND 86400),
  grace_after_seconds integer NOT NULL CHECK (grace_after_seconds BETWEEN 0 AND 86400),
  state text NOT NULL DEFAULT 'published' CHECK (state IN ('published','superseded','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  supersedes_assignment_id uuid,
  superseded_by_assignment_id uuid,
  overlap_approved_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  overlap_approved_at timestamptz,
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  published_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  published_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  revoked_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, configuration_snapshot_id)
    REFERENCES bm.schedule_configuration_snapshots(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, source_shift_template_id)
    REFERENCES bm.shift_templates(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, supersedes_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, superseded_by_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (local_assignment_date = local_start_at::date),
  CHECK (local_end_at > local_start_at AND local_end_at::date <= local_assignment_date + 1),
  CHECK (resolved_end_at > resolved_start_at),
  CHECK ((overlap_approved_by_actor_id IS NULL) = (overlap_approved_at IS NULL)),
  CHECK ((state = 'superseded') = (superseded_by_assignment_id IS NOT NULL)),
  CHECK ((state = 'revoked') = (revoked_at IS NOT NULL AND revoked_by_actor_id IS NOT NULL))
);

CREATE TABLE bm.shift_assignment_responsibilities (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  shift_assignment_id uuid NOT NULL,
  responsibility text NOT NULL CHECK (length(btrim(responsibility)) > 0),
  PRIMARY KEY (tenant_id, shift_assignment_id, responsibility),
  FOREIGN KEY (tenant_id, location_id, shift_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT
);

CREATE TABLE bm.schedule_overrides (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  schedule_version_id uuid NOT NULL,
  target_assignment_id uuid NOT NULL,
  target_local_date date NOT NULL,
  resulting_assignment_id uuid,
  reason text CHECK (reason IS NULL OR length(btrim(reason)) > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  approved_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  revoked_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, schedule_version_id)
    REFERENCES bm.schedule_versions(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, target_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, resulting_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by_actor_id IS NOT NULL))
);

CREATE TABLE bm.temporary_coverage_grants (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  allowed_actions text[] NOT NULL,
  allowed_responsibilities text[] NOT NULL DEFAULT ARRAY[]::text[],
  reason text CHECK (reason IS NULL OR length(btrim(reason)) > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','superseded','revoked')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  supersedes_grant_id uuid,
  superseded_by_grant_id uuid,
  overlap_approved_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  overlap_approved_at timestamptz,
  approved_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  revoked_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, supersedes_grant_id)
    REFERENCES bm.temporary_coverage_grants(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, superseded_by_grant_id)
    REFERENCES bm.temporary_coverage_grants(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at),
  CHECK (cardinality(allowed_actions) > 0),
  CHECK (allowed_actions <@ ARRAY['view','create','edit','cancel','approve','export']::text[]),
  CHECK (array_position(allowed_actions, NULL) IS NULL AND
         array_position(allowed_responsibilities, NULL) IS NULL),
  CHECK ((overlap_approved_by_actor_id IS NULL) = (overlap_approved_at IS NULL)),
  CHECK ((status = 'superseded') = (superseded_by_grant_id IS NOT NULL)),
  CHECK ((status = 'revoked') = (revoked_at IS NOT NULL AND revoked_by_actor_id IS NOT NULL))
);

CREATE INDEX schedule_versions_location_status_idx
  ON bm.schedule_versions(tenant_id, location_id, status, created_at DESC);
CREATE UNIQUE INDEX schedule_versions_one_current_published_idx
  ON bm.schedule_versions(tenant_id, location_id)
  WHERE status = 'published';
CREATE INDEX shift_templates_version_idx
  ON bm.shift_templates(tenant_id, schedule_version_id, recurrence_start_date, recurrence_end_date);
CREATE INDEX shift_assignments_location_date_current_idx
  ON bm.shift_assignments(tenant_id, location_id, local_assignment_date, resolved_start_at, id)
  WHERE state = 'published';
CREATE INDEX shift_assignments_employee_window_current_idx
  ON bm.shift_assignments(tenant_id, employee_location_assignment_id, resolved_start_at, resolved_end_at)
  WHERE state = 'published';
CREATE INDEX shift_assignments_schedule_version_idx
  ON bm.shift_assignments(tenant_id, schedule_version_id, local_assignment_date, id);
CREATE INDEX schedule_overrides_date_idx
  ON bm.schedule_overrides(tenant_id, location_id, target_local_date, created_at DESC);
CREATE INDEX schedule_overrides_target_idx
  ON bm.schedule_overrides(tenant_id, target_assignment_id, version DESC);
CREATE INDEX temporary_coverage_location_expiry_idx
  ON bm.temporary_coverage_grants(tenant_id, location_id, ends_at, starts_at)
  WHERE status = 'active';
CREATE INDEX temporary_coverage_employee_window_idx
  ON bm.temporary_coverage_grants(tenant_id, employee_location_assignment_id, starts_at, ends_at)
  WHERE status = 'active';

CREATE FUNCTION bm.reject_schedule_snapshot_change()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  RAISE EXCEPTION 'schedule configuration snapshots are immutable' USING ERRCODE = '55000';
END
$$;

CREATE TRIGGER schedule_configuration_snapshots_immutable
BEFORE UPDATE OR DELETE ON bm.schedule_configuration_snapshots
FOR EACH ROW EXECUTE FUNCTION bm.reject_schedule_snapshot_change();

CREATE FUNCTION bm.protect_published_shift_template()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM bm.schedule_versions AS version
     WHERE version.tenant_id = OLD.tenant_id
       AND version.id = OLD.schedule_version_id
       AND version.status <> 'draft'
  ) THEN
    RAISE EXCEPTION 'published schedule templates are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END
$$;

CREATE TRIGGER shift_templates_published_immutable
BEFORE UPDATE OR DELETE ON bm.shift_templates
FOR EACH ROW EXECUTE FUNCTION bm.protect_published_shift_template();

CREATE FUNCTION bm.protect_shift_assignment_history()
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
    NEW.local_assignment_date, NEW.local_start_at, NEW.local_end_at,
    NEW.resolved_start_at, NEW.resolved_end_at, NEW.timezone_snapshot,
    NEW.start_utc_offset_seconds, NEW.end_utc_offset_seconds,
    NEW.grace_before_seconds, NEW.grace_after_seconds,
    NEW.supersedes_assignment_id, NEW.created_by_actor_id,
    NEW.published_by_actor_id, NEW.published_at, NEW.created_at
  ) IS DISTINCT FROM ROW(
    OLD.tenant_id, OLD.id, OLD.location_id, OLD.employee_location_assignment_id,
    OLD.schedule_version_id, OLD.configuration_snapshot_id, OLD.source_shift_template_id,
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

CREATE TRIGGER shift_assignments_history_guard
BEFORE UPDATE OR DELETE ON bm.shift_assignments
FOR EACH ROW EXECUTE FUNCTION bm.protect_shift_assignment_history();

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'schedule_location_settings', 'schedule_configuration_snapshots',
    'schedule_versions', 'shift_templates', 'shift_template_responsibilities',
    'shift_assignments', 'shift_assignment_responsibilities',
    'schedule_overrides', 'temporary_coverage_grants'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY schedule_executor_access ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)',
      table_name
    );
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT, UPDATE ON bm.schedule_location_settings TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.schedule_configuration_snapshots TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.schedule_versions TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.shift_templates TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.shift_template_responsibilities TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.shift_assignments TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.shift_assignment_responsibilities TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.schedule_overrides TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.temporary_coverage_grants TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;
GRANT INSERT ON bm.permission_grants TO bm_queue_executor;

-- Authoritative session resolution. Neither actor nor tenant is accepted from
-- the client or transaction GUC; both come from the server-maintained session.
CREATE FUNCTION bm.resolve_schedule_session(
  requested_session_id uuid,
  requested_support_grant_id uuid
)
RETURNS TABLE (
  tenant_id uuid,
  actor_id uuid,
  membership_id uuid,
  membership_role text,
  support_grant_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR
     NOT pg_has_role(session_user, 'bm_app', 'MEMBER') OR
     pg_has_role(session_user, 'bm_worker', 'MEMBER') OR
     pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'schedule capabilities require an authenticated application session'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT session.selected_tenant_id, session.user_id, membership.id,
         membership.role, session.selected_support_grant_id
    FROM bm_auth.sessions AS session
    JOIN bm_auth.users AS identity
      ON identity.id = session.user_id AND identity.status = 'active'
    LEFT JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = session.selected_tenant_id
     AND membership.user_id = session.user_id
     AND membership.status = 'active'
   WHERE session.id = requested_session_id
     AND session.auth_method IN ('email_otp','passkey')
     AND session.authenticated_at <= statement_timestamp()
     AND statement_timestamp() < session.expires_at
     AND session.selected_tenant_id IS NOT NULL
     AND session.selected_support_grant_id IS NOT DISTINCT FROM requested_support_grant_id;
END
$$;

CREATE FUNCTION bm.schedule_action_authorized(
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_mutation boolean,
  requested_delegation boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT CASE
    WHEN resolved_support_grant_id IS NOT NULL THEN EXISTS (
      SELECT 1
        FROM bm.support_grants AS support
        JOIN bm_auth.platform_administrators AS administrator
          ON administrator.user_id = support.administrator_user_id
       WHERE support.tenant_id = resolved_tenant_id
         AND support.id = resolved_support_grant_id
         AND support.administrator_user_id = resolved_actor_id
         AND administrator.status = 'active'
         AND support.status = 'approved'
         AND (NOT requested_mutation OR support.mode = 'FULL')
         AND support.starts_at <= statement_timestamp()
         AND statement_timestamp() < support.ends_at
         AND requested_location_id = ANY(support.locations)
         AND 'schedules' = ANY(support.features)
         AND requested_action = ANY(support.actions)
         AND ('*' = ANY(support.fields) OR 'schedule' = ANY(support.fields))
    )
    ELSE EXISTS (
      WITH RECURSIVE candidate AS (
        SELECT grant_row.*, membership.user_id,
               membership.role AS membership_role,
               membership.protected_primary,
               membership.status AS membership_status
          FROM bm.permission_grants AS grant_row
          JOIN bm.tenant_memberships AS membership
            ON membership.tenant_id = grant_row.tenant_id
           AND membership.id = grant_row.membership_id
         WHERE grant_row.tenant_id = resolved_tenant_id
           AND membership.status = 'active'
           AND grant_row.revoked_at IS NULL
           AND grant_row.starts_at <= statement_timestamp()
           AND (grant_row.ends_at IS NULL OR statement_timestamp() < grant_row.ends_at)
      ), effective AS (
        SELECT grant_row.* FROM candidate AS grant_row
         WHERE grant_row.grant_source = 'role_template'
           AND grant_row.location_id IS NULL
           AND grant_row.feature = 'schedules'
           AND grant_row.protected_primary
           AND grant_row.membership_role = 'primary_owner'
        UNION
        SELECT child.* FROM candidate AS child
        JOIN effective AS parent
          ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate
         AND parent.feature = child.feature
         AND parent.feature = 'schedules'
         AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
         AND child.actions <@ parent.actions
         AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
         AND (
           child.membership_role = 'partner' OR
           EXISTS (
             SELECT 1 FROM bm.employee_location_assignments AS assignment
              WHERE assignment.tenant_id = child.tenant_id
                AND assignment.employee_membership_id = child.membership_id
                AND assignment.location_id = child.location_id
                AND assignment.location_role = 'manager'
                AND assignment.status = 'active'
                AND assignment.active_from <= CURRENT_DATE
                AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
           )
         )
      )
      SELECT 1 FROM effective AS grant_row
       WHERE grant_row.membership_id = resolved_membership_id
         AND grant_row.user_id = resolved_actor_id
         AND requested_action = ANY(grant_row.actions)
         AND (grant_row.location_id IS NULL OR grant_row.location_id = requested_location_id)
         AND ('*' = ANY(grant_row.fields) OR 'schedule' = ANY(grant_row.fields))
         AND (NOT requested_delegation OR grant_row.can_delegate)
    )
  END
$$;

CREATE FUNCTION bm.schedule_command_hash(command_payload jsonb)
RETURNS text
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT encode(sha256(convert_to(command_payload::text, 'UTF8')), 'hex')
$$;

CREATE FUNCTION bm.reserve_schedule_command(
  context_tenant_id uuid,
  context_actor_id uuid,
  command_operation text,
  command_key text,
  command_payload jsonb
)
RETURNS TABLE (replayed boolean, stored_response jsonb)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  request_hash text := bm.schedule_command_hash(command_payload);
  existing record;
BEGIN
  IF command_key IS NULL OR length(btrim(command_key)) = 0 OR length(command_key) > 200 THEN
    RAISE EXCEPTION 'invalid schedule idempotency key' USING ERRCODE = 'BM422';
  END IF;
  INSERT INTO bm.idempotency_records
    (tenant_id, actor_id, operation, idempotency_key, request_hash, status)
  VALUES
    (context_tenant_id, context_actor_id, command_operation, command_key, request_hash, 'in_progress')
  ON CONFLICT DO NOTHING;
  IF FOUND THEN
    replayed := false;
    stored_response := NULL;
    RETURN NEXT;
    RETURN;
  END IF;

  SELECT command_record.request_hash AS prior_hash, command_record.response
    INTO existing
    FROM bm.idempotency_records AS command_record
   WHERE command_record.tenant_id = context_tenant_id
     AND command_record.actor_id = context_actor_id
     AND command_record.operation = command_operation
     AND command_record.idempotency_key = command_key
   FOR UPDATE;
  IF NOT FOUND OR existing.prior_hash <> request_hash OR existing.response IS NULL THEN
    RAISE EXCEPTION 'schedule idempotency conflict' USING ERRCODE = 'BM409';
  END IF;
  replayed := true;
  stored_response := existing.response;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.complete_schedule_command(
  context_tenant_id uuid,
  context_actor_id uuid,
  command_operation text,
  command_key text,
  command_response jsonb
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  UPDATE bm.idempotency_records
     SET status = 'completed', response = command_response,
         completed_at = transaction_timestamp()
   WHERE tenant_id = context_tenant_id
     AND actor_id = context_actor_id
     AND operation = command_operation
     AND idempotency_key = command_key
     AND status = 'in_progress';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule command completion conflict' USING ERRCODE = 'BM409';
  END IF;
END
$$;

CREATE FUNCTION bm.schedule_interval_is_explicit(
  timezone_name text,
  local_start timestamp,
  local_end timestamp,
  resolved_start timestamptz,
  resolved_end timestamptz,
  start_offset_seconds integer,
  end_offset_seconds integer
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT resolved_end > resolved_start
     AND resolved_start AT TIME ZONE timezone_name = local_start
     AND resolved_end AT TIME ZONE timezone_name = local_end
     AND extract(epoch FROM (
       (resolved_start AT TIME ZONE timezone_name) -
       (resolved_start AT TIME ZONE 'UTC')
     ))::integer = start_offset_seconds
     AND extract(epoch FROM (
       (resolved_end AT TIME ZONE timezone_name) -
       (resolved_end AT TIME ZONE 'UTC')
     ))::integer = end_offset_seconds
$$;

CREATE FUNCTION bm.update_schedule_location_settings(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  expected_version integer,
  requested_grace_before_seconds integer,
  requested_grace_after_seconds integer,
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
  current_row bm.schedule_location_settings%ROWTYPE;
  resulting_version integer;
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'manage_settings', true
  ) THEN
    RAISE EXCEPTION 'schedule settings access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_grace_before_seconds NOT BETWEEN 0 AND 86400 OR
     requested_grace_after_seconds NOT BETWEEN 0 AND 86400 OR
     expected_version < 0 THEN
    RAISE EXCEPTION 'invalid schedule settings' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.settings.update', command_key,
    jsonb_build_object(
      'locationId', requested_location_id, 'expectedVersion', expected_version,
      'graceBeforeSeconds', requested_grace_before_seconds,
      'graceAfterSeconds', requested_grace_after_seconds
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  PERFORM 1 FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule location not found' USING ERRCODE = 'BM404'; END IF;

  SELECT * INTO current_row FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id AND location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND THEN
    IF expected_version <> 0 THEN
      RAISE EXCEPTION 'stale schedule settings version' USING ERRCODE = 'BM409';
    END IF;
    INSERT INTO bm.schedule_location_settings (
      tenant_id, location_id, default_grace_before_seconds,
      default_grace_after_seconds, updated_by_actor_id
    ) VALUES (
      context.tenant_id, requested_location_id, requested_grace_before_seconds,
      requested_grace_after_seconds, context.actor_id
    ) RETURNING version INTO resulting_version;
  ELSE
    IF current_row.version <> expected_version THEN
      RAISE EXCEPTION 'stale schedule settings version' USING ERRCODE = 'BM409';
    END IF;
    UPDATE bm.schedule_location_settings
       SET default_grace_before_seconds = requested_grace_before_seconds,
           default_grace_after_seconds = requested_grace_after_seconds,
           version = version + 1, updated_by_actor_id = context.actor_id,
           updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id
     RETURNING version INTO resulting_version;
  END IF;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.settings.updated', 'schedule_settings', requested_location_id,
     resulting_version, jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'grace_before_seconds', requested_grace_before_seconds,
       'grace_after_seconds', requested_grace_after_seconds
     ));

  result := jsonb_build_object(
    'locationId', requested_location_id, 'version', resulting_version,
    'graceBeforeSeconds', requested_grace_before_seconds,
    'graceAfterSeconds', requested_grace_after_seconds
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.settings.update', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.create_schedule_version(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_label text,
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
  based_on_published_schedule_version_id uuid;
  snapshot_id uuid := gen_random_uuid();
  schedule_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'create', true
  ) THEN
    RAISE EXCEPTION 'schedule creation access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_label IS NULL OR length(btrim(requested_label)) = 0 OR length(requested_label) > 200 THEN
    RAISE EXCEPTION 'invalid schedule label' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.create', command_key,
    jsonb_build_object('locationId', requested_location_id, 'label', requested_label)
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  SELECT * INTO location_row FROM bm.locations
   WHERE tenant_id = context.tenant_id AND id = requested_location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule location not found' USING ERRCODE = 'BM404'; END IF;

  SELECT * INTO settings_row FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id AND location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bm.schedule_location_settings
      (tenant_id, location_id, updated_by_actor_id)
    VALUES
      (context.tenant_id, requested_location_id, context.actor_id)
    RETURNING * INTO settings_row;
  END IF;

  SELECT id INTO based_on_published_schedule_version_id
    FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = requested_location_id
     AND status = 'published';

  INSERT INTO bm.schedule_configuration_snapshots (
    tenant_id, id, location_id, timezone, location_version, settings_version,
    grace_before_seconds, grace_after_seconds, created_by_actor_id
  ) VALUES (
    context.tenant_id, snapshot_id, requested_location_id, location_row.timezone,
    location_row.version, settings_row.version,
    settings_row.default_grace_before_seconds,
    settings_row.default_grace_after_seconds, context.actor_id
  );
  INSERT INTO bm.schedule_versions (
    tenant_id, id, location_id, configuration_snapshot_id,
    based_on_published_schedule_version_id, label, created_by_actor_id
  ) VALUES (
    context.tenant_id, schedule_id, requested_location_id, snapshot_id,
    based_on_published_schedule_version_id, btrim(requested_label), context.actor_id
  );
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.version.created', 'schedule_version', schedule_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'configuration_snapshot_id', snapshot_id,
       'based_on_published_schedule_version_id', based_on_published_schedule_version_id
     ));

  result := jsonb_build_object(
    'scheduleVersionId', schedule_id, 'version', 1, 'status', 'draft',
    'configurationSnapshotId', snapshot_id, 'timezone', location_row.timezone,
    'graceBeforeSeconds', settings_row.default_grace_before_seconds,
    'graceAfterSeconds', settings_row.default_grace_after_seconds
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.create', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.put_shift_template(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_schedule_version_id uuid,
  expected_schedule_version integer,
  requested_shift_template_id uuid,
  expected_template_version integer,
  requested_label text,
  requested_role_label text,
  requested_local_start_time time,
  requested_local_end_time time,
  requested_end_day_offset smallint,
  requested_recurrence_days smallint[],
  requested_recurrence_start_date date,
  requested_recurrence_end_date date,
  requested_responsibilities text[],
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
  template_row bm.shift_templates%ROWTYPE;
  resulting_template_id uuid := COALESCE(requested_shift_template_id, gen_random_uuid());
  resulting_template_version integer;
  resulting_schedule_version integer;
  responsibility text;
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;

  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule version not found' USING ERRCODE = 'BM404'; END IF;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id,
    CASE WHEN expected_template_version = 0 THEN 'create' ELSE 'edit' END, true
  ) THEN
    RAISE EXCEPTION 'shift template access denied' USING ERRCODE = '42501';
  END IF;
  IF expected_template_version < 0 THEN
    RAISE EXCEPTION 'invalid template version' USING ERRCODE = 'BM422';
  END IF;
  IF requested_label IS NULL OR length(btrim(requested_label)) = 0 OR
     requested_end_day_offset NOT IN (0,1) OR
     (requested_end_day_offset = 0 AND requested_local_end_time <= requested_local_start_time) OR
     requested_recurrence_start_date IS NULL OR requested_recurrence_end_date IS NULL OR
     requested_recurrence_end_date < requested_recurrence_start_date OR
     cardinality(requested_recurrence_days) NOT BETWEEN 1 AND 7 OR
     NOT requested_recurrence_days <@ ARRAY[1,2,3,4,5,6,7]::smallint[] OR
     (SELECT count(*) FROM unnest(requested_recurrence_days) AS day) <>
       (SELECT count(DISTINCT day) FROM unnest(requested_recurrence_days) AS day) OR
     array_position(requested_responsibilities, NULL) IS NOT NULL OR
     EXISTS (SELECT 1 FROM unnest(requested_responsibilities) AS item WHERE length(btrim(item)) = 0) OR
     (SELECT count(*) FROM unnest(requested_responsibilities) AS item) <>
       (SELECT count(DISTINCT btrim(item)) FROM unnest(requested_responsibilities) AS item) THEN
    RAISE EXCEPTION 'invalid shift template' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.template.put', command_key,
    jsonb_build_object(
      'scheduleVersionId', requested_schedule_version_id,
      'expectedScheduleVersion', expected_schedule_version,
      'shiftTemplateId', requested_shift_template_id,
      'expectedTemplateVersion', expected_template_version,
      'label', requested_label, 'roleLabel', requested_role_label,
      'localStartTime', requested_local_start_time,
      'localEndTime', requested_local_end_time,
      'endDayOffset', requested_end_day_offset,
      'recurrenceDays', requested_recurrence_days,
      'recurrenceStartDate', requested_recurrence_start_date,
      'recurrenceEndDate', requested_recurrence_end_date,
      'responsibilities', requested_responsibilities
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF schedule_row.status <> 'draft' THEN
    RAISE EXCEPTION 'published schedule templates are immutable' USING ERRCODE = 'BM409';
  END IF;
  IF schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale schedule or template version' USING ERRCODE = 'BM409';
  END IF;

  SELECT * INTO template_row FROM bm.shift_templates
   WHERE tenant_id = context.tenant_id AND id = resulting_template_id FOR UPDATE;
  IF expected_template_version = 0 THEN
    IF FOUND THEN RAISE EXCEPTION 'shift template already exists' USING ERRCODE = 'BM409'; END IF;
    INSERT INTO bm.shift_templates (
      tenant_id, id, location_id, schedule_version_id, label, role_label,
      local_start_time, local_end_time, end_day_offset, recurrence_days,
      recurrence_start_date, recurrence_end_date, created_by_actor_id
    ) VALUES (
      context.tenant_id, resulting_template_id, schedule_row.location_id,
      schedule_row.id, btrim(requested_label), NULLIF(btrim(requested_role_label), ''),
      requested_local_start_time, requested_local_end_time, requested_end_day_offset,
      requested_recurrence_days, requested_recurrence_start_date,
      requested_recurrence_end_date, context.actor_id
    ) RETURNING version INTO resulting_template_version;
  ELSE
    IF NOT FOUND OR template_row.schedule_version_id <> schedule_row.id THEN
      RAISE EXCEPTION 'shift template not found' USING ERRCODE = 'BM404';
    END IF;
    IF template_row.version <> expected_template_version THEN
      RAISE EXCEPTION 'stale shift template version' USING ERRCODE = 'BM409';
    END IF;
    UPDATE bm.shift_templates
       SET label = btrim(requested_label), role_label = NULLIF(btrim(requested_role_label), ''),
           local_start_time = requested_local_start_time,
           local_end_time = requested_local_end_time,
           end_day_offset = requested_end_day_offset,
           recurrence_days = requested_recurrence_days,
           recurrence_start_date = requested_recurrence_start_date,
           recurrence_end_date = requested_recurrence_end_date,
           version = version + 1, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = resulting_template_id
     RETURNING version INTO resulting_template_version;
    DELETE FROM bm.shift_template_responsibilities
     WHERE tenant_id = context.tenant_id AND shift_template_id = resulting_template_id;
  END IF;
  FOREACH responsibility IN ARRAY requested_responsibilities LOOP
    INSERT INTO bm.shift_template_responsibilities
      (tenant_id, location_id, shift_template_id, responsibility)
    VALUES
      (context.tenant_id, schedule_row.location_id, resulting_template_id, btrim(responsibility));
  END LOOP;
  UPDATE bm.schedule_versions
     SET version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = schedule_row.id
   RETURNING version INTO resulting_schedule_version;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), schedule_row.location_id, context.actor_id,
     CASE WHEN expected_template_version = 0 THEN 'schedule.template.created'
          ELSE 'schedule.template.updated' END,
     'shift_template', resulting_template_id, resulting_template_version,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'schedule_version_id', schedule_row.id,
       'schedule_version', resulting_schedule_version
     ));

  result := jsonb_build_object(
    'shiftTemplateId', resulting_template_id,
    'templateVersion', resulting_template_version,
    'scheduleVersion', resulting_schedule_version
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.template.put', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.publish_schedule_version(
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
  employee_row record;
  item jsonb;
  assignment_id uuid;
  employee_location_id uuid;
  template_id uuid;
  local_date date;
  local_start timestamp;
  local_end timestamp;
  resolved_start timestamptz;
  resolved_end timestamptz;
  start_offset integer;
  end_offset integer;
  overlap_approved boolean;
  responsibilities text[];
  responsibility text;
  assignment_ids jsonb := '[]'::jsonb;
  affected_periods jsonb := '[]'::jsonb;
  resulting_schedule_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;

  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule version not found' USING ERRCODE = 'BM404'; END IF;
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

  -- Every publication for a tenant/location locks the same stable settings row.
  -- Distinct locations retain independent locks and can publish concurrently.
  PERFORM 1 FROM bm.schedule_location_settings
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'schedule location settings not found' USING ERRCODE = 'BM409';
  END IF;

  -- Re-read the draft only after acquiring the location lock. This makes the
  -- status/version decision current even when another publication was waiting.
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule version not found' USING ERRCODE = 'BM404'; END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.publish', command_key,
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

  SELECT * INTO current_schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id
     AND location_id = schedule_row.location_id
     AND status = 'published'
   FOR UPDATE;
  IF current_schedule_row.id IS DISTINCT FROM schedule_row.based_on_published_schedule_version_id THEN
    RAISE EXCEPTION 'draft is not based on the current published schedule' USING ERRCODE = 'BM409';
  END IF;

  SELECT * INTO snapshot_row FROM bm.schedule_configuration_snapshots
   WHERE tenant_id = context.tenant_id
     AND id = schedule_row.configuration_snapshot_id
     AND location_id = schedule_row.location_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule configuration snapshot not found' USING ERRCODE = 'BM409'; END IF;

  FOR item IN SELECT value FROM jsonb_array_elements(requested_assignments) LOOP
    IF jsonb_typeof(item) <> 'object' OR
       item - ARRAY[
         'employeeLocationId','shiftTemplateId','localDate','localStartAt','localEndAt',
         'resolvedStartAt','resolvedEndAt','startUtcOffsetSeconds','endUtcOffsetSeconds',
         'responsibilities','overlapApproved'
       ]::text[] <> '{}'::jsonb OR
       NOT (item ?& ARRAY[
         'employeeLocationId','localDate','localStartAt','localEndAt',
         'resolvedStartAt','resolvedEndAt','startUtcOffsetSeconds','endUtcOffsetSeconds',
         'responsibilities','overlapApproved'
       ]::text[]) OR
       jsonb_typeof(item->'responsibilities') <> 'array' OR
       jsonb_typeof(item->'overlapApproved') <> 'boolean' THEN
      RAISE EXCEPTION 'malformed published assignment' USING ERRCODE = 'BM422';
    END IF;
    BEGIN
      employee_location_id := (item->>'employeeLocationId')::uuid;
      template_id := NULLIF(item->>'shiftTemplateId', '')::uuid;
      local_date := (item->>'localDate')::date;
      local_start := (item->>'localStartAt')::timestamp;
      local_end := (item->>'localEndAt')::timestamp;
      resolved_start := (item->>'resolvedStartAt')::timestamptz;
      resolved_end := (item->>'resolvedEndAt')::timestamptz;
      start_offset := (item->>'startUtcOffsetSeconds')::integer;
      end_offset := (item->>'endUtcOffsetSeconds')::integer;
      overlap_approved := (item->>'overlapApproved')::boolean;
      SELECT COALESCE(array_agg(value ORDER BY value), ARRAY[]::text[])
        INTO responsibilities
        FROM jsonb_array_elements_text(item->'responsibilities') AS value;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'malformed published assignment values' USING ERRCODE = 'BM422';
    END;

    IF local_date <> local_start::date OR local_end <= local_start OR
       local_end::date > local_date + 1 OR
       start_offset NOT BETWEEN -50400 AND 50400 OR
       end_offset NOT BETWEEN -50400 AND 50400 OR
       array_position(responsibilities, NULL) IS NOT NULL OR
       EXISTS (SELECT 1 FROM unnest(responsibilities) AS r(value) WHERE length(btrim(value)) = 0) OR
       (SELECT count(*) FROM unnest(responsibilities) AS r(value)) <>
         (SELECT count(DISTINCT btrim(value)) FROM unnest(responsibilities) AS r(value)) OR
       NOT bm.schedule_interval_is_explicit(
         snapshot_row.timezone, local_start, local_end,
         resolved_start, resolved_end, start_offset, end_offset
       ) THEN
      RAISE EXCEPTION 'invalid or non-reproducible published assignment interval'
        USING ERRCODE = 'BM422';
    END IF;

    SELECT assignment.id, membership.user_id INTO employee_row
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id
       AND membership.id = assignment.employee_membership_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = schedule_row.location_id
       AND assignment.id = employee_location_id
       AND assignment.status = 'active'
       AND assignment.active_from <= local_date
       AND (assignment.active_until IS NULL OR assignment.active_until >= local_date)
       AND membership.status = 'active'
    ;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
    END IF;

    IF template_id IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM bm.shift_templates AS template
       WHERE template.tenant_id = context.tenant_id
         AND template.location_id = schedule_row.location_id
         AND template.schedule_version_id = schedule_row.id
         AND template.id = template_id
    ) THEN
      RAISE EXCEPTION 'shift template does not belong to schedule version' USING ERRCODE = 'BM422';
    END IF;

    IF EXISTS (
      SELECT 1 FROM bm.shift_assignments AS existing
       WHERE existing.tenant_id = context.tenant_id
         AND existing.employee_location_assignment_id = employee_location_id
         -- Assignments from the version being assembled must not overlap one
         -- another. Assignments from the currently published version are
         -- replaced atomically when this version publishes.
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
      schedule_version_id, configuration_snapshot_id, source_shift_template_id,
      local_assignment_date, local_start_at, local_end_at,
      resolved_start_at, resolved_end_at, timezone_snapshot,
      start_utc_offset_seconds, end_utc_offset_seconds,
      grace_before_seconds, grace_after_seconds,
      overlap_approved_by_actor_id, overlap_approved_at,
      created_by_actor_id, published_by_actor_id
    ) VALUES (
      context.tenant_id, assignment_id, schedule_row.location_id,
      employee_location_id, schedule_row.id, snapshot_row.id, template_id,
      local_date, local_start, local_end, resolved_start, resolved_end,
      snapshot_row.timezone, start_offset, end_offset,
      snapshot_row.grace_before_seconds, snapshot_row.grace_after_seconds,
      CASE WHEN overlap_approved THEN context.actor_id ELSE NULL END,
      CASE WHEN overlap_approved THEN transaction_timestamp() ELSE NULL END,
      context.actor_id, context.actor_id
    );
    FOREACH responsibility IN ARRAY responsibilities LOOP
      INSERT INTO bm.shift_assignment_responsibilities
        (tenant_id, location_id, shift_assignment_id, responsibility)
      VALUES
        (context.tenant_id, schedule_row.location_id, assignment_id, btrim(responsibility));
    END LOOP;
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
     AND id <> schedule_row.id
     AND status = 'published';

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
       'assignment_ids', assignment_ids
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, schedule_row.location_id, 'schedule', schedule_row.id,
     resulting_schedule_version, 'schedule.published.v1', 1,
     jsonb_build_object(
       'record_id', schedule_row.id,
       'record_kind', 'schedule',
       'previous_version', expected_schedule_version,
       'new_version', resulting_schedule_version,
       'affected_periods', affected_periods,
       'change', 'published'
     ));

  result := jsonb_build_object(
    'scheduleVersionId', schedule_row.id,
    'version', resulting_schedule_version,
    'status', 'published',
    'assignmentIds', assignment_ids,
    'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.version.publish', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.apply_schedule_override(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_target_assignment_id uuid,
  expected_target_version integer,
  expected_schedule_version integer,
  requested_replacement jsonb,
  requested_reason text,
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
  target_row bm.shift_assignments%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  employee_location_id uuid;
  local_start timestamp;
  local_end timestamp;
  resolved_start timestamptz;
  resolved_end timestamptz;
  start_offset integer;
  end_offset integer;
  overlap_approved boolean;
  responsibilities text[];
  responsibility text;
  replacement_id uuid := gen_random_uuid();
  override_id uuid := gen_random_uuid();
  resulting_schedule_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context
    FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;
  SELECT * INTO target_row FROM bm.shift_assignments
   WHERE tenant_id = context.tenant_id AND id = requested_target_assignment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'shift assignment not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = target_row.schedule_version_id FOR UPDATE;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, target_row.location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'schedule override access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_reason IS NOT NULL AND length(btrim(requested_reason)) = 0 THEN
    RAISE EXCEPTION 'blank override reason is not allowed' USING ERRCODE = 'BM422';
  END IF;
  IF jsonb_typeof(requested_replacement) <> 'object' OR
     requested_replacement - ARRAY[
       'employeeLocationId','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
       'startUtcOffsetSeconds','endUtcOffsetSeconds','responsibilities','overlapApproved'
     ]::text[] <> '{}'::jsonb OR
     NOT (requested_replacement ?& ARRAY[
       'employeeLocationId','localStartAt','localEndAt','resolvedStartAt','resolvedEndAt',
       'startUtcOffsetSeconds','endUtcOffsetSeconds','responsibilities','overlapApproved'
     ]::text[]) OR
     jsonb_typeof(requested_replacement->'responsibilities') <> 'array' OR
     jsonb_typeof(requested_replacement->'overlapApproved') <> 'boolean' THEN
    RAISE EXCEPTION 'malformed schedule override replacement' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    employee_location_id := (requested_replacement->>'employeeLocationId')::uuid;
    local_start := (requested_replacement->>'localStartAt')::timestamp;
    local_end := (requested_replacement->>'localEndAt')::timestamp;
    resolved_start := (requested_replacement->>'resolvedStartAt')::timestamptz;
    resolved_end := (requested_replacement->>'resolvedEndAt')::timestamptz;
    start_offset := (requested_replacement->>'startUtcOffsetSeconds')::integer;
    end_offset := (requested_replacement->>'endUtcOffsetSeconds')::integer;
    overlap_approved := (requested_replacement->>'overlapApproved')::boolean;
    SELECT COALESCE(array_agg(value ORDER BY value), ARRAY[]::text[])
      INTO responsibilities
      FROM jsonb_array_elements_text(requested_replacement->'responsibilities') AS value;
  EXCEPTION WHEN OTHERS THEN
    RAISE EXCEPTION 'malformed schedule override values' USING ERRCODE = 'BM422';
  END;
  IF local_start::date <> target_row.local_assignment_date OR
     local_end <= local_start OR local_end::date > target_row.local_assignment_date + 1 OR
     start_offset NOT BETWEEN -50400 AND 50400 OR end_offset NOT BETWEEN -50400 AND 50400 OR
     EXISTS (SELECT 1 FROM unnest(responsibilities) AS r(value) WHERE length(btrim(value)) = 0) OR
     (SELECT count(*) FROM unnest(responsibilities) AS r(value)) <>
       (SELECT count(DISTINCT btrim(value)) FROM unnest(responsibilities) AS r(value)) OR
     NOT bm.schedule_interval_is_explicit(
       target_row.timezone_snapshot, local_start, local_end,
       resolved_start, resolved_end, start_offset, end_offset
     ) THEN
    RAISE EXCEPTION 'invalid or non-reproducible override interval' USING ERRCODE = 'BM422';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments AS assignment
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = assignment.tenant_id
     AND membership.id = assignment.employee_membership_id
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = target_row.location_id
     AND assignment.id = employee_location_id
     AND assignment.status = 'active'
     AND assignment.active_from <= target_row.local_assignment_date
     AND (assignment.active_until IS NULL OR assignment.active_until >= target_row.local_assignment_date)
     AND membership.status = 'active'
  ) THEN
    RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.override.apply', command_key,
    jsonb_build_object(
      'targetAssignmentId', requested_target_assignment_id,
      'expectedTargetVersion', expected_target_version,
      'expectedScheduleVersion', expected_schedule_version,
      'replacement', requested_replacement, 'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF target_row.state <> 'published' OR schedule_row.status <> 'published' OR
     target_row.version <> expected_target_version OR
     schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale assignment or schedule version' USING ERRCODE = 'BM409';
  END IF;

  IF EXISTS (
    SELECT 1 FROM bm.shift_assignments AS existing
     WHERE existing.tenant_id = context.tenant_id
       AND existing.employee_location_assignment_id = employee_location_id
       AND existing.id <> target_row.id
       AND existing.state = 'published'
       AND EXISTS (
         SELECT 1 FROM bm.schedule_versions AS current_schedule
          WHERE current_schedule.tenant_id = existing.tenant_id
            AND current_schedule.id = existing.schedule_version_id
            AND current_schedule.status = 'published'
       )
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
      RAISE EXCEPTION 'schedule override overlap requires explicit approval' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  INSERT INTO bm.shift_assignments (
    tenant_id, id, location_id, employee_location_assignment_id,
    schedule_version_id, configuration_snapshot_id, source_shift_template_id,
    local_assignment_date, local_start_at, local_end_at,
    resolved_start_at, resolved_end_at, timezone_snapshot,
    start_utc_offset_seconds, end_utc_offset_seconds,
    grace_before_seconds, grace_after_seconds, supersedes_assignment_id,
    overlap_approved_by_actor_id, overlap_approved_at,
    created_by_actor_id, published_by_actor_id
  ) VALUES (
    context.tenant_id, replacement_id, target_row.location_id,
    employee_location_id, target_row.schedule_version_id,
    target_row.configuration_snapshot_id, target_row.source_shift_template_id,
    target_row.local_assignment_date, local_start, local_end,
    resolved_start, resolved_end, target_row.timezone_snapshot,
    start_offset, end_offset, target_row.grace_before_seconds,
    target_row.grace_after_seconds, target_row.id,
    CASE WHEN overlap_approved THEN context.actor_id ELSE NULL END,
    CASE WHEN overlap_approved THEN transaction_timestamp() ELSE NULL END,
    context.actor_id, context.actor_id
  );
  FOREACH responsibility IN ARRAY responsibilities LOOP
    INSERT INTO bm.shift_assignment_responsibilities
      (tenant_id, location_id, shift_assignment_id, responsibility)
    VALUES
      (context.tenant_id, target_row.location_id, replacement_id, btrim(responsibility));
  END LOOP;
  UPDATE bm.shift_assignments
     SET state = 'superseded', superseded_by_assignment_id = replacement_id,
         version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = target_row.id;
  INSERT INTO bm.schedule_overrides (
    tenant_id, id, location_id, schedule_version_id, target_assignment_id,
    target_local_date, resulting_assignment_id, reason, approved_by_actor_id
  ) VALUES (
    context.tenant_id, override_id, target_row.location_id,
    target_row.schedule_version_id, target_row.id,
    target_row.local_assignment_date, replacement_id,
    NULLIF(btrim(requested_reason), ''), context.actor_id
  );
  UPDATE bm.schedule_versions
     SET version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = schedule_row.id
   RETURNING version INTO resulting_schedule_version;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), target_row.location_id, context.actor_id,
     'schedule.override.applied', 'schedule_override', override_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'target_assignment_id', target_row.id,
       'resulting_assignment_id', replacement_id,
       'schedule_version', resulting_schedule_version
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, target_row.location_id, 'schedule', schedule_row.id,
     resulting_schedule_version, 'schedule.published.v1', 1,
     jsonb_build_object(
       'record_id', schedule_row.id, 'record_kind', 'schedule',
       'previous_version', expected_schedule_version,
       'new_version', resulting_schedule_version,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', target_row.location_id,
         'business_date', target_row.local_assignment_date,
         'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array()
       )),
       'change', 'corrected'
     ));

  result := jsonb_build_object(
    'overrideId', override_id, 'version', 1,
    'targetAssignmentId', target_row.id,
    'resultingAssignmentId', replacement_id,
    'scheduleVersion', resulting_schedule_version,
    'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.override.apply', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.revoke_shift_assignment(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_assignment_id uuid,
  expected_assignment_version integer,
  expected_schedule_version integer,
  requested_reason text,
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
  assignment_row bm.shift_assignments%ROWTYPE;
  schedule_row bm.schedule_versions%ROWTYPE;
  resulting_assignment_version integer;
  resulting_schedule_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;
  SELECT * INTO assignment_row FROM bm.shift_assignments
   WHERE tenant_id = context.tenant_id AND id = requested_assignment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'shift assignment not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = assignment_row.schedule_version_id FOR UPDATE;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, assignment_row.location_id, 'cancel', true
  ) THEN
    RAISE EXCEPTION 'assignment revocation access denied' USING ERRCODE = '42501';
  END IF;
  IF requested_reason IS NULL OR length(btrim(requested_reason)) = 0 THEN
    RAISE EXCEPTION 'assignment revocation reason is required' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.assignment.revoke', command_key,
    jsonb_build_object(
      'assignmentId', requested_assignment_id,
      'expectedAssignmentVersion', expected_assignment_version,
      'expectedScheduleVersion', expected_schedule_version,
      'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF assignment_row.state <> 'published' OR schedule_row.status <> 'published' OR
     assignment_row.version <> expected_assignment_version OR
     schedule_row.version <> expected_schedule_version THEN
    RAISE EXCEPTION 'stale assignment or schedule version' USING ERRCODE = 'BM409';
  END IF;

  UPDATE bm.shift_assignments
     SET state = 'revoked', revoked_by_actor_id = context.actor_id,
         revoked_at = transaction_timestamp(), version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = assignment_row.id
   RETURNING version INTO resulting_assignment_version;
  UPDATE bm.schedule_overrides
     SET status = 'revoked', revoked_by_actor_id = context.actor_id,
         revoked_at = transaction_timestamp(), version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id
     AND resulting_assignment_id = assignment_row.id
     AND status = 'active';
  UPDATE bm.schedule_versions
     SET version = version + 1, updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = schedule_row.id
   RETURNING version INTO resulting_schedule_version;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), assignment_row.location_id, context.actor_id,
     'schedule.assignment.revoked', 'shift_assignment', assignment_row.id,
     resulting_assignment_version,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'reason', btrim(requested_reason),
       'schedule_version', resulting_schedule_version
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, assignment_row.location_id, 'schedule', schedule_row.id,
     resulting_schedule_version, 'schedule.published.v1', 1,
     jsonb_build_object(
       'record_id', schedule_row.id, 'record_kind', 'schedule',
       'previous_version', expected_schedule_version,
       'new_version', resulting_schedule_version,
       'affected_periods', jsonb_build_array(jsonb_build_object(
         'location_id', assignment_row.location_id,
         'business_date', assignment_row.local_assignment_date,
         'pnc_window_id', NULL, 'pnc_machine_ids', jsonb_build_array()
       )),
       'change', 'revoked'
     ));
  result := jsonb_build_object(
    'assignmentId', assignment_row.id,
    'assignmentVersion', resulting_assignment_version,
    'scheduleVersion', resulting_schedule_version,
    'state', 'revoked', 'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.assignment.revoke', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.create_temporary_coverage_grant(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_allowed_actions text[],
  requested_responsibilities text[],
  requested_supersedes_grant_id uuid,
  requested_overlap_approved boolean,
  requested_reason text,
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
  employee_row record;
  prior_grant bm.temporary_coverage_grants%ROWTYPE;
  grant_id uuid := gen_random_uuid();
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, requested_location_id, 'approve', true
  ) THEN
    RAISE EXCEPTION 'temporary coverage approval denied' USING ERRCODE = '42501';
  END IF;
  IF requested_starts_at IS NULL OR requested_ends_at IS NULL OR
     requested_allowed_actions IS NULL OR requested_responsibilities IS NULL OR
     requested_ends_at <= requested_starts_at OR
     cardinality(requested_allowed_actions) < 1 OR
     NOT requested_allowed_actions <@ ARRAY['view','create','edit','cancel','approve','export']::text[] OR
     array_position(requested_allowed_actions, NULL) IS NOT NULL OR
     array_position(requested_responsibilities, NULL) IS NOT NULL OR
     (SELECT count(*) FROM unnest(requested_allowed_actions) AS a(value)) <>
       (SELECT count(DISTINCT value) FROM unnest(requested_allowed_actions) AS a(value)) OR
     EXISTS (SELECT 1 FROM unnest(requested_responsibilities) AS r(value) WHERE length(btrim(value)) = 0) OR
     (SELECT count(*) FROM unnest(requested_responsibilities) AS r(value)) <>
       (SELECT count(DISTINCT btrim(value)) FROM unnest(requested_responsibilities) AS r(value)) OR
     (requested_reason IS NOT NULL AND length(btrim(requested_reason)) = 0) THEN
    RAISE EXCEPTION 'invalid temporary coverage grant' USING ERRCODE = 'BM422';
  END IF;

  -- Approval permits the command, but each action is delegated authority and
  -- must independently fit the current grantor ceiling. Ordinary actors need a
  -- can_delegate grant; FULL support remains bounded by its owner-approved scope.
  IF EXISTS (
    SELECT 1
      FROM unnest(requested_allowed_actions) AS requested(action)
     WHERE NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id,
       context.support_grant_id, requested_location_id, requested.action, true, true
     )
  ) THEN
    RAISE EXCEPTION 'temporary coverage delegation exceeds current authority'
      USING ERRCODE = '42501';
  END IF;

  SELECT assignment.employee_membership_id, membership.user_id
    INTO employee_row
    FROM bm.employee_location_assignments AS assignment
    JOIN bm.tenant_memberships AS membership
      ON membership.tenant_id = assignment.tenant_id
     AND membership.id = assignment.employee_membership_id
   WHERE assignment.tenant_id = context.tenant_id
     AND assignment.location_id = requested_location_id
     AND assignment.id = requested_employee_location_id
     AND assignment.status = 'active'
     AND membership.status = 'active'
  ;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'active employee-location relationship not found' USING ERRCODE = 'BM422';
  END IF;
  IF employee_row.user_id = context.actor_id THEN
    RAISE EXCEPTION 'temporary coverage cannot be self-granted' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.create', command_key,
    jsonb_build_object(
      'locationId', requested_location_id,
      'employeeLocationId', requested_employee_location_id,
      'startsAt', requested_starts_at, 'endsAt', requested_ends_at,
      'allowedActions', requested_allowed_actions,
      'responsibilities', requested_responsibilities,
      'supersedesGrantId', requested_supersedes_grant_id,
      'overlapApproved', requested_overlap_approved,
      'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF requested_supersedes_grant_id IS NOT NULL THEN
    SELECT * INTO prior_grant FROM bm.temporary_coverage_grants
     WHERE tenant_id = context.tenant_id
       AND location_id = requested_location_id
       AND id = requested_supersedes_grant_id FOR UPDATE;
    IF NOT FOUND OR prior_grant.employee_location_assignment_id <> requested_employee_location_id OR
       prior_grant.status <> 'active' THEN
      RAISE EXCEPTION 'temporary coverage predecessor is not current' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM bm.shift_assignments AS assignment
    JOIN bm.schedule_versions AS current_schedule
      ON current_schedule.tenant_id = assignment.tenant_id
     AND current_schedule.id = assignment.schedule_version_id
     AND current_schedule.status = 'published'
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.employee_location_assignment_id = requested_employee_location_id
       AND assignment.state = 'published'
       AND assignment.resolved_start_at < requested_ends_at
       AND requested_starts_at < assignment.resolved_end_at
  ) OR EXISTS (
    SELECT 1 FROM bm.temporary_coverage_grants AS coverage
     WHERE coverage.tenant_id = context.tenant_id
       AND coverage.employee_location_assignment_id = requested_employee_location_id
       AND coverage.status = 'active'
       AND coverage.id IS DISTINCT FROM requested_supersedes_grant_id
       AND coverage.starts_at < requested_ends_at
       AND requested_starts_at < coverage.ends_at
  ) THEN
    IF NOT requested_overlap_approved THEN
      RAISE EXCEPTION 'temporary coverage overlap requires explicit approval' USING ERRCODE = 'BM409';
    END IF;
  END IF;

  INSERT INTO bm.temporary_coverage_grants (
    tenant_id, id, location_id, employee_location_assignment_id,
    starts_at, ends_at, allowed_actions, allowed_responsibilities, reason,
    supersedes_grant_id, overlap_approved_by_actor_id, overlap_approved_at,
    approved_by_actor_id
  ) VALUES (
    context.tenant_id, grant_id, requested_location_id,
    requested_employee_location_id, requested_starts_at, requested_ends_at,
    requested_allowed_actions, requested_responsibilities,
    NULLIF(btrim(requested_reason), ''), requested_supersedes_grant_id,
    CASE WHEN requested_overlap_approved THEN context.actor_id ELSE NULL END,
    CASE WHEN requested_overlap_approved THEN transaction_timestamp() ELSE NULL END,
    context.actor_id
  );
  IF requested_supersedes_grant_id IS NOT NULL THEN
    UPDATE bm.temporary_coverage_grants
       SET status = 'superseded', superseded_by_grant_id = grant_id,
           version = version + 1, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND id = requested_supersedes_grant_id;
  END IF;

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
     'schedule.coverage.created', 'temporary_coverage_grant', grant_id, 1,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'employee_location_assignment_id', requested_employee_location_id,
       'supersedes_grant_id', requested_supersedes_grant_id,
       'overlap_approved', requested_overlap_approved
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, requested_location_id, 'access', grant_id, 1,
     'access.changed.v1', 1,
     jsonb_build_object(
       'record_id', grant_id, 'record_kind', 'access',
       'previous_version', NULL, 'new_version', 1,
       'affected_periods', jsonb_build_array(), 'change', 'created'
     ));
  result := jsonb_build_object(
    'temporaryCoverageGrantId', grant_id, 'version', 1,
    'status', 'active', 'outboxEventId', event_id,
    'responsibilityAuthority', 'descriptive_labels_only'
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.create', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.revoke_temporary_coverage_grant(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_grant_id uuid,
  expected_version integer,
  requested_reason text,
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
  grant_row bm.temporary_coverage_grants%ROWTYPE;
  resulting_version integer;
  event_id uuid := gen_random_uuid();
  result jsonb;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'schedule session not authorized' USING ERRCODE = '42501'; END IF;
  SELECT * INTO grant_row FROM bm.temporary_coverage_grants
   WHERE tenant_id = context.tenant_id AND id = requested_grant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'temporary coverage grant not found' USING ERRCODE = 'BM404'; END IF;
  IF NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, grant_row.location_id, 'cancel', true
  ) THEN
    RAISE EXCEPTION 'temporary coverage revocation denied' USING ERRCODE = '42501';
  END IF;
  IF requested_reason IS NULL OR length(btrim(requested_reason)) = 0 THEN
    RAISE EXCEPTION 'temporary coverage revocation reason is required' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO command_state FROM bm.reserve_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.revoke', command_key,
    jsonb_build_object(
      'temporaryCoverageGrantId', requested_grant_id,
      'expectedVersion', expected_version, 'reason', requested_reason
    )
  );
  IF command_state.replayed THEN RETURN command_state.stored_response; END IF;

  IF grant_row.status <> 'active' OR grant_row.version <> expected_version THEN
    RAISE EXCEPTION 'stale temporary coverage grant' USING ERRCODE = 'BM409';
  END IF;

  UPDATE bm.temporary_coverage_grants
     SET status = 'revoked', revoked_by_actor_id = context.actor_id,
         revoked_at = transaction_timestamp(), version = version + 1,
         updated_at = transaction_timestamp()
   WHERE tenant_id = context.tenant_id AND id = grant_row.id
   RETURNING version INTO resulting_version;
  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, action, record_type, record_id,
     record_version, details)
  VALUES
    (context.tenant_id, gen_random_uuid(), grant_row.location_id, context.actor_id,
     'schedule.coverage.revoked', 'temporary_coverage_grant', grant_row.id,
     resulting_version,
     jsonb_build_object(
       'actor_kind', CASE WHEN context.support_grant_id IS NULL THEN 'user' ELSE 'support' END,
       'support_grant_id', context.support_grant_id,
       'reason', btrim(requested_reason)
     ));
  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id,
     aggregate_version, event_type, schema_version, payload)
  VALUES
    (context.tenant_id, event_id, grant_row.location_id, 'access', grant_row.id,
     resulting_version, 'access.changed.v1', 1,
     jsonb_build_object(
       'record_id', grant_row.id, 'record_kind', 'access',
       'previous_version', expected_version, 'new_version', resulting_version,
       'affected_periods', jsonb_build_array(), 'change', 'revoked'
     ));
  result := jsonb_build_object(
    'temporaryCoverageGrantId', grant_row.id,
    'version', resulting_version, 'status', 'revoked',
    'outboxEventId', event_id
  );
  PERFORM bm.complete_schedule_command(
    context.tenant_id, context.actor_id, 'schedule.coverage.revoke', command_key, result
  );
  RETURN result;
END
$$;

CREATE FUNCTION bm.get_schedule_version_state(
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
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO schedule_row FROM bm.schedule_versions
   WHERE tenant_id = context.tenant_id AND id = requested_schedule_version_id;
  IF NOT FOUND OR NOT bm.schedule_action_authorized(
    context.tenant_id, context.actor_id, context.membership_id,
    context.support_grant_id, schedule_row.location_id, 'view', false
  ) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'scheduleVersionId', schedule_row.id,
    'locationId', schedule_row.location_id,
    'configurationSnapshotId', schedule_row.configuration_snapshot_id,
    'label', schedule_row.label, 'status', schedule_row.status,
    'version', schedule_row.version,
    'supersededByScheduleVersionId', schedule_row.superseded_by_schedule_version_id,
    'publishedAt', schedule_row.published_at,
    'templates', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'shiftTemplateId', template.id, 'label', template.label,
        'roleLabel', template.role_label,
        'localStartTime', template.local_start_time,
        'localEndTime', template.local_end_time,
        'endDayOffset', template.end_day_offset,
        'recurrenceDays', template.recurrence_days,
        'recurrenceStartDate', template.recurrence_start_date,
        'recurrenceEndDate', template.recurrence_end_date,
        'version', template.version,
        'responsibilities', COALESCE((
          SELECT jsonb_agg(responsibility ORDER BY responsibility)
            FROM bm.shift_template_responsibilities AS item
           WHERE item.tenant_id = template.tenant_id
             AND item.shift_template_id = template.id
        ), '[]'::jsonb)
      ) ORDER BY template.created_at, template.id)
        FROM bm.shift_templates AS template
       WHERE template.tenant_id = schedule_row.tenant_id
         AND template.schedule_version_id = schedule_row.id
    ), '[]'::jsonb)
  );
END
$$;

CREATE FUNCTION bm.list_dated_shift_assignments(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_from_date date,
  requested_through_date date,
  include_history boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR requested_from_date IS NULL OR requested_through_date IS NULL OR
     requested_through_date < requested_from_date OR
     requested_through_date - requested_from_date > 366 OR
     NOT EXISTS (
       SELECT 1 FROM bm.locations
        WHERE tenant_id = context.tenant_id AND id = requested_location_id
     ) OR
     NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id,
       context.support_grant_id, requested_location_id, 'view', false
     ) THEN RETURN NULL; END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'assignmentId', assignment.id,
      'employeeLocationId', assignment.employee_location_assignment_id,
      'scheduleVersionId', assignment.schedule_version_id,
      'configurationSnapshotId', assignment.configuration_snapshot_id,
      'sourceShiftTemplateId', assignment.source_shift_template_id,
      'localDate', assignment.local_assignment_date,
      'localStartAt', assignment.local_start_at,
      'localEndAt', assignment.local_end_at,
      'resolvedStartAt', assignment.resolved_start_at,
      'resolvedEndAt', assignment.resolved_end_at,
      'timezone', assignment.timezone_snapshot,
      'startUtcOffsetSeconds', assignment.start_utc_offset_seconds,
      'endUtcOffsetSeconds', assignment.end_utc_offset_seconds,
      'graceBeforeSeconds', assignment.grace_before_seconds,
      'graceAfterSeconds', assignment.grace_after_seconds,
      'state', assignment.state, 'version', assignment.version,
      'supersedesAssignmentId', assignment.supersedes_assignment_id,
      'supersededByAssignmentId', assignment.superseded_by_assignment_id,
      'responsibilities', COALESCE((
        SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
          FROM bm.shift_assignment_responsibilities AS item
         WHERE item.tenant_id = assignment.tenant_id
           AND item.shift_assignment_id = assignment.id
      ), '[]'::jsonb)
    ) ORDER BY assignment.local_assignment_date, assignment.resolved_start_at, assignment.id)
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.id = assignment.schedule_version_id
     WHERE assignment.tenant_id = context.tenant_id
       AND assignment.location_id = requested_location_id
       AND assignment.local_assignment_date BETWEEN requested_from_date AND requested_through_date
       AND (include_history OR
            (assignment.state = 'published' AND schedule.status = 'published'))
  ), '[]'::jsonb);
END
$$;

CREATE FUNCTION bm.list_own_published_shift_assignments(
  requested_session_id uuid,
  requested_from_date date,
  requested_through_date date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR
     requested_from_date IS NULL OR requested_through_date IS NULL OR
     requested_through_date < requested_from_date OR
     requested_through_date - requested_from_date > 366 THEN RETURN NULL; END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'assignmentId', assignment.id,
      'employeeLocationId', assignment.employee_location_assignment_id,
      'locationId', assignment.location_id,
      'locationName', location.name,
      'localDate', assignment.local_assignment_date,
      'localStartAt', assignment.local_start_at,
      'localEndAt', assignment.local_end_at,
      'resolvedStartAt', assignment.resolved_start_at,
      'resolvedEndAt', assignment.resolved_end_at,
      'timezone', assignment.timezone_snapshot,
      'graceBeforeSeconds', assignment.grace_before_seconds,
      'graceAfterSeconds', assignment.grace_after_seconds,
      'responsibilities', COALESCE((
        SELECT jsonb_agg(item.responsibility ORDER BY item.responsibility)
          FROM bm.shift_assignment_responsibilities AS item
         WHERE item.tenant_id = assignment.tenant_id
           AND item.shift_assignment_id = assignment.id
      ), '[]'::jsonb)
    ) ORDER BY assignment.local_assignment_date, assignment.resolved_start_at, assignment.id)
      FROM bm.shift_assignments AS assignment
      JOIN bm.schedule_versions AS schedule
        ON schedule.tenant_id = assignment.tenant_id
       AND schedule.id = assignment.schedule_version_id
       AND schedule.status = 'published'
      JOIN bm.employee_location_assignments AS employee_location
        ON employee_location.tenant_id = assignment.tenant_id
       AND employee_location.location_id = assignment.location_id
       AND employee_location.id = assignment.employee_location_assignment_id
      JOIN bm.locations AS location
        ON location.tenant_id = assignment.tenant_id
       AND location.id = assignment.location_id
     WHERE assignment.tenant_id = context.tenant_id
       AND employee_location.employee_membership_id = context.membership_id
       AND employee_location.status = 'active'
       AND assignment.state = 'published'
       AND assignment.local_assignment_date BETWEEN requested_from_date AND requested_through_date
  ), '[]'::jsonb);
END
$$;

CREATE FUNCTION bm.inspect_schedule_overlaps(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND OR requested_ends_at <= requested_starts_at OR
     NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id,
       context.support_grant_id, requested_location_id, 'view', false
     ) OR NOT EXISTS (
       SELECT 1 FROM bm.employee_location_assignments
        WHERE tenant_id = context.tenant_id
          AND location_id = requested_location_id
          AND id = requested_employee_location_id
     ) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object(
    'assignments', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'assignmentId', assignment.id, 'startsAt', assignment.resolved_start_at,
        'endsAt', assignment.resolved_end_at, 'state', assignment.state,
        'scheduleVersionId', assignment.schedule_version_id
      ) ORDER BY assignment.resolved_start_at, assignment.id)
        FROM bm.shift_assignments AS assignment
        JOIN bm.schedule_versions AS schedule
          ON schedule.tenant_id = assignment.tenant_id
         AND schedule.id = assignment.schedule_version_id
         AND schedule.status = 'published'
       WHERE assignment.tenant_id = context.tenant_id
         AND assignment.employee_location_assignment_id = requested_employee_location_id
         AND assignment.state = 'published'
         AND assignment.resolved_start_at < requested_ends_at
         AND requested_starts_at < assignment.resolved_end_at
    ), '[]'::jsonb),
    'temporaryCoverageGrants', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'temporaryCoverageGrantId', id, 'startsAt', starts_at,
        'endsAt', ends_at, 'allowedActions', allowed_actions,
        'responsibilities', allowed_responsibilities, 'status', status
      ) ORDER BY starts_at, id)
        FROM bm.temporary_coverage_grants
       WHERE tenant_id = context.tenant_id
         AND employee_location_assignment_id = requested_employee_location_id
         AND status = 'active'
         AND starts_at < requested_ends_at
         AND requested_starts_at < ends_at
    ), '[]'::jsonb),
    'authorityRule', 'separate_records_no_implicit_union',
    'responsibilityAuthority', 'descriptive_labels_only'
  );
END
$$;

ALTER FUNCTION bm.reject_schedule_snapshot_change() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.seed_primary_owner_schedule_grant() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.protect_published_shift_template() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.protect_shift_assignment_history() OWNER TO bm_queue_executor;
ALTER FUNCTION bm.resolve_schedule_session(uuid, uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.schedule_action_authorized(uuid, uuid, uuid, uuid, uuid, text, boolean, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.schedule_command_hash(jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.reserve_schedule_command(uuid, uuid, text, text, jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.complete_schedule_command(uuid, uuid, text, text, jsonb)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.schedule_interval_is_explicit(text, timestamp, timestamp, timestamptz, timestamptz, integer, integer)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.update_schedule_location_settings(uuid, uuid, uuid, integer, integer, integer, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_schedule_version(uuid, uuid, uuid, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.put_shift_template(uuid, uuid, uuid, integer, uuid, integer, text, text, time, time, smallint, smallint[], date, date, text[], text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.publish_schedule_version(uuid, uuid, uuid, integer, jsonb, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.revoke_shift_assignment(uuid, uuid, uuid, integer, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.revoke_temporary_coverage_grant(uuid, uuid, uuid, integer, text, text)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_schedule_version_state(uuid, uuid, uuid)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_dated_shift_assignments(uuid, uuid, uuid, date, date, boolean)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_own_published_shift_assignments(uuid, date, date)
  OWNER TO bm_queue_executor;
ALTER FUNCTION bm.inspect_schedule_overlaps(uuid, uuid, uuid, uuid, timestamptz, timestamptz)
  OWNER TO bm_queue_executor;

REVOKE ALL ON TABLE
  bm.schedule_location_settings, bm.schedule_configuration_snapshots,
  bm.schedule_versions, bm.shift_templates, bm.shift_template_responsibilities,
  bm.shift_assignments, bm.shift_assignment_responsibilities,
  bm.schedule_overrides, bm.temporary_coverage_grants
  FROM PUBLIC, bm_app, bm_worker;

REVOKE EXECUTE ON FUNCTION
  bm.resolve_schedule_session(uuid, uuid),
  bm.schedule_action_authorized(uuid, uuid, uuid, uuid, uuid, text, boolean, boolean),
  bm.schedule_command_hash(jsonb),
  bm.reserve_schedule_command(uuid, uuid, text, text, jsonb),
  bm.complete_schedule_command(uuid, uuid, text, text, jsonb),
  bm.schedule_interval_is_explicit(text, timestamp, timestamp, timestamptz, timestamptz, integer, integer),
  bm.seed_primary_owner_schedule_grant(),
  bm.reject_schedule_snapshot_change(),
  bm.protect_published_shift_template(),
  bm.protect_shift_assignment_history(),
  bm.update_schedule_location_settings(uuid, uuid, uuid, integer, integer, integer, text),
  bm.create_schedule_version(uuid, uuid, uuid, text, text),
  bm.put_shift_template(uuid, uuid, uuid, integer, uuid, integer, text, text, time, time, smallint, smallint[], date, date, text[], text),
  bm.publish_schedule_version(uuid, uuid, uuid, integer, jsonb, text),
  bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text),
  bm.revoke_shift_assignment(uuid, uuid, uuid, integer, integer, text, text),
  bm.create_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text),
  bm.revoke_temporary_coverage_grant(uuid, uuid, uuid, integer, text, text),
  bm.get_schedule_version_state(uuid, uuid, uuid),
  bm.list_dated_shift_assignments(uuid, uuid, uuid, date, date, boolean),
  bm.list_own_published_shift_assignments(uuid, date, date),
  bm.inspect_schedule_overlaps(uuid, uuid, uuid, uuid, timestamptz, timestamptz)
  FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.update_schedule_location_settings(uuid, uuid, uuid, integer, integer, integer, text),
  bm.create_schedule_version(uuid, uuid, uuid, text, text),
  bm.put_shift_template(uuid, uuid, uuid, integer, uuid, integer, text, text, time, time, smallint, smallint[], date, date, text[], text),
  bm.publish_schedule_version(uuid, uuid, uuid, integer, jsonb, text),
  bm.apply_schedule_override(uuid, uuid, uuid, integer, integer, jsonb, text, text),
  bm.revoke_shift_assignment(uuid, uuid, uuid, integer, integer, text, text),
  bm.create_temporary_coverage_grant(uuid, uuid, uuid, uuid, timestamptz, timestamptz, text[], text[], uuid, boolean, text, text),
  bm.revoke_temporary_coverage_grant(uuid, uuid, uuid, integer, text, text),
  bm.get_schedule_version_state(uuid, uuid, uuid),
  bm.list_dated_shift_assignments(uuid, uuid, uuid, date, date, boolean),
  bm.list_own_published_shift_assignments(uuid, date, date),
  bm.inspect_schedule_overlaps(uuid, uuid, uuid, uuid, timestamptz, timestamptz)
  TO bm_app;

REVOKE ALL ON FUNCTION
  bm.resolve_schedule_session(uuid, uuid),
  bm.schedule_action_authorized(uuid, uuid, uuid, uuid, uuid, text, boolean, boolean),
  bm.schedule_command_hash(jsonb),
  bm.reserve_schedule_command(uuid, uuid, text, text, jsonb),
  bm.complete_schedule_command(uuid, uuid, text, text, jsonb),
  bm.schedule_interval_is_explicit(text, timestamp, timestamp, timestamptz, timestamptz, integer, integer),
  bm.seed_primary_owner_schedule_grant(),
  bm.reject_schedule_snapshot_change(),
  bm.protect_published_shift_template(),
  bm.protect_shift_assignment_history()
  FROM bm_app, bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
