-- CORE-01.LIST-SCOPE: distinguish inaccessible location scope from a genuine calendar outage.
-- Preserve the current function identity/ACL and every existing validation, permission, snapshot and total check.
-- No financial/control/history row is changed. All001-264 migration source remains untouched.
SET LOCAL lock_timeout='2s';

DO $migration$
DECLARE
  definition text;
  anchor text := E'  IF NOT FOUND THEN RAISE EXCEPTION ''operations read not authorized'' USING ERRCODE=''42501''; END IF;\n';
  location_guard text := E'  -- CORE-01.LIST-SCOPE: session-derived tenant scope precedes calendar work.\n'
    || E'  IF NOT EXISTS (\n'
    || E'    SELECT 1 FROM bm.locations AS location\n'
    || E'     WHERE location.tenant_id=context.tenant_id AND location.id=requested_location_id\n'
    || E'  ) THEN\n'
    || E'    RAISE EXCEPTION ''Safe Drop location not found'' USING ERRCODE=''BM404'';\n'
    || E'  END IF;\n';
BEGIN
  definition := pg_get_functiondef(
    'bm.list_safe_drops(uuid,uuid,uuid,date,text,uuid,timestamptz,timestamptz,uuid,integer)'::regprocedure
  );
  IF (length(definition)-length(replace(definition,anchor,'')))<>length(anchor)
    OR strpos(definition,'-- CORE-01.LIST-SCOPE:')>0 THEN
    RAISE EXCEPTION 'Unexpected Safe Drop list session boundary' USING ERRCODE='55000';
  END IF;
  -- CREATE OR REPLACE retains the original OID, owner, signature, volatility, search_path and execution grants.
  -- No renamed legacy helper exists that an application could call to bypass this scope check.
  EXECUTE replace(definition,anchor,anchor||location_guard);
END
$migration$;
