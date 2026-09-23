-- BM-015 Timekeeping Foundation.
-- Forward-only: migrations 001-037 remain immutable.

DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_queue_executor') THEN
    RAISE EXCEPTION '038 requires the reviewed bm_queue_executor role';
  END IF;
  IF pg_has_role('bm_app', 'bm_queue_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION '038: runtime roles must not assume bm_queue_executor';
  END IF;
END
$migration$;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.permission_grants
  DROP CONSTRAINT permission_grants_feature_check;
ALTER TABLE bm.permission_grants
  ADD CONSTRAINT permission_grants_feature_check CHECK (feature IN (
    'about', 'profitability', 'margins', 'payroll', 'employee_rates', 'bank_card_data',
    'financial_reports', 'tax_review_flags', 'integration_settings', 'support_grants',
    'memberships', 'location_assignments', 'permissions', 'evidence', 'schedules',
    'operations', 'advances', 'retention', 'timekeeping', 'workforce'
  ));

-- Preserve the complete, deterministic provenance of the selected operations
-- authority. Existing callers consume only the original keys; the path keys are
-- used by replay commands to lock exactly the rows that made the decision true.
CREATE OR REPLACE FUNCTION bm.resolve_operations_authority(
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_membership_role text,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  requested_mutation boolean,
  policy_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  authority_row record;
BEGIN
  IF requested_action IS NULL OR requested_action NOT IN (
       'view','create','edit','cancel','approve','export','settings'
     ) OR requested_fields IS NULL OR cardinality(requested_fields) = 0 OR
     array_position(requested_fields, NULL) IS NOT NULL THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  IF resolved_support_grant_id IS NOT NULL THEN
    SELECT support.id, support.version
      INTO authority_row
      FROM bm.support_grants AS support
      JOIN bm_auth.platform_administrators AS administrator
        ON administrator.user_id = support.administrator_user_id
       AND administrator.status = 'active'
     WHERE support.tenant_id = resolved_tenant_id
       AND support.id = resolved_support_grant_id
       AND support.administrator_user_id = resolved_actor_id
       AND support.status = 'approved'
       AND support.scope_contract_version = 1
       AND support.starts_at <= statement_timestamp()
       AND statement_timestamp() < support.ends_at
       AND requested_location_id = ANY(support.locations)
       AND 'operations' = ANY(support.record_types)
       AND requested_action = ANY(support.public_actions)
       AND requested_fields <@ support.public_fields
       AND (NOT requested_mutation OR support.mode = 'FULL');
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
    RETURN jsonb_build_object(
      'allowed', true, 'authorityKind', 'support_grant',
      'authorityId', authority_row.id, 'authorityVersion', authority_row.version,
      'authorityPath', jsonb_build_array(authority_row.id),
      'membershipPath', '[]'::jsonb, 'employeeLocationId', NULL
    );
  END IF;

  WITH RECURSIVE location_context AS (
    SELECT (policy_instant AT TIME ZONE location.timezone)::date AS effective_date
      FROM bm.locations AS location
     WHERE location.tenant_id = resolved_tenant_id
       AND location.id = requested_location_id
  ), candidate AS (
    SELECT permission.*, membership.user_id,
           membership.role AS membership_role, membership.protected_primary
      FROM bm.permission_grants AS permission
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = permission.tenant_id
       AND membership.id = permission.membership_id
     WHERE permission.tenant_id = resolved_tenant_id
       AND membership.status = 'active'
       AND permission.revoked_at IS NULL
       AND permission.starts_at <= statement_timestamp()
       AND (permission.ends_at IS NULL OR statement_timestamp() < permission.ends_at)
  ), effective AS (
    SELECT permission.*, ARRAY[permission.id] AS authority_path,
           ARRAY[permission.membership_id] AS membership_path
      FROM candidate AS permission
     WHERE permission.grant_source = 'role_template'
       AND permission.location_id IS NULL
       AND permission.feature = 'operations'
       AND permission.membership_role = 'primary_owner'
       AND permission.protected_primary
    UNION ALL
    SELECT child.*, parent.authority_path || child.id,
           parent.membership_path || child.membership_id
      FROM candidate AS child
      JOIN effective AS parent
        ON parent.membership_id = child.granted_by_membership_id
     WHERE child.grant_source = 'owner_delegation'
       AND NOT child.id = ANY(parent.authority_path)
       AND parent.can_delegate
       AND parent.feature = child.feature
       AND child.feature = 'operations'
       AND (parent.location_id IS NULL OR parent.location_id = child.location_id)
       AND child.actions <@ parent.actions
       AND ('*' = ANY(parent.fields) OR child.fields <@ parent.fields)
       AND (
         child.membership_role = 'partner' OR
         EXISTS (
           SELECT 1
             FROM bm.employee_location_assignments AS employee_location
             CROSS JOIN location_context
            WHERE employee_location.tenant_id = child.tenant_id
              AND employee_location.employee_membership_id = child.membership_id
              AND employee_location.location_id = requested_location_id
              AND child.location_id = requested_location_id
              AND employee_location.status = 'active'
              AND employee_location.active_from <= location_context.effective_date
              AND (employee_location.active_until IS NULL OR
                   employee_location.active_until >= location_context.effective_date)
              AND (
                (child.membership_role = 'manager' AND employee_location.location_role = 'manager') OR
                (child.membership_role = 'employee' AND employee_location.location_role = 'employee')
              )
         )
       )
  )
  SELECT permission.id, permission.version, permission.authority_path,
         permission.membership_path,
         (
           SELECT employee_location.id
             FROM bm.employee_location_assignments AS employee_location
             CROSS JOIN location_context
            WHERE employee_location.tenant_id = permission.tenant_id
              AND employee_location.employee_membership_id = permission.membership_id
              AND employee_location.location_id = requested_location_id
              AND employee_location.status = 'active'
              AND employee_location.active_from <= location_context.effective_date
              AND (employee_location.active_until IS NULL OR
                   employee_location.active_until >= location_context.effective_date)
            ORDER BY employee_location.id
            LIMIT 1
         ) AS employee_location_id
    INTO authority_row
    FROM effective AS permission
   WHERE permission.membership_id = resolved_membership_id
     AND permission.user_id = resolved_actor_id
     AND permission.membership_role = resolved_membership_role
     AND (permission.location_id IS NULL OR permission.location_id = requested_location_id)
     AND (CASE WHEN requested_action = 'settings' THEN 'manage_settings' ELSE requested_action END) = ANY(permission.actions)
     AND ('*' = ANY(permission.fields) OR requested_fields <@ permission.fields)
   ORDER BY CASE permission.membership_role
     WHEN 'primary_owner' THEN 1 WHEN 'partner' THEN 2 WHEN 'manager' THEN 3 ELSE 4 END,
     permission.id, permission.authority_path
   LIMIT 1;

  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
  RETURN jsonb_build_object(
    'allowed', true, 'authorityKind', 'operations_permission',
    'authorityId', authority_row.id, 'authorityVersion', authority_row.version,
    'authorityPath', to_jsonb(authority_row.authority_path),
    'membershipPath', to_jsonb(authority_row.membership_path),
    'employeeLocationId', authority_row.employee_location_id
  );
END
$$;

CREATE TABLE bm.time_logs (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  original_author_id uuid NOT NULL,
  original_author_kind text NOT NULL CHECK (original_author_kind IN ('tenant_membership','support_user')),
  first_saved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  editable_until timestamptz NOT NULL,
  current_revision_id uuid NOT NULL,
  current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
  current_state text NOT NULL DEFAULT 'active' CHECK (current_state IN ('active','cancelled')),
  authorization_basis text NOT NULL CHECK (authorization_basis IN ('published_assignment','temporary_assignment','approved_exception')),
  schedule_authority_id uuid,
  unscheduled_work_id uuid,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, current_revision_id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((authorization_basis = 'approved_exception') = (unscheduled_work_id IS NOT NULL)),
  CHECK ((authorization_basis = 'approved_exception') <> (schedule_authority_id IS NOT NULL))
);

CREATE TABLE bm.time_log_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  time_log_id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  predecessor_revision_id uuid,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','support','service')),
  support_grant_id uuid,
  saved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  source_utc_offset_minutes smallint NOT NULL CHECK (source_utc_offset_minutes BETWEEN -840 AND 840),
  business_day_id uuid NOT NULL,
  monday_week date NOT NULL,
  shift_assignment_id uuid,
  planned_start timestamptz,
  planned_end timestamptz,
  worked_seconds numeric(20,6) NOT NULL CHECK (worked_seconds >= 0),
  worked_whole_minutes bigint NOT NULL CHECK (worked_whole_minutes >= 0),
  worked_remaining_seconds numeric(20,6) NOT NULL CHECK (worked_remaining_seconds >= 0 AND worked_remaining_seconds < 60),
  flags text[] NOT NULL DEFAULT ARRAY[]::text[],
  notes text NOT NULL DEFAULT '' CHECK (length(notes) <= 4000),
  change text NOT NULL CHECK (change IN ('created','corrected','cancelled')),
  state text NOT NULL CHECK (state IN ('active','cancelled')),
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, time_log_id, version),
  FOREIGN KEY (tenant_id, location_id, time_log_id)
    REFERENCES bm.time_logs(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, shift_assignment_id)
    REFERENCES bm.shift_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at),
  CHECK (flags <@ ARRAY['missing','late','extra','unscheduled']::text[]),
  CHECK (array_position(flags, NULL) IS NULL),
  CHECK ((actor_kind = 'support') = (support_grant_id IS NOT NULL))
);

ALTER TABLE bm.time_logs
  ADD CONSTRAINT time_logs_current_revision_fk
  FOREIGN KEY (tenant_id, current_revision_id)
  REFERENCES bm.time_log_revisions(tenant_id, id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE bm.time_log_breaks (
  tenant_id uuid NOT NULL,
  time_log_revision_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 30),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, time_log_revision_id, ordinal),
  FOREIGN KEY (tenant_id, time_log_revision_id)
    REFERENCES bm.time_log_revisions(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at)
);

CREATE TABLE bm.unscheduled_work (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  original_author_id uuid NOT NULL,
  original_author_kind text NOT NULL CHECK (original_author_kind IN ('tenant_membership','support_user')),
  first_saved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  editable_until timestamptz NOT NULL,
  current_revision_id uuid NOT NULL,
  current_version integer NOT NULL DEFAULT 1 CHECK (current_version > 0),
  current_state text NOT NULL CHECK (current_state IN ('pending','approved','rejected','cancelled')),
  approved_time_log_id uuid,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, current_revision_id),
  UNIQUE (tenant_id, approved_time_log_id),
  FOREIGN KEY (tenant_id, location_id)
    REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, subject_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, approved_time_log_id)
    REFERENCES bm.time_logs(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (current_state <> 'approved' OR approved_time_log_id IS NOT NULL)
);

