-- One open invitation per email in a business (owner, 18 Nov 2026).
--
-- A manager invited the same person twice (Liberty and Park Circle); both stayed "pending" and the person could
-- accept only one. A business now allows one open invitation (not accepted, not revoked, not expired) per email.
-- To add the person to another store, they accept the first invitation and the manager then assigns them.
-- Both creation paths are patched: the owner's create_user_enrollment_invitation and the manager's
-- manager_invite_create. An idempotent retry of the same request still returns its own invitation, because that
-- check runs before this one. Existing duplicates are left alone (revoke them by hand); no unique index is added,
-- so this migration cannot fail on data already present.
-- Append-only: each function is patched at an exact anchor that must occur exactly once.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE
  original text; definition text; anchor text; guard text;
  guard_template text := $g$
  PERFORM pg_advisory_xact_lock(hashtextextended('open-invitation:' || %1$s || ':' || %2$s, 52052));
  IF EXISTS (SELECT 1 FROM bm.user_enrollment_invitations o
              WHERE o.tenant_id = %1$s AND o.recipient_email = %2$s AND o.redeemed_at IS NULL AND o.revoked_at IS NULL
                AND o.expires_at > statement_timestamp()) THEN
    RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE = 'BM409', CONSTRAINT = 'user_enrollment_open_invitation';
  END IF;
$g$;
BEGIN
  -- Owner path: ahead of the existing-membership check.
  original := pg_get_functiondef('bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text)'::regprocedure);
  anchor := '  SELECT id INTO identity_id FROM bm_auth.users WHERE email=normalized_email FOR UPDATE;';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected create_user_enrollment_invitation definition';
  END IF;
  guard := format(guard_template, 'context.tenant_id', 'normalized_email');
  EXECUTE replace(original, anchor, guard || anchor);

  -- Manager path: ahead of the account lookup, after the idempotent-retry return.
  original := pg_get_functiondef('bm.manager_invite_create(uuid,text,text,uuid,integer,text)'::regprocedure);
  anchor := '  SELECT u.id INTO identity_id FROM bm_auth.users u WHERE u.email = v_email;';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected manager_invite_create definition';
  END IF;
  guard := format(guard_template, 's.tenant_id', 'v_email');
  EXECUTE replace(original, anchor, guard || anchor);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
