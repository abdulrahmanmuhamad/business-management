-- Station fixes E (owner, 12 Nov 2026): ending a duplicate work record must not be blocked by saved work on one of
-- its duplicate shifts. Time entries are an append-only history (pay, audit), so they are never moved or rewritten.
-- Instead a duplicate shift that already has saved work (a time entry, a report, an entry) is KEPT as it is and
-- reported back; every other duplicate shift is removed and the record is ended.
-- Append-only: migrations 129 and 132 are untouched; the function is patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text; patched text;
  a1 text := 'v_removed integer := 0;';
  b1 text := 'v_removed integer := 0; v_kept integer := 0;';
  a2 text := $q$      RAISE EXCEPTION 'Time or reports are already saved on the shift of %. Remove or move them first; they are not deleted by this action.',
        to_char(s.local_start_at, 'Mon DD HH12:MI AM') USING ERRCODE = 'BM422';
    END IF;$q$;
  b2 text := $q$      v_kept := v_kept + 1;
      CONTINUE;
    END IF;$q$;
  a3 text := $q$'removed_shifts', v_removed,$q$;
  b3 text := $q$'removed_shifts', v_removed, 'kept_shifts', v_kept,$q$;
BEGIN
  original := pg_get_functiondef('bm.end_duplicate_location_record(uuid,uuid,uuid,integer,text)'::regprocedure);
  patched := original;
  IF (length(patched) - length(replace(patched, a1, ''))) / length(a1) <> 1 THEN RAISE EXCEPTION 'Unexpected definition (1)'; END IF;
  patched := replace(patched, a1, b1);
  IF (length(patched) - length(replace(patched, a2, ''))) / length(a2) <> 1 THEN RAISE EXCEPTION 'Unexpected definition (2)'; END IF;
  patched := replace(patched, a2, b2);
  IF (length(patched) - length(replace(patched, a3, ''))) / length(a3) <> 1 THEN RAISE EXCEPTION 'Unexpected definition (3)'; END IF;
  patched := replace(patched, a3, b3);
  EXECUTE patched;
END $patch$;

ALTER FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
