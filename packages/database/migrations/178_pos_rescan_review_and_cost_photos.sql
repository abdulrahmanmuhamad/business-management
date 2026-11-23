-- Station fixes, batch 2 (owner, 23 Nov 2026; post-#190 audit finding FIN-05; canvas "PR 2: cost invoice photos and
-- POS pending review").
--
--   * POS rescans wait for review. When a day report or a till report is already accepted (read and saved or
--     fixed), a new upload no longer replaces it. The new scan is kept beside it as "pending": the accepted one
--     stays the current report, so the dashboard, reports, Cash, the accountant and QuickBooks keep its numbers.
--     The owner, a partner or a manager then chooses "Use the new scan" (it becomes the current report), "Keep the
--     one in use" (it stays in the history), or fixes the new scan's numbers (which also uses it). A newer upload
--     replaces a scan still pending. Anyone who may send the report may send a new scan of an accepted one; the
--     owner and the store's managers get a notice. A report not accepted yet (still open, or flagged) is replaced
--     at once, as before: nothing accepted is moved. "Accepted" is saved after reading, or fixed: a report a manager
--     typed in after the reader failed now also counts in the operational report and the dashboard.
--   * Printed date: nothing is blocked (owner, 23 Nov 2026). The reader gives the business day the printed period
--     covers (a report from 6:00 AM on the 21st to 5:56 AM on the 22nd is the 21st); the page only warns when it
--     differs from the business date, and the person can still save or retake the photos.
--   * Fuel delivery photos have a kind. "delivery": the delivery invoice the employee photographs when the truck
--     comes, seen by anyone who may view Fuel. "cost": the supplier's invoice with prices, added by the owner, a
--     partner or a manager on the invoice cost page; employees never see it (Fuel page, photo download). The cost
--     reader reads the cost photos when a delivery has any, else (older deliveries) its delivery photos. Photos
--     added before this change are all "delivery".
-- Append-only: earlier migrations are untouched; existing functions are patched at exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- POS: the pending scan ------------------------------------------------------------------------------------------

ALTER TABLE bm.pos_docs
  ADD COLUMN candidate text CHECK (candidate IS NULL OR candidate IN ('pending', 'used', 'kept_old', 'replaced')),
  ADD COLUMN candidate_for uuid,
  ADD COLUMN decided_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  ADD COLUMN decided_at timestamptz,
  ADD COLUMN decide_note text CHECK (decide_note IS NULL OR (length(decide_note) BETWEEN 1 AND 500 AND decide_note !~ '[[:cntrl:]]')),
  ADD CONSTRAINT pos_docs_pending_not_current CHECK (candidate IS DISTINCT FROM 'pending' OR NOT is_current);
CREATE UNIQUE INDEX pos_docs_pending_day ON bm.pos_docs (tenant_id, location_id, business_date) WHERE candidate = 'pending' AND kind = 'day';
CREATE UNIQUE INDEX pos_docs_pending_till ON bm.pos_docs (tenant_id, location_id, business_date, shift_position, register_no)
  WHERE candidate = 'pending' AND kind = 'till';
CREATE INDEX pos_docs_pending ON bm.pos_docs (tenant_id, location_id, submitted_at) WHERE candidate = 'pending';
CREATE INDEX pos_docs_pending_reading ON bm.pos_docs (submitted_at) WHERE read_state = 'reading' AND candidate = 'pending';

-- The same lock bm.pos_doc_submit takes for one report's place (a day, or a day's shift register).
CREATE FUNCTION bm.pos_slot_lock(d bm.pos_docs) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT pg_advisory_xact_lock(hashtextextended(CASE WHEN d.kind = 'day' THEN 'pos:' || d.location_id::text || ':day:' || d.business_date::text
    ELSE 'pos:' || d.location_id::text || ':till:' || d.business_date::text || ':' || d.shift_position || ':' || d.register_no END, 0))
$$;

