-- Phase 1: per-location large-amount cap (default 2000.00 in minor units) for
-- Safe Drops and Payouts. Amounts above the cap are refused unless the
-- transaction carries the confirmation flag, which only the web layer sets for
-- managers, partners and owners. Append-only: nothing earlier is rewritten.

CREATE TABLE bm.location_amount_limits (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  large_amount_minor_units bigint NOT NULL DEFAULT 200000
    CHECK (large_amount_minor_units BETWEEN 1 AND 100000000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.location_amount_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_amount_limits FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_amount_limits TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.location_amount_limits TO bm_queue_executor;

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.enforce_large_amount_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  cap bigint;
BEGIN
  SELECT l.large_amount_minor_units INTO cap
  FROM bm.location_amount_limits l
  WHERE l.tenant_id = NEW.tenant_id AND l.location_id = NEW.location_id;
  cap := COALESCE(cap, 200000);
  IF NEW.amount_minor_units > cap AND
     COALESCE(pg_catalog.current_setting('bm.large_amount_confirmed', true), '') <> 'on' THEN
    RAISE EXCEPTION 'large amount requires manager or owner confirmation'
      USING ERRCODE = '23514', CONSTRAINT = 'large_amount_confirmation_required';
  END IF;
  RETURN NEW;
END
$function$;
ALTER FUNCTION bm.enforce_large_amount_cap() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.enforce_large_amount_cap() FROM PUBLIC;

CREATE TRIGGER safe_drop_large_amount_cap BEFORE INSERT ON bm.safe_drop_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.enforce_large_amount_cap();
CREATE TRIGGER payout_large_amount_cap BEFORE INSERT ON bm.payout_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.enforce_large_amount_cap();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
