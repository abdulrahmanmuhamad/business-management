-- Delivery invoice cost (owner, 19 Nov 2026; claude/ACCOUNTANT-ROLE-DECISIONS-2026-11-19.md, canvas "DeliveryCost").
--
--   * At a station that buys and sells its fuel, every delivery record (one invoice, one or more grades) gets an invoice
--     cost: supplier, invoice number, due date, fuel lines (grade, gallons, price per gallon, amount), tax and fee lines
--     (name, gallons, rate, amount), the total and a note.
--   * The invoice photos the delivery already carries are read by the worker (Claude Haiku 5.5, like the POS day report)
--     and fill the lines. A manager or the owner fixes anything; the reading stays saved beside the fixed values.
--   * The lines must add up to the total. Fuel gallons are compared with the recorded delivery (shown, not enforced).
--   * The cost is not needed to save a delivery. When one is recorded, the station's managers and the owner get a
--     notice to upload the invoice and add the cost; until then the delivery shows "Cost missing". Adding a photo
--     later reads the invoice again.
--   * Commission stations have no delivery cost: no invoice row is made for them.
--   * The invoice is dated with its delivery, so a closed month locks it (bm.month_guard), and a fix while reopened is
--     in the accountant's email.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.fuel_delivery_invoices (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, record_id uuid NOT NULL,
  business_date date NOT NULL,
  cost_state text NOT NULL DEFAULT 'missing' CHECK (cost_state IN ('missing', 'saved')),
  supplier text CHECK (supplier IS NULL OR length(btrim(supplier)) BETWEEN 1 AND 120),
  invoice_number text CHECK (invoice_number IS NULL OR length(btrim(invoice_number)) BETWEEN 1 AND 60),
  due_date date,
  -- [{kind: 'fuel'|'tax', product (fuel), label (tax), gallons_e3, price_e6, amount_cents}]
  lines jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(lines) = 'array'),
  total_cents bigint CHECK (total_cents IS NULL OR total_cents BETWEEN 0 AND 100000000000),
  note text NOT NULL DEFAULT '' CHECK (length(note) <= 2000),
  -- What the reader found, kept as read (same shape, plus the printed total).
  read_state text NOT NULL DEFAULT 'none' CHECK (read_state IN ('none', 'reading', 'read', 'unreadable')),
  read jsonb,
  read_attempts integer NOT NULL DEFAULT 0,
  read_requested_at timestamptz,
  lease_token uuid, lease_until timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  saved_by uuid REFERENCES bm_auth.users(id), saved_at timestamptz,
  PRIMARY KEY (tenant_id, record_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX fuel_delivery_invoices_month ON bm.fuel_delivery_invoices (tenant_id, location_id, business_date);
CREATE INDEX fuel_delivery_invoices_reading ON bm.fuel_delivery_invoices (read_requested_at) WHERE read_state = 'reading';

ALTER TABLE bm.fuel_delivery_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.fuel_delivery_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.fuel_delivery_invoices TO bm_queue_executor USING (true) WITH CHECK (true);
CREATE POLICY accountant_reader ON bm.fuel_delivery_invoices FOR SELECT TO bm_bootstrap_owner USING (true);
REVOKE ALL ON bm.fuel_delivery_invoices FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.fuel_delivery_invoices TO bm_queue_executor;
GRANT SELECT ON bm.fuel_delivery_invoices TO bm_bootstrap_owner;
CREATE TRIGGER month_guard BEFORE INSERT OR UPDATE OR DELETE ON bm.fuel_delivery_invoices
  FOR EACH ROW EXECUTE FUNCTION bm.month_guard('col:business_date', 'location_id', 'updated_by,created_by', 'fuel');

-- A delivery recorded at a buy-and-sell station opens its invoice ("Cost missing"), asks the reader to read its photos
-- and tells the station's managers and the owner. One invoice per delivery record.
CREATE FUNCTION bm.fuel_invoice_on_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE member uuid; made boolean := false;
BEGIN
  IF NEW.record_id IS NULL OR NEW.status <> 'active' OR bm.fuel_model_on(NEW.tenant_id, NEW.location_id, NEW.business_date) <> 'buy_sell' THEN
    RETURN NEW;
  END IF;
  INSERT INTO bm.fuel_delivery_invoices (tenant_id, location_id, record_id, business_date, read_state, read_requested_at, created_by, updated_by)
  VALUES (NEW.tenant_id, NEW.location_id, NEW.record_id, NEW.business_date, 'reading', clock_timestamp(), NEW.created_by, NEW.created_by)
  ON CONFLICT (tenant_id, record_id) DO NOTHING
  RETURNING true INTO made;
  IF made THEN
    SELECT t.id INTO member FROM bm.tenant_memberships t WHERE t.tenant_id = NEW.tenant_id AND t.user_id = NEW.created_by AND t.status = 'active' LIMIT 1;
    PERFORM bm.notification_fanout(NEW.tenant_id, NEW.location_id, 'fuel-invoice:' || NEW.record_id::text, NULL,
      'fuel_invoice_missing', 'fuel_invoice', NEW.record_id, jsonb_build_object('kind', 'user', 'id', member));
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fuel_invoice_on_delivery AFTER INSERT ON bm.fuel_ledger_deliveries
  FOR EACH ROW EXECUTE FUNCTION bm.fuel_invoice_on_delivery();

-- A photo added later (the invoice arrived) reads the invoice again while its cost is still missing.
CREATE FUNCTION bm.fuel_invoice_on_photo() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.status = 'active' THEN
    UPDATE bm.fuel_delivery_invoices x SET read_state = 'reading', read_attempts = 0, read_requested_at = clock_timestamp(),
        lease_token = NULL, lease_until = NULL
     WHERE x.tenant_id = NEW.tenant_id AND x.record_id = NEW.record_id AND x.cost_state = 'missing'
       AND x.read_state <> 'reading';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fuel_invoice_on_photo AFTER INSERT ON bm.fuel_ledger_delivery_photos
  FOR EACH ROW EXECUTE FUNCTION bm.fuel_invoice_on_photo();

-- Checks invoice lines and returns them normalised. Every number is a whole integer:
-- gallons × 1,000, price × 1,000,000 (dollars per gallon), amount in cents.
CREATE FUNCTION bm.fuel_invoice_lines_checked(t uuid, loc uuid, given jsonb) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE item jsonb; out jsonb := '[]'::jsonb; k text; n numeric; sold text[] := bm.fuel_ledger_sold_products(t, loc);
BEGIN
  IF given IS NULL OR jsonb_typeof(given) <> 'array' OR jsonb_array_length(given) > 30 THEN
    RAISE EXCEPTION 'invalid invoice lines' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_lines';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(given) LOOP
    IF jsonb_typeof(item) <> 'object' OR item->>'kind' NOT IN ('fuel', 'tax')
       OR (item->>'kind' = 'fuel' AND NOT COALESCE(item->>'product' = ANY(sold || ARRAY['regular', 'mid', 'premium', 'diesel']), false))
       OR (item->>'kind' = 'tax' AND (item->>'label' IS NULL OR length(btrim(item->>'label')) NOT BETWEEN 1 AND 80)) THEN
      RAISE EXCEPTION 'invalid invoice line' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_lines';
    END IF;
    FOREACH k IN ARRAY ARRAY['gallons_e3', 'price_e6', 'amount_cents'] LOOP
      IF item->k IS NOT NULL AND item->k <> 'null'::jsonb THEN
        IF jsonb_typeof(item->k) <> 'number' THEN RAISE EXCEPTION 'invalid invoice line' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_lines'; END IF;
        n := (item->>k)::numeric;
        IF n <> round(n) OR n < 0 OR n > 100000000000 THEN RAISE EXCEPTION 'invalid invoice line' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_lines'; END IF;
      END IF;
    END LOOP;
    IF item->'amount_cents' IS NULL OR item->'amount_cents' = 'null'::jsonb THEN
      RAISE EXCEPTION 'Each line needs its amount' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_amount';
    END IF;
    out := out || jsonb_build_array(jsonb_strip_nulls(jsonb_build_object('kind', item->>'kind',
      'product', CASE WHEN item->>'kind' = 'fuel' THEN item->>'product' END,
      'label', CASE WHEN item->>'kind' = 'tax' THEN btrim(item->>'label') END,
      'gallons_e3', (item->>'gallons_e3')::bigint, 'price_e6', (item->>'price_e6')::bigint, 'amount_cents', (item->>'amount_cents')::bigint)));
  END LOOP;
  RETURN out;
END $$;

-- The invoice page for one delivery record (owner, partner or a manager of the station).
CREATE FUNCTION bm.fuel_invoice_read(session_id uuid, loc uuid, record uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; inv bm.fuel_delivery_invoices; first_delivery bm.fuel_ledger_deliveries;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Fuel invoice unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO first_delivery FROM bm.fuel_ledger_deliveries d
   WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.record_id = record AND d.status = 'active' ORDER BY d.created_at LIMIT 1;
  IF NOT FOUND THEN RAISE EXCEPTION 'delivery not found' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO inv FROM bm.fuel_delivery_invoices x WHERE x.tenant_id = ctx.tenant_id AND x.record_id = record;
  RETURN jsonb_build_object(
    'record_id', record, 'location_name', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc),
    'business_date', first_delivery.business_date,
    'model', bm.fuel_model_on(ctx.tenant_id, loc, first_delivery.business_date),
    'can_manage', bm.fuel_ledger_can(session_id, loc),
    'closed', bm.month_is_closed(ctx.tenant_id, loc, first_delivery.business_date),
    'deliveries', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', d.id, 'product', d.product, 'gross', d.gross, 'net', d.net)
                     ORDER BY array_position(ARRAY['regular', 'mid', 'premium', 'diesel'], d.product)), '[]')
                     FROM bm.fuel_ledger_deliveries d WHERE d.tenant_id = ctx.tenant_id AND d.record_id = record AND d.status = 'active'),
    'photos', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'evidence_id', p.evidence_id) ORDER BY p.added_at), '[]')
                 FROM bm.fuel_ledger_delivery_photos p WHERE p.tenant_id = ctx.tenant_id AND p.record_id = record AND p.status = 'active'),
    'invoice', CASE WHEN inv.record_id IS NULL THEN NULL ELSE jsonb_build_object(
      'cost_state', inv.cost_state, 'supplier', inv.supplier, 'invoice_number', inv.invoice_number, 'due_date', inv.due_date,
      'lines', inv.lines, 'total_cents', inv.total_cents, 'note', inv.note, 'read_state', inv.read_state, 'read', inv.read,
      'version', inv.version, 'saved_by', (SELECT u.name FROM bm_auth.users u WHERE u.id = inv.saved_by), 'saved_at', inv.saved_at) END);
