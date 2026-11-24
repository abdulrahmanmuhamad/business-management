-- Notices, batch 6 (owner, 23 Nov 2026; Codex post-#192 audit NTF-01 and NTF-02).
--
--   * A notice that asks for work is "done" once the work is done, and stays in the inbox as done instead of
--     disappearing: a POS report due or missing (the report is in), an owner confirmation (decided), a delivery's
--     invoice cost (entered), a new POS scan (decided), a flagged POS report (fixed or replaced), a till short or
--     over (fixed within the alert amount, or replaced), a PNC difference (the drops match or a reason was given, or
--     the receipt was replaced) and a PNC receipt sent for typing (saved). Done notices don't count as unread or
--     as needing action, and they are no longer pushed or emailed.
--     Before: some of these vanished from the inbox once done, and a manager's "POS report missing" never cleared.
--   * bm.notification_visible: who may see a notice (the old rule, minus "is it still waiting"). bm.notification_allowed
--     keeps its meaning for counts and delivery: visible and not done.
--   * bm.notification_page: the inbox with a filter (all, unread, needs action) and both counts.
--   * bm.notification_mark: mark every unread notice read in one go (up to 500, the ones shown when the inbox was
--     opened), or mark given notices read or unread again (Undo). Each read now keeps its time (read_at).
--   * The daily Void summary is no longer made for a store on the new POS reports, which have no Void figure.
--     Earlier summaries stay.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.notification_inbox ADD COLUMN read_at timestamptz;

CREATE FUNCTION bm.notification_action_kinds() RETURNS text[]
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT ARRAY['owner_confirmation', 'pos_report_due', 'pos_report_missing', 'pos_flag', 'pos_till_alert', 'pos_rescan',
               'fuel_invoice_missing', 'pnc_issue', 'pnc_receipt_check']
$$;

CREATE FUNCTION bm.notification_done(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE rr record; d bm.pos_docs%ROWTYPE; r bm.pnc_receipts%ROWTYPE; limit_cents bigint; amount bigint;
BEGIN
  PERFORM set_config('app.tenant_id', n.tenant_id::text, true);
  IF n.kind IN ('pos_report_due', 'pos_report_missing') THEN
    SELECT * INTO rr FROM bm.pos_report_reminders x WHERE x.tenant_id = n.tenant_id AND x.id = n.target_id;
    RETURN FOUND AND bm.pos_report_in(rr.tenant_id, rr.location_id, rr.business_date);
  ELSIF n.kind = 'owner_confirmation' THEN
    RETURN NOT EXISTS (SELECT 1 FROM bm.owner_confirmations c WHERE c.tenant_id = n.tenant_id AND c.id = n.target_id AND c.status = 'pending');
  ELSIF n.kind = 'fuel_invoice_missing' THEN
    RETURN NOT EXISTS (SELECT 1 FROM bm.fuel_delivery_invoices fi WHERE fi.tenant_id = n.tenant_id AND fi.record_id = n.target_id
      AND fi.location_id = n.location_id AND fi.cost_state = 'missing');
  ELSIF n.kind IN ('pos_rescan', 'pos_flag', 'pos_till_alert') THEN
    SELECT * INTO d FROM bm.pos_docs x WHERE x.tenant_id = n.tenant_id AND x.id = n.target_id;
    IF NOT FOUND THEN RETURN true; END IF;
    IF n.kind = 'pos_rescan' THEN RETURN d.candidate IS DISTINCT FROM 'pending'; END IF;
    IF NOT d.is_current THEN RETURN true; END IF;
    IF n.kind = 'pos_flag' THEN RETURN d.review <> 'flagged'; END IF;
    SELECT s.alert_minor_units INTO limit_cents FROM bm.pos_settings s WHERE s.tenant_id = d.tenant_id AND s.location_id = d.location_id;
    amount := (COALESCE(d.fixed_values, d.read_values)->>'short_over')::bigint;
    RETURN d.review <> 'flagged' AND (limit_cents IS NULL OR amount IS NULL OR abs(amount) <= limit_cents);
  ELSIF n.kind IN ('pnc_issue', 'pnc_receipt_check') AND n.target_type = 'pnc_receipt' THEN
    SELECT * INTO r FROM bm.pnc_receipts x WHERE x.tenant_id = n.tenant_id AND x.id = n.target_id;
    IF NOT FOUND THEN RETURN true; END IF;
    IF n.kind = 'pnc_receipt_check' THEN RETURN bm.pnc_receipt_state(r) <> 'sent'; END IF;
    RETURN r.state <> 'saved' OR bm.pnc_receipt_drops(r) = r.total_cents
      OR EXISTS (SELECT 1 FROM bm.pnc_day_reasons x WHERE x.tenant_id = r.tenant_id AND x.location_id = r.location_id AND x.receipt_date = r.receipt_date);
  END IF;
  RETURN false;
END $$;

-- A store on the new POS reports (set up, or any report sent): no Void figure there, so no new Void summary.
CREATE FUNCTION bm.notification_void_on_new_pos(t uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.pos_settings ps WHERE ps.tenant_id = t AND ps.location_id = loc)
      OR EXISTS (SELECT 1 FROM bm.pos_docs pd WHERE pd.tenant_id = t AND pd.location_id = loc)
$$;

DO $patch$
DECLARE original text; anchor text; replacement text; pairs text[][]; i integer;
BEGIN
  -- Who may see a notice: today's rule without the "still waiting" parts.
  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  pairs := ARRAY[
    ARRAY['FUNCTION bm.notification_allowed(n bm.notification_inbox)', 'FUNCTION bm.notification_visible(n bm.notification_inbox)'],
    ARRAY['AND e.employee_membership_id=m.id AND NOT bm.pos_report_in(rr.tenant_id,rr.location_id,rr.business_date));', 'AND e.employee_membership_id=m.id);'],
    ARRAY['WHERE c.tenant_id=n.tenant_id AND c.id=n.target_id AND c.status=''pending'');', 'WHERE c.tenant_id=n.tenant_id AND c.id=n.target_id);'],
    ARRAY['    AND fi.cost_state=''missing'');', '    );'],
    ARRAY['AND pd.location_id=n.location_id AND pd.candidate=''pending'');', 'AND pd.location_id=n.location_id);'],
    ARRAY['AND pd.location_id=n.location_id AND pd.is_current
    AND (n.kind=''pos_till_alert'' OR pd.review=''flagged''));', 'AND pd.location_id=n.location_id);']];
  FOR i IN 1 .. array_length(pairs, 1) LOOP
    anchor := pairs[i][1]; replacement := pairs[i][2];
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_allowed definition (%)', i; END IF;
    original := replace(original, anchor, replacement);
  END LOOP;
  EXECUTE original;

  -- The inbox detail: shown while visible (done ones too), saves when it was read, says whether it is done.
  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF (length(original) - length(replace(original, 'bm.notification_allowed(n)', ''))) / length('bm.notification_allowed(n)') <> 2
     OR position(' RETURN result;
END' IN original) = 0 OR position('SET read=read_state WHERE' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  original := replace(original, 'bm.notification_allowed(n)', 'bm.notification_visible(n)');
  original := replace(original, 'SET read=read_state WHERE', 'SET read=read_state,read_at=CASE WHEN read_state THEN clock_timestamp() END WHERE');
  original := replace(original, ' RETURN result;
END', ' RETURN result||jsonb_build_object(''done'',bm.notification_done(n),''action'',n.kind=ANY(bm.notification_action_kinds()));
END');
  EXECUTE original;

  -- No new Void summary for a store on the new POS reports (no Void figure there). Earlier ones stay.
  original := pg_get_functiondef('bm.notification_schedule_void()'::regprocedure);
  anchor := ' DELETE FROM bm.notification_void_dirty WHERE tenant_id=dirty.tenant_id AND business_day_id=dirty.business_day_id;';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_schedule_void definition'; END IF;
  EXECUTE replace(original, anchor, anchor || '
 IF r.id IS NULL AND bm.notification_void_on_new_pos(day.tenant_id,day.location_id) THEN
  RETURN jsonb_build_object(''status'',''processed'');
 END IF;');
END $patch$;

-- Counts and delivery keep the old meaning: visible and not done.
CREATE OR REPLACE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  RETURN bm.notification_visible(n) AND NOT bm.notification_done(n);
END $$;

CREATE FUNCTION bm.notification_page(sid uuid, after_id uuid, page_snapshot bigint, page_limit integer, page_filter text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; n bm.notification_inbox%ROWTYPE; items jsonb := '[]'; watermark bigint; last_sequence bigint; last_id uuid;
  more boolean := false; unread integer; waiting integer; actions text[] := bm.notification_action_kinds(); done boolean;
BEGIN
  IF page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'Invalid limit' USING ERRCODE = 'BM422'; END IF;
  IF page_filter IS NULL OR page_filter NOT IN ('all', 'unread', 'action') THEN RAISE EXCEPTION 'Invalid filter' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.notification_context(sid);
  SELECT COALESCE(max(sequence), 0) INTO watermark FROM bm.notification_inbox WHERE tenant_id = ctx.tenant_id AND recipient_id = ctx.membership_id;
  watermark := COALESCE(page_snapshot, watermark);
  IF watermark < 0 THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE = 'BM422'; END IF;
  IF after_id IS NOT NULL THEN
    SELECT sequence INTO last_sequence FROM bm.notification_inbox WHERE tenant_id = ctx.tenant_id AND recipient_id = ctx.membership_id AND id = after_id AND sequence <= watermark;
    IF NOT FOUND THEN RAISE EXCEPTION 'Invalid cursor' USING ERRCODE = 'BM422'; END IF;
  END IF;
  FOR n IN SELECT * FROM bm.notification_inbox i WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id
    AND i.sequence <= watermark AND (last_sequence IS NULL OR i.sequence < last_sequence)
    AND (page_filter = 'all' OR page_filter = 'unread' AND NOT i.read OR page_filter = 'action' AND i.kind = ANY (actions))
    AND bm.notification_visible(i)
    ORDER BY i.sequence DESC LIMIT 500 LOOP
    done := bm.notification_done(n);
    CONTINUE WHEN page_filter <> 'all' AND done;
    IF jsonb_array_length(items) = page_limit THEN more := true; EXIT; END IF;
    items := items || jsonb_build_array(bm.notification_project(n) || jsonb_build_object('done', done, 'action', n.kind = ANY (actions)));
    last_id := n.id;
  END LOOP;
  SELECT count(*) INTO unread FROM (SELECT 1 FROM bm.notification_inbox i WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id
    AND NOT i.read AND bm.notification_allowed(i) LIMIT 100) x;
  SELECT count(*) INTO waiting FROM (SELECT 1 FROM bm.notification_inbox i WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id
    AND i.kind = ANY (actions) AND bm.notification_allowed(i) LIMIT 100) x;
  RETURN jsonb_build_object('items', items, 'next_id', CASE WHEN more THEN last_id ELSE NULL END, 'snapshot', watermark::text,
    'unread_count', unread, 'unread_capped', unread = 100, 'action_count', waiting, 'action_capped', waiting = 100);
END $$;

-- Mark all read (ids NULL: every unread notice up to the inbox's snapshot, at most 500) or the given ones (Undo).
CREATE FUNCTION bm.notification_mark(sid uuid, ids uuid[], up_to bigint, read_state boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; changed uuid[];
BEGIN
  IF read_state IS NULL OR (ids IS NULL) = (up_to IS NULL) OR cardinality(ids) > 500 OR (ids IS NULL AND NOT read_state) THEN
    RAISE EXCEPTION 'Invalid mark' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.notification_context(sid);
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox:' || ctx.membership_id::text, 0));
  WITH target AS (
    SELECT i.tenant_id, i.id FROM bm.notification_inbox i
     WHERE i.tenant_id = ctx.tenant_id AND i.recipient_id = ctx.membership_id AND i.read <> read_state
       AND (ids IS NULL AND i.sequence <= up_to OR i.id = ANY (ids)) AND bm.notification_visible(i)
     ORDER BY i.sequence DESC LIMIT 500 FOR UPDATE),
  marked AS (
    UPDATE bm.notification_inbox i SET read = read_state, read_at = CASE WHEN read_state THEN clock_timestamp() END
      FROM target WHERE i.tenant_id = target.tenant_id AND i.id = target.id RETURNING i.id)
  SELECT COALESCE(array_agg(id), '{}') INTO changed FROM marked;
  RETURN jsonb_build_object('ids', to_jsonb(changed), 'read', read_state);
END $$;

DO $own$
BEGIN
  ALTER FUNCTION bm.notification_action_kinds() OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_action_kinds() FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.notification_void_on_new_pos(uuid, uuid) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_void_on_new_pos(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.notification_done(bm.notification_inbox) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_done(bm.notification_inbox) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.notification_visible(bm.notification_inbox) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_visible(bm.notification_inbox) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.notification_page(uuid, uuid, bigint, integer, text) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_page(uuid, uuid, bigint, integer, text) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.notification_page(uuid, uuid, bigint, integer, text) TO bm_app;
  ALTER FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.notification_mark(uuid, uuid[], bigint, boolean) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
