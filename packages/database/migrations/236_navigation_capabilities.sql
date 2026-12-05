-- FX-05 (UX-08, SA-03): menu capabilities that match the actual workflows.
--
-- bm.navigation_capabilities(sid, location_ids): for at most 50 requested locations of the session's own selected
-- business, whether Cash reconciliation and Money transfers are usable there, using the canonical workflow rule itself
-- (bm.cash_session + bm.cash_level: owner/partner, or an active manager of that location whom the owner has not turned
-- off). The transfers page is readable exactly when at least one place has cash_level > 0 (bm.cash_transfers_read), so
-- per location the same rule applies. A location outside the session's business is skipped without disclosure. A
-- session that cannot use cash at all (employee, support session, no selected business) gets cash_session = false and
-- no items. This is presentation only: every cash/transfer command keeps its own unchanged checks.
--
-- Grants: EXECUTE to bm_app; owner bm_queue_executor. No table grants. Read-only (STABLE apart from the session context
-- that bm.cash_session sets locally). Upgrade: additive.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.navigation_capabilities(sid uuid, location_ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; items jsonb := '[]'::jsonb; loc uuid;
BEGIN
  IF location_ids IS NULL OR cardinality(location_ids) > 50 THEN
    RAISE EXCEPTION 'Too many locations' USING ERRCODE = 'BM422';
  END IF;
  BEGIN
    SELECT * INTO s FROM bm.cash_session(sid);
  EXCEPTION WHEN SQLSTATE 'BM404' THEN
    RETURN jsonb_build_object('cash_session', false, 'items', '[]'::jsonb);
  END;
  FOREACH loc IN ARRAY location_ids LOOP
    IF EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = s.tenant_id AND l.id = loc) THEN
      items := items || jsonb_build_array(jsonb_build_object('location_id', loc,
        'cash', bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) > 0));
    END IF;
  END LOOP;
  RETURN jsonb_build_object('cash_session', true, 'items', items);
END $function$;
ALTER FUNCTION bm.navigation_capabilities(uuid, uuid[]) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.navigation_capabilities(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.navigation_capabilities(uuid, uuid[]) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