CREATE TABLE bm.unscheduled_work_revisions (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  unscheduled_work_id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  subject_membership_id uuid NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  predecessor_revision_id uuid,
  actor_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user','support')),
  support_grant_id uuid,
  saved_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  source_utc_offset_minutes smallint NOT NULL CHECK (source_utc_offset_minutes BETWEEN -840 AND 840),
  business_day_id uuid NOT NULL,
  monday_week date NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 4000),
  state text NOT NULL CHECK (state IN ('pending','approved','rejected','cancelled')),
  reviewed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  reviewed_at timestamptz,
  review_notes text,
  approved_time_log_id uuid,
  change text NOT NULL CHECK (change IN ('submitted','corrected','approved','rejected','cancelled')),
  command_id uuid NOT NULL,
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, id),
  UNIQUE (tenant_id, unscheduled_work_id, version),
  FOREIGN KEY (tenant_id, location_id, unscheduled_work_id)
    REFERENCES bm.unscheduled_work(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, business_day_id)
    REFERENCES bm.business_days(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id, approved_time_log_id)
    REFERENCES bm.time_logs(tenant_id, location_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, support_grant_id)
    REFERENCES bm.support_grants(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at),
  CHECK ((actor_kind = 'support') = (support_grant_id IS NOT NULL)),
  CHECK ((state IN ('approved','rejected')) = (reviewed_by IS NOT NULL AND reviewed_at IS NOT NULL)),
  CHECK (state <> 'approved' OR approved_time_log_id IS NOT NULL)
);

ALTER TABLE bm.unscheduled_work
  ADD CONSTRAINT unscheduled_work_current_revision_fk
  FOREIGN KEY (tenant_id, current_revision_id)
  REFERENCES bm.unscheduled_work_revisions(tenant_id, id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE bm.unscheduled_work_breaks (
  tenant_id uuid NOT NULL,
  unscheduled_work_revision_id uuid NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 1 AND 30),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, unscheduled_work_revision_id, ordinal),
  FOREIGN KEY (tenant_id, unscheduled_work_revision_id)
    REFERENCES bm.unscheduled_work_revisions(tenant_id, id) ON DELETE RESTRICT,
  CHECK (ends_at > starts_at)
);

CREATE TABLE bm.employee_location_rates (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  hourly_rate numeric(20,6) NOT NULL CHECK (hourly_rate >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  effective_from timestamptz NOT NULL,
  effective_until timestamptz,
  calculation_policy_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, employee_location_assignment_id, effective_from, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (effective_until IS NULL OR effective_until > effective_from)
);

CREATE TABLE bm.employee_location_paydays (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  period_start date NOT NULL,
  period_end date NOT NULL,
  pay_date date NOT NULL,
  workweek_policy_id uuid,
  schedule_label text NOT NULL CHECK (length(btrim(schedule_label)) BETWEEN 1 AND 200),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by_actor_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, employee_location_assignment_id, period_start, period_end, id),
  FOREIGN KEY (tenant_id, location_id, employee_location_assignment_id)
    REFERENCES bm.employee_location_assignments(tenant_id, location_id, id) ON DELETE RESTRICT,
  CHECK (period_end >= period_start)
);

CREATE INDEX time_logs_employee_location_idx
  ON bm.time_logs (tenant_id, employee_location_assignment_id, current_state, updated_at DESC, id);
CREATE INDEX time_log_revisions_week_idx
  ON bm.time_log_revisions (tenant_id, location_id, monday_week, starts_at, time_log_id);
CREATE INDEX time_log_revisions_location_idx
  ON bm.time_log_revisions (tenant_id, location_id, starts_at, time_log_id);
CREATE INDEX time_log_revisions_history_idx
  ON bm.time_log_revisions (tenant_id, time_log_id, version);
CREATE INDEX unscheduled_work_queue_idx
  ON bm.unscheduled_work (tenant_id, location_id, current_state, updated_at DESC, id);
CREATE INDEX unscheduled_work_employee_idx
  ON bm.unscheduled_work (tenant_id, employee_location_assignment_id, updated_at DESC, id);
CREATE INDEX employee_location_rates_effective_idx
  ON bm.employee_location_rates (tenant_id, location_id, employee_location_assignment_id, effective_from DESC, id);
CREATE INDEX employee_location_paydays_period_idx
  ON bm.employee_location_paydays (tenant_id, location_id, employee_location_assignment_id, period_start DESC, id);

CREATE TRIGGER time_logs_immutable
BEFORE UPDATE OF tenant_id, id, location_id, employee_location_assignment_id,
  subject_membership_id, original_author_id, original_author_kind, first_saved_at,
  editable_until, authorization_basis, schedule_authority_id, unscheduled_work_id, created_at
ON bm.time_logs
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER time_log_revisions_immutable
BEFORE UPDATE OR DELETE ON bm.time_log_revisions
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER time_log_breaks_immutable
BEFORE UPDATE OR DELETE ON bm.time_log_breaks
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER unscheduled_work_immutable
BEFORE UPDATE OF tenant_id, id, location_id, employee_location_assignment_id,
  subject_membership_id, original_author_id, original_author_kind, first_saved_at,
  editable_until, created_at
ON bm.unscheduled_work
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER unscheduled_work_revisions_immutable
BEFORE UPDATE OR DELETE ON bm.unscheduled_work_revisions
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER unscheduled_work_breaks_immutable
BEFORE UPDATE OR DELETE ON bm.unscheduled_work_breaks
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER employee_location_rates_immutable
BEFORE UPDATE OR DELETE ON bm.employee_location_rates
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();
CREATE TRIGGER employee_location_paydays_immutable
BEFORE UPDATE OR DELETE ON bm.employee_location_paydays
FOR EACH ROW EXECUTE FUNCTION bm.reject_operations_immutable_change();

DO $rls$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'time_logs','time_log_revisions','time_log_breaks',
    'unscheduled_work','unscheduled_work_revisions','unscheduled_work_breaks',
    'employee_location_rates','employee_location_paydays'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY timekeeping_executor_access ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)',
      table_name
    );
    EXECUTE format('REVOKE ALL ON TABLE bm.%I FROM bm_app, bm_worker, PUBLIC', table_name);
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT, UPDATE ON bm.time_logs, bm.unscheduled_work TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.time_log_revisions, bm.time_log_breaks,
  bm.unscheduled_work_revisions, bm.unscheduled_work_breaks,
  bm.employee_location_rates, bm.employee_location_paydays TO bm_queue_executor;
GRANT SELECT, UPDATE ON bm.employee_location_assignments TO bm_queue_executor;
GRANT SELECT ON bm.locations, bm.tenant_memberships, bm.shift_assignments,
  bm.schedule_versions, bm.temporary_coverage_grants, bm.support_grants,
  bm.permission_grants TO bm_queue_executor;
-- Column-limited UPDATE exists only to permit PostgreSQL row locks in the
-- executor-owned replay serializer; no public capability can mutate these IDs.
GRANT UPDATE (id) ON bm_auth.sessions, bm_auth.users TO bm_queue_executor;
GRANT UPDATE (user_id) ON bm_auth.platform_administrators TO bm_queue_executor;
GRANT UPDATE (id) ON bm.locations, bm.permission_grants TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.audit_events, bm.outbox_events TO bm_queue_executor;
GRANT UPDATE (payroll_state, employer_workweek_group_id, status, version, updated_at)
  ON bm.employee_location_assignments TO bm_queue_executor;

CREATE FUNCTION bm.timekeeping_monday_week(value timestamptz, timezone_name text)
RETURNS date
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT ((value AT TIME ZONE timezone_name)::date -
    ((EXTRACT(ISODOW FROM (value AT TIME ZONE timezone_name)::date)::integer - 1) * interval '1 day'))::date
$$;

