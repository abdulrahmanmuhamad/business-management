-- Fuel invoices (owner, 13 Nov 2026): every delivery carries photos of its invoice, a delivery can be recorded for any
-- day (employees: last 7 days; owners and managers: any past day), and a table cell an owner or manager typed over is
-- shown in red together with the value it replaced.
--  * Record delivery now needs 1 to 10 invoice photos (uploaded first, like Safe Drop and Payout photos). One record can
--    hold several fuel types; the photos belong to the record, so the invoice opens from any of its numbers in column B.
--  * Owners and managers can add a photo to a delivery (also to one recorded before this change) or remove one; the last
--    photo of a record cannot be removed. Photos are never deleted from storage by this; removal only hides them.
--  * Every hand edit of Opening, Delivered, Sold or Closing is kept in bm.fuel_ledger_edits with the value it replaced,
--    who changed it and when. The Fuel page shows a cell red while that value is still in force.
--  * Anyone who can open the Fuel page can open its invoice photos (migration 131 rule extended).
--  * Older fuel worksheets stay in the database untouched; the app no longer shows them.
-- Append-only: migration 136 is untouched; its read, edit and delivery functions are replaced.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.fuel_ledger_deliveries ADD COLUMN record_id uuid;
CREATE INDEX fuel_ledger_deliveries_record ON bm.fuel_ledger_deliveries (tenant_id, record_id) WHERE record_id IS NOT NULL;

CREATE TABLE bm.fuel_ledger_delivery_photos (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL, record_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  added_by uuid NOT NULL REFERENCES bm_auth.users(id), added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_by uuid REFERENCES bm_auth.users(id), removed_at timestamptz,
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id),
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX fuel_ledger_delivery_photos_record ON bm.fuel_ledger_delivery_photos (tenant_id, location_id, record_id);