-- A pending scan becomes the current report; the report it replaces stays in the history.
CREATE FUNCTION bm.pos_candidate_use(r bm.pos_docs, actor uuid, note text) RETURNS bm.pos_docs
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE result bm.pos_docs;
BEGIN
  UPDATE bm.pos_docs x SET is_current = false, replaced_at = clock_timestamp(), lease_token = NULL, lease_until = NULL, version = x.version + 1
   WHERE x.tenant_id = r.tenant_id AND x.location_id = r.location_id AND x.kind = r.kind AND x.business_date = r.business_date
     AND x.shift_position IS NOT DISTINCT FROM r.shift_position AND x.register_no IS NOT DISTINCT FROM r.register_no AND x.is_current;
  UPDATE bm.pos_docs x SET is_current = true, candidate = 'used', decided_by = actor, decided_at = clock_timestamp(),
      decide_note = NULLIF(btrim(COALESCE(note, '')), ''),
      review = CASE WHEN x.review = 'open' THEN 'saved' ELSE x.review END,
      reviewed_by = COALESCE(x.reviewed_by, actor), reviewed_at = COALESCE(x.reviewed_at, clock_timestamp()), version = x.version + 1
   WHERE x.tenant_id = r.tenant_id AND x.id = r.id RETURNING * INTO result;
  RETURN result;
END $$;