CREATE FUNCTION bm.timekeeping_validate_breaks(
  work_start timestamptz,
  work_end timestamptz,
  requested_breaks jsonb
)
RETURNS TABLE (
  ordinal integer,
  starts_at timestamptz,
  ends_at timestamptz,
  break_seconds numeric
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE prior_end timestamptz; item jsonb; idx integer := 0;
BEGIN
  IF work_start IS NULL OR work_end IS NULL OR work_end <= work_start OR
     requested_breaks IS NULL OR jsonb_typeof(requested_breaks) <> 'array' OR
     jsonb_array_length(requested_breaks) > 30 THEN
    RAISE EXCEPTION 'invalid work interval' USING ERRCODE = 'BM422';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(requested_breaks) LOOP
    idx := idx + 1;
    ordinal := idx;
    starts_at := (item->>'starts_at')::timestamptz;
    ends_at := (item->>'ends_at')::timestamptz;
    IF starts_at IS NULL OR ends_at IS NULL OR ends_at <= starts_at OR
       starts_at < work_start OR ends_at > work_end OR
       (prior_end IS NOT NULL AND starts_at < prior_end) THEN
      RAISE EXCEPTION 'invalid break interval' USING ERRCODE = 'BM422';
    END IF;
    prior_end := ends_at;
    break_seconds := EXTRACT(EPOCH FROM ends_at - starts_at);
    RETURN NEXT;
  END LOOP;
END
$$;

CREATE FUNCTION bm.timekeeping_worked_seconds(
  work_start timestamptz,
  work_end timestamptz,
  requested_breaks jsonb
)
RETURNS numeric
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT EXTRACT(EPOCH FROM work_end - work_start) -
         COALESCE((SELECT sum(break_seconds) FROM bm.timekeeping_validate_breaks(work_start, work_end, requested_breaks)), 0)
$$;

CREATE FUNCTION bm.timekeeping_context(
  requested_session_id uuid,
  requested_support_grant_id uuid
)
RETURNS TABLE (
  tenant_id uuid,
  actor_id uuid,
  membership_id uuid,
  membership_role text,
  support_grant_id uuid,
  actor_kind text,
  original_author_kind text,
  original_author_id uuid
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, requested_support_grant_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'timekeeping session not authorized' USING ERRCODE = '42501'; END IF;
  tenant_id := context.tenant_id;
  actor_id := context.actor_id;
  membership_id := context.membership_id;
  membership_role := context.membership_role;
  support_grant_id := context.support_grant_id;
  IF context.support_grant_id IS NULL THEN
    IF context.membership_id IS NULL THEN RAISE EXCEPTION 'tenant membership required' USING ERRCODE = '42501'; END IF;
    actor_kind := 'user';
    original_author_kind := 'tenant_membership';
    original_author_id := context.membership_id;
  ELSE
    actor_kind := 'support';
    original_author_kind := 'support_user';
    original_author_id := context.actor_id;
  END IF;
  RETURN NEXT;
END
$$;

CREATE FUNCTION bm.lock_timekeeping_replay_authority(
  requested_session_id uuid,
  resolved_tenant_id uuid,
  resolved_actor_id uuid,
  resolved_membership_id uuid,
  resolved_membership_role text,
  resolved_support_grant_id uuid,
  requested_location_id uuid,
  requested_action text,
  requested_fields text[],
  requested_mutation boolean,
  policy_instant timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  initial_authority jsonb;
  final_authority jsonb;
  authority_ids uuid[];
  membership_ids uuid[];
  locked_count integer;
BEGIN
  -- Global replay lock order: session, user, location, support administrator,
  -- support grant, membership chain, permission chain, employee-location row.
  -- Each read is repeated after any competing updater has released its lock.
  PERFORM session.id
    FROM bm_auth.sessions AS session
   WHERE session.id = requested_session_id
     AND session.user_id = resolved_actor_id
     AND session.auth_method IN ('email_otp','passkey')
     AND session.authenticated_at <= statement_timestamp()
     AND statement_timestamp() < session.expires_at
     AND session.selected_tenant_id = resolved_tenant_id
     AND session.selected_support_grant_id IS NOT DISTINCT FROM resolved_support_grant_id
   FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

  PERFORM identity.id
    FROM bm_auth.users AS identity
   WHERE identity.id = resolved_actor_id AND identity.status = 'active'
   FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

  PERFORM location.id
    FROM bm.locations AS location
   WHERE location.tenant_id = resolved_tenant_id
     AND location.id = requested_location_id
   FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

  initial_authority := bm.resolve_operations_authority(
    resolved_tenant_id, resolved_actor_id, resolved_membership_id,
    resolved_membership_role, resolved_support_grant_id, requested_location_id,
    requested_action, requested_fields, requested_mutation, policy_instant
  );
  IF COALESCE((initial_authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;

  IF initial_authority->>'authorityKind' = 'support_grant' THEN
    PERFORM administrator.user_id
      FROM bm_auth.platform_administrators AS administrator
     WHERE administrator.user_id = resolved_actor_id
       AND administrator.status = 'active'
     FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;

    PERFORM support.id
      FROM bm.support_grants AS support
     WHERE support.tenant_id = resolved_tenant_id
       AND support.id = (initial_authority->>'authorityId')::uuid
       AND support.version = (initial_authority->>'authorityVersion')::integer
     FOR SHARE;
    IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
  ELSE
    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid)
      INTO membership_ids
      FROM jsonb_array_elements_text(initial_authority->'membershipPath') AS path(value);
    SELECT count(*)::integer INTO locked_count
      FROM (
        SELECT membership.id
          FROM bm.tenant_memberships AS membership
         WHERE membership.tenant_id = resolved_tenant_id
           AND membership.id = ANY(membership_ids)
         ORDER BY membership.id
         FOR SHARE
      ) AS locked;
    IF locked_count <> cardinality(membership_ids) THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;

    SELECT array_agg(DISTINCT value::uuid ORDER BY value::uuid)
      INTO authority_ids
      FROM jsonb_array_elements_text(initial_authority->'authorityPath') AS path(value);
    SELECT count(*)::integer INTO locked_count
      FROM (
        SELECT permission.id
          FROM bm.permission_grants AS permission
         WHERE permission.tenant_id = resolved_tenant_id
           AND permission.id = ANY(authority_ids)
         ORDER BY permission.id
         FOR SHARE
      ) AS locked;
    IF locked_count <> cardinality(authority_ids) THEN
      RETURN jsonb_build_object('allowed', false);
    END IF;

    IF initial_authority->>'employeeLocationId' IS NOT NULL THEN
      PERFORM employee_location.id
        FROM bm.employee_location_assignments AS employee_location
       WHERE employee_location.tenant_id = resolved_tenant_id
         AND employee_location.location_id = requested_location_id
         AND employee_location.id = (initial_authority->>'employeeLocationId')::uuid
       FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('allowed', false); END IF;
    END IF;
  END IF;

  final_authority := bm.resolve_operations_authority(
    resolved_tenant_id, resolved_actor_id, resolved_membership_id,
    resolved_membership_role, resolved_support_grant_id, requested_location_id,
    requested_action, requested_fields, requested_mutation, policy_instant
  );
  IF final_authority IS DISTINCT FROM initial_authority THEN
    RETURN jsonb_build_object('allowed', false);
  END IF;
  RETURN final_authority;
END
$$;

CREATE FUNCTION bm.timekeeping_assert_employee_location(
  context_tenant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  required_local_instant timestamptz
)
RETURNS TABLE (
  employee_location_id uuid,
  subject_membership_id uuid,
  local_date date,
  timezone text,
  currency text,
  currency_precision smallint,
  location_name text,
  payroll_state text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  RETURN QUERY
    SELECT assignment.id, assignment.employee_membership_id,
           (required_local_instant AT TIME ZONE location.timezone)::date,
           location.timezone, location.currency, location.currency_precision,
           location.name, COALESCE(assignment.payroll_state, 'configuration_required')
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.tenant_memberships AS membership
        ON membership.tenant_id = assignment.tenant_id
       AND membership.id = assignment.employee_membership_id
      JOIN bm.locations AS location
        ON location.tenant_id = assignment.tenant_id
       AND location.id = assignment.location_id
     WHERE assignment.tenant_id = context_tenant_id
       AND (requested_location_id IS NULL OR assignment.location_id = requested_location_id)
       AND assignment.id = requested_employee_location_id
       AND assignment.status = 'active'
       AND membership.status = 'active'
       AND assignment.active_from <= (required_local_instant AT TIME ZONE location.timezone)::date
       AND (assignment.active_until IS NULL OR assignment.active_until >= (required_local_instant AT TIME ZONE location.timezone)::date)
     FOR SHARE OF assignment, membership, location;
END
$$;

CREATE FUNCTION bm.timekeeping_flags(
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  planned_start timestamptz,
  planned_end timestamptz,
  unscheduled boolean
)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT ARRAY(
    SELECT flag FROM (
      SELECT 'late'::text AS flag, planned_start IS NOT NULL AND requested_starts_at > planned_start AS applies, 1 AS ord
      UNION ALL SELECT 'extra', planned_end IS NOT NULL AND requested_ends_at > planned_end, 2
      UNION ALL SELECT 'unscheduled', unscheduled, 3
    ) AS candidate WHERE applies ORDER BY ord
  )
$$;

CREATE FUNCTION bm.project_time_log(
  context_tenant_id uuid,
  requested_time_log_id uuid,
  requested_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE row_data record; breaks jsonb;
BEGIN
  SELECT log.*, revision.*, day.business_date
    INTO row_data
    FROM bm.time_logs AS log
    JOIN bm.time_log_revisions AS revision
      ON revision.tenant_id = log.tenant_id
     AND revision.id = requested_revision_id
    JOIN bm.business_days AS day
      ON day.tenant_id = revision.tenant_id
     AND day.id = revision.business_day_id
   WHERE log.tenant_id = context_tenant_id
     AND log.id = requested_time_log_id
     AND revision.time_log_id = log.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'starts_at', bm.operations_utc_text(item.starts_at),
           'ends_at', bm.operations_utc_text(item.ends_at)
         ) ORDER BY item.ordinal), '[]'::jsonb)
    INTO breaks
    FROM bm.time_log_breaks AS item
   WHERE item.tenant_id = context_tenant_id
     AND item.time_log_revision_id = requested_revision_id;
  RETURN jsonb_build_object(
    'id', row_data.time_log_id,
    'version', row_data.version,
    'subject_membership_id', row_data.subject_membership_id,
    'created_at', bm.operations_utc_text(row_data.first_saved_at),
    'location_id', row_data.location_id,
    'shift_assignment_id', row_data.shift_assignment_id,
    'starts_at', bm.operations_utc_text(row_data.starts_at),
    'ends_at', bm.operations_utc_text(row_data.ends_at),
    'breaks', breaks,
    'notes', row_data.notes,
    'planned_start', CASE WHEN row_data.planned_start IS NULL THEN NULL ELSE bm.operations_utc_text(row_data.planned_start) END,
    'planned_end', CASE WHEN row_data.planned_end IS NULL THEN NULL ELSE bm.operations_utc_text(row_data.planned_end) END,
    'worked_seconds', row_data.worked_seconds::text,
    'flags', to_jsonb(row_data.flags),
    'employee_location_id', row_data.employee_location_assignment_id,
    'unscheduled_work_id', row_data.unscheduled_work_id,
    'authorization_basis', row_data.authorization_basis,
    'worked_minutes_exact', jsonb_build_object(
      'whole_minutes', row_data.worked_whole_minutes,
      'remaining_seconds', row_data.worked_remaining_seconds::text
    ),
    'editable_until', bm.operations_utc_text(row_data.editable_until),
    'original_author_id', row_data.original_author_id
  );
END
$$;

CREATE FUNCTION bm.project_unscheduled_work(
  context_tenant_id uuid,
  requested_exception_id uuid,
  requested_revision_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE row_data record; breaks jsonb;
BEGIN
  SELECT exception.*, revision.*
    INTO row_data
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision
      ON revision.tenant_id = exception.tenant_id
     AND revision.id = requested_revision_id
   WHERE exception.tenant_id = context_tenant_id
     AND exception.id = requested_exception_id
     AND revision.unscheduled_work_id = exception.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'starts_at', bm.operations_utc_text(item.starts_at),
           'ends_at', bm.operations_utc_text(item.ends_at)
         ) ORDER BY item.ordinal), '[]'::jsonb)
    INTO breaks
    FROM bm.unscheduled_work_breaks AS item
   WHERE item.tenant_id = context_tenant_id
     AND item.unscheduled_work_revision_id = requested_revision_id;
  RETURN jsonb_build_object(
    'id', row_data.unscheduled_work_id,
    'version', row_data.version,
    'subject_membership_id', row_data.subject_membership_id,
    'location_id', row_data.location_id,
    'original_author_id', row_data.original_author_id,
    'created_at', bm.operations_utc_text(row_data.first_saved_at),
    'editable_until', bm.operations_utc_text(row_data.editable_until),
    'employee_location_id', row_data.employee_location_assignment_id,
    'starts_at', bm.operations_utc_text(row_data.starts_at),
    'ends_at', bm.operations_utc_text(row_data.ends_at),
    'breaks', breaks,
    'reason', row_data.reason,
    'state', row_data.state,
    'reviewed_by', row_data.reviewed_by,
    'reviewed_at', CASE WHEN row_data.reviewed_at IS NULL THEN NULL ELSE bm.operations_utc_text(row_data.reviewed_at) END,
    'approved_time_log_id', row_data.approved_time_log_id,
    'grants_live_access', false
  );
END
$$;

CREATE FUNCTION bm.create_time_log_common(
  requested_session_id uuid,
  context_tenant_id uuid,
  context_actor_id uuid,
  context_actor_kind text,
  context_original_author_kind text,
  context_original_author_id uuid,
  context_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_shift_assignment_id uuid,
  requested_starts_at timestamptz,
  requested_ends_at timestamptz,
  requested_source_utc_offset_minutes smallint,
  requested_breaks jsonb,
  requested_notes text,
  requested_unscheduled_work_id uuid,
  command_key text,
  command_domain text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  employee_row record; coverage jsonb; day_row record; assignment_row record;
  resolved_location_id uuid;
  command_payload jsonb; replay record; worked numeric; whole_minutes bigint;
  remaining_seconds numeric; planned_start timestamptz; planned_end timestamptz;
  flags text[]; schedule_authority_id uuid; record_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  saved_at timestamptz := transaction_timestamp(); authorization_basis text;
BEGIN
  IF requested_starts_at IS NULL OR requested_ends_at IS NULL OR requested_ends_at <= requested_starts_at OR
     requested_source_utc_offset_minutes IS NULL OR requested_notes IS NULL OR length(requested_notes) > 4000 THEN
    RAISE EXCEPTION 'invalid time log input' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context_tenant_id, requested_location_id, requested_employee_location_id, requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = '42501'; END IF;
  SELECT location_id INTO resolved_location_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = context_tenant_id
     AND id = requested_employee_location_id;
  IF resolved_location_id IS NULL THEN
    RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = '42501';
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE = 'BM422'; END IF;
  whole_minutes := floor(worked / 60);
  remaining_seconds := worked - whole_minutes * 60;

  IF requested_unscheduled_work_id IS NULL THEN
    coverage := bm.evaluate_work_coverage(
      requested_session_id, resolved_location_id, requested_starts_at, requested_ends_at,
      'create', ARRAY['operations.*']::text[]
    );
    IF COALESCE((coverage->>'covered')::boolean, false) IS NOT TRUE OR
       NULLIF(coverage->>'employeeLocationId','')::uuid IS DISTINCT FROM requested_employee_location_id THEN
      RAISE EXCEPTION 'approved work coverage required' USING ERRCODE = '42501';
    END IF;
    IF coverage->>'authority' = 'published_assignment' THEN
      IF requested_shift_assignment_id IS NULL OR
         NULLIF(coverage->>'authorityId','')::uuid IS DISTINCT FROM requested_shift_assignment_id THEN
        RAISE EXCEPTION 'shift assignment mismatch' USING ERRCODE = 'BM422';
      END IF;
      authorization_basis := 'published_assignment';
      schedule_authority_id := requested_shift_assignment_id;
      SELECT resolved_start_at, resolved_end_at INTO assignment_row
        FROM bm.shift_assignments
       WHERE tenant_id = context_tenant_id AND id = requested_shift_assignment_id;
      planned_start := assignment_row.resolved_start_at;
      planned_end := assignment_row.resolved_end_at;
    ELSE
      authorization_basis := 'temporary_assignment';
      schedule_authority_id := NULLIF(coverage->>'authorityId','')::uuid;
      requested_shift_assignment_id := NULL;
    END IF;
  ELSE
    authorization_basis := 'approved_exception';
    schedule_authority_id := NULL;
    requested_shift_assignment_id := NULL;
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at,
    planned_start, planned_end,
    requested_unscheduled_work_id IS NOT NULL);

  command_payload := jsonb_build_object(
    'location_id', resolved_location_id,
    'employee_location_id', requested_employee_location_id,
    'shift_assignment_id', requested_shift_assignment_id,
    'starts_at', bm.operations_utc_text(requested_starts_at),
    'ends_at', bm.operations_utc_text(requested_ends_at),
    'source_utc_offset_minutes', requested_source_utc_offset_minutes,
    'breaks', requested_breaks,
    'notes', requested_notes,
    'unscheduled_work_id', requested_unscheduled_work_id
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context_tenant_id, context_actor_id, command_domain, command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(
    context_tenant_id, resolved_location_id, requested_starts_at, true
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'business day unavailable' USING ERRCODE = 'BM503'; END IF;

  INSERT INTO bm.time_logs
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,
     original_author_id,original_author_kind,first_saved_at,editable_until,
     current_revision_id,current_version,current_state,authorization_basis,
     schedule_authority_id,unscheduled_work_id,created_at,updated_at)
  VALUES
    (context_tenant_id,record_id,resolved_location_id,requested_employee_location_id,
     employee_row.subject_membership_id,context_original_author_id,context_original_author_kind,
     saved_at,saved_at + interval '36 hours',revision_id,1,'active',
     authorization_basis,schedule_authority_id,requested_unscheduled_work_id,saved_at,saved_at);
  INSERT INTO bm.time_log_revisions
    (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,
     version,actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,
     source_utc_offset_minutes,business_day_id,monday_week,shift_assignment_id,
     planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,
     flags,notes,change,state,command_id)
  VALUES
    (context_tenant_id,revision_id,record_id,resolved_location_id,requested_employee_location_id,
     employee_row.subject_membership_id,1,context_actor_id,context_actor_kind,context_support_grant_id,
     saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,
     day_row.id,bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),
     requested_shift_assignment_id,planned_start,planned_end,
     worked,whole_minutes,remaining_seconds,flags,requested_notes,'created','active',command_id);
  INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
  SELECT context_tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context_tenant_id,audit_id,resolved_location_id,context_actor_id,context_actor_kind,
     context_support_grant_id,'workforce.time_log.created','time_log',record_id,1,
     jsonb_build_object('record_id',record_id,'revision_id',revision_id,'employee_location_id',requested_employee_location_id,
                        'business_date',to_char(day_row.business_date,'YYYY-MM-DD'),'command_id',command_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context_tenant_id,outbox_event_id,resolved_location_id,'time_log',record_id,1,
     'workforce.time_log.changed.v1',1,
     jsonb_build_object('id',context_actor_id,'kind',context_actor_kind,'support_grant_id',context_support_grant_id),
     command_id,jsonb_build_object('time_log_id',record_id,'change','created','employee_location_id',requested_employee_location_id),
     saved_at);
  PERFORM bm.complete_operations_command(
    context_tenant_id, context_actor_id, command_domain, command_key,
    bm.project_time_log(context_tenant_id, record_id, revision_id)
  );
  RETURN bm.project_time_log(context_tenant_id, record_id, revision_id);
END
$$;

CREATE FUNCTION bm.create_time_log(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
  requested_shift_assignment_id uuid,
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
DECLARE context record; authority jsonb; resolved_location_id uuid;
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT location_id INTO resolved_location_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = context.tenant_id
     AND id = requested_employee_location_id
     AND (requested_location_id IS NULL OR location_id = requested_location_id);
  IF resolved_location_id IS NULL THEN
    RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE = '42501';
  END IF;
  authority := bm.resolve_operations_authority(
    context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
    context.support_grant_id, resolved_location_id, 'create',
    ARRAY['operations.*']::text[], true, statement_timestamp()
  );
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'time log create not authorized' USING ERRCODE = '42501';
  END IF;
  RETURN bm.create_time_log_common(
    requested_session_id, context.tenant_id, context.actor_id, context.actor_kind,
    context.original_author_kind, context.original_author_id, context.support_grant_id,
    resolved_location_id, requested_employee_location_id, requested_shift_assignment_id,
    requested_starts_at, requested_ends_at, requested_source_utc_offset_minutes,
    requested_breaks, COALESCE(requested_notes,''), NULL, command_key, 'timekeeping.time_log.create'
  );
END
$$;

CREATE FUNCTION bm.correct_time_log(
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
  IF NOT FOUND THEN RAISE EXCEPTION 'time log not authorized' USING ERRCODE = '42501'; END IF;
  IF replay_response IS NOT NULL THEN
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
  IF COALESCE((authority->>'allowed')::boolean, false) IS NOT TRUE THEN RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='42501'; END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'time log correction not authorized' USING ERRCODE='42501';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'time log correction window closed' USING ERRCODE='42501';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context.tenant_id, requested_location_id, current_row.employee_location_assignment_id, requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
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
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='42501'; END IF;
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
    IF NOT FOUND THEN RAISE EXCEPTION 'approved work coverage required' USING ERRCODE='42501'; END IF;
  END IF;
  worked := bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE='BM422'; END IF;
  IF replay_response IS NOT NULL THEN RETURN replay_response; END IF;
  whole_minutes := floor(worked / 60); remaining_seconds := worked - whole_minutes * 60;
  IF current_row.current_version <> expected_version OR current_row.current_state <> 'active' THEN
    RAISE EXCEPTION 'time log current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  flags := bm.timekeeping_flags(requested_starts_at, requested_ends_at, current_row.planned_start, current_row.planned_end,
    current_row.unscheduled_work_id IS NOT NULL);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id, context.actor_id, 'timekeeping.time_log.correct', command_key, command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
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

CREATE FUNCTION bm.list_time_logs(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_subject_self boolean,
  after_started_at timestamptz,
  after_time_log_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; items jsonb; has_more boolean; last_item jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  IF NOT requested_subject_self AND requested_location_id IS NOT NULL THEN
    authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
      context.support_grant_id,requested_location_id,'view',ARRAY['operations.*']::text[],false,statement_timestamp());
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  WITH page AS (
    SELECT revision.starts_at, log.id, log.current_revision_id
      FROM bm.time_logs AS log
      JOIN bm.time_log_revisions AS revision ON revision.tenant_id=log.tenant_id AND revision.id=log.current_revision_id
     WHERE log.tenant_id=context.tenant_id
       AND log.current_state='active'
       AND (requested_location_id IS NULL OR log.location_id=requested_location_id)
       AND (NOT requested_subject_self OR log.subject_membership_id=context.membership_id)
       AND (requested_subject_self OR COALESCE((bm.resolve_operations_authority(
            context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
            context.support_grant_id,log.location_id,'view',ARRAY['operations.*']::text[],false,statement_timestamp()
          )->>'allowed')::boolean,false))
       AND (after_time_log_id IS NULL OR ROW(revision.starts_at,log.id) > ROW(after_started_at,after_time_log_id))
     ORDER BY revision.starts_at, log.id
     LIMIT requested_limit + 1
  ), selected AS (
    SELECT *, row_number() OVER (ORDER BY starts_at,id) AS ordinal FROM page
  )
  SELECT COALESCE(jsonb_agg(bm.project_time_log(context.tenant_id,id,current_revision_id) ORDER BY starts_at,id)
           FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
         count(*) > requested_limit
    INTO items, has_more FROM selected;
  last_item := CASE WHEN jsonb_array_length(items)=0 THEN NULL ELSE items -> (jsonb_array_length(items)-1) END;
  RETURN jsonb_build_object('items',items,'nextKey',CASE WHEN has_more THEN jsonb_build_object('startsAt',last_item->>'starts_at','id',last_item->>'id') ELSE NULL END);
END
$$;

CREATE FUNCTION bm.submit_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_location_id uuid,
  requested_employee_location_id uuid,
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
DECLARE context record; employee_row record; day_row record; command_payload jsonb; replay record; authority jsonb;
  resolved_location_id uuid;
  exception_id uuid := gen_random_uuid(); revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF requested_ends_at <= requested_starts_at OR requested_reason IS NULL OR length(btrim(requested_reason))=0 OR length(btrim(requested_reason))>4000 THEN
    RAISE EXCEPTION 'invalid unscheduled work input' USING ERRCODE='BM422';
  END IF;
  PERFORM bm.timekeeping_worked_seconds(requested_starts_at, requested_ends_at, requested_breaks);
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(context.tenant_id,requested_location_id,requested_employee_location_id,requested_starts_at);
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
  SELECT location_id INTO resolved_location_id
    FROM bm.employee_location_assignments
   WHERE tenant_id = context.tenant_id
     AND id = requested_employee_location_id;
  IF resolved_location_id IS NULL THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND employee_row.subject_membership_id <> context.membership_id THEN
    RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='42501';
  END IF;
  IF context.support_grant_id IS NOT NULL OR context.membership_role <> 'employee' THEN
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, resolved_location_id, 'create',
      ARRAY['operations.*','payroll']::text[], true, statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='42501';
    END IF;
  END IF;
  command_payload := jsonb_build_object('location_id',resolved_location_id,'employee_location_id',requested_employee_location_id,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'breaks',requested_breaks,'reason',btrim(requested_reason));
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.submit',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  SELECT * INTO day_row FROM bm.operations_business_day_for_instant(context.tenant_id,resolved_location_id,requested_starts_at,true);
  INSERT INTO bm.unscheduled_work
    (tenant_id,id,location_id,employee_location_assignment_id,subject_membership_id,original_author_id,original_author_kind,
     first_saved_at,editable_until,current_revision_id,current_version,current_state,created_at,updated_at)
  VALUES
    (context.tenant_id,exception_id,resolved_location_id,requested_employee_location_id,employee_row.subject_membership_id,
     context.original_author_id,context.original_author_kind,saved_at,saved_at+interval '36 hours',revision_id,1,'pending',saved_at,saved_at);
  INSERT INTO bm.unscheduled_work_revisions
    (tenant_id,id,unscheduled_work_id,location_id,employee_location_assignment_id,subject_membership_id,version,actor_user_id,
     actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,reason,state,change,command_id)
  VALUES
    (context.tenant_id,revision_id,exception_id,resolved_location_id,requested_employee_location_id,employee_row.subject_membership_id,1,
     context.actor_id,context.actor_kind,context.support_grant_id,saved_at,requested_starts_at,requested_ends_at,requested_source_utc_offset_minutes,
     day_row.id,bm.timekeeping_monday_week(requested_starts_at,employee_row.timezone),btrim(requested_reason),'pending','submitted',command_id);
  INSERT INTO bm.unscheduled_work_breaks (tenant_id,unscheduled_work_revision_id,ordinal,starts_at,ends_at)
  SELECT context.tenant_id, revision_id, item.ordinal, item.starts_at, item.ends_at
    FROM bm.timekeeping_validate_breaks(requested_starts_at, requested_ends_at, requested_breaks) AS item;
  INSERT INTO bm.audit_events (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES (context.tenant_id,audit_id,resolved_location_id,context.actor_id,context.actor_kind,context.support_grant_id,
    'workforce.unscheduled_work.submitted','unscheduled_work',exception_id,1,jsonb_build_object('record_id',exception_id,'revision_id',revision_id));
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,resolved_location_id,'unscheduled_work',exception_id,1,'workforce.unscheduled_work.changed.v1',1,
    jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),command_id,
    jsonb_build_object('unscheduled_work_id',exception_id,'change','submitted','employee_location_id',requested_employee_location_id),saved_at);
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.submit',command_key,
    bm.project_unscheduled_work(context.tenant_id,exception_id,revision_id));
  RETURN bm.project_unscheduled_work(context.tenant_id,exception_id,revision_id);
END
$$;

CREATE FUNCTION bm.review_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_exception_id uuid,
  expected_version integer,
  requested_decision text,
  requested_notes text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; current_row record; authority jsonb; command_payload jsonb; replay record;
  log_row record; worked numeric; whole_minutes bigint; remaining_seconds numeric;
  log_revision_id uuid := gen_random_uuid(); log_audit_id uuid := gen_random_uuid(); log_outbox_event_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid();
  command_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp(); approved_log jsonb;
BEGIN
  IF requested_decision NOT IN ('approve','reject') OR expected_version IS NULL OR expected_version < 1 THEN
    RAISE EXCEPTION 'invalid unscheduled decision' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT exception.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes, revision.reason,
         revision.business_day_id, revision.monday_week
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='42501'; END IF;
  authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,current_row.location_id,'approve',ARRAY['operations.*']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'unscheduled decision not authorized' USING ERRCODE='42501'; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state <> 'pending' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  command_payload := jsonb_build_object(
    'exception_id', requested_exception_id,
    'expected_version', expected_version,
    'decision', requested_decision,
    'notes', COALESCE(requested_notes,'')
  );
  SELECT * INTO replay FROM bm.reserve_operations_command(
    context.tenant_id, context.actor_id, 'timekeeping.unscheduled.review',
    command_key, command_payload
  );
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  IF requested_decision = 'approve' THEN
    IF current_row.approved_time_log_id IS NULL THEN
      approved_log := bm.create_time_log_common(requested_session_id,context.tenant_id,context.actor_id,context.actor_kind,
        current_row.original_author_kind,current_row.original_author_id,context.support_grant_id,current_row.location_id,
        current_row.employee_location_assignment_id,NULL,current_row.starts_at,current_row.ends_at,current_row.source_utc_offset_minutes,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('starts_at',bm.operations_utc_text(b.starts_at),'ends_at',bm.operations_utc_text(b.ends_at)) ORDER BY b.ordinal),'[]'::jsonb)
           FROM bm.unscheduled_work_breaks b WHERE b.tenant_id=context.tenant_id AND b.unscheduled_work_revision_id=current_row.current_revision_id),
        requested_notes,current_row.id,command_key || ':approved-log','timekeeping.unscheduled.approve.log');
      current_row.approved_time_log_id := (approved_log->>'id')::uuid;
    ELSE
      SELECT log.*
        INTO log_row
        FROM bm.time_logs AS log
       WHERE log.tenant_id=context.tenant_id
         AND log.id=current_row.approved_time_log_id
       FOR UPDATE;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'linked time log unavailable' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
      END IF;
      worked := bm.timekeeping_worked_seconds(
        current_row.starts_at, current_row.ends_at,
        (SELECT COALESCE(jsonb_agg(jsonb_build_object('starts_at',bm.operations_utc_text(b.starts_at),'ends_at',bm.operations_utc_text(b.ends_at)) ORDER BY b.ordinal),'[]'::jsonb)
           FROM bm.unscheduled_work_breaks b WHERE b.tenant_id=context.tenant_id AND b.unscheduled_work_revision_id=current_row.current_revision_id)
      );
      IF worked <= 0 THEN RAISE EXCEPTION 'worked interval must be positive' USING ERRCODE='BM422'; END IF;
      whole_minutes := floor(worked / 60);
      remaining_seconds := worked - whole_minutes * 60;
      INSERT INTO bm.time_log_revisions
        (tenant_id,id,time_log_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
         actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,
         shift_assignment_id,planned_start,planned_end,worked_seconds,worked_whole_minutes,worked_remaining_seconds,flags,notes,change,state,command_id)
      VALUES
        (context.tenant_id,log_revision_id,log_row.id,current_row.location_id,current_row.employee_location_assignment_id,
         current_row.subject_membership_id,log_row.current_version+1,log_row.current_revision_id,context.actor_id,context.actor_kind,
         context.support_grant_id,saved_at,current_row.starts_at,current_row.ends_at,current_row.source_utc_offset_minutes,
         current_row.business_day_id,current_row.monday_week,NULL,NULL,NULL,worked,whole_minutes,remaining_seconds,
         bm.timekeeping_flags(current_row.starts_at,current_row.ends_at,NULL,NULL,true),COALESCE(requested_notes,''),
         'corrected','active',command_id);
      INSERT INTO bm.time_log_breaks (tenant_id,time_log_revision_id,ordinal,starts_at,ends_at)
      SELECT tenant_id, log_revision_id, ordinal, starts_at, ends_at
        FROM bm.unscheduled_work_breaks
       WHERE tenant_id=context.tenant_id
         AND unscheduled_work_revision_id=current_row.current_revision_id;
      UPDATE bm.time_logs
         SET current_revision_id=log_revision_id,current_version=current_version+1,current_state='active',updated_at=saved_at
       WHERE tenant_id=context.tenant_id
         AND id=log_row.id
         AND current_version=log_row.current_version;
      INSERT INTO bm.audit_events
        (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
      VALUES
        (context.tenant_id,log_audit_id,current_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
         'workforce.time_log.corrected','time_log',log_row.id,log_row.current_version+1,
         jsonb_build_object('record_id',log_row.id,'revision_id',log_revision_id,'unscheduled_work_id',current_row.id,
                            'reason','unscheduled_work_reapproved'));
      INSERT INTO bm.outbox_events
        (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
      VALUES
        (context.tenant_id,log_outbox_event_id,current_row.location_id,'time_log',log_row.id,log_row.current_version+1,
         'workforce.time_log.changed.v1',1,
         jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
         command_id,jsonb_build_object('time_log_id',log_row.id,'change','corrected','unscheduled_work_id',current_row.id),saved_at);
    END IF;
  END IF;
  INSERT INTO bm.unscheduled_work_revisions
    (tenant_id,id,unscheduled_work_id,location_id,employee_location_assignment_id,subject_membership_id,version,predecessor_revision_id,
     actor_user_id,actor_kind,support_grant_id,saved_at,starts_at,ends_at,source_utc_offset_minutes,business_day_id,monday_week,reason,
     state,reviewed_by,reviewed_at,review_notes,approved_time_log_id,change,command_id)
  VALUES
    (context.tenant_id,revision_id,current_row.id,current_row.location_id,current_row.employee_location_assignment_id,current_row.subject_membership_id,
     current_row.current_version+1,current_row.current_revision_id,context.actor_id,context.actor_kind,context.support_grant_id,saved_at,
     current_row.starts_at,current_row.ends_at,current_row.source_utc_offset_minutes,current_row.business_day_id,current_row.monday_week,current_row.reason,
     CASE WHEN requested_decision='approve' THEN 'approved' ELSE 'rejected' END,context.actor_id,saved_at,requested_notes,current_row.approved_time_log_id,
     CASE WHEN requested_decision='approve' THEN 'approved' ELSE 'rejected' END,command_id);
  INSERT INTO bm.unscheduled_work_breaks (tenant_id,unscheduled_work_revision_id,ordinal,starts_at,ends_at)
  SELECT tenant_id, revision_id, ordinal, starts_at, ends_at FROM bm.unscheduled_work_breaks
   WHERE tenant_id=context.tenant_id AND unscheduled_work_revision_id=current_row.current_revision_id;
  UPDATE bm.unscheduled_work SET current_revision_id=revision_id,current_version=current_version+1,
    current_state=CASE WHEN requested_decision='approve' THEN 'approved' ELSE 'rejected' END,
    approved_time_log_id=current_row.approved_time_log_id,updated_at=saved_at
   WHERE tenant_id=context.tenant_id AND id=current_row.id;
  INSERT INTO bm.audit_events
    (tenant_id,id,location_id,actor_id,actor_kind,support_grant_id,action,record_type,record_id,record_version,details)
  VALUES
    (context.tenant_id,audit_id,current_row.location_id,context.actor_id,context.actor_kind,context.support_grant_id,
     CASE WHEN requested_decision='approve' THEN 'workforce.unscheduled_work.approved' ELSE 'workforce.unscheduled_work.rejected' END,
     'unscheduled_work',current_row.id,current_row.current_version+1,
     jsonb_build_object('record_id',current_row.id,'revision_id',revision_id,'approved_time_log_id',current_row.approved_time_log_id));
  INSERT INTO bm.outbox_events
    (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES
    (context.tenant_id,outbox_event_id,current_row.location_id,'unscheduled_work',current_row.id,current_row.current_version+1,
     'workforce.unscheduled_work.changed.v1',1,
     jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),
     command_id,jsonb_build_object('unscheduled_work_id',current_row.id,'change',requested_decision,'approved_time_log_id',current_row.approved_time_log_id),saved_at);
  PERFORM bm.complete_operations_command(
    context.tenant_id, context.actor_id, 'timekeeping.unscheduled.review', command_key,
    bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id)
  );
  RETURN bm.project_unscheduled_work(context.tenant_id,current_row.id,revision_id);
END
$$;

CREATE FUNCTION bm.correct_unscheduled_work(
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
DECLARE context record; current_row record; day_row record; employee_row record; command_payload jsonb; replay record; authority jsonb;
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
  SELECT exception.*, revision.business_day_id
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='42501'; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state = 'cancelled' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'unscheduled correction not authorized' USING ERRCODE='42501';
  END IF;
  IF context.support_grant_id IS NOT NULL OR context.membership_role <> 'employee' THEN
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, current_row.location_id, 'edit',
      ARRAY['operations.*','payroll']::text[], true, statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled correction not authorized' USING ERRCODE='42501';
    END IF;
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role <> 'primary_owner' AND statement_timestamp() >= current_row.editable_until THEN
    RAISE EXCEPTION 'unscheduled correction window closed' USING ERRCODE='42501';
  END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(
    context.tenant_id,current_row.location_id,current_row.employee_location_assignment_id,requested_starts_at
  );
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
  command_payload := jsonb_build_object('exception_id',requested_exception_id,'expected_version',expected_version,
    'starts_at',bm.operations_utc_text(requested_starts_at),'ends_at',bm.operations_utc_text(requested_ends_at),
    'breaks',requested_breaks,'reason',btrim(requested_reason));
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.correct',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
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

CREATE FUNCTION bm.cancel_unscheduled_work(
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
DECLARE context record; current_row record; command_payload jsonb; replay record; authority jsonb;
  log_row record; log_revision_id uuid := gen_random_uuid(); log_audit_id uuid := gen_random_uuid();
  log_outbox_event_id uuid := gen_random_uuid();
  audit_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
  revision_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); saved_at timestamptz := transaction_timestamp();
BEGIN
  IF expected_version IS NULL OR expected_version < 1 THEN RAISE EXCEPTION 'expected version required' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  SELECT exception.*, revision.starts_at, revision.ends_at, revision.source_utc_offset_minutes, revision.business_day_id,
         revision.monday_week, revision.reason
    INTO current_row
    FROM bm.unscheduled_work AS exception
    JOIN bm.unscheduled_work_revisions AS revision ON revision.tenant_id=exception.tenant_id AND revision.id=exception.current_revision_id
   WHERE exception.tenant_id=context.tenant_id AND exception.id=requested_exception_id
   FOR UPDATE OF exception;
  IF NOT FOUND THEN RAISE EXCEPTION 'unscheduled work not authorized' USING ERRCODE='42501'; END IF;
  IF current_row.current_version <> expected_version OR current_row.current_state = 'cancelled' THEN
    RAISE EXCEPTION 'unscheduled current head conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict';
  END IF;
  IF context.support_grant_id IS NULL AND context.membership_role='employee' AND (
       current_row.original_author_kind <> 'tenant_membership' OR current_row.original_author_id <> context.membership_id OR
       statement_timestamp() >= current_row.editable_until
     ) THEN
    RAISE EXCEPTION 'unscheduled cancellation not authorized' USING ERRCODE='42501';
  END IF;
  IF context.support_grant_id IS NOT NULL OR context.membership_role <> 'employee' THEN
    authority := bm.resolve_operations_authority(
      context.tenant_id, context.actor_id, context.membership_id, context.membership_role,
      context.support_grant_id, current_row.location_id, 'cancel',
      ARRAY['operations.*','payroll']::text[], true, statement_timestamp()
    );
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN
      RAISE EXCEPTION 'unscheduled cancellation not authorized' USING ERRCODE='42501';
    END IF;
  END IF;
  command_payload := jsonb_build_object('exception_id',requested_exception_id,'expected_version',expected_version,'notes',COALESCE(requested_notes,''));
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.unscheduled.cancel',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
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

CREATE FUNCTION bm.list_unscheduled_work(
  requested_session_id uuid,
  requested_support_grant_id uuid,
  requested_subject_self boolean,
  after_saved_at timestamptz,
  after_exception_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb; has_more boolean; last_saved_at timestamptz; last_id uuid;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  WITH page AS (
    SELECT exception.id, exception.updated_at, exception.current_revision_id
      FROM bm.unscheduled_work AS exception
     WHERE exception.tenant_id=context.tenant_id
       AND (NOT requested_subject_self OR exception.subject_membership_id=context.membership_id)
       AND (requested_subject_self OR COALESCE((bm.resolve_operations_authority(
            context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
            context.support_grant_id,exception.location_id,'view',ARRAY['operations.*','payroll']::text[],false,statement_timestamp()
          )->>'allowed')::boolean,false))
       AND (after_exception_id IS NULL OR ROW(exception.updated_at,exception.id) > ROW(after_saved_at,after_exception_id))
     ORDER BY exception.updated_at, exception.id
     LIMIT requested_limit + 1
  ), selected AS (SELECT *, row_number() OVER (ORDER BY updated_at,id) AS ordinal FROM page)
  SELECT COALESCE(jsonb_agg(bm.project_unscheduled_work(context.tenant_id,id,current_revision_id) ORDER BY updated_at,id)
           FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
         count(*) > requested_limit,
         (SELECT selected.updated_at FROM selected WHERE selected.ordinal = requested_limit),
         (SELECT selected.id FROM selected WHERE selected.ordinal = requested_limit)
    INTO items, has_more, last_saved_at, last_id FROM selected;
  RETURN jsonb_build_object('items',items,'nextKey',CASE WHEN has_more THEN jsonb_build_object('savedAt',bm.operations_utc_text(last_saved_at),'id',last_id) ELSE NULL END);
END
$$;

CREATE FUNCTION bm.set_employee_location_rate(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid, requested_hourly_rate text, requested_currency text,
  requested_effective_from timestamptz, requested_effective_until timestamptz,
  requested_calculation_policy_id uuid, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; employee_row record; replay record; command_payload jsonb;
  rate_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
BEGIN
  IF requested_hourly_rate IS NULL OR requested_hourly_rate !~ '^(0|[1-9][0-9]{0,13})(\.[0-9]{1,6})?$' OR
     requested_currency !~ '^[A-Z]{3}$' OR requested_effective_from IS NULL OR
     requested_calculation_policy_id IS NULL OR
     (requested_effective_until IS NOT NULL AND requested_effective_until <= requested_effective_from) THEN
    RAISE EXCEPTION 'invalid rate' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'settings',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'rate not authorized' USING ERRCODE='42501'; END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(context.tenant_id,requested_location_id,requested_employee_location_id,requested_effective_from);
  IF NOT FOUND OR employee_row.currency <> requested_currency THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='BM422'; END IF;
  command_payload := jsonb_build_object('location_id',requested_location_id,'employee_location_id',requested_employee_location_id,
    'hourly_rate',requested_hourly_rate,'currency',requested_currency,'effective_from',bm.operations_utc_text(requested_effective_from),
    'effective_until',CASE WHEN requested_effective_until IS NULL THEN NULL ELSE bm.operations_utc_text(requested_effective_until) END,
    'calculation_policy_id',requested_calculation_policy_id);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.rate.set',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_employee_location_id::text, 0));
  IF EXISTS (
    SELECT 1
      FROM bm.employee_location_rates AS existing
     WHERE existing.tenant_id = context.tenant_id
       AND existing.location_id = requested_location_id
       AND existing.employee_location_assignment_id = requested_employee_location_id
       AND tstzrange(existing.effective_from, COALESCE(existing.effective_until, 'infinity'::timestamptz), '[)') &&
           tstzrange(requested_effective_from, COALESCE(requested_effective_until, 'infinity'::timestamptz), '[)')
  ) THEN
    RAISE EXCEPTION 'employee-location rate period overlaps an existing rate'
      USING ERRCODE='BM409', CONSTRAINT='timekeeping_rate_overlap';
  END IF;
  INSERT INTO bm.employee_location_rates
    (tenant_id,id,location_id,employee_location_assignment_id,hourly_rate,currency,effective_from,effective_until,calculation_policy_id,created_by_actor_id)
  VALUES
    (context.tenant_id,rate_id,requested_location_id,requested_employee_location_id,requested_hourly_rate::numeric,requested_currency,
     requested_effective_from,requested_effective_until,requested_calculation_policy_id,context.actor_id);
  UPDATE bm.employee_location_assignments SET payroll_state='configured', version=version+1, updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_employee_location_id;
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,requested_location_id,'employee_location_rate',rate_id,1,'workforce.pay.changed.v1',1,
    jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),command_id,
    jsonb_build_object('employee_location_id',requested_employee_location_id,'rate_id',rate_id,'change','rate_set'),transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.rate.set',command_key,
    jsonb_build_object('id',rate_id,'version',1,'status','accepted','request_id',command_id::text));
  RETURN jsonb_build_object('id',rate_id,'version',1,'status','accepted','request_id',command_id::text);
END
$$;

CREATE FUNCTION bm.set_employee_location_payday(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid, requested_period_start date, requested_period_end date,
  requested_pay_date date, requested_workweek_policy_id uuid, requested_schedule_label text,
  command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; employee_row record; replay record; command_payload jsonb;
  payday_id uuid := gen_random_uuid(); command_id uuid := gen_random_uuid(); outbox_event_id uuid := gen_random_uuid();
BEGIN
  IF requested_period_start IS NULL OR requested_period_end IS NULL OR requested_period_end < requested_period_start OR
     requested_pay_date IS NULL OR requested_schedule_label IS NULL OR length(btrim(requested_schedule_label))=0 OR
     length(btrim(requested_schedule_label)) > 200 THEN RAISE EXCEPTION 'invalid payday' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'settings',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'payday not authorized' USING ERRCODE='42501'; END IF;
  SELECT * INTO employee_row FROM bm.timekeeping_assert_employee_location(context.tenant_id,requested_location_id,requested_employee_location_id,statement_timestamp());
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
  command_payload := jsonb_build_object('location_id',requested_location_id,'employee_location_id',requested_employee_location_id,
    'period_start',requested_period_start,'period_end',requested_period_end,'pay_date',requested_pay_date,
    'workweek_policy_id',requested_workweek_policy_id,'schedule_label',btrim(requested_schedule_label));
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.payday.set',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.employee_location_paydays
    (tenant_id,id,location_id,employee_location_assignment_id,period_start,period_end,pay_date,workweek_policy_id,schedule_label,created_by_actor_id)
  VALUES
    (context.tenant_id,payday_id,requested_location_id,requested_employee_location_id,requested_period_start,requested_period_end,
     requested_pay_date,requested_workweek_policy_id,btrim(requested_schedule_label),context.actor_id);
  UPDATE bm.employee_location_assignments SET payroll_state='configured', version=version+1, updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_employee_location_id;
  INSERT INTO bm.outbox_events (tenant_id,id,location_id,aggregate_type,aggregate_id,aggregate_version,event_type,schema_version,actor,causation_id,payload,occurred_at)
  VALUES (context.tenant_id,outbox_event_id,requested_location_id,'employee_location_payday',payday_id,1,'workforce.pay.changed.v1',1,
    jsonb_build_object('id',context.actor_id,'kind',context.actor_kind,'support_grant_id',context.support_grant_id),command_id,
    jsonb_build_object('employee_location_id',requested_employee_location_id,'payday_id',payday_id,'change','payday_set'),transaction_timestamp());
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.payday.set',command_key,
    jsonb_build_object('id',payday_id,'version',1,'status','accepted','request_id',command_id::text));
  RETURN jsonb_build_object('id',payday_id,'version',1,'status','accepted','request_id',command_id::text);
END
$$;

CREATE FUNCTION bm.create_employee_location(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_subject_membership_id uuid, requested_effective_from date, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; membership_row record; replay record; command_payload jsonb;
  employee_location_id uuid := gen_random_uuid();
BEGIN
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'settings',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'employee-location create not authorized' USING ERRCODE='42501'; END IF;
  SELECT id INTO membership_row FROM bm.tenant_memberships
   WHERE tenant_id=context.tenant_id AND id=requested_subject_membership_id AND status='active';
  IF NOT FOUND THEN RAISE EXCEPTION 'subject unavailable' USING ERRCODE='42501'; END IF;
  command_payload := jsonb_build_object('location_id',requested_location_id,'subject_membership_id',requested_subject_membership_id,'effective_from',requested_effective_from);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.employee_location.create',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  INSERT INTO bm.employee_location_assignments
    (tenant_id,id,employee_membership_id,location_id,status,payroll_state,active_from,location_role)
  VALUES
    (context.tenant_id,employee_location_id,requested_subject_membership_id,requested_location_id,'active','configuration_required',requested_effective_from,'employee');
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.employee_location.create',command_key,
    jsonb_build_object('id',employee_location_id,'tenant_id',context.tenant_id,'location_id',requested_location_id,
      'subject_membership_id',requested_subject_membership_id,'version',1,'status','active',
      'payroll_state','configuration_required','employer_workweek_group_id',NULL));
  RETURN jsonb_build_object('id',employee_location_id,'tenant_id',context.tenant_id,'location_id',requested_location_id,
      'subject_membership_id',requested_subject_membership_id,'version',1,'status','active',
      'payroll_state','configuration_required','employer_workweek_group_id',NULL);
END
$$;

CREATE FUNCTION bm.update_employee_location(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_employee_location_id uuid, expected_version integer, requested_status text,
  requested_payroll_state text, requested_employer_workweek_group_id uuid, command_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; row_data record; replay record; command_payload jsonb;
BEGIN
  IF expected_version IS NULL OR expected_version < 1 OR requested_status NOT IN ('active','inactive') OR
     requested_payroll_state NOT IN ('configuration_required','configured','inactive') THEN
    RAISE EXCEPTION 'invalid employee-location change' USING ERRCODE='BM422';
  END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
    context.support_grant_id,requested_location_id,'settings',ARRAY['operations.*','payroll']::text[],true,statement_timestamp());
  IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RAISE EXCEPTION 'employee-location update not authorized' USING ERRCODE='42501'; END IF;
  SELECT * INTO row_data FROM bm.employee_location_assignments
   WHERE tenant_id=context.tenant_id AND location_id=requested_location_id AND id=requested_employee_location_id
   FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'employee-location unavailable' USING ERRCODE='42501'; END IF;
  IF row_data.version <> expected_version THEN RAISE EXCEPTION 'employee-location version conflict' USING ERRCODE='BM409', CONSTRAINT='timekeeping_current_head_state_conflict'; END IF;
  command_payload := jsonb_build_object('employee_location_id',requested_employee_location_id,'expected_version',expected_version,
    'status',requested_status,'payroll_state',requested_payroll_state,'employer_workweek_group_id',requested_employer_workweek_group_id);
  SELECT * INTO replay FROM bm.reserve_operations_command(context.tenant_id,context.actor_id,'timekeeping.employee_location.update',command_key,command_payload);
  IF replay.replayed THEN RETURN replay.stored_response; END IF;
  UPDATE bm.employee_location_assignments SET status=requested_status,payroll_state=requested_payroll_state,
    employer_workweek_group_id=requested_employer_workweek_group_id,version=version+1,updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_employee_location_id
   RETURNING * INTO row_data;
  PERFORM bm.complete_operations_command(context.tenant_id,context.actor_id,'timekeeping.employee_location.update',command_key,
    jsonb_build_object('id',row_data.id,'tenant_id',row_data.tenant_id,'location_id',row_data.location_id,
      'subject_membership_id',row_data.employee_membership_id,'version',row_data.version,'status',row_data.status,
      'payroll_state',COALESCE(row_data.payroll_state,'configuration_required'),'employer_workweek_group_id',row_data.employer_workweek_group_id));
  RETURN jsonb_build_object('id',row_data.id,'tenant_id',row_data.tenant_id,'location_id',row_data.location_id,
      'subject_membership_id',row_data.employee_membership_id,'version',row_data.version,'status',row_data.status,
      'payroll_state',COALESCE(row_data.payroll_state,'configuration_required'),'employer_workweek_group_id',row_data.employer_workweek_group_id);
END
$$;

CREATE FUNCTION bm.list_employee_locations(
  requested_session_id uuid, requested_support_grant_id uuid, requested_location_id uuid,
  requested_subject_self boolean, after_employee_location_id uuid, requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; authority jsonb; items jsonb; has_more boolean; last_item jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, requested_support_grant_id);
  IF NOT requested_subject_self AND requested_location_id IS NOT NULL THEN
    authority := bm.resolve_operations_authority(context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
      context.support_grant_id,requested_location_id,'view',ARRAY['operations.*','payroll']::text[],false,statement_timestamp());
    IF COALESCE((authority->>'allowed')::boolean,false) IS NOT TRUE THEN RETURN NULL; END IF;
  END IF;
  WITH page AS (
    SELECT assignment.*, location.name, location.timezone
      FROM bm.employee_location_assignments AS assignment
      JOIN bm.locations AS location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
     WHERE assignment.tenant_id=context.tenant_id
       AND (requested_location_id IS NULL OR assignment.location_id=requested_location_id)
       AND (NOT requested_subject_self OR assignment.employee_membership_id=context.membership_id)
       AND (requested_subject_self OR COALESCE((bm.resolve_operations_authority(
            context.tenant_id,context.actor_id,context.membership_id,context.membership_role,
            context.support_grant_id,assignment.location_id,'view',ARRAY['operations.*','payroll']::text[],false,statement_timestamp()
          )->>'allowed')::boolean,false))
       AND (after_employee_location_id IS NULL OR assignment.id > after_employee_location_id)
     ORDER BY assignment.id LIMIT requested_limit + 1
  ), selected AS (SELECT *, row_number() OVER (ORDER BY id) AS ordinal FROM page)
  SELECT COALESCE(jsonb_agg(CASE WHEN requested_subject_self THEN
           jsonb_build_object('id',id,'location_id',location_id,'location_name',name,'timezone',timezone,'status',status)
         ELSE
           jsonb_build_object('id',id,'tenant_id',tenant_id,'location_id',location_id,'subject_membership_id',employee_membership_id,
             'version',version,'status',status,'payroll_state',COALESCE(payroll_state,'configuration_required'),
             'employer_workweek_group_id',employer_workweek_group_id)
         END ORDER BY id) FILTER (WHERE ordinal <= requested_limit),'[]'::jsonb),
         count(*) > requested_limit
    INTO items, has_more FROM selected;
  last_item := CASE WHEN jsonb_array_length(items)=0 THEN NULL ELSE items -> (jsonb_array_length(items)-1) END;
  RETURN jsonb_build_object('items',items,'nextKey',CASE WHEN has_more THEN jsonb_build_object('id',last_item->>'id') ELSE NULL END);
END
$$;

CREATE FUNCTION bm.get_own_pay(
  requested_session_id uuid,
  after_employee_location_id uuid,
  requested_limit integer
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb;
BEGIN
  IF requested_limit IS NULL OR requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid limit' USING ERRCODE='BM422'; END IF;
  SELECT * INTO context FROM bm.timekeeping_context(requested_session_id, NULL);
  WITH relationships AS (
    SELECT assignment.*, location.currency, location.currency_precision, location.timezone,
           ((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date AS period_start,
           (((statement_timestamp() AT TIME ZONE location.timezone)::date -
             ((EXTRACT(ISODOW FROM (statement_timestamp() AT TIME ZONE location.timezone)::date)::integer - 1) * interval '1 day'))::date + 6) AS period_end
      FROM bm.employee_location_assignments assignment
      JOIN bm.locations location ON location.tenant_id=assignment.tenant_id AND location.id=assignment.location_id
     WHERE assignment.tenant_id=context.tenant_id
       AND assignment.employee_membership_id=context.membership_id
       AND (after_employee_location_id IS NULL OR assignment.id > after_employee_location_id)
     ORDER BY assignment.id LIMIT requested_limit
  ), log_heads AS (
    SELECT relationships.id AS employee_location_id,
           revision.id AS revision_id,
           revision.time_log_id,
           revision.starts_at,
           revision.ends_at,
           revision.worked_seconds
      FROM relationships
      JOIN bm.time_logs AS log
        ON log.tenant_id=relationships.tenant_id
       AND log.employee_location_assignment_id=relationships.id
       AND log.current_state='active'
      JOIN bm.time_log_revisions AS revision
        ON revision.tenant_id=log.tenant_id
       AND revision.id=log.current_revision_id
       AND revision.monday_week=relationships.period_start
       AND revision.state='active'
  ), earning_segments AS (
    SELECT log_heads.employee_location_id,
           rate.id AS rate_revision_id,
           rate.hourly_rate,
           rate.currency,
           GREATEST(log_heads.starts_at, rate.effective_from) AS segment_start,
           LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at)) AS segment_end,
           GREATEST(0::numeric,
             EXTRACT(EPOCH FROM LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at)) -
                                GREATEST(log_heads.starts_at, rate.effective_from)) -
             COALESCE((
               SELECT sum(EXTRACT(EPOCH FROM LEAST(breaks.ends_at, LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))) -
                                             GREATEST(breaks.starts_at, GREATEST(log_heads.starts_at, rate.effective_from))))
                 FROM bm.time_log_breaks AS breaks
                WHERE breaks.tenant_id=context.tenant_id
                  AND breaks.time_log_revision_id=log_heads.revision_id
                  AND breaks.starts_at < LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))
                  AND GREATEST(log_heads.starts_at, rate.effective_from) < breaks.ends_at
             ), 0)
           ) AS worked_seconds
      FROM log_heads
      JOIN bm.employee_location_rates AS rate
        ON rate.tenant_id=context.tenant_id
       AND rate.employee_location_assignment_id=log_heads.employee_location_id
       AND rate.effective_from < log_heads.ends_at
       AND log_heads.starts_at < COALESCE(rate.effective_until, 'infinity'::timestamptz)
     WHERE GREATEST(log_heads.starts_at, rate.effective_from) <
           LEAST(log_heads.ends_at, COALESCE(rate.effective_until, log_heads.ends_at))
  ), segment_rollup AS (
    SELECT earning_segments.employee_location_id,
           sum(earning_segments.worked_seconds) AS segmented_seconds,
           jsonb_agg(jsonb_build_object(
             'rate_revision_id', earning_segments.rate_revision_id,
             'hourly_rate', earning_segments.hourly_rate::text,
             'worked_seconds', earning_segments.worked_seconds::text,
             'divisor_seconds_per_hour', '3600'
           ) ORDER BY earning_segments.segment_start, earning_segments.rate_revision_id) FILTER (WHERE earning_segments.worked_seconds > 0) AS segments,
           sum(earning_segments.worked_seconds * earning_segments.hourly_rate) AS hour_second_amount
      FROM earning_segments
     GROUP BY earning_segments.employee_location_id
  ), worked_rollup AS (
    SELECT employee_location_id, COALESCE(sum(worked_seconds),0) AS worked_seconds
      FROM log_heads
     GROUP BY employee_location_id
  ), rate_catalog AS (
    SELECT r.employee_location_assignment_id AS employee_location_id,
           jsonb_agg(jsonb_build_object(
             'location_id', r.location_id, 'hourly_rate', r.hourly_rate::text,
             'currency', r.currency,
             'effective_from', bm.operations_utc_text(r.effective_from),
             'effective_until', CASE WHEN r.effective_until IS NULL THEN NULL ELSE bm.operations_utc_text(r.effective_until) END,
             'employee_location_id', r.employee_location_assignment_id
           ) ORDER BY r.effective_from, r.id) AS rates
      FROM bm.employee_location_rates AS r
     WHERE r.tenant_id=context.tenant_id
       AND r.employee_location_assignment_id IN (SELECT id FROM relationships)
     GROUP BY r.employee_location_assignment_id
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'subject_membership_id', relationships.employee_membership_id,
      'period_start', to_char(relationships.period_start, 'YYYY-MM-DD'),
      'period_end', to_char(relationships.period_end, 'YYYY-MM-DD'),
      'status', CASE
        WHEN COALESCE(relationships.payroll_state,'configuration_required') <> 'configured' OR payday.id IS NULL OR
             COALESCE(worked.worked_seconds,0) <> COALESCE(segments.segmented_seconds,0)
          THEN 'configuration_required'
        ELSE 'estimated' END,
      'earned', CASE
        WHEN COALESCE(relationships.payroll_state,'configuration_required') <> 'configured' OR payday.id IS NULL OR
             COALESCE(worked.worked_seconds,0) <> COALESCE(segments.segmented_seconds,0)
          THEN NULL
        ELSE jsonb_build_object('currency',relationships.currency,'minor_units',
          trunc(COALESCE(segments.hour_second_amount,0) * power(10::numeric, LEAST(relationships.currency_precision,6)) / 3600)::text)
        END,
      'paid', jsonb_build_object('currency',relationships.currency,'minor_units','0'),
      'due', CASE
        WHEN COALESCE(relationships.payroll_state,'configuration_required') <> 'configured' OR payday.id IS NULL OR
             COALESCE(worked.worked_seconds,0) <> COALESCE(segments.segmented_seconds,0)
          THEN NULL
        ELSE jsonb_build_object('currency',relationships.currency,'minor_units',
          trunc(COALESCE(segments.hour_second_amount,0) * power(10::numeric, LEAST(relationships.currency_precision,6)) / 3600)::text)
        END,
      'next_pay_date', CASE WHEN payday.pay_date IS NULL THEN NULL ELSE to_char(payday.pay_date,'YYYY-MM-DD') END,
      'calculation_version', bm.operations_deterministic_uuid('own-pay', relationships.tenant_id::text || ':' || relationships.id::text || ':' || relationships.period_start::text),
      'payment_event_ids', '[]'::jsonb,
      'rates', COALESCE(rate_catalog.rates, '[]'::jsonb),
      'employee_location_id', relationships.id,
      'location_id', relationships.location_id,
      'payroll_state', COALESCE(relationships.payroll_state,'configuration_required'),
      'pay_schedule_id', payday.id,
      'worked_seconds', COALESCE(worked.worked_seconds,0)::text,
      'earning_segments', COALESCE(segments.segments, '[]'::jsonb),
      'pending_exception_ids', COALESCE((SELECT jsonb_agg(e.id ORDER BY e.id) FROM bm.unscheduled_work e WHERE e.tenant_id=relationships.tenant_id AND e.employee_location_assignment_id=relationships.id AND e.current_state='pending'), '[]'::jsonb),
      'monetary_precision', LEAST(relationships.currency_precision,6),
      'monetary_rounding_policy_id', NULL
    ) ORDER BY relationships.id), '[]'::jsonb)
    INTO items
    FROM relationships
    LEFT JOIN worked_rollup AS worked ON worked.employee_location_id=relationships.id
    LEFT JOIN segment_rollup AS segments ON segments.employee_location_id=relationships.id
    LEFT JOIN rate_catalog ON rate_catalog.employee_location_id=relationships.id
    LEFT JOIN LATERAL (
      SELECT p.id, p.pay_date
        FROM bm.employee_location_paydays AS p
       WHERE p.tenant_id=relationships.tenant_id
         AND p.employee_location_assignment_id=relationships.id
         AND p.period_start <= relationships.period_start
         AND p.period_end >= relationships.period_end
       ORDER BY p.pay_date, p.id
       LIMIT 1
    ) AS payday ON true;
  RETURN jsonb_build_object('items',items);