CREATE TABLE bm.fuel_ledger_edits (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL, business_date date NOT NULL,
  product text NOT NULL CHECK (product IN ('regular', 'premium', 'diesel', 'mid')),
  field text NOT NULL CHECK (field IN ('opening', 'delivered', 'sold', 'closing')),
  original integer CHECK (original BETWEEN 0 AND 1000000), value integer CHECK (value BETWEEN 0 AND 1000000),
  edited_by uuid NOT NULL REFERENCES bm_auth.users(id), edited_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE INDEX fuel_ledger_edits_cell ON bm.fuel_ledger_edits (tenant_id, location_id, business_date, product, field);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['fuel_ledger_delivery_photos', 'fuel_ledger_edits'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.fuel_ledger_delivery_photos TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.fuel_ledger_edits TO bm_queue_executor;

-- Attach the person's own clean upload for this location to a delivery record (each photo only once).
CREATE FUNCTION bm.fuel_ledger_claim_photos(t uuid, loc uuid, actor uuid, record uuid, ids uuid[]) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE one uuid;
BEGIN
  FOREACH one IN ARRAY ids LOOP
    IF one IS NULL OR NOT EXISTS (
      SELECT 1 FROM bm.entry_photo_drafts d JOIN bm.evidence_objects e ON e.tenant_id = d.tenant_id AND e.id = d.evidence_id
       WHERE d.tenant_id = t AND d.evidence_id = one AND d.location_id = loc AND d.created_by_actor_id = actor
         AND e.status = 'clean' AND e.purpose = 'entry_attachment') THEN
      RAISE EXCEPTION 'The invoice photo is not ready' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_ledger_photo';
    END IF;
    INSERT INTO bm.fuel_ledger_delivery_photos (tenant_id, location_id, record_id, evidence_id, added_by) VALUES (t, loc, record, one, actor);
  END LOOP;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'The invoice photo is already used' USING ERRCODE = 'BM409', CONSTRAINT = 'fuel_ledger_photo_used';
END $function$;

DROP FUNCTION bm.fuel_ledger_record_delivery(uuid, uuid, date, jsonb);
-- A delivery: items [{product, gross, net}] for one date, with 1 to 10 invoice photos (evidence ids).
CREATE FUNCTION bm.fuel_ledger_record_delivery(session_id uuid, loc uuid, d date, items jsonb, photos uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p text; g integer; n integer; ids uuid[] := ARRAY[]::uuid[]; id uuid; record uuid := gen_random_uuid();
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF items IS NULL OR jsonb_typeof(items) <> 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 4 THEN
    RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422';
  END IF;
  IF photos IS NULL OR cardinality(photos) < 1 THEN
    RAISE EXCEPTION 'Attach a photo of the delivery invoice' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_ledger_photo_required';
  END IF;
  IF cardinality(photos) > 10 THEN RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
    p := item->>'product'; g := (item->>'gross')::integer; n := (item->>'net')::integer;
    IF NOT (p = ANY(bm.fuel_ledger_tank_products(ctx.tenant_id, loc))) OR g IS NULL OR n IS NULL OR g < 0 OR n < 1 THEN
      RAISE EXCEPTION 'invalid delivery' USING ERRCODE = 'BM422';
    END IF;
    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, ctx.manage, ctx.today, d, ARRAY[p]);
    id := gen_random_uuid();
    INSERT INTO bm.fuel_ledger_deliveries (tenant_id, id, location_id, business_date, product, gross, net, record_id, created_by, updated_by)
    VALUES (ctx.tenant_id, id, loc, d, p, g, n, record, ctx.actor_id, ctx.actor_id);
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'delivery_recorded', id,
      jsonb_build_object('business_date', d, 'product', p, 'gross', g, 'net', n, 'photos', cardinality(photos)));
    ids := ids || id;
  END LOOP;
  PERFORM bm.fuel_ledger_claim_photos(ctx.tenant_id, loc, ctx.actor_id, record, photos);
  RETURN jsonb_build_object('status', 'saved', 'ids', to_jsonb(ids), 'record_id', record);
END $function$;

-- Add a photo to a delivery's invoice (owner or manager). A delivery recorded before photos existed gets its record now.
CREATE FUNCTION bm.fuel_ledger_add_photo(session_id uuid, loc uuid, delivery uuid, photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; row bm.fuel_ledger_deliveries%ROWTYPE; record uuid;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers can add invoice photos' USING ERRCODE = 'BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  SELECT * INTO row FROM bm.fuel_ledger_deliveries x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = delivery
     AND x.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'delivery not found' USING ERRCODE = 'BM404'; END IF;
  record := COALESCE(row.record_id, gen_random_uuid());
  IF row.record_id IS NULL THEN
    UPDATE bm.fuel_ledger_deliveries SET record_id = record WHERE tenant_id = ctx.tenant_id AND id = delivery;
  END IF;
  PERFORM bm.fuel_ledger_claim_photos(ctx.tenant_id, loc, ctx.actor_id, record, ARRAY[photo]);
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'invoice_photo_added', delivery, jsonb_build_object('evidence_id', photo));
  RETURN jsonb_build_object('status', 'saved', 'record_id', record);
END $function$;

-- Remove a photo from an invoice (owner or manager). The last photo of a record stays.
CREATE FUNCTION bm.fuel_ledger_remove_photo(session_id uuid, loc uuid, photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; row bm.fuel_ledger_delivery_photos%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers can remove invoice photos' USING ERRCODE = 'BM404'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  SELECT * INTO row FROM bm.fuel_ledger_delivery_photos x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = photo
     AND x.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'photo not found' USING ERRCODE = 'BM404'; END IF;
  IF (SELECT count(*) FROM bm.fuel_ledger_delivery_photos x WHERE x.tenant_id = ctx.tenant_id AND x.record_id = row.record_id AND x.status = 'active') < 2 THEN
    RAISE EXCEPTION 'A delivery keeps at least one invoice photo' USING ERRCODE = 'BM422', CONSTRAINT = 'fuel_ledger_last_photo';
  END IF;
  UPDATE bm.fuel_ledger_delivery_photos SET status = 'removed', removed_by = ctx.actor_id, removed_at = transaction_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = photo;
  PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'invoice_photo_removed', photo, jsonb_build_object('evidence_id', row.evidence_id));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- The Fuel page's data: deliveries carry their record, plus the invoice photos and the hand-edited cells.
CREATE OR REPLACE FUNCTION bm.fuel_ledger_read(session_id uuid, loc uuid, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; s record; caps jsonb;
BEGIN
  IF through_date IS NULL THEN RAISE EXCEPTION 'Fuel date required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  SELECT * INTO s FROM bm.fuel_ledger_settings x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc;
  IF FOUND THEN
    caps := jsonb_build_object('regular', s.regular_capacity, 'premium', s.premium_capacity, 'diesel', s.diesel_capacity, 'mid', s.mid_capacity);
  ELSE
    -- First use: offer the tank sizes already set on the older Regular / Premium tanks.
    SELECT jsonb_build_object(
      'regular', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Regular' LIMIT 1),
      'premium', (SELECT round(c.capacity_gallons)::integer FROM bm.fuel_grades g JOIN bm.fuel_tanks ft ON ft.tenant_id = g.tenant_id AND ft.grade_id = g.id
                    JOIN bm.fuel_tank_capacity c ON c.tenant_id = ft.tenant_id AND c.tank_id = ft.id
                   WHERE g.tenant_id = ctx.tenant_id AND g.location_id = loc AND g.default_kind = 'Premium' LIMIT 1),
      'diesel', NULL, 'mid', NULL) INTO caps;
  END IF;
  RETURN jsonb_build_object(
    'facility', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = ctx.tenant_id AND l.id = loc),
    'today', ctx.today, 'can_enter', bm.fuel_ledger_can(session_id, loc),
    'can_manage', ctx.manage AND bm.fuel_ledger_can(session_id, loc), 'role', ctx.membership_role,
    'settings', jsonb_build_object('version', COALESCE(s.version, 0), 'diesel_enabled', COALESCE(s.diesel_enabled, false),
      'mid_mode', COALESCE(s.mid_mode, 'none'), 'capacities', caps),
    'tank_products', to_jsonb(bm.fuel_ledger_tank_products(ctx.tenant_id, loc)),
    'sold_products', to_jsonb(bm.fuel_ledger_sold_products(ctx.tenant_id, loc)),
    'starts', COALESCE((SELECT jsonb_agg(jsonb_build_object('product', x.product, 'start_date', x.start_date, 'opening', x.opening) ORDER BY x.product)
      FROM bm.fuel_ledger_starts x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc), '[]'::jsonb),
    'days', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', x.business_date, 'product', x.product, 'sold', x.sold,
        'closing', x.closing, 'water', x.water, 'opening_override', x.opening_override, 'delivered_override', x.delivered_override,
        'sold_override', x.sold_override, 'version', x.version, 'updated_by', u.name, 'updated_at', bm.operations_utc_text(x.updated_at))
        ORDER BY x.business_date, x.product)
      FROM bm.fuel_ledger_days x JOIN bm_auth.users u ON u.id = x.updated_by
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.business_date <= through_date), '[]'::jsonb),
    'deliveries', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'business_date', x.business_date, 'product', x.product,
        'gross', x.gross, 'net', x.net, 'record_id', x.record_id, 'version', x.version, 'created_by', u.name, 'created_at', bm.operations_utc_text(x.created_at))
        ORDER BY x.business_date, x.created_at, x.id)
      FROM bm.fuel_ledger_deliveries x JOIN bm_auth.users u ON u.id = x.created_by
     WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.status = 'active' AND x.business_date <= through_date), '[]'::jsonb),
    'photos', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'record_id', p.record_id, 'evidence_id', p.evidence_id,
        'added_by', u.name, 'added_at', bm.operations_utc_text(p.added_at)) ORDER BY p.added_at, p.id)
      FROM bm.fuel_ledger_delivery_photos p JOIN bm_auth.users u ON u.id = p.added_by
     WHERE p.tenant_id = ctx.tenant_id AND p.location_id = loc AND p.status = 'active'
       AND EXISTS (SELECT 1 FROM bm.fuel_ledger_deliveries d WHERE d.tenant_id = p.tenant_id AND d.record_id = p.record_id
                     AND d.status = 'active' AND d.business_date <= through_date)), '[]'::jsonb),
    -- Cells an owner or manager typed over, while that value is still in force: the red cells in the table.
    'edits', COALESCE((SELECT jsonb_agg(jsonb_build_object('business_date', e.business_date, 'product', e.product, 'field', e.field,
        'original', e.original, 'value', e.value, 'edited_by', u.name, 'edited_at', bm.operations_utc_text(e.edited_at))
        ORDER BY e.business_date, e.product, e.field)
      FROM (SELECT DISTINCT ON (l.business_date, l.product, l.field) l.* FROM bm.fuel_ledger_edits l
             WHERE l.tenant_id = ctx.tenant_id AND l.location_id = loc AND l.business_date <= through_date
             ORDER BY l.business_date, l.product, l.field, l.edited_at DESC, l.id DESC) e
      JOIN bm_auth.users u ON u.id = e.edited_by
      LEFT JOIN bm.fuel_ledger_days x ON x.tenant_id = e.tenant_id AND x.location_id = e.location_id
        AND x.business_date = e.business_date AND x.product = e.product
     WHERE e.value IS NOT NULL AND e.value IS NOT DISTINCT FROM CASE e.field WHEN 'opening' THEN x.opening_override
       WHEN 'delivered' THEN x.delivered_override WHEN 'sold' THEN x.sold_override WHEN 'closing' THEN x.closing END), '[]'::jsonb),
    'months', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'month', x.month, 'product', x.product, 'explanation', x.explanation,
        'version', x.version) ORDER BY x.month, x.product)
      FROM bm.fuel_ledger_months x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc), '[]'::jsonb));