END $$;

-- Save the cost: { expected_version, supplier, invoice_number, due_date, lines, total_cents, note }.
-- The lines must add up to the total. A delivery recorded before this existed gets its invoice now.
CREATE FUNCTION bm.fuel_invoice_save(session_id uuid, loc uuid, record uuid, body jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; d date; inv bm.fuel_delivery_invoices; checked jsonb; total bigint; sum_cents bigint;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Fuel invoice unavailable' USING ERRCODE = 'BM404'; END IF;
  IF jsonb_typeof(body) <> 'object' THEN RAISE EXCEPTION 'invalid invoice' USING ERRCODE = 'BM422'; END IF;
  SELECT min(x.business_date) INTO d FROM bm.fuel_ledger_deliveries x
   WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.record_id = record AND x.status = 'active';
  IF d IS NULL THEN RAISE EXCEPTION 'delivery not found' USING ERRCODE = 'BM404'; END IF;
  IF bm.fuel_model_on(ctx.tenant_id, loc, d) <> 'buy_sell' THEN
    RAISE EXCEPTION 'This station earns a commission on that day: no delivery cost' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_commission';
  END IF;
  checked := bm.fuel_invoice_lines_checked(ctx.tenant_id, loc, body->'lines');
  IF jsonb_array_length(checked) = 0 THEN
    RAISE EXCEPTION 'Add at least one line' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_lines';
  END IF;
  SELECT sum((l->>'amount_cents')::bigint) INTO sum_cents FROM jsonb_array_elements(checked) l;
  total := (body->>'total_cents')::bigint;
  IF total IS DISTINCT FROM sum_cents THEN
    RAISE EXCEPTION 'The lines do not add up to the total' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_total';
  END IF;
  IF COALESCE(length(btrim(body->>'supplier')), 0) NOT BETWEEN 1 AND 120 OR COALESCE(length(btrim(body->>'invoice_number')), 0) NOT BETWEEN 1 AND 60
     OR length(COALESCE(body->>'note', '')) > 2000 THEN
    RAISE EXCEPTION 'Write the supplier and the invoice number' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_header';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-invoice:' || record::text, 169));
  SELECT * INTO inv FROM bm.fuel_delivery_invoices x WHERE x.tenant_id = ctx.tenant_id AND x.record_id = record FOR UPDATE;
  IF COALESCE(inv.version, 0) <> COALESCE((body->>'expected_version')::integer, -1) THEN
    RAISE EXCEPTION 'stale invoice' USING ERRCODE = 'BM409', CONSTRAINT = 'fuel_invoice_conflict';
  END IF;
  IF inv.record_id IS NULL THEN
    INSERT INTO bm.fuel_delivery_invoices (tenant_id, location_id, record_id, business_date, created_by, updated_by)
    VALUES (ctx.tenant_id, loc, record, d, ctx.actor_id, ctx.actor_id);
  END IF;
  UPDATE bm.fuel_delivery_invoices x SET cost_state = 'saved', supplier = btrim(body->>'supplier'), invoice_number = btrim(body->>'invoice_number'),
      due_date = (body->>'due_date')::date, lines = checked, total_cents = total, note = COALESCE(body->>'note', ''),
      -- A save ends a reading still waiting: what was typed wins.
      read_state = CASE WHEN x.read_state = 'reading' THEN 'none' ELSE x.read_state END, lease_token = NULL, lease_until = NULL,
      version = x.version + CASE WHEN inv.record_id IS NULL THEN 0 ELSE 1 END,
      updated_by = ctx.actor_id, updated_at = clock_timestamp(), saved_by = ctx.actor_id, saved_at = clock_timestamp()
   WHERE x.tenant_id = ctx.tenant_id AND x.record_id = record;
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'invoice_cost_saved', record,
    jsonb_build_object('total_cents', total, 'invoice_number', btrim(body->>'invoice_number')));
  RETURN bm.fuel_invoice_read(session_id, loc, record);
EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
  RAISE EXCEPTION 'invalid due date' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_invoice_header';
END $$;

-- The Fuel page: each delivery record's cost, for "Cost missing" and the invoice link (from..through).
CREATE FUNCTION bm.fuel_invoice_list(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid dates' USING ERRCODE = 'BM422';
  END IF;
  RETURN jsonb_build_object('can_manage', ctx.manage, 'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'record_id', r.record_id, 'business_date', r.business_date,
      'cost_state', COALESCE(x.cost_state, 'missing'), 'total_cents', x.total_cents, 'read_state', COALESCE(x.read_state, 'none'))
      ORDER BY r.business_date, r.record_id), '[]')
    FROM (SELECT d.record_id, min(d.business_date) business_date FROM bm.fuel_ledger_deliveries d
           WHERE d.tenant_id = ctx.tenant_id AND d.location_id = loc AND d.status = 'active' AND d.record_id IS NOT NULL
             AND d.business_date BETWEEN from_date AND through_date GROUP BY d.record_id) r
    LEFT JOIN bm.fuel_delivery_invoices x ON x.tenant_id = ctx.tenant_id AND x.record_id = r.record_id
   WHERE bm.fuel_model_on(ctx.tenant_id, loc, r.business_date) = 'buy_sell'));
END $$;

