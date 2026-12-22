-- A partner gets the owner's access, however they are added (owner, 21 Dec 2026).
--
-- Until now an invited partner joined with no permissions at all: accepting the invitation created the membership and
-- nothing else. A partner added from an existing account, or by a role change, got 14 of the owner's 19 modules:
-- Operations, Schedules, Advances, Sales categories and Retention were missing. Now all three ways hand down every
-- business-wide module the person adding them holds:
--   * from the owner, all of them; from a restricted partner, never more than they hold themselves;
--   * as an owner delegation, the source every existing access rule accepts for a partner (some rules, such as
--     sending invitations, only follow delegations from the owner). The chain is still rechecked on every read.
-- Existing partners are repaired once, below. A partner whose access someone has changed by hand is left alone.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.partner_access_seed(t uuid, member uuid, added_by uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE added integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = member
                   AND m.role = 'partner' AND m.status = 'active')
     OR NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = t AND m.id = added_by AND m.status = 'active')
     OR member = added_by
     OR EXISTS (SELECT 1 FROM bm.permission_grants g WHERE g.tenant_id = t AND g.membership_id = member AND g.revoked_at IS NULL) THEN
    RETURN 0;
  END IF;
  INSERT INTO bm.permission_grants
    (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate, granted_by_membership_id, grant_source)
  SELECT t, gen_random_uuid(), member, NULL, held.feature, held.actions, ARRAY['*']::text[], true, added_by, 'owner_delegation'
    FROM (SELECT DISTINCT ON (g.feature) g.feature, g.actions
            FROM bm.permission_grants g
           WHERE g.tenant_id = t AND g.membership_id = added_by AND g.location_id IS NULL AND g.can_delegate
             AND '*' = ANY (g.fields) AND g.revoked_at IS NULL AND g.starts_at <= statement_timestamp()
             AND (g.ends_at IS NULL OR g.ends_at > statement_timestamp())
           ORDER BY g.feature, cardinality(g.actions) DESC, g.id) held;
  GET DIAGNOSTICS added = ROW_COUNT;
  RETURN added;
END
$$;
ALTER FUNCTION bm.partner_access_seed(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.partner_access_seed(uuid, uuid, uuid) FROM PUBLIC, bm_app, bm_worker;
-- Only the accept-invitation function calls it. The app hands down grants itself (access.ts partnerGrants).
GRANT EXECUTE ON FUNCTION bm.partner_access_seed(uuid, uuid, uuid) TO bm_bootstrap_owner;

DO $redeem$
DECLARE original text;
  anchor text := '  IF invitation.location_id IS NOT NULL THEN
    PERFORM bm.enrollment_place_new_member(';
BEGIN
  original := pg_get_functiondef('bm.redeem_user_enrollment_invitation(uuid,text,text)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected redeem_user_enrollment_invitation definition';
  END IF;
  EXECUTE replace(original, anchor, '  IF invitation.intended_role=''partner'' THEN
    PERFORM bm.partner_access_seed(invitation.tenant_id, resolved_membership_id, invitation.issued_by_membership_id);
  END IF;
' || anchor);
END $redeem$;

-- Repair: partners who never had any grant, and partners who still have exactly the old, untouched set.
DO $repair$
DECLARE person record; owner_membership uuid;
BEGIN
  FOR person IN
    SELECT m.tenant_id, m.id FROM bm.tenant_memberships m
     WHERE m.role = 'partner' AND m.status = 'active'
       AND NOT EXISTS (SELECT 1 FROM bm.permission_grants g WHERE g.tenant_id = m.tenant_id AND g.membership_id = m.id
                         AND (g.revoked_at IS NOT NULL OR g.grant_source <> 'role_template' OR g.location_id IS NOT NULL))
       AND (SELECT count(*) FROM bm.permission_grants g WHERE g.tenant_id = m.tenant_id AND g.membership_id = m.id) IN (0, 14)
  LOOP
    SELECT o.id INTO owner_membership FROM bm.tenant_memberships o
     WHERE o.tenant_id = person.tenant_id AND o.role = 'primary_owner' AND o.protected_primary AND o.status = 'active'
     ORDER BY o.id LIMIT 1;
    CONTINUE WHEN owner_membership IS NULL;
    UPDATE bm.permission_grants SET revoked_at = transaction_timestamp(), version = version + 1
     WHERE tenant_id = person.tenant_id AND membership_id = person.id AND revoked_at IS NULL;
    PERFORM bm.partner_access_seed(person.tenant_id, person.id, owner_membership);
  END LOOP;
END $repair$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
