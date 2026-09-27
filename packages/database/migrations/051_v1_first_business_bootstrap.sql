-- V1 production first-business bootstrap. Migrations 001-050 are immutable.
-- This adds no public endpoint and creates no demo/sample operational records.

DO $migration$
DECLARE
  role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY[
    'bm_app', 'bm_worker', 'bm_queue_executor', 'bm_bootstrap_owner', 'bm_bootstrap_executor'
  ] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = role_name) THEN
      RAISE EXCEPTION '051 requires reviewed bootstrap database roles';
    END IF;
  END LOOP;
  IF pg_has_role('bm_app', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_queue_executor', 'bm_bootstrap_executor', 'MEMBER') OR
     pg_has_role('bm_app', 'bm_bootstrap_owner', 'MEMBER') OR
     pg_has_role('bm_worker', 'bm_bootstrap_owner', 'MEMBER') OR
     pg_has_role('bm_queue_executor', 'bm_bootstrap_owner', 'MEMBER') THEN
    RAISE EXCEPTION '051: ordinary runtime and queue roles must not assume bootstrap authority';
  END IF;
END
$migration$;

GRANT CREATE, USAGE ON SCHEMA bm TO bm_bootstrap_owner;
GRANT USAGE ON SCHEMA bm_auth TO bm_bootstrap_owner;
GRANT USAGE ON SCHEMA bm TO bm_bootstrap_executor;

CREATE TABLE bm.first_business_bootstrap_records (
  id text PRIMARY KEY CHECK (id = 'v1'),
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  location_id uuid NOT NULL,
  owner_user_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  owner_membership_id uuid NOT NULL,
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  requested_owner_email text NOT NULL,
  requested_legal_name text NOT NULL,
  requested_display_name text NOT NULL,
  requested_location_name text NOT NULL,
  requested_address_text text NOT NULL,
  requested_location_type text NOT NULL CHECK (requested_location_type IN ('gas_station','restaurant')),
  requested_timezone text NOT NULL,
  requested_currency text NOT NULL CHECK (requested_currency ~ '^[A-Z]{3}$'),
  requested_currency_precision smallint NOT NULL CHECK (requested_currency_precision BETWEEN 0 AND 9),
  requested_business_day_cutoff time NOT NULL,
  requested_pnc_window_cutoff time NOT NULL,
  completed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  response jsonb NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES bm.legal_entities(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, owner_membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);

ALTER TABLE bm.first_business_bootstrap_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.first_business_bootstrap_records FORCE ROW LEVEL SECURITY;
CREATE POLICY first_business_bootstrap_executor_access
  ON bm.first_business_bootstrap_records TO bm_bootstrap_owner USING (true) WITH CHECK (true);
REVOKE ALL ON bm.first_business_bootstrap_records FROM PUBLIC, bm_app, bm_worker, bm_queue_executor, bm_bootstrap_executor;
GRANT SELECT, INSERT ON bm.first_business_bootstrap_records TO bm_bootstrap_owner;

CREATE FUNCTION bm.bootstrap_first_business(
  requested_owner_email text,
  requested_legal_name text,
  requested_display_name text,
  requested_location_name text,
  requested_address_text text,
  requested_timezone text,
  requested_currency text,
  requested_location_type text DEFAULT 'gas_station',
  requested_business_day_cutoff time DEFAULT '00:00'::time,
  requested_pnc_window_cutoff time DEFAULT '22:00'::time
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  normalized_email text := lower(btrim(requested_owner_email));
  legal_name text := btrim(requested_legal_name);
  display_name text := btrim(requested_display_name);
  location_name text := btrim(requested_location_name);
  address_text text := btrim(requested_address_text);
  timezone_name text := btrim(requested_timezone);
  currency_code text := upper(btrim(requested_currency));
  location_kind text := btrim(requested_location_type);
  currency_precision smallint := 2;
  owner_row record;
  existing_bootstrap record;
  input_payload jsonb;
  input_hash text;
  resolved_tenant_id uuid := gen_random_uuid();
  resolved_legal_entity_id uuid := gen_random_uuid();
  resolved_location_id uuid := gen_random_uuid();
  resolved_membership_id uuid := gen_random_uuid();
  resolved_audit_id uuid := gen_random_uuid();
  resolved_outbox_id uuid := gen_random_uuid();
  response_payload jsonb;
BEGIN
  IF normalized_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' THEN
    RAISE EXCEPTION 'bootstrap owner identity is not available' USING ERRCODE = 'BM403';
  END IF;
  IF legal_name = '' OR display_name = '' OR location_name = '' OR address_text = '' THEN
    RAISE EXCEPTION 'bootstrap input is incomplete' USING ERRCODE = 'BM422';
  END IF;
  IF location_kind NOT IN ('gas_station','restaurant') OR currency_code !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'bootstrap input is invalid' USING ERRCODE = 'BM422';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names WHERE name = timezone_name) THEN
    RAISE EXCEPTION 'bootstrap timezone is invalid' USING ERRCODE = 'BM422';
  END IF;

  SELECT id, email, email_verified, status INTO owner_row
    FROM bm_auth.users
   WHERE email = normalized_email
     AND email_verified
     AND status = 'active';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'bootstrap owner identity is not available' USING ERRCODE = 'BM403';
  END IF;

  input_payload := jsonb_build_object(
    'owner_email', normalized_email,
    'legal_name', legal_name,
    'display_name', display_name,
    'location_name', location_name,
    'address_text', address_text,
    'location_type', location_kind,
    'timezone', timezone_name,
    'currency', currency_code,
    'currency_precision', currency_precision,
    'business_day_cutoff', requested_business_day_cutoff::text,
    'pnc_window_cutoff', requested_pnc_window_cutoff::text
  );
  input_hash := encode(sha256(convert_to(input_payload::text, 'UTF8')), 'hex');

  PERFORM pg_advisory_xact_lock(51051, 1);

  SELECT * INTO existing_bootstrap
    FROM bm.first_business_bootstrap_records
   WHERE id = 'v1';
  IF FOUND THEN
    IF existing_bootstrap.owner_user_id <> owner_row.id THEN
      RAISE EXCEPTION 'first business bootstrap is unavailable' USING ERRCODE = 'BM403';
    END IF;
    IF existing_bootstrap.input_hash <> input_hash THEN
      RAISE EXCEPTION 'first business bootstrap input conflicts with completed bootstrap'
        USING ERRCODE = 'BM409', CONSTRAINT = 'first_business_bootstrap_input_conflict';
    END IF;
    RETURN existing_bootstrap.response;
  END IF;

  IF EXISTS (SELECT 1 FROM bm.tenants LIMIT 1) THEN
    RAISE EXCEPTION 'first business bootstrap is unavailable'
      USING ERRCODE = 'BM409', CONSTRAINT = 'first_business_bootstrap_already_disabled';
  END IF;

  PERFORM set_config('app.tenant_id', resolved_tenant_id::text, true);

  INSERT INTO bm.tenants (id, name) VALUES (resolved_tenant_id, display_name);
  INSERT INTO bm.legal_entities (tenant_id, id, name) VALUES (resolved_tenant_id, resolved_legal_entity_id, legal_name);
  INSERT INTO bm.locations
    (tenant_id, id, legal_entity_id, name, location_type, timezone, currency,
     currency_precision, pnc_window_cutoff, business_day_cutoff)
  VALUES
    (resolved_tenant_id, resolved_location_id, resolved_legal_entity_id, location_name, location_kind, timezone_name,
     currency_code, currency_precision, requested_pnc_window_cutoff, requested_business_day_cutoff);
  INSERT INTO bm.tenant_memberships
    (tenant_id, id, user_id, role, status, protected_primary, activated_at)
  VALUES
    (resolved_tenant_id, resolved_membership_id, owner_row.id, 'primary_owner', 'active', true, transaction_timestamp());

  INSERT INTO bm.permission_grants
    (tenant_id, id, membership_id, location_id, feature, actions, fields,
     can_delegate, granted_by_membership_id, grant_source)
  SELECT resolved_tenant_id, gen_random_uuid(), resolved_membership_id, NULL, feature.name,
         ARRAY['view','create','edit','cancel','approve','export','manage_settings','manage_assignments']::text[],
         ARRAY['*']::text[], true, resolved_membership_id, 'role_template'
    FROM (VALUES
      ('about'), ('profitability'), ('margins'), ('payroll'), ('employee_rates'),
      ('bank_card_data'), ('financial_reports'), ('tax_review_flags'), ('integration_settings'),
      ('support_grants'), ('memberships'), ('location_assignments'), ('permissions'), ('evidence')
    ) AS feature(name)
   WHERE NOT EXISTS (
     SELECT 1 FROM bm.permission_grants existing
      WHERE existing.tenant_id = resolved_tenant_id
        AND existing.membership_id = resolved_membership_id
        AND existing.feature = feature.name
        AND existing.revoked_at IS NULL
   );

  response_payload := jsonb_build_object(
    'tenant_id', resolved_tenant_id,
    'legal_entity_id', resolved_legal_entity_id,
    'location_id', resolved_location_id,
    'owner_user_id', owner_row.id,
    'owner_membership_id', resolved_membership_id,
    'display_name', display_name,
    'legal_name', legal_name,
    'location_name', location_name,
    'location_type', location_kind,
    'timezone', timezone_name,
    'currency', currency_code,
    'address_recorded_as_bootstrap_metadata', address_text
  );

  INSERT INTO bm.audit_events
    (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES
    (resolved_tenant_id, resolved_audit_id, resolved_location_id, owner_row.id, 'user', 'bootstrap.first_business.completed',
     'tenant', resolved_tenant_id, 1, input_payload);

  INSERT INTO bm.outbox_events
    (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version,
     event_type, schema_version, actor, causation_id, payload, occurred_at)
  VALUES
    (resolved_tenant_id, resolved_outbox_id, resolved_location_id, 'tenant', resolved_tenant_id, 1,
     'business.bootstrap.completed.v1', 1,
     jsonb_build_object('kind','user','id',owner_row.id), resolved_audit_id,
     jsonb_build_object(
       'tenant_id',resolved_tenant_id,
       'legal_entity_id',resolved_legal_entity_id,
       'location_id',resolved_location_id,
       'owner_user_id',owner_row.id,
       'owner_membership_id',resolved_membership_id
     ),
     transaction_timestamp());

  INSERT INTO bm.first_business_bootstrap_records
    (id, tenant_id, legal_entity_id, location_id, owner_user_id, owner_membership_id,
     input_hash, requested_owner_email, requested_legal_name, requested_display_name,
     requested_location_name, requested_address_text, requested_location_type,
     requested_timezone, requested_currency, requested_currency_precision,
     requested_business_day_cutoff, requested_pnc_window_cutoff, response)
  VALUES
    ('v1', resolved_tenant_id, resolved_legal_entity_id, resolved_location_id, owner_row.id, resolved_membership_id,
     input_hash, normalized_email, legal_name, display_name, location_name, address_text,
     location_kind, timezone_name, currency_code, currency_precision,
     requested_business_day_cutoff, requested_pnc_window_cutoff, response_payload);

  RETURN response_payload;
END
$$;

ALTER FUNCTION bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)
  OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)
  FROM PUBLIC, bm_app, bm_worker, bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.bootstrap_first_business(text,text,text,text,text,text,text,text,time,time)
  TO bm_bootstrap_executor;

GRANT SELECT, INSERT ON bm.tenants, bm.legal_entities, bm.locations,
  bm.tenant_memberships, bm.permission_grants, bm.audit_events, bm.outbox_events
  TO bm_bootstrap_owner;
GRANT SELECT ON bm_auth.users TO bm_bootstrap_owner;
GRANT EXECUTE ON FUNCTION bm.current_tenant_id(), bm.current_actor_id(), bm.current_support_grant_id()
  TO bm_bootstrap_owner;

CREATE POLICY first_business_bootstrap_tenants_executor_access
  ON bm.tenants TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_legal_entities_executor_access
  ON bm.legal_entities TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_locations_executor_access
  ON bm.locations TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_memberships_executor_access
  ON bm.tenant_memberships TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_permissions_executor_access
  ON bm.permission_grants TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_audit_owner_access
  ON bm.audit_events TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY first_business_bootstrap_outbox_owner_insert
  ON bm.outbox_events FOR INSERT TO bm_bootstrap_owner WITH CHECK (true);

REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