-- "Use the new scan" or "Keep the one in use": the owner, partners and the store's managers.
CREATE FUNCTION bm.pos_doc_decide(session_id uuid, loc uuid, doc uuid, action text, note text, expected integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; r bm.pos_docs%ROWTYPE; clean_note text := NULLIF(btrim(COALESCE(note, '')), '');
BEGIN
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  IF action NOT IN ('use', 'keep') OR expected IS NULL OR clean_note IS NOT NULL AND (length(clean_note) > 500 OR clean_note ~ '[[:cntrl:]]') THEN
    RAISE EXCEPTION 'Invalid POS review' USING ERRCODE = 'BM422';
  END IF;
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only managers and owners choose the scan' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc;
  IF NOT FOUND THEN RAISE EXCEPTION 'POS report not found' USING ERRCODE = 'BM404', CONSTRAINT = 'pos_doc'; END IF;
  PERFORM bm.pos_slot_lock(r);
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.id = doc FOR UPDATE;
  IF r.candidate IS DISTINCT FROM 'pending' OR r.version <> expected THEN
    RAISE EXCEPTION 'This report changed. Refresh and try again.' USING ERRCODE = 'BM409', CONSTRAINT = 'pos_doc_version';
  END IF;
  IF action = 'use' THEN
    IF r.read_state <> 'read' THEN RAISE EXCEPTION 'The numbers are not read yet. Fix them instead.' USING ERRCODE = 'BM422', CONSTRAINT = 'pos_not_read'; END IF;
    r := bm.pos_candidate_use(r, ctx.actor_id, clean_note);
    PERFORM bm.pos_till_alert(r, ctx.membership_id);
  ELSE
    UPDATE bm.pos_docs x SET candidate = 'kept_old', decided_by = ctx.actor_id, decided_at = clock_timestamp(), decide_note = clean_note,
        lease_token = NULL, lease_until = NULL, version = x.version + 1
     WHERE x.tenant_id = r.tenant_id AND x.id = r.id RETURNING * INTO r;
  END IF;
  PERFORM bm.pos_audit(ctx.tenant_id, loc, ctx.actor_id, CASE WHEN action = 'use' THEN 'pos.doc.scan_used' ELSE 'pos.doc.scan_kept_old' END,
    r.id, r.version, jsonb_build_object('kind', r.kind, 'business_date', r.business_date, 'replaces', r.candidate_for, 'note', clean_note));
  RETURN bm.pos_doc_json(r, ctx.actor_id, true);
END $$;

-- Accepted = saved after reading, or fixed by a manager or owner. A report the reader could not read and a manager
-- typed in (fixed) counts too: the accountant, period sums and QuickBooks already counted it; the operational
-- report and the dashboard (migration 175) did not.
CREATE OR REPLACE FUNCTION bm.pos_day_state(t uuid, loc uuid, day_date date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((
    SELECT jsonb_build_object('doc_id', x.id, 'version', x.version, 'receipt', 'received', 'review', x.review,
             'submitted_at', x.submitted_at,
             'accepted', x.review = 'fixed' OR x.read_state = 'read' AND x.review = 'saved',
             'values', CASE WHEN x.review = 'fixed' OR x.read_state = 'read' AND x.review = 'saved' THEN COALESCE(x.fixed_values, x.read_values) END)
      FROM bm.pos_docs x
     WHERE x.tenant_id = t AND x.location_id = loc AND x.kind = 'day' AND x.is_current AND x.business_date = day_date),
    jsonb_build_object('receipt', 'missing'))
$$;

-- Every report the POS functions return also says whether it is the current one and, for a new scan, its state.
CREATE OR REPLACE FUNCTION bm.pos_doc_json(d bm.pos_docs, viewer uuid, full_view boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.pos_hide_pay(bm.pos_doc_json_raw(d, viewer, full_view), bm.pos_viewer_pay_ok(d.tenant_id, viewer, d.location_id))
    || jsonb_build_object('current', d.is_current, 'candidate', d.candidate,
      'decided_by', CASE WHEN d.decided_by IS NULL THEN NULL ELSE bm.pos_user_name(d.decided_by) END,
      'decided_at', CASE WHEN d.decided_at IS NULL THEN NULL ELSE bm.operations_utc_text(d.decided_at) END,
      'decide_note', d.decide_note)
$$;

-- The POS page adds the pending scans: the date's day report and tills, and (managers and owners) every scan
-- still waiting at the store.
ALTER FUNCTION bm.pos_page(uuid, uuid, date) RENAME TO pos_page_base;
CREATE FUNCTION bm.pos_page(session_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE base jsonb; ctx record; day_duty boolean; till_date date;
BEGIN
  base := bm.pos_page_base(session_id, loc, d);
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  day_duty := COALESCE((base->>'can_day')::boolean, false);
  till_date := (base->>'till_date')::date;
  RETURN base || jsonb_build_object(
    'day_pending', (SELECT bm.pos_doc_json(x, ctx.actor_id, true) FROM bm.pos_docs x
      WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'day' AND x.business_date = d AND x.candidate = 'pending'
        AND (day_duty OR x.submitted_by = ctx.actor_id)),
    'tills_pending', COALESCE((SELECT jsonb_agg(bm.pos_doc_json(x, ctx.actor_id, ctx.manage) ORDER BY x.shift_position, x.register_no)
      FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.kind = 'till' AND x.business_date = till_date
        AND x.candidate = 'pending' AND (ctx.manage OR x.submitted_by = ctx.actor_id)), '[]'::jsonb),
    'waiting', CASE WHEN ctx.manage THEN COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind, 'business_date', x.business_date,
        'shift_label', x.shift_label, 'register_no', x.register_no, 'submitted_by', bm.pos_user_name(x.submitted_by),
        'submitted_at', bm.operations_utc_text(x.submitted_at)) ORDER BY x.business_date, x.submitted_at)
      FROM (SELECT * FROM bm.pos_docs y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.candidate = 'pending'
             ORDER BY y.business_date, y.submitted_at LIMIT 20) x), '[]'::jsonb) ELSE '[]'::jsonb END);
END $$;

