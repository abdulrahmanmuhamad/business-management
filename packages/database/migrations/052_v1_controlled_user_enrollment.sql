-- V1 controlled user enrollment. Migrations 001-051 are immutable.
-- Public signup remains disabled; all enrollment authority is bounded here.

GRANT CREATE ON SCHEMA bm TO bm_bootstrap_owner;

CREATE TABLE bm.first_owner_enrollment_records (
  id text PRIMARY KEY CHECK (id = 'v1'),
  user_id uuid NOT NULL UNIQUE REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  normalized_email text NOT NULL UNIQUE,
  completed_at timestamptz NOT NULL DEFAULT transaction_timestamp()
);

ALTER TABLE bm.first_owner_enrollment_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.first_owner_enrollment_records FORCE ROW LEVEL SECURITY;
CREATE POLICY first_owner_enrollment_owner_access ON bm.first_owner_enrollment_records
  TO bm_bootstrap_owner USING (true) WITH CHECK (true);
REVOKE ALL ON bm.first_owner_enrollment_records
  FROM PUBLIC, bm_app, bm_worker, bm_queue_executor, bm_bootstrap_executor;
GRANT SELECT, INSERT ON bm.first_owner_enrollment_records TO bm_bootstrap_owner;
GRANT SELECT, INSERT, UPDATE ON bm_auth.users TO bm_bootstrap_owner;

CREATE FUNCTION bm.enroll_first_owner(requested_email text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  normalized_email text := lower(btrim(requested_email));
  existing_record record;
  existing_identity record;
  resolved_user_id uuid := gen_random_uuid();
BEGIN
  IF requested_email IS NULL OR octet_length(requested_email) > 254 OR
     requested_email ~ '[[:cntrl:]]' OR normalized_email = '' OR
     normalized_email !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$' THEN
    RAISE EXCEPTION 'first-owner enrollment input is invalid'
      USING ERRCODE = 'BM422', CONSTRAINT = 'first_owner_email_invalid';
  END IF;

  -- Shared with bootstrap_first_business in migration 051. This serializes the
  -- enrollment/bootstrap economic boundary without changing protected history.
  PERFORM pg_advisory_xact_lock(51051, 1);

  SELECT * INTO existing_record FROM bm.first_owner_enrollment_records WHERE id = 'v1';
  IF FOUND THEN
    IF existing_record.normalized_email = normalized_email THEN RETURN; END IF;
    RAISE EXCEPTION 'first-owner enrollment is unavailable'
      USING ERRCODE = 'BM409', CONSTRAINT = 'first_owner_enrollment_already_used';
  END IF;

  IF EXISTS (SELECT 1 FROM bm.first_business_bootstrap_records LIMIT 1) OR
     EXISTS (SELECT 1 FROM bm.tenants LIMIT 1) THEN
    RAISE EXCEPTION 'first-owner enrollment is unavailable'
      USING ERRCODE = 'BM409', CONSTRAINT = 'first_owner_enrollment_bootstrap_completed';
  END IF;

  SELECT id, email_verified, status INTO existing_identity
    FROM bm_auth.users WHERE email = normalized_email FOR UPDATE;
  IF FOUND THEN
    RAISE EXCEPTION 'first-owner identity is incompatible'
      USING ERRCODE = 'BM409', CONSTRAINT = 'first_owner_identity_incompatible';
  END IF;

  INSERT INTO bm_auth.users
    (id, name, email, email_verified, status, created_at, updated_at)
  VALUES
    (resolved_user_id, 'Pending first owner', normalized_email, false, 'active',
     transaction_timestamp(), transaction_timestamp());
  INSERT INTO bm.first_owner_enrollment_records (id, user_id, normalized_email)
  VALUES ('v1', resolved_user_id, normalized_email);
END
$$;

ALTER FUNCTION bm.enroll_first_owner(text) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.enroll_first_owner(text)
  FROM PUBLIC, bm_app, bm_worker, bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.enroll_first_owner(text) TO bm_bootstrap_executor;

CREATE TABLE bm.user_enrollment_invitations (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  recipient_email text NOT NULL,
  intended_role text NOT NULL CHECK (intended_role IN ('employee','manager','partner')),
  token_hash text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  issued_by_membership_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  redeemed_at timestamptz,
  redeemed_by_user_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  membership_id uuid,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (token_hash),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, issued_by_membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id)
    REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  CHECK (expires_at > created_at),
  CHECK (NOT (revoked_at IS NOT NULL AND redeemed_at IS NOT NULL)),
  CHECK ((redeemed_at IS NULL) = (redeemed_by_user_id IS NULL)),
  CHECK ((redeemed_at IS NULL) = (membership_id IS NULL))
);