END $function$;

-- Table edits keep the value they replaced, for the red cells.
CREATE OR REPLACE FUNCTION bm.fuel_ledger_edit_table(session_id uuid, loc uuid, p text, changes jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; d date; f text; v integer; o integer;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only owners and managers can edit the table' USING ERRCODE = 'BM404'; END IF;
  IF p NOT IN ('regular', 'premium', 'diesel', 'mid') OR changes IS NULL OR jsonb_typeof(changes) <> 'array'
     OR jsonb_array_length(changes) NOT BETWEEN 1 AND 200 THEN
    RAISE EXCEPTION 'invalid table changes' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':fuel-ledger:' || loc::text, 136));
  FOR item IN SELECT value FROM jsonb_array_elements(changes) LOOP
    d := (item->>'business_date')::date; f := item->>'field';
    v := CASE WHEN item->'value' = 'null'::jsonb THEN NULL ELSE (item->>'value')::integer END;
    o := CASE WHEN jsonb_typeof(item->'original') = 'number' THEN (item->>'original')::integer END;
    IF f NOT IN ('opening', 'delivered', 'sold', 'closing', 'water') OR v < 0 OR v > 1000000 OR o < 0 OR o > 1000000 THEN
      RAISE EXCEPTION 'invalid table change' USING ERRCODE = 'BM422';
    END IF;
    PERFORM bm.fuel_ledger_check_date(ctx.tenant_id, loc, true, ctx.today, d, ARRAY[p]);
    INSERT INTO bm.fuel_ledger_days AS x (tenant_id, location_id, business_date, product, closing, water, opening_override,
      delivered_override, sold_override, updated_by)
    VALUES (ctx.tenant_id, loc, d, p, CASE WHEN f = 'closing' THEN v END, CASE WHEN f = 'water' THEN v END,
      CASE WHEN f = 'opening' THEN v END, CASE WHEN f = 'delivered' THEN v END, CASE WHEN f = 'sold' THEN v END, ctx.actor_id)
    ON CONFLICT (tenant_id, location_id, business_date, product) DO UPDATE SET
      closing = CASE WHEN f = 'closing' THEN v ELSE x.closing END,
      water = CASE WHEN f = 'water' THEN v ELSE x.water END,
      opening_override = CASE WHEN f = 'opening' THEN v ELSE x.opening_override END,
      delivered_override = CASE WHEN f = 'delivered' THEN v ELSE x.delivered_override END,
      sold_override = CASE WHEN f = 'sold' THEN v ELSE x.sold_override END,
      version = x.version + 1, updated_by = ctx.actor_id, updated_at = transaction_timestamp();
    IF f <> 'water' THEN
      INSERT INTO bm.fuel_ledger_edits (tenant_id, location_id, business_date, product, field, original, value, edited_by)
      VALUES (ctx.tenant_id, loc, d, p, f, o, v, ctx.actor_id);
    END IF;
    PERFORM bm.fuel_ledger_audit(ctx.tenant_id, loc, ctx.actor_id, 'table_edited', loc,
      jsonb_build_object('business_date', d, 'product', p, 'field', f, 'value', v, 'original', o));
  END LOOP;
  RETURN jsonb_build_object('status', 'saved');
