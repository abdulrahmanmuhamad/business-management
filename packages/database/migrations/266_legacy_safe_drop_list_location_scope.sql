-- CORE-01.LIST-SCOPE v1.1: preserve265 and guard the still-executable historical nine-argument ABI in place.
-- Keep its original pagination, snapshot, totals and permission semantics; no alias/helper or row changes.
SET LOCAL lock_timeout='2s';

DO $migration$
DECLARE
  definition text;
  anchor text := E'  IF NOT FOUND THEN RAISE EXCEPTION ''operations read not authorized'' USING ERRCODE = ''42501''; END IF;\n';
  location_guard text := E'  -- CORE-01.LIST-SCOPE: session-derived tenant scope precedes calendar work.\n'
    || E'  IF NOT EXISTS (\n'
    || E'    SELECT 1 FROM bm.locations AS location\n'
    || E'     WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id\n'
    || E'  ) THEN\n'
    || E'    RAISE EXCEPTION ''Safe Drop location not found'' USING ERRCODE=''BM404'';\n'
    || E'  END IF;\n';
BEGIN
  definition := pg_get_functiondef(
    'bm.list_safe_drops(uuid,uuid,uuid,date,uuid,timestamptz,timestamptz,uuid,integer)'::regprocedure
  );
  IF (length(definition)-length(replace(definition,anchor,'')))<>length(anchor)
    OR strpos(definition,'-- CORE-01.LIST-SCOPE:')>0 THEN
    RAISE EXCEPTION 'Unexpected historical Safe Drop list session boundary' USING ERRCODE='55000';
  END IF;
  -- In-place replacement retains the exact existing OID/owner/ACL/security/config and all other body text.
  EXECUTE replace(definition,anchor,anchor||location_guard);
END
$migration$;