DO $patch$
DECLARE original text; anchor text; fn text;
BEGIN
  -- Submit: a new scan of an accepted report waits beside it.
  original := pg_get_functiondef('bm.pos_doc_submit(uuid,uuid,jsonb,text)'::regprocedure);
  FOREACH anchor IN ARRAY ARRAY[
    'label text; i integer := 0;',
    '  IF old.id IS NOT NULL AND NOT ctx.manage THEN',
    '  IF old.id IS NOT NULL THEN
    UPDATE bm.pos_docs x SET is_current = false,',
    'submitted_by, submitted_membership, not_used, read_state, read_values, review, reviewed_by, reviewed_at, read_at)',
    'CASE WHEN unused THEN clock_timestamp() END)
  RETURNING * INTO r;',
    '  PERFORM bm.complete_operations_command(ctx.tenant_id, ctx.actor_id, ''pos.doc.submit'''] LOOP
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected pos_doc_submit definition: %', anchor;
    END IF;
  END LOOP;
  original := replace(original, 'label text; i integer := 0;', 'label text; i integer := 0; accepted boolean := false;');
  original := replace(original, '  IF old.id IS NOT NULL AND NOT ctx.manage THEN',
    '  accepted := old.id IS NOT NULL AND (old.review = ''fixed'' OR old.read_state = ''read'' AND old.review = ''saved'');
  -- A till stays with the employee who sent it: only they (or a manager or owner) send a new scan of it.
  IF accepted AND NOT ctx.manage AND k = ''till'' AND old.submitted_by <> ctx.actor_id THEN
    RAISE EXCEPTION ''Someone else already sent this report'' USING ERRCODE = ''BM409'', CONSTRAINT = ''pos_someone_else'';
  END IF;
  IF old.id IS NOT NULL AND NOT accepted AND NOT ctx.manage THEN');
  original := replace(original, '  IF old.id IS NOT NULL THEN
    UPDATE bm.pos_docs x SET is_current = false,',
    '  IF accepted THEN
    UPDATE bm.pos_docs x SET candidate = ''replaced'', replaced_at = clock_timestamp(), lease_token = NULL, lease_until = NULL, version = x.version + 1
     WHERE x.tenant_id = old.tenant_id AND x.location_id = old.location_id AND x.kind = old.kind AND x.business_date = old.business_date
       AND x.shift_position IS NOT DISTINCT FROM old.shift_position AND x.register_no IS NOT DISTINCT FROM old.register_no
       AND x.candidate = ''pending'';
  ELSIF old.id IS NOT NULL THEN
    UPDATE bm.pos_docs x SET is_current = false,');
  original := replace(original, 'submitted_by, submitted_membership, not_used, read_state, read_values, review, reviewed_by, reviewed_at, read_at)',
    'submitted_by, submitted_membership, not_used, read_state, read_values, review, reviewed_by, reviewed_at, read_at, is_current, candidate, candidate_for)');
  original := replace(original, 'CASE WHEN unused THEN clock_timestamp() END)
  RETURNING * INTO r;', 'CASE WHEN unused THEN clock_timestamp() END, NOT accepted, CASE WHEN accepted THEN ''pending'' END, CASE WHEN accepted THEN old.id END)
  RETURNING * INTO r;');
  original := replace(original, '  PERFORM bm.complete_operations_command(ctx.tenant_id, ctx.actor_id, ''pos.doc.submit''',
    '  IF accepted THEN
    PERFORM bm.notification_fanout(ctx.tenant_id, loc, ''pos-rescan:'' || r.id::text, NULL, ''pos_rescan'', ''pos_doc'', r.id,
      jsonb_build_object(''kind'', ''user'', ''id'', ctx.membership_id));
  END IF;
  PERFORM bm.complete_operations_command(ctx.tenant_id, ctx.actor_id, ''pos.doc.submit''');
  EXECUTE original;

  -- Fix: a pending scan can be fixed too, and fixing it uses it. The report's place is locked first, like a send.
  original := pg_get_functiondef('bm.pos_doc_fix(uuid,uuid,uuid,jsonb,integer,text)'::regprocedure);
  FOREACH anchor IN ARRAY ARRAY[
    '  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc FOR UPDATE;',
    'IF expected IS NULL OR NOT r.is_current OR r.version <> expected THEN',
    '  PERFORM bm.pos_till_alert(r, ctx.membership_id);'] LOOP
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected pos_doc_fix definition: %', anchor;
    END IF;
  END LOOP;
  original := replace(original, '  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc FOR UPDATE;',
    '  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc;
  IF FOUND THEN PERFORM bm.pos_slot_lock(r); END IF;
  SELECT * INTO r FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = doc FOR UPDATE;');
  original := replace(original, 'IF expected IS NULL OR NOT r.is_current OR r.version <> expected THEN',
    'IF expected IS NULL OR NOT (r.is_current OR r.candidate = ''pending'') OR r.version <> expected THEN');
  original := replace(original, '  PERFORM bm.pos_till_alert(r, ctx.membership_id);',
    '  IF r.candidate = ''pending'' THEN
    r := bm.pos_candidate_use(r, ctx.actor_id, note);
    PERFORM bm.pos_audit(ctx.tenant_id, loc, ctx.actor_id, ''pos.doc.scan_used'', r.id, r.version,
      jsonb_build_object(''kind'', r.kind, ''business_date'', r.business_date, ''replaces'', r.candidate_for, ''fixed'', true));
  END IF;
  PERFORM bm.pos_till_alert(r, ctx.membership_id);');
  EXECUTE original;

  -- The reader reads pending scans too.
  original := pg_get_functiondef('bm.pos_read_claim(integer)'::regprocedure);
  anchor := 'WHERE x.read_state = ''reading'' AND x.is_current AND';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pos_read_claim definition'; END IF;
  EXECUTE replace(original, anchor, 'WHERE x.read_state = ''reading'' AND (x.is_current OR x.candidate = ''pending'') AND');
  original := pg_get_functiondef('bm.pos_read_settle(uuid,uuid,jsonb)'::regprocedure);
  anchor := 'OR NOT r.is_current THEN RETURN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pos_read_settle definition'; END IF;
  EXECUTE replace(original, anchor, 'OR NOT (r.is_current OR r.candidate = ''pending'') THEN RETURN');
END $patch$;

-- The notice: "A new POS scan is waiting for review", while it is still waiting.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing','pos_rescan'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''pos_till_alert'' THEN ''A till is short or over''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''pos_rescan'' THEN ''A new POS scan is waiting for review''');

  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  anchor := ' IF n.kind IN(''pos_flag'',''pos_till_alert'') THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF n.kind=''pos_rescan'' THEN
  IF m.role NOT IN(''primary_owner'',''partner'') AND NOT (m.role=''manager'' AND bm.manager_runs_store(n.tenant_id,m.id,n.location_id,''operations'')) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM bm.pos_docs pd WHERE pd.tenant_id=n.tenant_id AND pd.id=n.target_id AND pd.location_id=n.location_id AND pd.candidate=''pending'');
 END IF;' || anchor);
END $patch$;

-- Fuel: delivery photos and cost photos -------------------------------------------------------------------------

ALTER TABLE bm.fuel_ledger_delivery_photos ADD COLUMN kind text NOT NULL DEFAULT 'delivery' CHECK (kind IN ('delivery', 'cost'));

-- Add a photo of either kind (owner, partner or manager). The 4-argument form adds a delivery photo.
CREATE FUNCTION bm.fuel_ledger_add_photo(session_id uuid, loc uuid, delivery uuid, photo uuid, photo_kind text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE result jsonb; record uuid;
BEGIN
  IF photo_kind IS NULL OR photo_kind NOT IN ('delivery', 'cost') THEN RAISE EXCEPTION 'invalid photo' USING ERRCODE = 'BM422'; END IF;
  result := bm.fuel_ledger_add_photo(session_id, loc, delivery, photo);
  record := (result->>'record_id')::uuid;
  IF photo_kind = 'cost' THEN
    UPDATE bm.fuel_ledger_delivery_photos p SET kind = 'cost' WHERE p.record_id = record AND p.evidence_id = photo AND p.location_id = loc;
  END IF;
  RETURN result;
END $$;

DO $patch$
DECLARE original text; anchor text;
BEGIN
  -- The Fuel page: employees get the delivery photos only; every photo says its kind.
  original := pg_get_functiondef('bm.fuel_ledger_read(uuid,uuid,date)'::regprocedure);
  anchor := '''photos'', COALESCE((SELECT jsonb_agg(jsonb_build_object(''id'', p.id, ''record_id'', p.record_id, ''evidence_id'', p.evidence_id,';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_ledger_read definition'; END IF;
  original := replace(original, anchor, anchor || ' ''kind'', p.kind,');
  anchor := 'WHERE p.tenant_id = ctx.tenant_id AND p.location_id = loc AND p.status = ''active''
       AND EXISTS';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_ledger_read definition (photos)'; END IF;
  EXECUTE replace(original, anchor, 'WHERE p.tenant_id = ctx.tenant_id AND p.location_id = loc AND p.status = ''active'' AND (ctx.manage OR p.kind = ''delivery'')
       AND EXISTS');

  -- The invoice cost page (owner, partners, managers): every photo says its kind.
  original := pg_get_functiondef('bm.fuel_invoice_read(uuid,uuid,uuid)'::regprocedure);
  anchor := 'jsonb_build_object(''id'', p.id, ''evidence_id'', p.evidence_id)';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_invoice_read definition'; END IF;
  EXECUTE replace(original, anchor, 'jsonb_build_object(''id'', p.id, ''evidence_id'', p.evidence_id, ''kind'', p.kind, ''added_by'', (SELECT u.name FROM bm_auth.users u WHERE u.id = p.added_by))');

  -- The cost reader reads the cost photos; a delivery with none (older ones) is read from its delivery photos.
  original := pg_get_functiondef('bm.fuel_invoice_read_claim(integer)'::regprocedure);
  anchor := 'WHERE p.tenant_id = r.tenant_id AND p.record_id = r.record_id AND p.status = ''active''), ''[]''::jsonb));';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_invoice_read_claim definition'; END IF;
  EXECUTE replace(original, anchor, 'WHERE p.tenant_id = r.tenant_id AND p.record_id = r.record_id AND p.status = ''active''
        AND (p.kind = ''cost'' OR NOT EXISTS (SELECT 1 FROM bm.fuel_ledger_delivery_photos q WHERE q.tenant_id = p.tenant_id
          AND q.record_id = p.record_id AND q.status = ''active'' AND q.kind = ''cost''))), ''[]''::jsonb));');

  -- Photo download: an employee opens a fuel photo only when it is a delivery photo.
  original := pg_get_functiondef('bm.get_entry_photo_record(uuid,uuid)'::regprocedure);
  anchor := 'SELECT 1 FROM bm.fuel_ledger_delivery_photos fuel WHERE fuel.tenant_id=context.tenant_id AND fuel.evidence_id=evidence.id
         AND fuel.status=''active''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected get_entry_photo_record definition'; END IF;
  EXECUTE replace(original, anchor, anchor || ' AND fuel.kind=''delivery''');

  -- A delivery keeps at least one delivery photo; cost photos can all be removed.
  original := pg_get_functiondef('bm.fuel_ledger_remove_photo(uuid,uuid,uuid)'::regprocedure);
  anchor := 'x.record_id = row.record_id AND x.status = ''active'') < 2 THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_ledger_remove_photo definition'; END IF;
  EXECUTE replace(original, anchor, 'x.record_id = row.record_id AND x.status = ''active'' AND x.kind = ''delivery'') < 2 AND row.kind = ''delivery'' THEN');
END $patch$;

-- Ownership and grants -----------------------------------------------------------------------------------------

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.pos_slot_lock(bm.pos_docs)', 'bm.pos_candidate_use(bm.pos_docs,uuid,text)', 'bm.pos_page_base(uuid,uuid,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.pos_doc_decide(uuid,uuid,uuid,text,text,integer)', 'bm.pos_page(uuid,uuid,date)',
                           'bm.fuel_ledger_add_photo(uuid,uuid,uuid,uuid,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  ALTER FUNCTION bm.pos_doc_json(bm.pos_docs, uuid, boolean) OWNER TO bm_queue_executor;
  ALTER FUNCTION bm.pos_day_state(uuid, uuid, date) OWNER TO bm_queue_executor;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