CREATE INDEX user_enrollment_invitations_tenant_created_idx
  ON bm.user_enrollment_invitations(tenant_id, created_at DESC, id DESC);
CREATE INDEX user_enrollment_invitations_recipient_idx
  ON bm.user_enrollment_invitations(recipient_email, expires_at)
  WHERE revoked_at IS NULL AND redeemed_at IS NULL;

CREATE TABLE bm.user_enrollment_commands (
  tenant_id uuid NOT NULL,
  actor_id uuid NOT NULL,
  operation text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, actor_id, operation, idempotency_key),
  FOREIGN KEY (tenant_id) REFERENCES bm.tenants(id) ON DELETE RESTRICT
  ,CHECK (char_length(idempotency_key) BETWEEN 8 AND 200 AND idempotency_key !~ '[[:cntrl:]]')
);

ALTER TABLE bm.user_enrollment_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.user_enrollment_invitations FORCE ROW LEVEL SECURITY;
ALTER TABLE bm.user_enrollment_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.user_enrollment_commands FORCE ROW LEVEL SECURITY;
CREATE POLICY user_enrollment_invitation_owner_access ON bm.user_enrollment_invitations
  TO bm_bootstrap_owner USING (true) WITH CHECK (true);
CREATE POLICY user_enrollment_command_owner_access ON bm.user_enrollment_commands
  TO bm_bootstrap_owner USING (true) WITH CHECK (true);
REVOKE ALL ON bm.user_enrollment_invitations, bm.user_enrollment_commands
  FROM PUBLIC, bm_app, bm_worker, bm_queue_executor;
GRANT SELECT, INSERT, UPDATE ON bm.user_enrollment_invitations TO bm_bootstrap_owner;
GRANT SELECT, INSERT ON bm.user_enrollment_commands TO bm_bootstrap_owner;
GRANT SELECT, INSERT, UPDATE ON bm.tenant_memberships TO bm_bootstrap_owner;
GRANT SELECT, INSERT ON bm.audit_events TO bm_bootstrap_owner;
GRANT SELECT ON bm.permission_grants, bm_auth.sessions TO bm_bootstrap_owner;