-- The worker reads invoices (like the POS day report): claim one, read its photos, settle or fail. Three tries.
CREATE FUNCTION bm.fuel_invoice_read_claim(lease_seconds integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r bm.fuel_delivery_invoices; token uuid := gen_random_uuid();
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  IF lease_seconds IS NULL OR lease_seconds NOT BETWEEN 10 AND 600 THEN RAISE EXCEPTION 'Invalid lease' USING ERRCODE = '22023'; END IF;
  SELECT * INTO r FROM bm.fuel_delivery_invoices x
   WHERE x.read_state = 'reading' AND x.read_attempts < 3 AND (x.lease_until IS NULL OR x.lease_until < clock_timestamp())
     AND x.read_requested_at > clock_timestamp() - interval '2 days'
   ORDER BY x.read_requested_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'idle'); END IF;
  UPDATE bm.fuel_delivery_invoices x SET read_attempts = x.read_attempts + 1, lease_token = token,
      lease_until = clock_timestamp() + lease_seconds * interval '1 second'
   WHERE x.tenant_id = r.tenant_id AND x.record_id = r.record_id;
  RETURN jsonb_build_object('status', 'claimed', 'record_id', r.record_id, 'tenant_id', r.tenant_id, 'token', token,
    'products', to_jsonb(bm.fuel_ledger_sold_products(r.tenant_id, r.location_id)),
    'photos', COALESCE((SELECT jsonb_agg(jsonb_build_object('evidence_id', v.evidence_id, 'evidence_version', v.object_version,
        'storage_key', v.storage_key, 'media_type', v.media_type, 'checksum_sha256', v.checksum_sha256, 'byte_size', v.byte_size::text,
        'provider_object_version', v.provider_object_version) ORDER BY p.added_at)
      FROM bm.fuel_ledger_delivery_photos p
      JOIN bm.evidence_objects e ON e.tenant_id = p.tenant_id AND e.id = p.evidence_id AND e.status = 'clean'
      JOIN bm.evidence_object_versions v ON v.tenant_id = e.tenant_id AND v.evidence_id = e.id AND v.storage_provider = 'local-private'
       AND v.object_version = (SELECT max(w.object_version) FROM bm.evidence_object_versions w WHERE w.tenant_id = e.tenant_id AND w.evidence_id = e.id)
      WHERE p.tenant_id = r.tenant_id AND p.record_id = r.record_id AND p.status = 'active'), '[]'::jsonb));
