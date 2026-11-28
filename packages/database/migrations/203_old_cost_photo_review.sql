-- Old fuel delivery photos are private until the owner checks them (audit SEC209-04; owner decision 7, 27 Nov 2026:
-- "the owner reviews unclear old cost photos from a private list").
--
--   Migration 179 guessed which older delivery photos were cost invoices (added by an owner, partner or manager more
--   than a minute after the delivery). A cost photo added within that minute, or by a manager since demoted, could
--   stay visible to staff, and a real delivery photo could be hidden. Every photo added before this migration is now
--   marked for review: until the owner decides, only owners, partners and managers see it (the same as a cost photo),
--   and nothing about it is changed or deleted. The owner sees the list on Fuel and marks each one "Cost (private)" or
--   "Delivery (staff can see)"; each decision is recorded with what it was before.
-- Append-only: existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.fuel_ledger_delivery_photos ADD COLUMN needs_review boolean NOT NULL DEFAULT false;
UPDATE bm.fuel_ledger_delivery_photos SET needs_review = true WHERE status = 'active';

-- The photos the owner still has to check at a station, oldest first.
CREATE FUNCTION bm.fuel_photo_review_list(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, false);
  -- Only owners and partners decide; anyone else gets an empty list, so their Fuel page shows nothing.
  IF ctx.membership_role NOT IN ('primary_owner', 'partner') THEN RETURN jsonb_build_object('items', '[]'::jsonb); END IF;
  RETURN jsonb_build_object('items', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', p.id, 'evidence_id', p.evidence_id, 'kind', p.kind,
      'added_by', COALESCE((SELECT u.name FROM bm_auth.users u WHERE u.id = p.added_by), 'Someone'), 'added_at', bm.operations_utc_text(p.added_at),
      'delivery_date', (SELECT min(d.business_date) FROM bm.fuel_ledger_deliveries d WHERE d.tenant_id = p.tenant_id AND d.record_id = p.record_id))
      ORDER BY p.added_at)
    FROM bm.fuel_ledger_delivery_photos p
   WHERE p.tenant_id = ctx.tenant_id AND p.location_id = loc AND p.status = 'active' AND p.needs_review), '[]'::jsonb));
END $function$;
ALTER FUNCTION bm.fuel_photo_review_list(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_photo_review_list(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.fuel_photo_review_list(uuid, uuid) TO bm_app;

-- The owner's decision for one photo.
CREATE FUNCTION bm.fuel_photo_review_decide(session_id uuid, loc uuid, photo uuid, decided_kind text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.fuel_ledger_delivery_photos%ROWTYPE;
BEGIN
  IF decided_kind NOT IN ('delivery', 'cost') THEN RAISE EXCEPTION 'kind' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.fuel_ledger_ctx(session_id, loc, true);
  IF ctx.membership_role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'owner only' USING ERRCODE = 'BM403', CONSTRAINT = 'fuel_photo_review_owner';
  END IF;
  SELECT * INTO p FROM bm.fuel_ledger_delivery_photos x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.id = photo AND x.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'photo' USING ERRCODE = 'BM404'; END IF;
  UPDATE bm.fuel_ledger_delivery_photos x SET kind = decided_kind, needs_review = false WHERE x.tenant_id = p.tenant_id AND x.id = p.id;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (ctx.tenant_id, gen_random_uuid(), loc, ctx.actor_id, 'user', 'fuel.photo.reviewed', 'fuel_ledger_delivery_photo', p.id, 1,
    jsonb_build_object('previous_kind', p.kind, 'kind', decided_kind, 'evidence_id', p.evidence_id, 'added_by', p.added_by, 'added_at', p.added_at,
      'actual_actor_id', ctx.actor_id, 'tenant_id', ctx.tenant_id));
  RETURN jsonb_build_object('status', 'saved', 'kind', decided_kind);
END $function$;
ALTER FUNCTION bm.fuel_photo_review_decide(uuid, uuid, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.fuel_photo_review_decide(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.fuel_photo_review_decide(uuid, uuid, uuid, text) TO bm_app;

-- Until checked, an old photo is shown only to the people who see cost photos.
DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    ['bm.fuel_ledger_read(uuid,uuid,date)', 'AND (ctx.manage OR p.kind = ''delivery'')', 'AND (ctx.manage OR (p.kind = ''delivery'' AND NOT p.needs_review))'],
    ['bm.get_entry_photo_record(uuid,uuid)', 'AND fuel.status=''active'' AND fuel.kind=''delivery''', 'AND fuel.status=''active'' AND fuel.kind=''delivery'' AND NOT fuel.needs_review']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION 'Unexpected % definition (% matches): %', spec[1], n, spec[2]; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', spec[1]);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