CREATE FUNCTION bm.enrollment_management_context(requested_session_id uuid)
RETURNS TABLE(actor_id uuid, tenant_id uuid, membership_id uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
  SELECT session.user_id, session.selected_tenant_id, membership.id
    FROM bm_auth.sessions session
    JOIN bm_auth.users identity ON identity.id=session.user_id AND identity.status='active'
    JOIN bm.tenant_memberships membership
      ON membership.tenant_id = session.selected_tenant_id
     AND membership.user_id = session.user_id
     AND membership.status = 'active'
   WHERE current_setting('role',true)='bm_app'
     AND pg_has_role(session_user,'bm_app','MEMBER')
     AND NOT pg_has_role(session_user,'bm_worker','MEMBER')
     AND NOT pg_has_role(session_user,'bm_queue_executor','MEMBER')
     AND session.id=requested_session_id
     AND session.auth_method IN('email_otp','passkey')
     AND session.authenticated_at<=statement_timestamp()
     AND statement_timestamp()<session.expires_at
     AND (
       (membership.role = 'primary_owner' AND membership.protected_primary) OR
       EXISTS (
         WITH RECURSIVE candidate AS (
           SELECT permission.*,subject.role AS subject_role,subject.protected_primary
             FROM bm.permission_grants permission
             JOIN bm.tenant_memberships subject ON subject.tenant_id=permission.tenant_id
              AND subject.id=permission.membership_id AND subject.status='active'
            WHERE permission.tenant_id=membership.tenant_id AND permission.revoked_at IS NULL
              AND permission.starts_at<=statement_timestamp()
              AND (permission.ends_at IS NULL OR statement_timestamp()<permission.ends_at)
         ), effective AS (
           SELECT permission.* FROM candidate permission
            WHERE permission.grant_source='role_template' AND permission.location_id IS NULL
              AND permission.subject_role='primary_owner' AND permission.protected_primary
           UNION
           SELECT child.* FROM candidate child JOIN effective parent
             ON parent.membership_id=child.granted_by_membership_id
            WHERE child.grant_source='owner_delegation' AND parent.can_delegate
              AND parent.feature=child.feature AND parent.location_id IS NOT DISTINCT FROM child.location_id
              AND child.actions<@parent.actions
              AND (ARRAY['*']::text[]<@parent.fields OR child.fields<@parent.fields)
              AND child.subject_role IN ('partner','manager')
         )
         SELECT 1 FROM effective permission WHERE permission.membership_id=membership.id
           AND permission.location_id IS NULL AND permission.feature='memberships'
           AND 'manage_assignments'=ANY(permission.actions)
           AND ('*'=ANY(permission.fields) OR 'enrollment_invitation'=ANY(permission.fields))
       )
     )
$$;

ALTER FUNCTION bm.enrollment_management_context(uuid) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.enrollment_management_context(uuid) FROM PUBLIC, bm_worker, bm_queue_executor;

CREATE FUNCTION bm.create_user_enrollment_invitation(
  requested_session_id uuid,
  requested_email text,
  requested_role text,
  requested_expires_in_hours integer,
  requested_token_hash text,
  requested_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
  context record;
  normalized_email text := lower(btrim(requested_email));
  request_hash text;
  requested_expires_at timestamptz;
  prior record;
  invitation_id uuid := gen_random_uuid();
  identity_id uuid;
  result jsonb;
BEGIN
  SELECT * INTO context FROM bm.enrollment_management_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM403'; END IF;
  IF requested_email IS NULL OR octet_length(requested_email) > 254 OR requested_email ~ '[[:cntrl:]]' OR
     normalized_email !~ '^[a-z0-9.!#$%&''*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$' OR
     requested_role NOT IN ('employee','manager','partner') OR
     requested_expires_in_hours IS NULL OR requested_expires_in_hours < 1 OR requested_expires_in_hours > 168 OR
     requested_token_hash !~ '^[0-9a-f]{64}$' OR
     requested_idempotency_key IS NULL OR char_length(requested_idempotency_key) NOT BETWEEN 8 AND 200 OR
     requested_idempotency_key ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid enrollment invitation request' USING ERRCODE='BM422';
  END IF;
  request_hash := encode(sha256(convert_to(jsonb_build_object(
    'operation','enrollment.create','tenant_id',context.tenant_id,'email',normalized_email,
    'role',requested_role,'expires_in_hours',requested_expires_in_hours,'token_hash',requested_token_hash
  )::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || context.actor_id::text || ':' || requested_idempotency_key, 52052));
  SELECT * INTO prior FROM bm.user_enrollment_commands
   WHERE tenant_id=context.tenant_id AND actor_id=context.actor_id
     AND operation='enrollment.create' AND idempotency_key=requested_idempotency_key;
  IF FOUND THEN
    IF prior.request_hash <> request_hash THEN
      RAISE EXCEPTION 'enrollment invitation idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='user_enrollment_idempotency_conflict';
    END IF;
    RETURN prior.response;
  END IF;

  requested_expires_at := statement_timestamp() + make_interval(hours => requested_expires_in_hours);

  SELECT id INTO identity_id FROM bm_auth.users WHERE email=normalized_email FOR UPDATE;
  IF NOT FOUND THEN
    identity_id := gen_random_uuid();
    INSERT INTO bm_auth.users(id,name,email,email_verified,status,created_at,updated_at)
    VALUES(identity_id,'Pending invited user',normalized_email,false,'active',transaction_timestamp(),transaction_timestamp());
  END IF;
  IF EXISTS (SELECT 1 FROM bm.tenant_memberships WHERE tenant_id=context.tenant_id AND user_id=identity_id) THEN
    RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM409',CONSTRAINT='user_enrollment_existing_membership';
  END IF;
  INSERT INTO bm.user_enrollment_invitations
    (tenant_id,id,recipient_email,intended_role,token_hash,issued_by_membership_id,expires_at)
  VALUES(context.tenant_id,invitation_id,normalized_email,requested_role,requested_token_hash,context.membership_id,requested_expires_at);
  result := jsonb_build_object('id',invitation_id,'version',1,'expires_at',requested_expires_at);
  INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
  VALUES(context.tenant_id,context.actor_id,'enrollment.create',requested_idempotency_key,request_hash,result);
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(context.tenant_id,gen_random_uuid(),context.actor_id,'user','enrollment.invitation.created','enrollment_invitation',invitation_id,1,jsonb_build_object('invitation_id',invitation_id));
  RETURN result;
END
$$;

CREATE FUNCTION bm.list_user_enrollment_invitations(requested_session_id uuid, requested_limit integer DEFAULT 50)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE context record; items jsonb;
BEGIN
  SELECT * INTO context FROM bm.enrollment_management_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM403'; END IF;
  IF requested_limit < 1 OR requested_limit > 100 THEN RAISE EXCEPTION 'invalid request' USING ERRCODE='BM422'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'id',invitation.id,'recipient_label',regexp_replace(invitation.recipient_email,'^(.).+(@.+)$','\1***\2'),
    'intended_role',invitation.intended_role,'created_at',invitation.created_at,'expires_at',invitation.expires_at,
    'version',invitation.version,'state',CASE WHEN invitation.redeemed_at IS NOT NULL THEN 'redeemed'
      WHEN invitation.revoked_at IS NOT NULL THEN 'revoked' WHEN statement_timestamp()>=invitation.expires_at THEN 'expired' ELSE 'pending' END
  ) ORDER BY invitation.created_at DESC, invitation.id DESC),'[]'::jsonb) INTO items
  FROM (SELECT * FROM bm.user_enrollment_invitations WHERE tenant_id=context.tenant_id ORDER BY created_at DESC,id DESC LIMIT requested_limit) invitation;
  RETURN jsonb_build_object('items',items);
