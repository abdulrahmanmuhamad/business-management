-- Station fixes PR 12 (owner, 25 Nov 2026; post-#190 audit SEC-02): delegated invites and the manager's date.
--
--   1. An invitation a manager sent kept working after the manager lost the right to send it: the owner turned
--      "Invite people" off for them, ended their record at that store, made them an employee or removed them. Now
--      the invitation is accepted only while the person who sent it may still invite to that store (a manager: an
--      active manager of the store with Invite people on; the owner or a partner: still active). Otherwise it is
--      "no longer valid", as an expired one. Only invitations to a store are checked: guest invitations (their
--      store is on the guest pass, which has its own end) and invitations without a sender are unchanged.
--   2. Whether a manager runs a store was checked against the server's date (UTC), not the store's. In the evening
--      in the US a manager whose record ends that day lost their manager rights hours early, and one starting the
--      next day got them hours early. It now uses the store's own date, as every other access check does.
--      The PNC cutoff in force is chosen by the store's date for the same reason.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- May the person who sent this invitation still invite to this store?
CREATE FUNCTION bm.enrollment_issuer_may_invite(t uuid, issuer uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  -- Only invitations to a store (sent with Invite people) are checked; guest invitations have their own pass.
  SELECT issuer IS NULL OR loc IS NULL OR EXISTS (
    SELECT 1 FROM bm.tenant_memberships m
     WHERE m.tenant_id = t AND m.id = issuer AND m.status = 'active'
       AND (m.role IN ('primary_owner', 'partner')
            OR (m.role = 'manager' AND EXISTS (SELECT 1 FROM bm.manager_invite_stores(t, issuer) x WHERE x.location_id = loc))))
$function$;
ALTER FUNCTION bm.enrollment_issuer_may_invite(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.enrollment_issuer_may_invite(uuid, uuid, uuid) FROM PUBLIC, bm_app, bm_worker;
GRANT EXECUTE ON FUNCTION bm.enrollment_issuer_may_invite(uuid, uuid, uuid) TO bm_bootstrap_owner, bm_queue_executor;

DO $patch$
DECLARE body text;
  redeem_anchor text := E'  IF invitation.revoked_at IS NOT NULL OR statement_timestamp()>=invitation.expires_at THEN\n    RETURN jsonb_build_object(''state'',''unavailable''); END IF;';
  runs_anchor text := 'AND a.active_from <= CURRENT_DATE AND (a.active_until IS NULL OR a.active_until >= CURRENT_DATE))';
  pnc_anchor text := 'AND p.effective_from <= current_date';
BEGIN
  body := pg_get_functiondef('bm.redeem_user_enrollment_invitation(uuid,text,text)'::regprocedure);
  IF (length(body) - length(replace(body, redeem_anchor, ''))) / length(redeem_anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected redeem definition'; END IF;
  EXECUTE replace(body, redeem_anchor, redeem_anchor || E'\n  -- SEC-02: valid only while the sender may still invite to that store.\n'
    || E'  IF invitation.redeemed_at IS NULL AND NOT bm.enrollment_issuer_may_invite(invitation.tenant_id, invitation.issued_by_membership_id, invitation.location_id) THEN\n'
    || E'    RETURN jsonb_build_object(''state'',''unavailable''); END IF;');

  body := pg_get_functiondef('bm.manager_runs_store(uuid,uuid,uuid,text)'::regprocedure);
  IF (length(body) - length(replace(body, runs_anchor, ''))) / length(runs_anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected manager_runs_store definition'; END IF;
  EXECUTE replace(body, runs_anchor,
    'AND a.active_from <= (SELECT (statement_timestamp() AT TIME ZONE l.timezone)::date FROM bm.locations l WHERE l.tenant_id = a.tenant_id AND l.id = a.location_id)'
    || ' AND (a.active_until IS NULL OR a.active_until >= (SELECT (statement_timestamp() AT TIME ZONE l.timezone)::date FROM bm.locations l WHERE l.tenant_id = a.tenant_id AND l.id = a.location_id)))');

  body := pg_get_functiondef('bm.pnc_cutoff(uuid,uuid)'::regprocedure);
  IF (length(body) - length(replace(body, pnc_anchor, ''))) / length(pnc_anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pnc_cutoff definition'; END IF;
  EXECUTE replace(body, pnc_anchor,
    'AND p.effective_from <= (SELECT (statement_timestamp() AT TIME ZONE l.timezone)::date FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc)');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
