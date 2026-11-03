-- Phase 1: the large-amount cap is enforced for requests that arrive through the application
-- (the web layer sets bm.large_amount_mode to 'enforce' or 'confirmed'). Internal database
-- callers (migrations, fixtures, imports) that set no mode are not capped.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.enforce_large_amount_cap()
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
  IF NEW.amount_minor_units > cap THEN
    RAISE EXCEPTION 'large amount requires manager or owner confirmation'
      USING ERRCODE = '23514', CONSTRAINT = 'large_amount_confirmation_required';
  END IF;
  RETURN NEW;
END
$function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
