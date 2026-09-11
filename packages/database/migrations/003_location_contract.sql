-- Pre-release correction: legacy labels have no unambiguous business mapping.
-- The validated constraint checks every row, including rows hidden by RLS.
DO $migration$
BEGIN
  ALTER TABLE bm.locations DROP CONSTRAINT locations_location_type_check;
  ALTER TABLE bm.locations ADD CONSTRAINT locations_location_type_check
    CHECK (location_type IN ('gas_station', 'restaurant'));
EXCEPTION WHEN check_violation THEN
  RAISE EXCEPTION '003: legacy location types require an explicit pre-release local fixture reset; no business mapping is inferred. See docs/engineering/BM-005-foundation.md.';
END
$migration$;

CREATE FUNCTION bm.reject_counter_scope_change()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.id, NEW.location_id) IS DISTINCT FROM
     (OLD.tenant_id, OLD.id, OLD.location_id) THEN
    RAISE EXCEPTION 'Foundation counter identity and location are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER foundation_counter_scope_immutable
BEFORE UPDATE ON bm.foundation_counters
FOR EACH ROW EXECUTE FUNCTION bm.reject_counter_scope_change();