END
$$;

ALTER FUNCTION bm.timekeeping_monday_week(timestamptz,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.timekeeping_validate_breaks(timestamptz,timestamptz,jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.timekeeping_worked_seconds(timestamptz,timestamptz,jsonb) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.timekeeping_context(uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.lock_timekeeping_replay_authority(uuid,uuid,uuid,uuid,text,uuid,uuid,text,text[],boolean,timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.timekeeping_assert_employee_location(uuid,uuid,uuid,timestamptz) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.timekeeping_flags(timestamptz,timestamptz,timestamptz,timestamptz,boolean) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_time_log(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.project_unscheduled_work(uuid,uuid,uuid) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_time_log(uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_time_log(uuid,uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_time_logs(uuid,uuid,uuid,boolean,timestamptz,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.submit_unscheduled_work(uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.review_unscheduled_work(uuid,uuid,uuid,integer,text,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.correct_unscheduled_work(uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.cancel_unscheduled_work(uuid,uuid,uuid,integer,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_unscheduled_work(uuid,uuid,boolean,timestamptz,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_employee_location_rate(uuid,uuid,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.set_employee_location_payday(uuid,uuid,uuid,uuid,date,date,date,uuid,text,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.create_employee_location(uuid,uuid,uuid,uuid,date,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.update_employee_location(uuid,uuid,uuid,uuid,integer,text,text,uuid,text) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.list_employee_locations(uuid,uuid,uuid,boolean,uuid,integer) OWNER TO bm_queue_executor;
ALTER FUNCTION bm.get_own_pay(uuid,uuid,integer) OWNER TO bm_queue_executor;

REVOKE EXECUTE ON FUNCTION
  bm.timekeeping_monday_week(timestamptz,text),
  bm.timekeeping_validate_breaks(timestamptz,timestamptz,jsonb),
  bm.timekeeping_worked_seconds(timestamptz,timestamptz,jsonb),
  bm.timekeeping_context(uuid,uuid),
  bm.lock_timekeeping_replay_authority(uuid,uuid,uuid,uuid,text,uuid,uuid,text,text[],boolean,timestamptz),
  bm.timekeeping_assert_employee_location(uuid,uuid,uuid,timestamptz),
  bm.timekeeping_flags(timestamptz,timestamptz,timestamptz,timestamptz,boolean),
  bm.project_time_log(uuid,uuid,uuid),
  bm.project_unscheduled_work(uuid,uuid,uuid),
  bm.create_time_log_common(uuid,uuid,uuid,text,text,uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,uuid,text,text),
  bm.create_time_log(uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_time_log(uuid,uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.list_time_logs(uuid,uuid,uuid,boolean,timestamptz,uuid,integer),
  bm.submit_unscheduled_work(uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.review_unscheduled_work(uuid,uuid,uuid,integer,text,text,text),
  bm.correct_unscheduled_work(uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.cancel_unscheduled_work(uuid,uuid,uuid,integer,text,text),
  bm.list_unscheduled_work(uuid,uuid,boolean,timestamptz,uuid,integer),
  bm.set_employee_location_rate(uuid,uuid,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text),
  bm.set_employee_location_payday(uuid,uuid,uuid,uuid,date,date,date,uuid,text,text),
  bm.create_employee_location(uuid,uuid,uuid,uuid,date,text),
  bm.update_employee_location(uuid,uuid,uuid,uuid,integer,text,text,uuid,text),
  bm.list_employee_locations(uuid,uuid,uuid,boolean,uuid,integer),
  bm.get_own_pay(uuid,uuid,integer)
FROM PUBLIC, bm_worker;

GRANT EXECUTE ON FUNCTION
  bm.create_time_log(uuid,uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.correct_time_log(uuid,uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.list_time_logs(uuid,uuid,uuid,boolean,timestamptz,uuid,integer),
  bm.submit_unscheduled_work(uuid,uuid,uuid,uuid,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.review_unscheduled_work(uuid,uuid,uuid,integer,text,text,text),
  bm.correct_unscheduled_work(uuid,uuid,uuid,integer,timestamptz,timestamptz,smallint,jsonb,text,text),
  bm.cancel_unscheduled_work(uuid,uuid,uuid,integer,text,text),
  bm.list_unscheduled_work(uuid,uuid,boolean,timestamptz,uuid,integer),
  bm.set_employee_location_rate(uuid,uuid,uuid,uuid,text,text,timestamptz,timestamptz,uuid,text),
  bm.set_employee_location_payday(uuid,uuid,uuid,uuid,date,date,date,uuid,text,text),
  bm.create_employee_location(uuid,uuid,uuid,uuid,date,text),
  bm.update_employee_location(uuid,uuid,uuid,uuid,integer,text,text,uuid,text),
  bm.list_employee_locations(uuid,uuid,uuid,boolean,uuid,integer),
  bm.get_own_pay(uuid,uuid,integer)
TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
