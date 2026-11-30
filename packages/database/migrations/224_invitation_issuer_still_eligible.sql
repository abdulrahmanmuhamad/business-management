-- An invitation counts only while its sender may still invite, everywhere it is read (post-#240 audit CP26, CP27).
--
-- CP27: bm.enrollment_issuer_may_invite checked the sender's membership but not their sign-in account. A sender whose
--   account was suspended or disabled (membership still active) kept invitations working. It now also needs the
--   sender's account to be active. The lists, the manager's list and redemption all use this one check.
-- CP26: the public status page and the sign-in code for an invitation link did not use the check: a link whose sender
--   may no longer invite still showed "pending" (with the masked email) and still got a sign-in code sent for it. Now
--   the status is the same "unavailable" reply as an unknown link, and the link no longer makes an email eligible for
--   a code. Ordinary sign-in (an active, verified account) is unchanged; redemption already refused.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.enrollment_issuer_may_invite(t uuid, issuer uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  -- Only invitations to a store (sent with Invite people) are checked; guest invitations have their own pass.
  SELECT issuer IS NULL OR loc IS NULL OR EXISTS (
    SELECT 1 FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id AND u.status = 'active'
     WHERE m.tenant_id = t AND m.id = issuer AND m.status = 'active'
       AND (m.role IN ('primary_owner', 'partner')
            OR (m.role = 'manager' AND EXISTS (SELECT 1 FROM bm.manager_invite_stores(t, issuer) x WHERE x.location_id = loc))))
$function$;
ALTER FUNCTION bm.enrollment_issuer_may_invite(uuid, uuid, uuid) OWNER TO bm_queue_executor;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.user_enrollment_invitation_status(requested_token_hash text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT jsonb_build_object(
    'available', revoked_at IS NULL AND redeemed_at IS NULL AND statement_timestamp()<expires_at,
    'state',CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN revoked_at IS NOT NULL THEN 'unavailable'
      WHEN statement_timestamp()>=expires_at THEN 'expired' ELSE 'pending' END,
    'recipient_label',regexp_replace(recipient_email,'^(.).+(@.+)$','\1***\2'),
    'intended_role',intended_role,'expires_at',expires_at)
    FROM bm.user_enrollment_invitations WHERE token_hash=requested_token_hash
      -- Post-#240 audit CP26: a pending link whose sender may no longer invite reads like an unknown link.
      AND (redeemed_at IS NOT NULL OR bm.enrollment_issuer_may_invite(tenant_id, issued_by_membership_id, location_id))),
    jsonb_build_object('available',false,'state','unavailable'))
$function$;
ALTER FUNCTION bm.user_enrollment_invitation_status(text) OWNER TO bm_bootstrap_owner;

CREATE OR REPLACE FUNCTION bm.user_enrollment_token_allows_email(requested_token_hash text, requested_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS(SELECT 1 FROM bm.user_enrollment_invitations invitation
    WHERE invitation.token_hash=requested_token_hash
      AND invitation.recipient_email=lower(btrim(requested_email))
      AND invitation.revoked_at IS NULL AND invitation.redeemed_at IS NULL
      AND statement_timestamp()<invitation.expires_at
      AND bm.enrollment_issuer_may_invite(invitation.tenant_id, invitation.issued_by_membership_id, invitation.location_id))
$function$;
ALTER FUNCTION bm.user_enrollment_token_allows_email(text, text) OWNER TO bm_bootstrap_owner;

CREATE OR REPLACE FUNCTION bm.user_enrollment_email_eligible(requested_email text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT EXISTS(SELECT 1 FROM bm_auth.users identity WHERE identity.email=lower(btrim(requested_email))
    AND identity.email_verified AND identity.status='active') OR
    EXISTS(SELECT 1 FROM bm.first_owner_enrollment_records enrollment
      JOIN bm_auth.users identity ON identity.id=enrollment.user_id
      WHERE enrollment.normalized_email=lower(btrim(requested_email)) AND NOT identity.email_verified
        AND NOT EXISTS(SELECT 1 FROM bm.first_business_bootstrap_records)) OR
    EXISTS(SELECT 1 FROM bm.user_enrollment_invitations invitation
      WHERE invitation.recipient_email=lower(btrim(requested_email)) AND invitation.revoked_at IS NULL
        AND invitation.redeemed_at IS NULL AND statement_timestamp()<invitation.expires_at
        AND bm.enrollment_issuer_may_invite(invitation.tenant_id, invitation.issued_by_membership_id, invitation.location_id))
$function$;
ALTER FUNCTION bm.user_enrollment_email_eligible(text) OWNER TO bm_bootstrap_owner;
