-- Months closed before copies were kept get a clearly labelled baseline (audit FIN-D, plan R11).
--
--   Migration 194 keeps a frozen, numbered copy (with its SHA-256) each time a month closes, from 194 on. A month that
--   closed earlier had no copy at all, so its numbers could only be read as they are now. Plan R11: "Earlier months
--   without a known frozen baseline need a provenance label ... Create a 'Captured now' baseline from current data."
--   * The worker now also copies the current version of every month that closed before copies were kept, exactly as
--     it copies a new close, and marks it provenance = 'captured_later'. Nothing claims it is the month as it closed:
--     the list, the download's "Read me" and the Months page say "Captured <date>, after it closed".
--   * Earlier versions of a reopened month (before the latest reopening) are not rebuilt: their data has changed.
--   * Copies made at close keep provenance = 'as_closed'. Frozen copies still cannot change.
-- Append-only: existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.month_copies ADD COLUMN provenance text NOT NULL DEFAULT 'as_closed' CHECK (provenance IN ('as_closed', 'captured_later'));

DO $patch$
DECLARE spec text[]; specs text[][] := ARRAY[
  ARRAY['bm.month_copy_claim()',
        '     WHERE d.closed_at >= since AND d.closed_at >= (SELECT s.started_at',
        '     WHERE d.closed_at >= (SELECT s.started_at'],
  ARRAY['bm.month_copy_claim()',
        'closed_at, lease_token, lease_until)',
        'closed_at, lease_token, lease_until, provenance)'],
  ARRAY['bm.month_copy_claim()',
        'token, clock_timestamp() + interval ''10 minutes'')',
        'token, clock_timestamp() + interval ''10 minutes'', CASE WHEN r.closed_at < since THEN ''captured_later'' ELSE ''as_closed'' END)'],
  ARRAY['bm.month_copies_list(uuid,uuid,date)',
        '''missing'', k.missing, ''sha256'', k.sha256) ORDER BY k.version)',
        '''missing'', k.missing, ''sha256'', k.sha256, ''provenance'', k.provenance) ORDER BY k.version)'],
  ARRAY['bm.month_copy_read(uuid,uuid,date,integer)',
        '''sha256'', k.sha256, ''areas'', to_jsonb(k.areas),',
        '''sha256'', k.sha256, ''provenance'', k.provenance, ''areas'', to_jsonb(k.areas),'],
  ARRAY['bm.month_copy_brief(uuid,uuid,date,integer)',
        '''provisional'', k.provisional, ''missing'', k.missing)',
        '''provisional'', k.provisional, ''missing'', k.missing, ''provenance'', k.provenance)']];
  fn text; body text;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    fn := spec[1];
    body := pg_get_functiondef(fn::regprocedure);
    IF (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition: %', fn, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', fn);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