END $function$;

-- Anyone who can open the Fuel page can open its invoice photos (same as 131, plus the fuel rule).
CREATE OR REPLACE FUNCTION bm.get_entry_photo_record(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  object bm.evidence_object_versions%ROWTYPE; declaration bm.evidence_intake_declarations%ROWTYPE;
  draft bm.entry_photo_drafts%ROWTYPE; is_author boolean; on_payroll boolean;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT map.* INTO draft FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id=context.tenant_id AND item.id=requested_evidence_id
     AND item.purpose='entry_attachment' AND item.sensitivity='operational';
  IF NOT FOUND THEN RETURN NULL; END IF;

  is_author := draft.actor_membership_id=context.membership_id AND draft.created_by_actor_id=context.actor_id;
  IF NOT is_author THEN
    -- Owners, partners, managers and (since 12 Nov 2026) employees who can view Operations at the photo's location.
    IF context.membership_role NOT IN ('primary_owner','partner','manager','employee') OR NOT COALESCE((bm.resolve_operations_authority(
         context.tenant_id, context.actor_id, context.membership_id, context.membership_role, NULL, evidence.location_id,
         'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
      RETURN NULL;
    END IF;
    -- An employee sees another person's photo only once it is on a saved Safe Drop or Payout.
    IF context.membership_role = 'employee' AND NOT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id
    ) AND NOT EXISTS (
      SELECT 1 FROM bm.fuel_ledger_delivery_photos fuel WHERE fuel.tenant_id=context.tenant_id AND fuel.evidence_id=evidence.id
         AND fuel.status='active'
    ) THEN RETURN NULL; END IF;
    SELECT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link
        JOIN bm.payout_revisions payout
          ON payout.tenant_id=link.tenant_id AND payout.operation_revision_id=link.operation_revision_id
       WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id AND payout.purpose='Payroll'
    ) INTO on_payroll;
    -- Payroll payout photos stay with the person who attached them, owners and partners.
    IF on_payroll AND context.membership_role NOT IN ('primary_owner','partner') THEN RETURN NULL; END IF;
  END IF;

  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  RETURN jsonb_build_object(
    'id',evidence.id,'version',evidence.version,'locationId',evidence.location_id,
    'createdBy',evidence.created_by_actor_id,'createdAt',evidence.created_at,
    'status',evidence.status,'sensitivity',evidence.sensitivity,
    'sourceKind',evidence.source_kind,'purpose',evidence.purpose,
    'objectVersion',object.object_version,'filename',object.original_filename,
    'mediaType',object.media_type,'byteSize',object.byte_size::text,
    'sha256',object.checksum_sha256,'storageProvider',object.storage_provider,
    'storageKey',object.storage_key,'providerObjectVersion',object.provider_object_version,
    'declaredFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredSha256',declaration.declared_checksum_sha256
  );
END
$$;

DO $owners$
DECLARE f text;
BEGIN
  EXECUTE 'ALTER FUNCTION bm.fuel_ledger_claim_photos(uuid,uuid,uuid,uuid,uuid[]) OWNER TO bm_queue_executor';
  EXECUTE 'REVOKE ALL ON FUNCTION bm.fuel_ledger_claim_photos(uuid,uuid,uuid,uuid,uuid[]) FROM PUBLIC, bm_app, bm_worker';
  FOREACH f IN ARRAY ARRAY[
    'bm.fuel_ledger_read(uuid,uuid,date)', 'bm.fuel_ledger_edit_table(uuid,uuid,text,jsonb)',
    'bm.fuel_ledger_record_delivery(uuid,uuid,date,jsonb,uuid[])', 'bm.fuel_ledger_add_photo(uuid,uuid,uuid,uuid)',
    'bm.fuel_ledger_remove_photo(uuid,uuid,uuid)', 'bm.get_entry_photo_record(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
