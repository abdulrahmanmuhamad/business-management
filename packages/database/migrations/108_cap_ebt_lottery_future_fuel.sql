-- Phase 1c: the large-amount cap also covers EBT and Lottery entries (same per-location
-- limit, same application-mode switch as Safe Drops and Payouts), and Fuel entries
-- stamped more than 15 minutes in the future are refused. Fuel is measured in gallons,
-- so the dollar limit does not apply to it. Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.enforce_large_minor_units_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  cap bigint;
  mode text := COALESCE(pg_catalog.current_setting('bm.large_amount_mode', true), '');
BEGIN
  IF mode <> 'enforce' THEN RETURN NEW; END IF;
  SELECT l.large_amount_minor_units INTO cap
  FROM bm.location_amount_limits l
  WHERE l.tenant_id = NEW.tenant_id AND l.location_id = NEW.location_id;
  cap := COALESCE(cap, 200000);
  IF NEW.minor_units > cap THEN
    RAISE EXCEPTION 'large amount requires manager or owner confirmation'
      USING ERRCODE = '23514', CONSTRAINT = 'large_amount_confirmation_required';
  END IF;
  RETURN NEW;
END
$function$;
ALTER FUNCTION bm.enforce_large_minor_units_cap() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.enforce_large_minor_units_cap() FROM PUBLIC;

CREATE TRIGGER ebt_large_amount_cap BEFORE INSERT ON bm.ebt_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.enforce_large_minor_units_cap();
CREATE TRIGGER lottery_large_amount_cap BEFORE INSERT ON bm.lottery_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.enforce_large_minor_units_cap();

CREATE FUNCTION bm.refuse_future_fuel_entry()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF COALESCE(pg_catalog.current_setting('bm.large_amount_mode', true), '') <> ''
     AND NEW.occurred_at > pg_catalog.transaction_timestamp() + interval '15 minutes' THEN
    RAISE EXCEPTION 'entry time is in the future'
      USING ERRCODE = '23514', CONSTRAINT = 'entry_time_in_future';
  END IF;
  RETURN NEW;
END
$function$;
ALTER FUNCTION bm.refuse_future_fuel_entry() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.refuse_future_fuel_entry() FROM PUBLIC;

CREATE TRIGGER fuel_future_entry BEFORE INSERT ON bm.fuel_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.refuse_future_fuel_entry();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
