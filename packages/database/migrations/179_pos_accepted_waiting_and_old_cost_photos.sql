-- Station fixes, batch 3 (owner, 23 Nov 2026; Codex post-#192 audit DASH-02, DASH-03, DASH-04).
--
--   * One rule for "this POS report counts": saved after reading, or fixed by a manager or owner. Every report the
--     POS functions return now carries it as "accepted", and the period list (bm.pos_range) carries it per day and
--     till, so screens and totals use the server's answer instead of their own.
--   * bm.pos_range also returns, for managers and owners, the new scans still waiting for review in the period
--     ("waiting"), so Home's "Needs you" can list them.
--   * Older fuel photos (owner, 23 Nov 2026): before migration 178 every photo was a "delivery" photo. A photo the
--     owner, a partner or a manager added to a delivery more than a minute after it was recorded was the cost
--     invoice (the invoice cost page adds photos this way); it becomes a "cost" photo, so employees no longer see
--     it. The photos taken when the delivery was recorded stay "delivery" photos.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.pos_accepted(d bm.pos_docs) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT d.review = 'fixed' OR d.read_state = 'read' AND d.review = 'saved'
$$;

CREATE OR REPLACE FUNCTION bm.pos_doc_json(d bm.pos_docs, viewer uuid, full_view boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.pos_hide_pay(bm.pos_doc_json_raw(d, viewer, full_view), bm.pos_viewer_pay_ok(d.tenant_id, viewer, d.location_id))
    || jsonb_build_object('current', d.is_current, 'candidate', d.candidate, 'accepted', bm.pos_accepted(d),
      'decided_by', CASE WHEN d.decided_by IS NULL THEN NULL ELSE bm.pos_user_name(d.decided_by) END,
      'decided_at', CASE WHEN d.decided_at IS NULL THEN NULL ELSE bm.operations_utc_text(d.decided_at) END,
      'decide_note', d.decide_note)
$$;

ALTER FUNCTION bm.pos_range(uuid, uuid, date, date) RENAME TO pos_range_base;
CREATE FUNCTION bm.pos_range(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE base jsonb; ctx record;
BEGIN
  base := bm.pos_range_base(session_id, loc, from_date, through_date);
  SELECT * INTO ctx FROM bm.pos_ctx(session_id, loc);
  RETURN base || jsonb_build_object(
    'days', COALESCE((SELECT jsonb_agg(e || jsonb_build_object('accepted', bm.pos_accepted(d)) ORDER BY n)
      FROM jsonb_array_elements(base->'days') WITH ORDINALITY AS a(e, n)
      JOIN bm.pos_docs d ON d.tenant_id = ctx.tenant_id AND d.id = (e->>'id')::uuid), '[]'::jsonb),
    'tills', COALESCE((SELECT jsonb_agg(e || jsonb_build_object('accepted', bm.pos_accepted(d)) ORDER BY n)
      FROM jsonb_array_elements(base->'tills') WITH ORDINALITY AS a(e, n)
      JOIN bm.pos_docs d ON d.tenant_id = ctx.tenant_id AND d.id = (e->>'id')::uuid), '[]'::jsonb),
    'waiting', CASE WHEN NOT ctx.manage THEN '[]'::jsonb ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object('id', x.id, 'kind', x.kind,
        'date', x.business_date, 'shift_label', x.shift_label, 'register_no', x.register_no, 'person', bm.pos_user_name(x.submitted_by),
        'state', bm.pos_doc_state(x)) ORDER BY x.business_date, x.submitted_at)
      FROM bm.pos_docs x WHERE x.tenant_id = ctx.tenant_id AND x.location_id = loc AND x.candidate = 'pending'
        AND x.business_date BETWEEN from_date AND through_date), '[]'::jsonb) END);
END $$;

-- Older cost invoice photos.
UPDATE bm.fuel_ledger_delivery_photos p SET kind = 'cost'
 WHERE p.kind = 'delivery'
   AND EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = p.tenant_id AND m.user_id = p.added_by
                 AND m.role IN ('primary_owner', 'partner', 'manager'))
   AND p.added_at > (SELECT min(d.created_at) FROM bm.fuel_ledger_deliveries d
                      WHERE d.tenant_id = p.tenant_id AND d.record_id = p.record_id) + interval '1 minute';

DO $own$
BEGIN
  ALTER FUNCTION bm.pos_accepted(bm.pos_docs) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.pos_accepted(bm.pos_docs) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.pos_doc_json(bm.pos_docs, uuid, boolean) OWNER TO bm_queue_executor;
  ALTER FUNCTION bm.pos_range_base(uuid, uuid, date, date) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.pos_range_base(uuid, uuid, date, date) FROM PUBLIC, bm_app, bm_worker;
  ALTER FUNCTION bm.pos_range(uuid, uuid, date, date) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.pos_range(uuid, uuid, date, date) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.pos_range(uuid, uuid, date, date) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
