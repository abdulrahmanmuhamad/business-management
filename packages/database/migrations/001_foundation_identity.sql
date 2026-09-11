DO $migration$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bm_app') THEN
    CREATE ROLE bm_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$migration$;

CREATE SCHEMA IF NOT EXISTS bm;
GRANT USAGE ON SCHEMA bm TO bm_app;

CREATE OR REPLACE FUNCTION bm.current_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

CREATE TABLE bm.tenants (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

CREATE TABLE bm.legal_entities (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE TABLE bm.locations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  location_type text NOT NULL CHECK (location_type IN ('store', 'office', 'warehouse', 'other')),
  timezone text NOT NULL CHECK (length(btrim(timezone)) > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  currency_precision smallint NOT NULL CHECK (currency_precision BETWEEN 0 AND 9),
  pnc_window_cutoff time NOT NULL,
  business_day_cutoff time NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id) REFERENCES bm.legal_entities(tenant_id, id)
);

CREATE TABLE bm.tenant_settings (
  tenant_id uuid NOT NULL,
  key text NOT NULL CHECK (length(btrim(key)) > 0),
  value jsonb NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, key),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE TABLE bm.pnc_machines (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  label text NOT NULL CHECK (length(btrim(label)) > 0),
  external_reference text,
  active_from timestamptz NOT NULL,
  active_until timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, location_id, label),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  CHECK (active_until IS NULL OR active_until > active_from)
);

CREATE TABLE bm.employee_location_assignments (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  employee_membership_id uuid NOT NULL,
  location_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'inactive')),
  payroll_state text,
  employer_workweek_group_id uuid,
  active_from date NOT NULL,
  active_until date,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, employee_membership_id, location_id, active_from),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  CHECK (active_until IS NULL OR active_until >= active_from)
);

CREATE TABLE bm.retention_policies (
  tenant_id uuid NOT NULL,
  record_type text NOT NULL CHECK (length(btrim(record_type)) > 0),
  active_years smallint NOT NULL DEFAULT 3 CHECK (active_years >= 3),
  archive_after_active_period boolean NOT NULL DEFAULT true,
  automatic_deletion boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, record_type),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id),
  CHECK (automatic_deletion = false)
);

DO $rls$
DECLARE
  table_name text;
  tenant_expression text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'tenants',
    'legal_entities',
    'locations',
    'tenant_settings',
    'pnc_machines',
    'employee_location_assignments',
    'retention_policies'
  ]
  LOOP
    tenant_expression := CASE WHEN table_name = 'tenants' THEN 'id' ELSE 'tenant_id' END;
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bm.%I USING (%s = bm.current_tenant_id()) WITH CHECK (%s = bm.current_tenant_id())',
      table_name,
      tenant_expression,
      tenant_expression
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON bm.%I TO bm_app', table_name);
  END LOOP;
END
$rls$;
