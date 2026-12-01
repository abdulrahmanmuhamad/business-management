-- A copy made from the owner's copy says what that copy was: kept as the month closed, or captured later
-- (post-#252 audit CP30).
--
-- Migration 226 made earlier versions for an accountant view added later from the owner's frozen copy of that version
-- and marked them "derived". When the owner's copy was itself captured after the month had closed (migration 205), the
-- derived copy no longer said so, and its download said the version was kept "as it closed".
-- Reading or listing a copy now also gives its source's provenance and the time the source was kept (source_provenance,
-- source_frozen_at); for a derived copy's own "kept" time, frozen_at stays the time it was made. This is read through the
-- link each derived copy already has (source_copy_id), so copies made before this migration show it too. Numbers,
-- fingerprints, versions and the missing-inputs facts are unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; anchor text;
BEGIN
  anchor := '''source_sha256'', (SELECT s.sha256 FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id),';
  body := pg_get_functiondef('bm.month_copy_read(uuid,uuid,date,integer)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected month_copy_read definition'; END IF;
  EXECUTE replace(body, anchor, anchor || '
    ''source_provenance'', (SELECT s.provenance FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id),
    ''source_frozen_at'', (SELECT s.frozen_at FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id),');
  ALTER FUNCTION bm.month_copy_read(uuid, uuid, date, integer) OWNER TO bm_queue_executor;

  anchor := '''sha256'', k.sha256, ''provenance'', k.provenance) ORDER BY k.version)';
  body := pg_get_functiondef('bm.month_copies_list(uuid,uuid,date)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected month_copies_list definition'; END IF;
  EXECUTE replace(body, anchor, '''sha256'', k.sha256, ''provenance'', k.provenance,
      ''source_provenance'', (SELECT s.provenance FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id),
      ''source_frozen_at'', (SELECT s.frozen_at FROM bm.month_copies s WHERE s.tenant_id = k.tenant_id AND s.id = k.source_copy_id)) ORDER BY k.version)');
  ALTER FUNCTION bm.month_copies_list(uuid, uuid, date) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
