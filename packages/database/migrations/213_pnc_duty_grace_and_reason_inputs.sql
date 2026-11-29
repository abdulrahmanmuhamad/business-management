-- PNC: a grace-period upload counts for its shift; a reason explains only the exact inputs it was written for
-- (post-#227 audit F05 and F06; UXN-01, UXN-06, FIN-E; plan W08).
--
-- F05. My Work looked for the person's receipt only between the shift's start (less an hour) and its end, while the
--      upload is accepted until the end plus the configured grace. A 22:10 upload for a 22:00 closer with 60 minutes'
--      grace stayed "To do" while it was being read or waiting for a manager. A receipt now counts for a shift when
--      that shift accepted it (pnc_candidates.shift_assignment_id), or when it was sent inside the same window the
--      upload accepts (start less grace before, or an hour, until end plus grace after). The receipt-day rule is
--      unchanged, so another day's receipt still does not count.
-- F06. A reason was matched on the receipt, its total and the sum of drops, so cancelling a drop and adding another of
--      the same amount (or a new revision with the same sum) left the old reason "explaining" the day.
--      bm.pnc_comparison(tenant, location, day) is a SHA-256 of the exact inputs: the saved receipt (id, version,
--      total), the cutoff and time zone, and every counted PNC drop (record, revision, amount) and transfer (id,
--      amount). The day read returns it; saving a reason requires the one the person saw (refused with
--      pnc_difference_changed when the inputs changed); the reason keeps it; and a reason explains the day only while
--      it still matches. Reasons saved before this migration have no comparison, so they show as written for an earlier
--      difference until saved again (their text and author are kept).

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.pnc_day_reasons ADD COLUMN comparison text CHECK (comparison IS NULL OR comparison ~ '^[0-9a-f]{64}$');

CREATE FUNCTION bm.pnc_comparison(t uuid, loc uuid, d date) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT encode(sha256(convert_to(concat_ws('|', 'v1', d::text, l.timezone, bm.pnc_cutoff(t, loc)::text,
    COALESCE((SELECT concat_ws(':', r.id, r.version, r.total_cents) FROM bm.pnc_receipts r
               WHERE r.tenant_id = t AND r.location_id = loc AND r.receipt_date = d AND r.state = 'saved'), 'no-receipt'),
    COALESCE((SELECT string_agg(x, ',' ORDER BY x) FROM (
      SELECT 'drop:' || s.operation_record_id || ':' || s.operation_revision_id || ':' || s.amount_minor_units AS x
        FROM bm.safe_drop_revisions s
        JOIN bm.operation_records h ON h.tenant_id = s.tenant_id AND h.id = s.operation_record_id
         AND h.current_revision_id = s.operation_revision_id AND h.current_state = 'active'
       WHERE s.tenant_id = t AND s.location_id = loc AND s.category = 'PNC Safe'
         AND bm.pnc_receipt_date(s.occurred_at, l.timezone, bm.pnc_cutoff(t, loc)) = d
      UNION ALL
      SELECT 'move:' || m.id || ':' || m.cents FROM bm.cash_movements m
       WHERE m.tenant_id = t AND m.to_location = loc AND m.to_type = 'pnc' AND m.state = 'active' AND m.pnc_date = d) z), 'no-drops')
  ), 'UTF8')), 'hex')
    FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc
$$;
ALTER FUNCTION bm.pnc_comparison(uuid, uuid, date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_comparison(uuid, uuid, date) FROM PUBLIC;

CREATE OR REPLACE FUNCTION bm.pnc_reason_fits(t uuid, loc uuid, d date) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.pnc_day_reasons x
    WHERE x.tenant_id = t AND x.location_id = loc AND x.receipt_date = d
      AND x.comparison IS NOT NULL AND x.comparison = bm.pnc_comparison(t, loc, d))
$$;

-- Saving a reason needs the comparison the person saw.
CREATE FUNCTION bm.pnc_reason_save(session_id uuid, loc uuid, d date, body text, expected integer, expected_difference bigint, expected_comparison text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; result jsonb; now_comparison text;
BEGIN
  SELECT * INTO ctx FROM bm.pnc_days_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'PNC unavailable' USING ERRCODE = 'BM404'; END IF;
  IF expected_comparison IS NULL OR expected_comparison !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'PNC comparison required' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_difference_changed';
  END IF;
  -- The same lock receipts and the six-argument save take: nothing changes the day between the check and the save.
  PERFORM pg_advisory_xact_lock(hashtextextended('pnc-day:' || loc::text || ':' || d::text, 0));
  now_comparison := bm.pnc_comparison(ctx.tenant_id, loc, d);
  IF now_comparison IS DISTINCT FROM expected_comparison THEN
    RAISE EXCEPTION 'PNC inputs changed' USING ERRCODE = 'BM409', CONSTRAINT = 'pnc_difference_changed';
  END IF;
  result := bm.pnc_reason_save(session_id, loc, d, body, expected, expected_difference);
  UPDATE bm.pnc_day_reasons x SET comparison = now_comparison WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.receipt_date = d;
  RETURN result;
END $$;
ALTER FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint, text) TO bm_app;
-- The web uses only the form that carries the comparison.
REVOKE EXECUTE ON FUNCTION bm.pnc_reason_save(uuid, uuid, date, text, integer, bigint) FROM bm_app;

DO $patch$
DECLARE body text; spec text[]; n integer; specs text[] := ARRAY[
  ['bm.my_work(uuid,uuid)',
   $a$             AND x.submitted_at >= sh.starts_at - interval '1 hour' AND x.submitted_at < sh.ends_at AND x.state NOT IN ('replaced', 'saved', 'duplicate')$a$,
   $a$             AND (EXISTS (SELECT 1 FROM bm.pnc_candidates c WHERE c.tenant_id = x.tenant_id AND c.id = x.candidate_id AND c.shift_assignment_id = sh.id)
                  OR (x.submitted_at >= LEAST(sh.starts_at - interval '1 hour', sh.starts_at - sh.grace_before * interval '1 second')
                      AND x.submitted_at < sh.ends_at + sh.grace_after * interval '1 second'))
             AND x.state NOT IN ('replaced', 'saved', 'duplicate')$a$],
  ['bm.pnc_day_read(uuid,uuid,uuid,date)',
   $a$  RETURN jsonb_build_object('date', d, 'today', ctx.today,$a$,
   $a$  RETURN jsonb_build_object('date', d, 'today', ctx.today, 'comparison', bm.pnc_comparison(ctx.tenant_id, loc, d),$a$]];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches)', spec[1], n; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
