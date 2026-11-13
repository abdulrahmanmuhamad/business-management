-- Station fixes D (owner, 12 Nov 2026): ending a duplicate work record must not wait for a running shift to finish.
-- When the duplicate shift only has an OPEN CLOCK on it, the clock is discarded (the identical shift of the person's
-- other record is still there to clock in to, with "I started earlier"). Saved time, reports and other entries on a
-- shift still stop the cleanup, because that work must not be lost.
-- Append-only: migration 129 is untouched; the function is patched in place.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE original text;
  anchor text := $q$    IF bm.shift_has_records(target.tenant_id, s.id) THEN
      RAISE EXCEPTION 'Something is already recorded on the shift of %. Try again after that shift ends.',$q$;
  fixed text := $b$    UPDATE bm.work_clocks SET status = 'cancelled', version = version + 1, updated_at = transaction_timestamp()
     WHERE tenant_id = target.tenant_id AND kind = 'shift' AND source_id = s.id AND status = 'open';
    IF bm.shift_has_records(target.tenant_id, s.id) THEN
      RAISE EXCEPTION 'Time or reports are already saved on the shift of %. Remove or move them first; they are not deleted by this action.',$b$;
BEGIN
  original := pg_get_functiondef('bm.end_duplicate_location_record(uuid,uuid,uuid,integer,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected end_duplicate_location_record definition';
  END IF;
  EXECUTE replace(original, anchor, fixed);
END $patch$;

ALTER FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.end_duplicate_location_record(uuid, uuid, uuid, integer, text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
