-- Station fixes PR 11 (owner, 25 Nov 2026; post-#190 audit): the invoice cost form during a reopening.
--
--   The invoice cost page asked only "is the month closed?". A reopened month is still closed in that sense, so the
--   form stayed locked and said "Only the owner can reopen it" while the owner had just reopened the month to fix
--   that invoice. The save itself was allowed (bm.month_guard lets the owner, a partner, or a manager when the
--   reopening allows managers, change a reopened month), only the page did not offer it.
--   The page now also gets the open reopening (when it closes again, whether managers may fix) and whether this
--   person may fix the month now, by the same rule as bm.month_guard. The change is still listed for the accountant.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Whether this person may change a closed month at this station now (the bm.month_guard rule), and the reopening.
CREATE FUNCTION bm.month_fix_state(t uuid, loc uuid, d date, actor uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r bm.month_reopenings; actor_role text;
BEGIN
  IF NOT bm.month_is_closed(t, loc, d) THEN RETURN jsonb_build_object('reopened', NULL, 'can_fix_closed', false); END IF;
  r := bm.month_open_reopening(t, loc, d);
  IF r.id IS NULL THEN RETURN jsonb_build_object('reopened', NULL, 'can_fix_closed', false); END IF;
  SELECT m.role INTO actor_role FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.user_id = actor AND m.status = 'active';
  RETURN jsonb_build_object(
    'reopened', jsonb_build_object('ends_at', bm.operations_utc_text(r.ends_at), 'managers_may_fix', r.managers_may_fix),
    'can_fix_closed', actor_role IN ('primary_owner', 'partner') OR (r.managers_may_fix AND actor_role = 'manager'));
END $function$;
ALTER FUNCTION bm.month_fix_state(uuid, uuid, date, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.month_fix_state(uuid, uuid, date, uuid) FROM PUBLIC, bm_app, bm_worker;

DO $patch$
DECLARE body text;
  anchor text := '''closed'', bm.month_is_closed(ctx.tenant_id, loc, first_delivery.business_date),';
BEGIN
  body := pg_get_functiondef('bm.fuel_invoice_read(uuid,uuid,uuid)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected fuel_invoice_read definition'; END IF;
  body := replace(body, anchor, anchor || E'\n    ''reopened'', bm.month_fix_state(ctx.tenant_id, loc, first_delivery.business_date, ctx.actor_id)->''reopened'','
    || E'\n    ''can_fix_closed'', (bm.month_fix_state(ctx.tenant_id, loc, first_delivery.business_date, ctx.actor_id)->>''can_fix_closed'')::boolean,');
  EXECUTE body;
END $patch$;
ALTER FUNCTION bm.fuel_invoice_read(uuid, uuid, uuid) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
