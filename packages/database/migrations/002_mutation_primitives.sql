CREATE TABLE bm.foundation_counters (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  value bigint NOT NULL,
  version integer NOT NULL CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.audit_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid,
  actor_id uuid NOT NULL,
  action text NOT NULL,
  record_type text NOT NULL,
  record_id uuid NOT NULL,
  record_version integer NOT NULL CHECK (record_version > 0),
  details jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE TABLE bm.outbox_events (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  aggregate_version integer NOT NULL CHECK (aggregate_version > 0),
  event_type text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
  payload jsonb NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, aggregate_type, aggregate_id, aggregate_version, event_type),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE TABLE bm.outbox_deliveries (
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL,
  consumer text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'processed', 'failed')),
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  available_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  locked_at timestamptz,
  processed_at timestamptz,
  last_error text,
  PRIMARY KEY (tenant_id, event_id, consumer),
  FOREIGN KEY (tenant_id, event_id) REFERENCES bm.outbox_events(tenant_id, id)
);

CREATE TABLE bm.consumer_effects (
  tenant_id uuid NOT NULL,
  consumer text NOT NULL,
  event_id uuid NOT NULL,
  effect jsonb NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, consumer, event_id),
  FOREIGN KEY (tenant_id, event_id) REFERENCES bm.outbox_events(tenant_id, id)
);

CREATE TABLE bm.idempotency_records (
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  status text NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response jsonb,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  completed_at timestamptz,
  PRIMARY KEY (tenant_id, actor_id, operation, idempotency_key),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id)
);

CREATE OR REPLACE FUNCTION bm.reject_immutable_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END
$$;

CREATE TRIGGER audit_events_immutable
BEFORE UPDATE OR DELETE ON bm.audit_events
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

CREATE TRIGGER outbox_events_immutable
BEFORE UPDATE OR DELETE ON bm.outbox_events
FOR EACH ROW EXECUTE FUNCTION bm.reject_immutable_change();

DO $rls$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'foundation_counters',
    'audit_events',
    'outbox_events',
    'outbox_deliveries',
    'consumer_effects',
    'idempotency_records'
  ]
  LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bm.%I USING (tenant_id = bm.current_tenant_id()) WITH CHECK (tenant_id = bm.current_tenant_id())',
      table_name
    );
  END LOOP;
END
$rls$;

GRANT SELECT, INSERT, UPDATE, DELETE ON bm.foundation_counters TO bm_app;
GRANT SELECT, INSERT ON bm.audit_events TO bm_app;
GRANT SELECT, INSERT ON bm.outbox_events TO bm_app;
GRANT SELECT, INSERT, UPDATE ON bm.outbox_deliveries TO bm_app;
GRANT SELECT, INSERT ON bm.consumer_effects TO bm_app;
GRANT SELECT, INSERT, UPDATE ON bm.idempotency_records TO bm_app;