END
$$;

CREATE FUNCTION bm.revoke_user_enrollment_invitation(requested_session_id uuid, requested_id uuid, requested_version integer, requested_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; current_row record; prior record; request_hash text; result jsonb;
BEGIN
  SELECT * INTO context FROM bm.enrollment_management_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM403'; END IF;
  IF requested_id IS NULL OR requested_version IS NULL OR requested_version < 1 OR requested_idempotency_key IS NULL OR
     char_length(requested_idempotency_key) NOT BETWEEN 8 AND 200 OR requested_idempotency_key ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid enrollment invitation request' USING ERRCODE='BM422'; END IF;
  request_hash:=encode(sha256(convert_to(jsonb_build_object('operation','enrollment.revoke','tenant_id',context.tenant_id,
    'invitation_id',requested_id,'expected_version',requested_version)::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text||':'||context.actor_id::text||':'||requested_idempotency_key,52054));
  SELECT * INTO prior FROM bm.user_enrollment_commands WHERE tenant_id=context.tenant_id AND actor_id=context.actor_id
    AND operation='enrollment.revoke' AND idempotency_key=requested_idempotency_key;
  IF FOUND THEN
    IF prior.request_hash<>request_hash THEN RAISE EXCEPTION 'enrollment invitation idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='user_enrollment_idempotency_conflict'; END IF;
    RETURN prior.response;
  END IF;
  SELECT * INTO current_row FROM bm.user_enrollment_invitations WHERE tenant_id=context.tenant_id AND id=requested_id FOR UPDATE;
  IF NOT FOUND OR current_row.redeemed_at IS NOT NULL OR current_row.revoked_at IS NOT NULL THEN
    RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM409'; END IF;
  IF current_row.version<>requested_version THEN RAISE EXCEPTION 'enrollment invitation version conflict' USING ERRCODE='BM409'; END IF;
  UPDATE bm.user_enrollment_invitations SET revoked_at=transaction_timestamp(),version=version+1,updated_at=transaction_timestamp()
   WHERE tenant_id=context.tenant_id AND id=requested_id;
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(context.tenant_id,gen_random_uuid(),context.actor_id,'user','enrollment.invitation.revoked','enrollment_invitation',requested_id,requested_version+1,jsonb_build_object('invitation_id',requested_id));
  result:=jsonb_build_object('id',requested_id,'version',requested_version+1,'state','revoked');
  INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
  VALUES(context.tenant_id,context.actor_id,'enrollment.revoke',requested_idempotency_key,request_hash,result);
  RETURN result;
END $$;

CREATE FUNCTION bm.rotate_user_enrollment_invitation(requested_session_id uuid, requested_id uuid, requested_version integer, requested_token_hash text, requested_expires_in_hours integer, requested_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; current_row record; prior record; request_hash text; requested_expires_at timestamptz; result jsonb;
BEGIN
  SELECT * INTO context FROM bm.enrollment_management_context(requested_session_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM403'; END IF;
  IF requested_id IS NULL OR requested_version IS NULL OR requested_version<1 OR requested_token_hash !~ '^[0-9a-f]{64}$' OR
     requested_expires_in_hours IS NULL OR requested_expires_in_hours<1 OR requested_expires_in_hours>168 OR
     requested_idempotency_key IS NULL OR char_length(requested_idempotency_key) NOT BETWEEN 8 AND 200 OR requested_idempotency_key ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid enrollment invitation request' USING ERRCODE='BM422'; END IF;
  request_hash:=encode(sha256(convert_to(jsonb_build_object('operation','enrollment.rotate','tenant_id',context.tenant_id,
    'invitation_id',requested_id,'expected_version',requested_version,'expires_in_hours',requested_expires_in_hours,
    'token_hash',requested_token_hash)::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text||':'||context.actor_id::text||':'||requested_idempotency_key,52053));
  SELECT * INTO prior FROM bm.user_enrollment_commands WHERE tenant_id=context.tenant_id AND actor_id=context.actor_id
    AND operation='enrollment.rotate' AND idempotency_key=requested_idempotency_key;
  IF FOUND THEN
    IF prior.request_hash<>request_hash THEN RAISE EXCEPTION 'enrollment invitation idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='user_enrollment_idempotency_conflict'; END IF;
    RETURN prior.response;
  END IF;
  SELECT * INTO current_row FROM bm.user_enrollment_invitations WHERE tenant_id=context.tenant_id AND id=requested_id FOR UPDATE;
  IF NOT FOUND OR current_row.redeemed_at IS NOT NULL OR current_row.revoked_at IS NOT NULL OR current_row.version<>requested_version THEN
    RAISE EXCEPTION 'enrollment invitation is unavailable' USING ERRCODE='BM409'; END IF;
  requested_expires_at:=statement_timestamp()+make_interval(hours=>requested_expires_in_hours);
  UPDATE bm.user_enrollment_invitations SET token_hash=requested_token_hash,expires_at=requested_expires_at,
    version=version+1,updated_at=transaction_timestamp() WHERE tenant_id=context.tenant_id AND id=requested_id;
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(context.tenant_id,gen_random_uuid(),context.actor_id,'user','enrollment.invitation.rotated','enrollment_invitation',requested_id,requested_version+1,jsonb_build_object('invitation_id',requested_id));
  result:=jsonb_build_object('id',requested_id,'version',requested_version+1,'expires_at',requested_expires_at);
  INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
  VALUES(context.tenant_id,context.actor_id,'enrollment.rotate',requested_idempotency_key,request_hash,result);
  RETURN result;
END $$;

CREATE FUNCTION bm.user_enrollment_invitation_status(requested_token_hash text)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT COALESCE((SELECT jsonb_build_object(
    'available', revoked_at IS NULL AND redeemed_at IS NULL AND statement_timestamp()<expires_at,
    'state',CASE WHEN redeemed_at IS NOT NULL THEN 'redeemed' WHEN revoked_at IS NOT NULL THEN 'unavailable'
      WHEN statement_timestamp()>=expires_at THEN 'expired' ELSE 'pending' END,
    'recipient_label',regexp_replace(recipient_email,'^(.).+(@.+)$','\1***\2'),
    'intended_role',intended_role,'expires_at',expires_at)
    FROM bm.user_enrollment_invitations WHERE token_hash=requested_token_hash),
    jsonb_build_object('available',false,'state','unavailable'))
$$;

CREATE FUNCTION bm.user_enrollment_email_eligible(requested_email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT EXISTS(SELECT 1 FROM bm_auth.users identity WHERE identity.email=lower(btrim(requested_email))
    AND identity.email_verified AND identity.status='active') OR
    EXISTS(SELECT 1 FROM bm.first_owner_enrollment_records enrollment
      JOIN bm_auth.users identity ON identity.id=enrollment.user_id
      WHERE enrollment.normalized_email=lower(btrim(requested_email)) AND NOT identity.email_verified
        AND NOT EXISTS(SELECT 1 FROM bm.first_business_bootstrap_records)) OR
    EXISTS(SELECT 1 FROM bm.user_enrollment_invitations invitation
      WHERE invitation.recipient_email=lower(btrim(requested_email)) AND invitation.revoked_at IS NULL
        AND invitation.redeemed_at IS NULL AND statement_timestamp()<invitation.expires_at)
$$;

CREATE FUNCTION bm.user_enrollment_token_allows_email(requested_token_hash text, requested_email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
  SELECT EXISTS(SELECT 1 FROM bm.user_enrollment_invitations invitation
    WHERE invitation.token_hash=requested_token_hash
      AND invitation.recipient_email=lower(btrim(requested_email))
      AND invitation.revoked_at IS NULL AND invitation.redeemed_at IS NULL
      AND statement_timestamp()<invitation.expires_at)
$$;

CREATE FUNCTION bm.redeem_user_enrollment_invitation(requested_session_id uuid, requested_token_hash text, requested_idempotency_key text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE session_row record; invitation record; existing record; prior record; resolved_membership_id uuid:=gen_random_uuid(); request_hash text; result jsonb;
BEGIN
  SELECT session.user_id,identity.email,identity.email_verified INTO session_row
    FROM bm_auth.sessions session JOIN bm_auth.users identity ON identity.id=session.user_id
   WHERE session.id=requested_session_id AND session.auth_method IN('email_otp','passkey')
     AND session.authenticated_at<=statement_timestamp() AND statement_timestamp()<session.expires_at
     AND identity.status='active';
  IF NOT FOUND OR NOT session_row.email_verified THEN RETURN jsonb_build_object('state','unavailable'); END IF;
  IF requested_token_hash !~ '^[0-9a-f]{64}$' OR requested_idempotency_key IS NULL OR
     char_length(requested_idempotency_key) NOT BETWEEN 8 AND 200 OR requested_idempotency_key ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'invalid enrollment invitation request' USING ERRCODE='BM422'; END IF;
  SELECT * INTO invitation FROM bm.user_enrollment_invitations WHERE token_hash=requested_token_hash FOR UPDATE;
  IF NOT FOUND OR invitation.recipient_email<>session_row.email THEN
    RETURN jsonb_build_object('state','unavailable'); END IF;
  request_hash:=encode(sha256(convert_to(jsonb_build_object('operation','enrollment.redeem','tenant_id',invitation.tenant_id,
    'invitation_id',invitation.id,'token_hash',requested_token_hash,'user_id',session_row.user_id,
    'email',lower(btrim(session_row.email)))::text,'UTF8')),'hex');
  PERFORM pg_advisory_xact_lock(hashtextextended(invitation.tenant_id::text||':'||session_row.user_id::text||':'||requested_idempotency_key,52055));
  SELECT * INTO prior FROM bm.user_enrollment_commands WHERE tenant_id=invitation.tenant_id AND actor_id=session_row.user_id
    AND operation='enrollment.redeem' AND idempotency_key=requested_idempotency_key;
  IF FOUND THEN
    IF prior.request_hash<>request_hash THEN RAISE EXCEPTION 'enrollment invitation idempotency conflict' USING ERRCODE='BM409',CONSTRAINT='user_enrollment_idempotency_conflict'; END IF;
    RETURN prior.response;
  END IF;
  IF invitation.revoked_at IS NOT NULL OR statement_timestamp()>=invitation.expires_at THEN
    RETURN jsonb_build_object('state','unavailable'); END IF;
  IF invitation.redeemed_at IS NOT NULL THEN
    IF invitation.redeemed_by_user_id=session_row.user_id THEN
      result:=jsonb_build_object('state','redeemed','membership_id',invitation.membership_id);
      INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
      VALUES(invitation.tenant_id,session_row.user_id,'enrollment.redeem',requested_idempotency_key,request_hash,result);
      RETURN result;
    END IF;
    RETURN jsonb_build_object('state','unavailable');
  END IF;
  SELECT id INTO existing FROM bm.tenant_memberships WHERE tenant_id=invitation.tenant_id AND user_id=session_row.user_id FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('state','unavailable'); END IF;
  INSERT INTO bm.tenant_memberships(tenant_id,id,user_id,role,status,protected_primary,activated_at)
  VALUES(invitation.tenant_id,resolved_membership_id,session_row.user_id,invitation.intended_role,'active',false,transaction_timestamp());
  UPDATE bm.user_enrollment_invitations SET redeemed_at=transaction_timestamp(),redeemed_by_user_id=session_row.user_id,
    membership_id=resolved_membership_id,version=version+1,updated_at=transaction_timestamp()
   WHERE tenant_id=invitation.tenant_id AND id=invitation.id;
  INSERT INTO bm.audit_events(tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
  VALUES(invitation.tenant_id,gen_random_uuid(),session_row.user_id,'user','enrollment.invitation.redeemed','enrollment_invitation',invitation.id,invitation.version+1,jsonb_build_object('invitation_id',invitation.id,'membership_id',resolved_membership_id));
  result:=jsonb_build_object('state','redeemed','membership_id',resolved_membership_id);
  INSERT INTO bm.user_enrollment_commands(tenant_id,actor_id,operation,idempotency_key,request_hash,response)
  VALUES(invitation.tenant_id,session_row.user_id,'enrollment.redeem',requested_idempotency_key,request_hash,result);
  RETURN result;
END $$;

ALTER FUNCTION bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.list_user_enrollment_invitations(uuid,integer) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.revoke_user_enrollment_invitation(uuid,uuid,integer,text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.rotate_user_enrollment_invitation(uuid,uuid,integer,text,integer,text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.user_enrollment_invitation_status(text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.user_enrollment_email_eligible(text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.user_enrollment_token_allows_email(text,text) OWNER TO bm_bootstrap_owner;
ALTER FUNCTION bm.redeem_user_enrollment_invitation(uuid,text,text) OWNER TO bm_bootstrap_owner;
REVOKE ALL ON FUNCTION bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text),
  bm.list_user_enrollment_invitations(uuid,integer),bm.revoke_user_enrollment_invitation(uuid,uuid,integer,text),
  bm.rotate_user_enrollment_invitation(uuid,uuid,integer,text,integer,text),bm.user_enrollment_invitation_status(text),
  bm.user_enrollment_email_eligible(text),bm.user_enrollment_token_allows_email(text,text),
  bm.redeem_user_enrollment_invitation(uuid,text,text) FROM PUBLIC,bm_worker,bm_queue_executor;
GRANT EXECUTE ON FUNCTION bm.create_user_enrollment_invitation(uuid,text,text,integer,text,text),
  bm.list_user_enrollment_invitations(uuid,integer),bm.revoke_user_enrollment_invitation(uuid,uuid,integer,text),
  bm.rotate_user_enrollment_invitation(uuid,uuid,integer,text,integer,text),bm.redeem_user_enrollment_invitation(uuid,text,text)
  TO bm_app;
GRANT EXECUTE ON FUNCTION bm.user_enrollment_invitation_status(text),bm.user_enrollment_email_eligible(text)
  TO bm_app, bm_bootstrap_executor;
GRANT EXECUTE ON FUNCTION bm.user_enrollment_token_allows_email(text,text) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_bootstrap_owner;
