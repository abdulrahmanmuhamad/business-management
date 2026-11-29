-- A repeated cash request answers with its own saved receipt (post-#227 audit, FIN-F remainder; plan W13).
--
--   Migration 197 made a repeat match exactly what was sent, but a repeated pickup or weekend conversion answered with
--   the cash page as it is now (bm.cash_read), so a repeat after other changes looked like a different result.
--   * A new pickup or conversion now saves its receipt (what was saved: request, kind, location, money, amount, date
--     and time recorded, response_format 1) on its cash_requests row, in the same transaction as the movement, and
--     returns it. The page then reads the current balances itself (the receipt has no balances).
--   * A repeat with exactly the same inputs, by the same person, still allowed now, returns that saved receipt.
--   * A request saved before this (no receipt kept) answers with a receipt marked provenance "legacy_replay" and the
--     time it was answered; nothing about the original answer is invented.
--   Transfers already answer with their saved id and are unchanged.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.cash_requests ADD COLUMN response jsonb, ADD COLUMN response_format smallint, ADD COLUMN completed_at timestamptz;
GRANT UPDATE (response, response_format, completed_at) ON bm.cash_requests TO bm_queue_executor;

-- The saved receipt of a request, or a marked "legacy" answer for one saved before receipts were kept.
CREATE FUNCTION bm.cash_saved_response(t uuid, request uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT q.response FROM bm.cash_requests q WHERE q.tenant_id = t AND q.request_id = request AND q.response IS NOT NULL),
    jsonb_build_object('status', 'saved', 'request_id', request, 'provenance', 'legacy_replay', 'answered_at', bm.operations_utc_text(clock_timestamp())))
$$;
ALTER FUNCTION bm.cash_saved_response(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.cash_saved_response(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

-- Keep a new request's receipt and return it.
CREATE FUNCTION bm.cash_keep_response(t uuid, request uuid, receipt jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE bm.cash_requests q SET response = receipt, response_format = 1, completed_at = clock_timestamp()
   WHERE q.tenant_id = t AND q.request_id = request AND q.response IS NULL;
  RETURN receipt;
END $$;
ALTER FUNCTION bm.cash_keep_response(uuid, uuid, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.cash_keep_response(uuid, uuid, jsonb) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE body text; item record; n integer;
BEGIN
  FOR item IN SELECT * FROM (VALUES
    ('bm.cash_pickup(uuid,uuid,uuid,text,bigint,boolean,timestamptz,text,uuid)',
     $r$jsonb_build_object('status', 'saved', 'request_id', request, 'kind', 'pickup', 'location', loc, 'money', money, 'amount_cents', amount,
       'occurred_at', bm.operations_utc_text(at_instant), 'recorded_at', bm.operations_utc_text(clock_timestamp()))$r$),
    ('bm.cash_convert(uuid,uuid,uuid,text)',
     $r$jsonb_build_object('status', 'saved', 'request_id', request, 'kind', 'convert', 'location', loc, 'amount_cents', bal, 'pnc_date', d,
       'recorded_at', bm.operations_utc_text(clock_timestamp()))$r$)
  ) AS v(sig, receipt) LOOP
    body := pg_get_functiondef(item.sig::regprocedure);
    n := (length(body) - length(replace(body, 'THEN RETURN bm.cash_read(session_id, loc); END IF;', ''))) / length('THEN RETURN bm.cash_read(session_id, loc); END IF;');
    IF n <> 2 THEN RAISE EXCEPTION 'repeat answers in %: %', item.sig, n; END IF;
    body := replace(body, 'THEN RETURN bm.cash_read(session_id, loc); END IF;', 'THEN RETURN bm.cash_saved_response(s.tenant_id, request); END IF;');
    IF (length(body) - length(replace(body, E'  RETURN bm.cash_read(session_id, loc);\nEND', ''))) / length(E'  RETURN bm.cash_read(session_id, loc);\nEND') <> 1 THEN
      RAISE EXCEPTION 'final answer in %', item.sig;
    END IF;
    body := replace(body, E'  RETURN bm.cash_read(session_id, loc);\nEND', E'  RETURN bm.cash_keep_response(s.tenant_id, request, ' || item.receipt || E');\nEND');
    EXECUTE body;
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', item.sig);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
