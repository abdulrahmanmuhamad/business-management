-- Cash retries are bound to exactly what was sent (audit FIN-F, 27 Nov 2026).
--
--   Migration 185 compared a repeated request with the saved movement, but a pickup's submitted time and its "whole
--   balance" choice are not kept as sent on the movement, so a repeat with a corrected date or the other "whole"
--   choice was answered "saved" and the change was quietly dropped. Now each pickup, weekend conversion and transfer
--   keeps the exact inputs it was sent with (the time as submitted, NULL when the server chose it), in the same
--   transaction as the movement. A repeat must match them exactly; anything else is refused ("cash_request_reused").
--   Requests saved before this migration have no stored inputs and keep the 185 check: their original inputs were
--   never kept, so none are invented.
-- Append-only: earlier migrations are untouched; existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.cash_requests (
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  sent jsonb NOT NULL,
  saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, request_id)
);
ALTER TABLE bm.cash_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.cash_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.cash_requests TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.cash_requests FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT ON bm.cash_requests TO bm_queue_executor;

-- True when this request was already saved with exactly these inputs; refuses one saved with other inputs or by
-- someone else. Older requests (no stored inputs) fall back to the 185 comparison with the movement.
CREATE FUNCTION bm.cash_repeat_exact(t uuid, request uuid, actor uuid, sent jsonb, legacy jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE q bm.cash_requests%ROWTYPE;
BEGIN
  IF request IS NULL THEN RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount'; END IF;
  SELECT * INTO q FROM bm.cash_requests x WHERE x.tenant_id = t AND x.request_id = request;
  IF NOT FOUND THEN RETURN bm.cash_repeat(t, request, actor, legacy); END IF;
  IF q.actor_id IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Used' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_version'; END IF;
  IF q.sent IS DISTINCT FROM sent THEN RAISE EXCEPTION 'Different request' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_request_reused'; END IF;
  RETURN true;
END $function$;
ALTER FUNCTION bm.cash_repeat_exact(uuid, uuid, uuid, jsonb, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.cash_repeat_exact(uuid, uuid, uuid, jsonb, jsonb) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE body text; item record; old_check text; new_check text; keep text; n integer;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.cash_pickup(uuid,uuid,uuid,text,bigint,boolean,timestamptz,text,uuid)',
      'jsonb_build_object(''kind'', ''pickup'', ''from_location'', loc, ''from_type'', money, ''cents'', amount, ''note'', v_note, ''evidence_id'', photo)',
      'jsonb_build_object(''kind'', ''pickup'', ''location'', loc, ''money'', money, ''amount'', amount, ''whole'', whole, ''at'', at_instant, ''note'', note, ''photo'', photo)',
      'PERFORM bm.cash_lock(loc, NULL);', 'RETURN bm.cash_read(session_id, loc);'),
    ('bm.cash_convert(uuid,uuid,uuid,text)',
      'jsonb_build_object(''kind'', ''convert'', ''from_location'', loc, ''note'', v_note)',
      'jsonb_build_object(''kind'', ''convert'', ''location'', loc, ''note'', note)',
      'PERFORM bm.cash_lock(loc, NULL);', 'RETURN bm.cash_read(session_id, loc);'),
    ('bm.cash_transfer(uuid,uuid,uuid,text,uuid,uuid,text,uuid,bigint,date,text,uuid)',
      'jsonb_build_object(''kind'', ''transfer'', ''from_location'', fl, ''from_type'', from_money, ''from_bank'', from_account, ''to_location'', tl, ''to_type'', to_money, ''to_bank'', to_account, ''cents'', amount, ''occurred_on'', d, ''note'', v_note, ''evidence_id'', photo)',
      'jsonb_build_object(''kind'', ''transfer'', ''from_location'', from_loc, ''from_money'', from_money, ''from_account'', from_account, ''to_location'', to_loc, ''to_money'', to_money, ''to_account'', to_account, ''amount'', amount, ''date'', d, ''note'', note, ''photo'', photo)',
      'PERFORM bm.cash_lock(fl, tl);', 'RETURN jsonb_build_object(''status'', ''saved'', ''id'', request);')
  ) AS v(sig, legacy, sent, lock_line, replay) LOOP
    body := pg_get_functiondef(item.sig::regprocedure);
    old_check := 'IF bm.cash_repeat(s.tenant_id, request, s.actor_id, ' || item.legacy || ') THEN ' || item.replay || ' END IF;';
    new_check := 'IF bm.cash_repeat_exact(s.tenant_id, request, s.actor_id, ' || item.sent || ', ' || item.legacy || ') THEN ' || item.replay || ' END IF;';
    n := (length(body) - length(replace(body, old_check, ''))) / length(old_check);
    IF n <> 2 THEN RAISE EXCEPTION 'repeat checks in %: %', item.sig, n; END IF;
    -- After the lock the request is new: keep what was sent, in the same transaction as the movement.
    keep := item.lock_line || E'\n  ' || old_check;
    IF (length(body) - length(replace(body, keep, ''))) / length(keep) <> 1 THEN RAISE EXCEPTION 'lock anchor in %', item.sig; END IF;
    body := replace(body, keep, item.lock_line || E'\n  ' || new_check || E'\n  INSERT INTO bm.cash_requests (tenant_id, request_id, actor_id, sent) VALUES (s.tenant_id, request, s.actor_id, ' || item.sent || ');');
    body := replace(body, old_check, new_check);
    EXECUTE body;
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