END $$;

-- The reading: { ok, supplier, invoice_number, due_date, total_cents, lines }. It fills the fields while nobody has
-- saved the cost yet; it is always kept as read.
CREATE FUNCTION bm.fuel_invoice_read_settle(record uuid, token uuid, answer jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r bm.fuel_delivery_invoices; got jsonb; due date;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO r FROM bm.fuel_delivery_invoices x WHERE x.record_id = record AND x.lease_token = token FOR UPDATE;
  IF NOT FOUND OR r.read_state <> 'reading' THEN RETURN jsonb_build_object('status', 'stale'); END IF;
  IF jsonb_typeof(answer) <> 'object' OR answer->>'ok' <> 'true' THEN
    UPDATE bm.fuel_delivery_invoices x SET read_state = 'unreadable', read = NULL, lease_token = NULL, lease_until = NULL
     WHERE x.tenant_id = r.tenant_id AND x.record_id = r.record_id;
    RETURN jsonb_build_object('status', 'unreadable');
  END IF;
  BEGIN got := bm.fuel_invoice_lines_checked(r.tenant_id, r.location_id, answer->'lines');
  EXCEPTION WHEN SQLSTATE 'BM422' THEN got := '[]'::jsonb; END;
  BEGIN due := (answer->>'due_date')::date; EXCEPTION WHEN OTHERS THEN due := NULL; END;
  UPDATE bm.fuel_delivery_invoices x SET read_state = 'read', lease_token = NULL, lease_until = NULL,
      read = jsonb_build_object('supplier', left(answer->>'supplier', 120), 'invoice_number', left(answer->>'invoice_number', 60),
        'due_date', due, 'total_cents', CASE WHEN jsonb_typeof(answer->'total_cents') = 'number' THEN (answer->>'total_cents')::bigint END, 'lines', got),
      supplier = CASE WHEN x.cost_state = 'missing' THEN NULLIF(btrim(left(answer->>'supplier', 120)), '') ELSE x.supplier END,
      invoice_number = CASE WHEN x.cost_state = 'missing' THEN NULLIF(btrim(left(answer->>'invoice_number', 60)), '') ELSE x.invoice_number END,
      due_date = CASE WHEN x.cost_state = 'missing' THEN due ELSE x.due_date END,
      lines = CASE WHEN x.cost_state = 'missing' THEN got ELSE x.lines END
   WHERE x.tenant_id = r.tenant_id AND x.record_id = r.record_id;
  RETURN jsonb_build_object('status', 'read');
END $$;

CREATE FUNCTION bm.fuel_invoice_read_fail(record uuid, token uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r bm.fuel_delivery_invoices;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO r FROM bm.fuel_delivery_invoices x WHERE x.record_id = record AND x.lease_token = token FOR UPDATE;
  IF NOT FOUND OR r.read_state <> 'reading' THEN RETURN jsonb_build_object('status', 'stale'); END IF;
  UPDATE bm.fuel_delivery_invoices x SET lease_token = NULL, lease_until = NULL,
      read_state = CASE WHEN x.read_attempts >= 3 THEN 'unreadable' ELSE 'reading' END
   WHERE x.tenant_id = r.tenant_id AND x.record_id = r.record_id;
  RETURN jsonb_build_object('status', 'failed');
END $$;

-- The notice: "Upload the invoice and add the cost", for the owner and the station's managers, while the cost is missing.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''pos_till_alert'' THEN ''A till is short or over''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''fuel_invoice_missing'' THEN ''A delivery needs its invoice cost''');

  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  anchor := ' IF n.kind IN(''pos_flag'',''pos_till_alert'') THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF n.kind=''fuel_invoice_missing'' THEN
  IF m.role NOT IN(''primary_owner'',''partner'') AND NOT (m.role=''manager'' AND bm.manager_runs_store(n.tenant_id,m.id,n.location_id,''operations'')) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM bm.fuel_delivery_invoices fi WHERE fi.tenant_id=n.tenant_id AND fi.record_id=n.target_id AND fi.location_id=n.location_id
    AND fi.cost_state=''missing'');
 END IF;' || anchor);

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := ' ELSIF n.target_type=''pos_doc'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, ' ELSIF n.target_type=''fuel_invoice'' THEN
  result:=jsonb_set(result,''{href}'',to_jsonb(''/operations/invoice?location=''||n.location_id::text||''&record=''||n.target_id::text));' || anchor);

  -- The accountant's email names an invoice change.
  original := pg_get_functiondef('bm.closed_change_summary(bm.closed_month_changes)'::regprocedure);
  FOREACH anchor IN ARRAY ARRAY[$a$    WHEN 'cash_movements' THEN$a$, $a$(18, 'rate_e4', 'Rate', 'rate'))$a$] LOOP
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected closed_change_summary definition: %', anchor;
    END IF;
  END LOOP;
  original := replace(original, $a$    WHEN 'cash_movements' THEN$a$,
    $r$    WHEN 'fuel_delivery_invoices' THEN 'Fuel invoice' || COALESCE(' · ' || (r->>'supplier'), '') || COALESCE(' · ' || (r->>'invoice_number'), '')
    WHEN 'cash_movements' THEN$r$);
  original := replace(original, $a$(18, 'rate_e4', 'Rate', 'rate'))$a$, $a$(18, 'rate_e4', 'Rate', 'rate'), (19, 'total_cents', 'Total', 'money'))$a$);
  EXECUTE original;
END $patch$;

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.fuel_invoice_on_delivery()', 'bm.fuel_invoice_on_photo()', 'bm.fuel_invoice_lines_checked(uuid,uuid,jsonb)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.fuel_invoice_read(uuid,uuid,uuid)', 'bm.fuel_invoice_save(uuid,uuid,uuid,jsonb)', 'bm.fuel_invoice_list(uuid,uuid,date,date)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.fuel_invoice_read_claim(integer)', 'bm.fuel_invoice_read_settle(uuid,uuid,jsonb)', 'bm.fuel_invoice_read_fail(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
