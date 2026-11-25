-- Station fixes PR 9 (owner, 25 Nov 2026; post-#190 audit FIN-02): cash retries are checked on the server.
--
--   A pickup, a weekend-to-PNC conversion or a transfer is sent with an id made by the page. Before, when the same id
--   came again from the same person, the server answered "saved" without looking at what was sent. So:
--     * a retry with different details (another amount, place or date) was answered "saved" and quietly dropped;
--     * two copies sent at the same moment could both pass the first check, and the second then failed with a
--       duplicate-key error instead of being answered as the repeat it was.
--   Now the repeat must match what was saved (kind, places, money types, bank accounts, amount, date, note, photo).
--   A match is answered as before; anything else is refused ("cash_request_reused") and nothing is saved. The check
--   runs again after the location lock, so a copy that waited for the lock is answered as a repeat.
--   The page (same PR) keeps one id per form until it is saved or its details change, so pressing Save again after a
--   lost connection is a repeat, not a second pickup.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.cash_repeat(t uuid, request uuid, actor uuid, want jsonb) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE m bm.cash_movements%ROWTYPE; saved jsonb; k text;
BEGIN
  IF request IS NULL THEN RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount'; END IF;
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = t AND x.id = request;
  IF NOT FOUND THEN RETURN false; END IF;
  IF m.created_by IS DISTINCT FROM actor THEN RAISE EXCEPTION 'Used' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_version'; END IF;
  saved := to_jsonb(m);
  FOR k IN SELECT jsonb_object_keys(want) LOOP
    IF (saved -> k) IS DISTINCT FROM (want -> k) THEN
      RAISE EXCEPTION 'Different request' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_request_reused';
    END IF;
  END LOOP;
  RETURN true;
END $function$;
ALTER FUNCTION bm.cash_repeat(uuid, uuid, uuid, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.cash_repeat(uuid, uuid, uuid, jsonb) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE body text; fn regprocedure; want text; old_repeat text; new_repeat text; old_lock text;
  pick text := 'IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN RETURN bm.cash_read(session_id, loc); END IF;';
  tr text := E'IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN\n    RETURN jsonb_build_object(''status'', ''saved'', ''id'', request);\n  END IF;';
  item record;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.cash_pickup(uuid,uuid,uuid,text,bigint,boolean,timestamptz,text,uuid)',
      'jsonb_build_object(''kind'', ''pickup'', ''from_location'', loc, ''from_type'', money, ''cents'', amount, ''note'', v_note, ''evidence_id'', photo)',
      'PERFORM bm.cash_lock(loc, NULL);', 'RETURN bm.cash_read(session_id, loc);', 'p'),
    ('bm.cash_convert(uuid,uuid,uuid,text)',
      'jsonb_build_object(''kind'', ''convert'', ''from_location'', loc, ''note'', v_note)',
      'PERFORM bm.cash_lock(loc, NULL);', 'RETURN bm.cash_read(session_id, loc);', 'p'),
    ('bm.cash_transfer(uuid,uuid,uuid,text,uuid,uuid,text,uuid,bigint,date,text,uuid)',
      'jsonb_build_object(''kind'', ''transfer'', ''from_location'', fl, ''from_type'', from_money, ''from_bank'', from_account, ''to_location'', tl, ''to_type'', to_money, ''to_bank'', to_account, ''cents'', amount, ''occurred_on'', d, ''note'', v_note, ''evidence_id'', photo)',
      'PERFORM bm.cash_lock(fl, tl);', 'RETURN jsonb_build_object(''status'', ''saved'', ''id'', request);', 't')
  ) AS v(sig, fingerprint, lock_line, replay, shape) LOOP
    fn := item.sig::regprocedure;
    body := pg_get_functiondef(fn);
    old_repeat := CASE item.shape WHEN 'p' THEN pick ELSE tr END;
    IF (length(body) - length(replace(body, old_repeat, ''))) / length(old_repeat) <> 1 THEN RAISE EXCEPTION 'repeat anchor in %', item.sig; END IF;
    IF (length(body) - length(replace(body, item.lock_line, ''))) / length(item.lock_line) <> 1 THEN RAISE EXCEPTION 'lock anchor in %', item.sig; END IF;
    new_repeat := 'IF bm.cash_repeat(s.tenant_id, request, s.actor_id, ' || item.fingerprint || ') THEN ' || item.replay || ' END IF;';
    body := replace(body, old_repeat, new_repeat);
    -- Again after the lock: a copy that waited for the first one is answered as the repeat it is.
    body := replace(body, item.lock_line, item.lock_line || E'\n  ' || new_repeat);
    EXECUTE body;
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
