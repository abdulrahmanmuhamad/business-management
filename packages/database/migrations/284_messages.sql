-- Messages (owner, 25 Dec 2026; docs/engineering/messages-design.md): announcements, one team chat for each location and
-- private one-to-one chats.
--
--   * Who is at a location: the owner, partners with every store, and everyone with an active assignment there today
--     (partners for some stores count through theirs). Nobody else, and never a support session.
--   * Who read something is told to its author only. For anyone else, the owner included, the read keys are left out.
--   * A private chat can be read by its two people only, whatever their role. The server keeps ciphertext; a CHECK
--     refuses a private row with readable text. Nothing about it goes to the audit log, the outbox or a customer export.
--   * An edit starts the reading again: "read by" always means the words as they are now.
--   * bm.msg_reads gets one row for each person at the moment of sending, so "unread" and "not yet" mean the people the
--     message was sent to. Someone who joins later sees the older messages without a pile of unread ones.
--   * Notices go straight into the inbox, not through the outbox: at most one unread notice for each person and channel,
--     push only, and quiet for an employee outside their shift unless the announcement is urgent.
--   * Team and private messages are kept one year, announcements three years (bm.msg_purge, run by the worker).
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.msg_channels (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('announcements', 'team', 'private')),
  location_id uuid,
  user_a uuid, user_b uuid, opened_by uuid,
  last_seq bigint NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, user_a) REFERENCES bm.tenant_memberships(tenant_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, user_b) REFERENCES bm.tenant_memberships(tenant_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT msg_channels_shape CHECK (CASE WHEN kind = 'private'
    THEN location_id IS NULL AND user_a IS NOT NULL AND user_b IS NOT NULL AND user_a < user_b AND opened_by IS NOT NULL AND opened_by IN (user_a, user_b)
    ELSE location_id IS NOT NULL AND user_a IS NULL AND user_b IS NULL AND opened_by IS NULL END)
);
CREATE UNIQUE INDEX msg_channels_location ON bm.msg_channels (tenant_id, location_id, kind) WHERE kind <> 'private';
CREATE UNIQUE INDEX msg_channels_pair ON bm.msg_channels (tenant_id, user_a, user_b) WHERE kind = 'private';
CREATE INDEX msg_channels_second ON bm.msg_channels (tenant_id, user_b) WHERE kind = 'private';

CREATE TABLE bm.msg_messages (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  channel_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('announcements', 'team', 'private')),
  seq bigint NOT NULL CHECK (seq > 0),
  author_id uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  title text CHECK (char_length(title) BETWEEN 1 AND 120),
  body text CHECK (char_length(body) BETWEEN 1 AND 4000),
  sender_key_id text CHECK (sender_key_id ~ '^[a-f0-9]{64}$'),
  recipient_key_id text CHECK (recipient_key_id ~ '^[a-f0-9]{64}$'),
  salt bytea CHECK (octet_length(salt) = 16),
  iv bytea CHECK (octet_length(iv) = 12),
  ciphertext bytea CHECK (octet_length(ciphertext) BETWEEN 17 AND 24576),
  photo_id uuid,
  pinned boolean NOT NULL DEFAULT false,
  urgent boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  edited_at timestamptz,
  removed_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, channel_id, seq),
  FOREIGN KEY (tenant_id, channel_id) REFERENCES bm.msg_channels(tenant_id, id) ON DELETE RESTRICT,
  -- A private row never has readable text; any other row never has ciphertext; a removed row has neither.
  CONSTRAINT msg_messages_content CHECK (CASE
    WHEN removed_at IS NOT NULL THEN num_nonnulls(title, body, sender_key_id, recipient_key_id, salt, iv, ciphertext, photo_id) = 0
    WHEN kind = 'private' THEN num_nonnulls(title, body) = 0 AND num_nulls(sender_key_id, recipient_key_id, salt, iv, ciphertext) = 0
    ELSE body IS NOT NULL AND (title IS NOT NULL) = (kind = 'announcements') AND num_nonnulls(sender_key_id, recipient_key_id, salt, iv, ciphertext) = 0 END),
  CONSTRAINT msg_messages_flags CHECK (kind = 'announcements' OR NOT (pinned OR urgent)),
  CONSTRAINT msg_messages_private_edit CHECK (kind <> 'private' OR edited_at IS NULL)
);
CREATE INDEX msg_messages_pinned ON bm.msg_messages (tenant_id, channel_id, seq DESC) WHERE pinned;
CREATE INDEX msg_messages_sender_key ON bm.msg_messages (tenant_id, channel_id, sender_key_id) WHERE sender_key_id IS NOT NULL;
CREATE INDEX msg_messages_recipient_key ON bm.msg_messages (tenant_id, channel_id, recipient_key_id) WHERE recipient_key_id IS NOT NULL;
CREATE INDEX msg_messages_age ON bm.msg_messages (kind, created_at);

CREATE TABLE bm.msg_reads (
  tenant_id uuid NOT NULL, message_id uuid NOT NULL, user_id uuid NOT NULL, channel_id uuid NOT NULL,
  read_at timestamptz,
  PRIMARY KEY (tenant_id, message_id, user_id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES bm.msg_messages(tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX msg_reads_unread ON bm.msg_reads (tenant_id, user_id, channel_id) WHERE read_at IS NULL;

-- A photo waits here for its message; one that is never sent is cleared after a day.
CREATE TABLE bm.msg_photos (
  tenant_id uuid NOT NULL REFERENCES bm.tenants(id) ON DELETE RESTRICT,
  id uuid NOT NULL,
  location_id uuid, chat_id uuid,
  message_id uuid,
  uploaded_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  media_type text NOT NULL,
  encrypted boolean NOT NULL,
  -- Empty once its message was removed. The row then counts for the daily limit until the purge.
  bytes bytea CHECK (octet_length(bytes) BETWEEN 1 AND 1100000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, chat_id) REFERENCES bm.msg_channels(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, message_id) REFERENCES bm.msg_messages(tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT msg_photos_wiped CHECK (bytes IS NOT NULL OR message_id IS NULL),
  CONSTRAINT msg_photos_place CHECK (num_nonnulls(location_id, chat_id) = 1 AND encrypted = (chat_id IS NOT NULL)
    AND media_type = ANY (CASE WHEN encrypted THEN ARRAY['application/octet-stream'] ELSE ARRAY['image/jpeg', 'image/png', 'image/webp'] END))
);
ALTER TABLE bm.msg_photos ALTER COLUMN bytes SET STORAGE EXTERNAL;
CREATE UNIQUE INDEX msg_photos_message ON bm.msg_photos (tenant_id, message_id) WHERE message_id IS NOT NULL;
CREATE INDEX msg_photos_waiting ON bm.msg_photos (created_at) WHERE message_id IS NULL;
CREATE INDEX msg_photos_person ON bm.msg_photos (tenant_id, uploaded_by, created_at);

-- Private chat keys. The private key is here only wrapped, by the recovery code or by a passkey the server never sees.
-- Older public keys stay: messages sent with them must still open. A wrapped copy that is replaced is kept for a time, so
-- that someone with a stolen session cannot destroy a person's history by writing a useless one over it.
CREATE TABLE bm.msg_user_keys (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, key_id text NOT NULL,
  public_key bytea NOT NULL CHECK (octet_length(public_key) = 65 AND get_byte(public_key, 0) = 4),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz,
  PRIMARY KEY (tenant_id, user_id, key_id),
  UNIQUE (tenant_id, key_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES bm.tenant_memberships(tenant_id, user_id) ON DELETE RESTRICT,
  CONSTRAINT msg_user_keys_id CHECK (key_id = encode(sha256(public_key), 'hex')),
  CONSTRAINT msg_user_keys_retired CHECK (active = (retired_at IS NULL))
);
CREATE UNIQUE INDEX msg_user_keys_active ON bm.msg_user_keys (tenant_id, user_id) WHERE active;
CREATE TABLE bm.msg_key_wraps (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), user_id uuid NOT NULL, key_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('recovery', 'passkey')),
  credential_id text CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) <= 1400),
  prf_salt bytea CHECK (octet_length(prf_salt) = 32),
  salt bytea NOT NULL CHECK (octet_length(salt) BETWEEN 16 AND 64),
  iv bytea NOT NULL CHECK (octet_length(iv) = 12),
  wrapped bytea NOT NULL CHECK (octet_length(wrapped) BETWEEN 48 AND 1024),
  -- Saved by itself, not together with its key (for the daily limit).
  added_later boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  retired_at timestamptz, keep_until timestamptz,
  PRIMARY KEY (tenant_id, id),
  CONSTRAINT msg_key_wraps_retired CHECK ((retired_at IS NULL) = (keep_until IS NULL)),
  FOREIGN KEY (tenant_id, user_id, key_id) REFERENCES bm.msg_user_keys(tenant_id, user_id, key_id) ON DELETE CASCADE,
  CONSTRAINT msg_key_wraps_kind CHECK (num_nulls(credential_id, prf_salt) = CASE kind WHEN 'passkey' THEN 0 ELSE 2 END)
);

CREATE UNIQUE INDEX msg_key_wraps_one ON bm.msg_key_wraps (tenant_id, user_id, key_id, kind, credential_id) NULLS NOT DISTINCT WHERE retired_at IS NULL;
CREATE INDEX msg_key_wraps_person ON bm.msg_key_wraps (tenant_id, user_id);
CREATE INDEX msg_key_wraps_kept ON bm.msg_key_wraps (keep_until) WHERE keep_until IS NOT NULL;

CREATE TABLE bm.msg_blocks (
  tenant_id uuid NOT NULL, user_id uuid NOT NULL, blocked_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, user_id, blocked_user_id),
  FOREIGN KEY (tenant_id, user_id) REFERENCES bm.tenant_memberships(tenant_id, user_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, blocked_user_id) REFERENCES bm.tenant_memberships(tenant_id, user_id) ON DELETE RESTRICT,
  CHECK (user_id <> blocked_user_id)
);

-- Employees who may pin announcements at a location. Managers, partners and the owner always can.
CREATE TABLE bm.msg_pin_access (
  tenant_id uuid NOT NULL, membership_id uuid NOT NULL, location_id uuid NOT NULL,
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, membership_id, location_id),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);

DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['msg_channels', 'msg_messages', 'msg_reads', 'msg_photos', 'msg_user_keys', 'msg_key_wraps', 'msg_blocks', 'msg_pin_access'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t || '_executor', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $rls$;
GRANT SELECT, INSERT, UPDATE ON bm.msg_channels, bm.msg_user_keys TO bm_queue_executor;
GRANT SELECT, INSERT, UPDATE, DELETE ON bm.msg_messages, bm.msg_reads, bm.msg_photos, bm.msg_key_wraps TO bm_queue_executor;
GRANT SELECT, INSERT, DELETE ON bm.msg_blocks, bm.msg_pin_access TO bm_queue_executor;

-- ---------------------------------------------------------------------------------------------------------------------
-- People

CREATE FUNCTION bm.msg_session(session_id uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_app' OR NOT pg_has_role(session_user, 'bm_app', 'MEMBER')
     OR pg_has_role(session_user, 'bm_worker', 'MEMBER') OR pg_has_role(session_user, 'bm_queue_executor', 'MEMBER') THEN
    RAISE EXCEPTION 'Messages unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_access';
  END IF;
  SELECT s.selected_tenant_id AS t, s.user_id AS a, m.id AS m INTO c
    FROM bm_auth.sessions s
    JOIN bm_auth.users u ON u.id = s.user_id AND u.status = 'active'
    JOIN bm.tenant_memberships m ON m.tenant_id = s.selected_tenant_id AND m.user_id = s.user_id AND m.status = 'active'
   WHERE s.id = session_id AND s.selected_support_grant_id IS NULL
     AND s.authenticated_at <= statement_timestamp() AND statement_timestamp() < s.expires_at;
  IF NOT FOUND THEN RAISE EXCEPTION 'Messages unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_access'; END IF;
  PERFORM set_config('app.tenant_id', c.t::text, true);
  RETURN QUERY SELECT c.t, c.a, c.m;
END $$;

-- Everyone at a location now (only_user: just that person). This is the one rule for who sees its messages.
CREATE FUNCTION bm.msg_audience(t uuid, loc uuid, only_user uuid)
RETURNS TABLE (user_id uuid, membership_id uuid, role text, member_role text, name text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT m.user_id, m.id, CASE WHEN m.role = 'primary_owner' THEN 'owner' WHEN m.role = 'partner' OR m.store_partner THEN 'partner'
      WHEN m.role = 'manager' AND here.manages THEN 'manager' ELSE 'employee' END, m.role, u.name
    FROM bm.locations l
    JOIN bm.tenant_memberships m ON m.tenant_id = l.tenant_id AND m.status = 'active' AND (only_user IS NULL OR m.user_id = only_user)
    JOIN bm_auth.users u ON u.id = m.user_id AND u.status = 'active'
    LEFT JOIN LATERAL (
      SELECT bool_or(a.location_role = 'manager') AS manages FROM bm.employee_location_assignments a
       WHERE a.tenant_id = m.tenant_id AND a.employee_membership_id = m.id AND a.location_id = l.id AND a.status = 'active'
         AND a.active_from <= (statement_timestamp() AT TIME ZONE l.timezone)::date
         AND (a.active_until IS NULL OR a.active_until >= (statement_timestamp() AT TIME ZONE l.timezone)::date)
    ) here ON true
   WHERE l.tenant_id = t AND l.id = loc AND bm.location_active_at(t, loc, statement_timestamp())
     AND (m.role IN ('primary_owner', 'partner') OR here.manages IS NOT NULL)
$$;

-- A location where both people are now, or null. Without one, their private chat can be read but not written.
CREATE FUNCTION bm.msg_shared_location(t uuid, one uuid, two uuid) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH pair AS (SELECT m.id, m.role FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id AND u.status = 'active'
                 WHERE m.tenant_id = t AND m.user_id IN (one, two) AND m.status = 'active')
  SELECT l.id FROM bm.locations l
   WHERE l.tenant_id = t AND one <> two AND (SELECT count(*) FROM pair p WHERE p.role IN ('primary_owner', 'partner') OR EXISTS (
       SELECT 1 FROM bm.employee_location_assignments a WHERE a.tenant_id = t AND a.employee_membership_id = p.id AND a.location_id = l.id AND a.status = 'active'
          AND a.active_from <= (statement_timestamp() AT TIME ZONE l.timezone)::date
          AND (a.active_until IS NULL OR a.active_until >= (statement_timestamp() AT TIME ZONE l.timezone)::date))) = 2
     AND bm.location_active_at(t, l.id, statement_timestamp())
   ORDER BY l.id LIMIT 1
$$;
CREATE FUNCTION bm.msg_can_send(t uuid, me uuid, other uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT NOT EXISTS (SELECT 1 FROM bm.msg_blocks b WHERE b.tenant_id = t AND (b.user_id, b.blocked_user_id) IN ((me, other), (other, me)))
     AND bm.msg_shared_location(t, me, other) IS NOT NULL
$$;

-- A person as shown on a message. loc null, or someone who has left the location: their role in the business.
CREATE FUNCTION bm.msg_person(t uuid, who uuid, loc uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('user_id', u.id, 'name', u.name, 'role', COALESCE(
      (SELECT a.role FROM bm.msg_audience(t, loc, who) a WHERE loc IS NOT NULL),
      CASE WHEN m.role = 'primary_owner' THEN 'owner' WHEN m.role = 'partner' OR m.store_partner THEN 'partner' ELSE m.role END, 'employee'))
    FROM bm_auth.users u LEFT JOIN bm.tenant_memberships m ON m.tenant_id = t AND m.user_id = u.id WHERE u.id = who
$$;

-- The person asking, at one location.
CREATE FUNCTION bm.msg_ctx(session_id uuid, loc uuid)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, role text, can_pin boolean, can_urgent boolean, location_name text, people uuid[])
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; a record;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  SELECT * INTO a FROM bm.msg_audience(s.tenant_id, loc, s.actor_id);
  IF NOT FOUND THEN RAISE EXCEPTION 'Messages unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_access'; END IF;
  RETURN QUERY SELECT s.tenant_id, s.actor_id, s.membership_id, a.role,
    a.role <> 'employee' OR EXISTS (SELECT 1 FROM bm.msg_pin_access p WHERE p.tenant_id = s.tenant_id AND p.membership_id = s.membership_id AND p.location_id = loc),
    a.role <> 'employee', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = s.tenant_id AND l.id = loc),
    ARRAY(SELECT x.user_id FROM bm.msg_audience(s.tenant_id, loc, NULL) x);
END $$;

-- May this person read this channel now?
CREATE FUNCTION bm.msg_channel_open(t uuid, channel uuid, who uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.msg_channels c WHERE c.tenant_id = t AND c.id = channel AND CASE WHEN c.kind = 'private'
    THEN who IN (c.user_a, c.user_b) ELSE EXISTS (SELECT 1 FROM bm.msg_audience(t, c.location_id, who)) END)
$$;

-- One message the person asking may see, of the wanted kinds. Anything else is simply not there.
CREATE FUNCTION bm.msg_find(t uuid, who uuid, message uuid, kinds text[], for_change boolean) RETURNS bm.msg_messages
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE m bm.msg_messages%ROWTYPE;
BEGIN
  IF for_change THEN SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = t AND x.id = message AND x.kind = ANY (kinds) FOR NO KEY UPDATE;
  ELSE SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = t AND x.id = message AND x.kind = ANY (kinds); END IF;
  IF NOT FOUND OR NOT bm.msg_channel_open(t, m.channel_id, who) THEN
    RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing';
  END IF;
  RETURN m;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Shapes

CREATE FUNCTION bm.msg_b64(v bytea) RETURNS text LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT translate(encode(v, 'base64'), E'+/=\n', '-_')
$$;
-- base64url without padding; anything else is refused, so the same bytes always arrive as the same text.
CREATE FUNCTION bm.msg_bytes(v text, shortest integer, longest integer) RETURNS bytea LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE out bytea;
BEGIN
  IF v IS NOT NULL AND length(v) <= 34000 AND v ~ '^[A-Za-z0-9_-]+$' AND length(v) % 4 <> 1 THEN
    out := decode(translate(v, '-_', '+/') || repeat('=', (4 - length(v) % 4) % 4), 'base64');
  END IF;
  IF out IS NULL OR octet_length(out) NOT BETWEEN shortest AND longest OR bm.msg_b64(out) <> v THEN
    RAISE EXCEPTION 'Invalid encoding' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_encoding';
  END IF;
  RETURN out;
END $$;

-- The receipt, for the author only: read, and the people it was sent to who read it or are still here.
CREATE FUNCTION bm.msg_receipt(m bm.msg_messages, viewer uuid, people uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN m.author_id IS DISTINCT FROM viewer THEN '{}'::jsonb ELSE (
    SELECT jsonb_build_object('receipt', jsonb_build_object('read_count', count(r.read_at),
        'audience_count', count(*) FILTER (WHERE r.read_at IS NOT NULL OR r.user_id = ANY (people))))
      FROM bm.msg_reads r WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id) END
$$;
CREATE FUNCTION bm.msg_post_json(m bm.msg_messages, loc uuid, loc_name text, viewer uuid, pins boolean, people uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'location_id', loc, 'location_name', loc_name, 'author', bm.msg_person(m.tenant_id, m.author_id, loc),
      'mine', m.author_id = viewer, 'title', COALESCE(m.title, ''), 'body', COALESCE(m.body, ''), 'photo_id', m.photo_id, 'pinned', m.pinned, 'urgent', m.urgent,
      'created_at', bm.operations_utc_text(m.created_at), 'edited_at', bm.operations_utc_text(m.edited_at),
      'unread', m.removed_at IS NULL AND EXISTS (SELECT 1 FROM bm.msg_reads r WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.user_id = viewer AND r.read_at IS NULL),
      'removed', m.removed_at IS NOT NULL, 'version', m.version, 'can_pin', pins AND m.removed_at IS NULL)
    || bm.msg_receipt(m, viewer, people)
$$;
CREATE FUNCTION bm.msg_team_json(m bm.msg_messages, loc uuid, viewer uuid, people uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'seq', m.seq, 'author', bm.msg_person(m.tenant_id, m.author_id, loc), 'mine', m.author_id = viewer,
      'body', m.body, 'photo_id', m.photo_id, 'created_at', bm.operations_utc_text(m.created_at), 'edited_at', bm.operations_utc_text(m.edited_at),
      'removed', m.removed_at IS NOT NULL, 'version', m.version)
    || bm.msg_receipt(m, viewer, people)
$$;
CREATE FUNCTION bm.msg_private_json(m bm.msg_messages, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'seq', m.seq, 'sender_user_id', m.author_id, 'mine', m.author_id = viewer,
      'envelope', CASE WHEN m.removed_at IS NULL THEN jsonb_build_object('v', 1, 'sender_key_id', m.sender_key_id, 'recipient_key_id', m.recipient_key_id,
        'salt', bm.msg_b64(m.salt), 'iv', bm.msg_b64(m.iv), 'ciphertext', bm.msg_b64(m.ciphertext)) END,
      'photo_id', m.photo_id, 'created_at', bm.operations_utc_text(m.created_at), 'removed', m.removed_at IS NOT NULL)
    || CASE WHEN m.author_id = viewer THEN jsonb_build_object('read', EXISTS (SELECT 1 FROM bm.msg_reads r
         WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.read_at IS NOT NULL)) ELSE '{}'::jsonb END
$$;
CREATE FUNCTION bm.msg_unread_in(t uuid, channel uuid, who uuid) RETURNS bigint
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT count(*) FROM bm.msg_reads r JOIN bm.msg_messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id AND m.removed_at IS NULL
   WHERE r.tenant_id = t AND r.channel_id = channel AND r.user_id = who AND r.read_at IS NULL
$$;
CREATE FUNCTION bm.msg_chat_json(c bm.msg_channels, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', c.id, 'other', bm.msg_person(c.tenant_id, o.id, NULL), 'can_send', bm.msg_can_send(c.tenant_id, viewer, o.id),
      'blocked_by_me', EXISTS (SELECT 1 FROM bm.msg_blocks b WHERE b.tenant_id = c.tenant_id AND b.user_id = viewer AND b.blocked_user_id = o.id),
      'unread', bm.msg_unread_in(c.tenant_id, c.id, viewer),
      'last', (SELECT bm.msg_private_json(m, viewer) FROM bm.msg_messages m WHERE m.tenant_id = c.tenant_id AND m.channel_id = c.id ORDER BY m.seq DESC LIMIT 1))
    FROM (SELECT CASE WHEN c.user_a = viewer THEN c.user_b ELSE c.user_a END AS id) o
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Sending

-- The channel, locked until the transaction ends. Numbers are given under this lock, so they become visible in order:
-- a reader who asks for everything after a number never misses one that was saved late.
CREATE FUNCTION bm.msg_lock_location_channel(t uuid, loc uuid, wanted text) RETURNS bm.msg_channels
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c bm.msg_channels%ROWTYPE;
BEGIN
  INSERT INTO bm.msg_channels (tenant_id, kind, location_id) VALUES (t, wanted, loc) ON CONFLICT DO NOTHING;
  SELECT x.* INTO STRICT c FROM bm.msg_channels x WHERE x.tenant_id = t AND x.location_id = loc AND x.kind = wanted FOR NO KEY UPDATE;
  RETURN c;
END $$;

-- Is this employee inside a published shift (with its grace time), or a guest's or covering person's hours?
CREATE FUNCTION bm.msg_on_shift(t uuid, member uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (
    SELECT 1 FROM bm.employee_location_assignments e
      JOIN bm.shift_assignments a ON a.tenant_id = e.tenant_id AND a.location_id = e.location_id AND a.employee_location_assignment_id = e.id AND a.state = 'published'
      JOIN bm.schedule_versions v ON v.tenant_id = a.tenant_id AND v.location_id = a.location_id AND v.id = a.schedule_version_id AND v.status = 'published'
     WHERE e.tenant_id = t AND e.employee_membership_id = member AND e.status = 'active'
       AND a.resolved_start_at < statement_timestamp() + interval '1 day' AND a.resolved_end_at > statement_timestamp() - interval '1 day'
       AND a.resolved_start_at - bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_before_seconds) * interval '1 second' <= statement_timestamp()
       AND a.resolved_end_at + bm.effective_shift_grace_seconds(a.tenant_id, a.location_id, a.resolved_end_at, a.grace_after_seconds) * interval '1 second' > statement_timestamp())
    OR EXISTS (
    SELECT 1 FROM bm.temporary_coverage_grants g WHERE g.tenant_id = t AND g.subject_membership_id = member AND g.status = 'active'
       AND g.starts_at <= statement_timestamp() AND g.ends_at > statement_timestamp())
$$;

-- Tells the people a message was sent to. The notice has no name and no words of the message. One unread notice for each
-- person and channel; a new one takes its place only when this message should reach a phone and the old one did not
-- (it came outside the shift), or when the announcement is urgent.
CREATE FUNCTION bm.msg_notify(m bm.msg_messages, loc uuid, recipients uuid[]) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE p record; n bm.notification_inbox%ROWTYPE; waiting bm.notification_inbox%ROWTYPE; loud boolean; any_loud boolean := false;
  notice_kind text := CASE m.kind WHEN 'announcements' THEN 'announcement' ELSE 'message' END;
BEGIN
  -- The same lock order as bm.notification_fanout: the location, then each inbox by membership.
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = loc FOR KEY SHARE;
  FOR p IN SELECT x.id, x.role FROM bm.tenant_memberships x WHERE x.tenant_id = m.tenant_id AND x.user_id = ANY (recipients) AND x.status = 'active' ORDER BY x.id LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended('inbox:' || p.id::text, 0));
    loud := m.urgent OR p.role <> 'employee' OR bm.msg_on_shift(m.tenant_id, p.id);
    SELECT i.* INTO waiting FROM bm.notification_inbox i WHERE i.tenant_id = m.tenant_id AND i.recipient_id = p.id AND NOT i.read
       AND i.kind = notice_kind AND i.target_type = 'msg_' || m.kind AND i.target_id = m.channel_id ORDER BY i.sequence DESC LIMIT 1;
    IF FOUND THEN
      CONTINUE WHEN NOT loud OR (NOT m.urgent AND EXISTS (SELECT 1 FROM bm.notification_dispatches d WHERE d.tenant_id = waiting.tenant_id AND d.notification_id = waiting.id));
      CONTINUE WHEN NOT EXISTS (SELECT 1 FROM bm.notification_preferences q JOIN bm.notification_subscriptions s ON s.tenant_id = q.tenant_id AND s.recipient_id = q.recipient_id AND s.active
        WHERE q.tenant_id = m.tenant_id AND q.recipient_id = p.id AND q.push_opt_in);
      UPDATE bm.notification_inbox i SET read = true, read_at = clock_timestamp() WHERE i.tenant_id = m.tenant_id AND i.recipient_id = p.id AND NOT i.read
         AND i.kind = notice_kind AND i.target_type = 'msg_' || m.kind AND i.target_id = m.channel_id;
    END IF;
    INSERT INTO bm.notification_inbox (tenant_id, recipient_id, location_id, source_key, event_id, kind, target_type, target_id, actor, sequence)
    VALUES (m.tenant_id, p.id, loc, 'msg:' || m.id::text, NULL, notice_kind, 'msg_' || m.kind, m.channel_id, jsonb_build_object('kind', 'system'),
      (SELECT COALESCE(max(i.sequence), 0) + 1 FROM bm.notification_inbox i WHERE i.tenant_id = m.tenant_id AND i.recipient_id = p.id))
    RETURNING * INTO n;
    IF loud THEN PERFORM bm.notification_queue(n); any_loud := true; END IF;
  END LOOP;
  -- No outbox row is written, so wake the worker here (migration 278). It carries nothing.
  IF any_loud THEN PERFORM pg_notify('bm_worker_wake', ''); END IF;
END $$;

-- Saves the message with the next number, its photo and the people it goes to. The channel is locked by the caller.
CREATE FUNCTION bm.msg_store(c bm.msg_channels, m bm.msg_messages, recipients uuid[], notice_location uuid) RETURNS bm.msg_messages
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE saved bm.msg_messages%ROWTYPE;
BEGIN
  INSERT INTO bm.msg_messages (tenant_id, id, channel_id, kind, seq, author_id, title, body, sender_key_id, recipient_key_id, salt, iv, ciphertext, photo_id, pinned, urgent)
  VALUES (c.tenant_id, m.id, c.id, c.kind, c.last_seq + 1, m.author_id, m.title, m.body, m.sender_key_id, m.recipient_key_id, m.salt, m.iv, m.ciphertext, m.photo_id,
    COALESCE(m.pinned, false), COALESCE(m.urgent, false))
  ON CONFLICT ON CONSTRAINT msg_messages_pkey DO NOTHING RETURNING * INTO saved;
  -- Two channels racing with one id.
  IF NOT FOUND THEN RAISE EXCEPTION 'Message id already used' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_id_used'; END IF;
  UPDATE bm.msg_channels x SET last_seq = saved.seq WHERE x.tenant_id = c.tenant_id AND x.id = c.id;
  IF m.photo_id IS NOT NULL THEN
    UPDATE bm.msg_photos p SET message_id = saved.id WHERE p.tenant_id = c.tenant_id AND p.id = m.photo_id AND p.message_id IS NULL AND p.bytes IS NOT NULL AND p.uploaded_by = m.author_id
       AND p.location_id IS NOT DISTINCT FROM c.location_id AND p.chat_id IS NOT DISTINCT FROM CASE WHEN c.kind = 'private' THEN c.id END;
    IF NOT FOUND THEN RAISE EXCEPTION 'Photo unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_photo'; END IF;
  END IF;
  INSERT INTO bm.msg_reads (tenant_id, message_id, user_id, channel_id) SELECT c.tenant_id, saved.id, x, c.id FROM unnest(recipients) x;
  PERFORM bm.msg_notify(saved, notice_location, recipients);
  RETURN saved;
END $$;

-- The same message sent again by its author (a lost answer) gives the saved one. Any other use of the id is refused.
CREATE FUNCTION bm.msg_repeat(c bm.msg_channels, m bm.msg_messages) RETURNS bm.msg_messages
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE old bm.msg_messages%ROWTYPE;
BEGIN
  IF m.id IS NULL THEN RAISE EXCEPTION 'Message id needed' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_id'; END IF;
  SELECT x.* INTO old FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.id = m.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF old.channel_id <> c.id OR old.author_id <> m.author_id OR old.removed_at IS NOT NULL OR old.photo_id IS DISTINCT FROM m.photo_id
     OR old.urgent <> COALESCE(m.urgent, false) OR (old.title, old.body, old.sender_key_id, old.recipient_key_id, old.salt, old.iv, old.ciphertext)
        IS DISTINCT FROM (m.title, m.body, m.sender_key_id, m.recipient_key_id, m.salt, m.iv, m.ciphertext) THEN
    RAISE EXCEPTION 'Message id already used' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_id_used';
  END IF;
  RETURN old;
END $$;

CREATE FUNCTION bm.msg_text(v text, longest integer, which text) RETURNS text LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE clean text := btrim(COALESCE(v, ''), E' \t\r\n');
BEGIN
  IF char_length(clean) NOT BETWEEN 1 AND longest THEN RAISE EXCEPTION 'Invalid text' USING ERRCODE = 'BM422', CONSTRAINT = which; END IF;
  RETURN clean;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Announcements

CREATE FUNCTION bm.msg_posts(session_id uuid, loc uuid, before_post uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; from_seq bigint; items jsonb; last_id uuid; n integer;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  IF before_post IS NOT NULL THEN
    SELECT m.seq INTO from_seq FROM bm.msg_messages m JOIN bm.msg_channels h ON h.tenant_id = m.tenant_id AND h.id = m.channel_id
     WHERE m.tenant_id = c.tenant_id AND m.id = before_post AND h.location_id = loc AND h.kind = 'announcements';
    IF NOT FOUND THEN RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing'; END IF;
  END IF;
  WITH page AS (SELECT m, row_number() OVER (ORDER BY (m).seq DESC) AS nr FROM (
      SELECT x AS m FROM bm.msg_messages x JOIN bm.msg_channels h ON h.tenant_id = x.tenant_id AND h.id = x.channel_id
       WHERE x.tenant_id = c.tenant_id AND h.location_id = loc AND h.kind = 'announcements' AND (from_seq IS NULL OR x.seq < from_seq)
       ORDER BY x.seq DESC LIMIT 21) q)
  SELECT COALESCE(jsonb_agg(bm.msg_post_json(p.m, loc, c.location_name, c.actor_id, c.can_pin, c.people) ORDER BY p.nr) FILTER (WHERE p.nr <= 20), '[]'::jsonb),
         count(*), (array_agg((p.m).id) FILTER (WHERE p.nr = 20))[1] INTO items, n, last_id FROM page p;
  RETURN jsonb_build_object('items', items, 'next', CASE WHEN n > 20 THEN last_id END);
END $$;

CREATE FUNCTION bm.msg_post_of(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; c record; m bm.msg_messages%ROWTYPE; loc uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_find(s.tenant_id, s.actor_id, message, ARRAY['announcements'], false);
  SELECT h.location_id INTO loc FROM bm.msg_channels h WHERE h.tenant_id = m.tenant_id AND h.id = m.channel_id;
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  RETURN bm.msg_post_json(m, loc, c.location_name, c.actor_id, c.can_pin, c.people);
END $$;
CREATE FUNCTION bm.msg_post(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$ SELECT bm.msg_post_of(session_id, message) $$;

CREATE FUNCTION bm.msg_post_create(session_id uuid, message uuid, loc uuid, heading text, words text, photo uuid, pin boolean, is_urgent boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; h bm.msg_channels%ROWTYPE; m bm.msg_messages%ROWTYPE; saved bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  IF COALESCE(pin, false) AND NOT c.can_pin THEN RAISE EXCEPTION 'Pinning not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_pin'; END IF;
  IF COALESCE(is_urgent, false) AND NOT c.can_urgent THEN RAISE EXCEPTION 'Urgent not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_urgent'; END IF;
  m.id := message; m.author_id := c.actor_id; m.title := bm.msg_text(heading, 120, 'msg_title'); m.body := bm.msg_text(words, 4000, 'msg_body');
  m.photo_id := photo; m.pinned := COALESCE(pin, false); m.urgent := COALESCE(is_urgent, false);
  h := bm.msg_lock_location_channel(c.tenant_id, loc, 'announcements');
  saved := bm.msg_repeat(h, m);
  IF saved.id IS NULL THEN saved := bm.msg_store(h, m, array_remove(c.people, c.actor_id), loc); END IF;
  RETURN bm.msg_post_json(saved, loc, c.location_name, c.actor_id, c.can_pin, c.people);
END $$;

-- The author's own message, for a change. Not telling apart "not yours" and "not there".
CREATE FUNCTION bm.msg_own(t uuid, who uuid, message uuid, kinds text[]) RETURNS bm.msg_messages
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE m bm.msg_messages%ROWTYPE := bm.msg_find(t, who, message, kinds, true);
BEGIN
  IF m.author_id <> who THEN RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing'; END IF;
  RETURN m;
END $$;
-- New words: nobody has read them yet, and a pin given to the old ones stays only if the author may pin.
CREATE FUNCTION bm.msg_edit(t uuid, who uuid, message uuid, wanted text, heading text, words text, expected integer, may_pin boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE m bm.msg_messages%ROWTYPE := bm.msg_own(t, who, message, ARRAY[wanted]);
BEGIN
  IF m.removed_at IS NOT NULL OR m.version IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Message changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_changed';
  END IF;
  IF (m.title, m.body) IS DISTINCT FROM (heading, words) THEN
    UPDATE bm.msg_messages x SET title = heading, body = words, edited_at = clock_timestamp(), version = x.version + 1, pinned = x.pinned AND may_pin WHERE x.tenant_id = t AND x.id = message;
    UPDATE bm.msg_reads r SET read_at = NULL WHERE r.tenant_id = t AND r.message_id = message AND r.read_at IS NOT NULL;
  END IF;
END $$;
CREATE FUNCTION bm.msg_post_edit(session_id uuid, message uuid, heading text, words text, expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE; may_pin boolean;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_own(s.tenant_id, s.actor_id, message, ARRAY['announcements']);
  SELECT c.can_pin INTO may_pin FROM bm.msg_channels h CROSS JOIN LATERAL bm.msg_ctx(session_id, h.location_id) c WHERE h.tenant_id = m.tenant_id AND h.id = m.channel_id;
  PERFORM bm.msg_edit(s.tenant_id, s.actor_id, message, 'announcements', bm.msg_text(heading, 120, 'msg_title'), bm.msg_text(words, 4000, 'msg_body'), expected, may_pin);
  RETURN bm.msg_post_of(session_id, message);
END $$;
CREATE FUNCTION bm.msg_post_pin(session_id uuid, message uuid, pin boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; c record; m bm.msg_messages%ROWTYPE; loc uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_find(s.tenant_id, s.actor_id, message, ARRAY['announcements'], true);
  SELECT h.location_id INTO loc FROM bm.msg_channels h WHERE h.tenant_id = m.tenant_id AND h.id = m.channel_id;
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  IF NOT c.can_pin THEN RAISE EXCEPTION 'Pinning not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_pin'; END IF;
  IF pin IS NULL THEN RAISE EXCEPTION 'Invalid pin' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_pin'; END IF;
  IF m.removed_at IS NOT NULL THEN RAISE EXCEPTION 'Message changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_changed'; END IF;
  UPDATE bm.msg_messages x SET pinned = pin WHERE x.tenant_id = m.tenant_id AND x.id = m.id AND x.pinned <> pin;
  RETURN bm.msg_post_of(session_id, message);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Team chat

CREATE FUNCTION bm.msg_team(session_id uuid, loc uuid, before_seq bigint, after_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; channel uuid; items jsonb; n integer;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  IF before_seq IS NOT NULL AND after_seq IS NOT NULL THEN RAISE EXCEPTION 'Invalid page' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_page'; END IF;
  SELECT h.id INTO channel FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.location_id = loc AND h.kind = 'team';
  WITH page AS (
    (SELECT x AS m, x.seq, x.seq AS far FROM bm.msg_messages x WHERE after_seq IS NOT NULL AND x.tenant_id = c.tenant_id AND x.channel_id = channel AND x.seq > after_seq ORDER BY x.seq LIMIT 51)
    UNION ALL
    (SELECT x, x.seq, -x.seq FROM bm.msg_messages x WHERE after_seq IS NULL AND x.tenant_id = c.tenant_id AND x.channel_id = channel AND (before_seq IS NULL OR x.seq < before_seq) ORDER BY x.seq DESC LIMIT 51)),
  numbered AS (SELECT p.m, p.seq, row_number() OVER (ORDER BY p.far) AS nr FROM page p)
  SELECT COALESCE(jsonb_agg(bm.msg_team_json(q.m, loc, c.actor_id, c.people) ORDER BY q.seq) FILTER (WHERE q.nr <= 50), '[]'::jsonb), count(*) INTO items, n FROM numbered q;
  RETURN jsonb_build_object('items', items, 'has_more', n > 50, 'people_count', cardinality(c.people));
END $$;
CREATE FUNCTION bm.msg_team_send(session_id uuid, message uuid, loc uuid, words text, photo uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; h bm.msg_channels%ROWTYPE; m bm.msg_messages%ROWTYPE; saved bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  m.id := message; m.author_id := c.actor_id; m.body := bm.msg_text(words, 4000, 'msg_body'); m.photo_id := photo;
  h := bm.msg_lock_location_channel(c.tenant_id, loc, 'team');
  saved := bm.msg_repeat(h, m);
  IF saved.id IS NULL THEN saved := bm.msg_store(h, m, array_remove(c.people, c.actor_id), loc); END IF;
  RETURN bm.msg_team_json(saved, loc, c.actor_id, c.people);
END $$;
CREATE FUNCTION bm.msg_team_edit(session_id uuid, message uuid, words text, expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; c record; m bm.msg_messages%ROWTYPE; loc uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  PERFORM bm.msg_edit(s.tenant_id, s.actor_id, message, 'team', NULL, bm.msg_text(words, 4000, 'msg_body'), expected, false);
  SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = s.tenant_id AND x.id = message;
  SELECT h.location_id INTO loc FROM bm.msg_channels h WHERE h.tenant_id = m.tenant_id AND h.id = m.channel_id;
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  RETURN bm.msg_team_json(m, loc, c.actor_id, c.people);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Reading and removing

-- Marks what was on the screen as read. Own messages, and ones the person cannot see, are skipped without a word.
-- versions: what was on the screen, one for each id. An item edited since then is not read yet: its new words were not seen.
CREATE FUNCTION bm.msg_read(session_id uuid, ids uuid[], versions integer[] DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; seen uuid[]; channels uuid[]; cleared uuid[];
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  IF ids IS NULL OR cardinality(ids) > 100 OR (versions IS NOT NULL AND (cardinality(versions) <> cardinality(ids) OR array_position(versions, NULL) IS NOT NULL)) THEN RAISE EXCEPTION 'Too many messages' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_ids'; END IF;
  -- With bm.msg_notify under the same lock, a message arriving now keeps its notice.
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox:' || s.membership_id::text, 0));
  SELECT array_agg(h.id) INTO channels FROM bm.msg_channels h
   WHERE h.tenant_id = s.tenant_id AND h.id IN (SELECT m.channel_id FROM bm.msg_messages m WHERE m.tenant_id = s.tenant_id AND m.id = ANY (ids))
     AND bm.msg_channel_open(s.tenant_id, h.id, s.actor_id);
  SELECT array_agg(m.id) INTO seen FROM bm.msg_messages m
   WHERE m.tenant_id = s.tenant_id AND m.id = ANY (ids) AND m.channel_id = ANY (channels) AND m.author_id <> s.actor_id AND m.removed_at IS NULL;
  -- An edit made at the same time comes first or after, never in between.
  PERFORM 1 FROM bm.msg_messages m WHERE m.tenant_id = s.tenant_id AND m.id = ANY (seen) ORDER BY m.id FOR SHARE;
  -- A person who joined the location later has no row yet for what was said before.
  INSERT INTO bm.msg_reads AS r (tenant_id, message_id, user_id, channel_id, read_at)
  SELECT m.tenant_id, m.id, s.actor_id, m.channel_id, clock_timestamp() FROM bm.msg_messages m WHERE m.tenant_id = s.tenant_id AND m.id = ANY (seen)
     AND (versions IS NULL OR EXISTS (SELECT 1 FROM unnest(ids, versions) AS u(id, version) WHERE u.id = m.id AND u.version = m.version))
  ON CONFLICT ON CONSTRAINT msg_reads_pkey DO UPDATE SET read_at = EXCLUDED.read_at WHERE r.read_at IS NULL;
  WITH done AS (UPDATE bm.notification_inbox i SET read = true, read_at = clock_timestamp()
     WHERE i.tenant_id = s.tenant_id AND i.recipient_id = s.membership_id AND NOT i.read AND i.kind IN ('announcement', 'message')
       AND i.target_id = ANY (channels) AND bm.msg_unread_in(s.tenant_id, i.target_id, s.actor_id) = 0 RETURNING i.id)
  SELECT array_agg(done.id) INTO cleared FROM done;
  -- A phone alert still waiting has nothing left to say, also when the message is edited before it would have gone.
  UPDATE bm.notification_dispatches d SET status = 'suppressed', outcome_code = 'ALREADY_READ'
   WHERE d.tenant_id = s.tenant_id AND d.notification_id = ANY (cleared) AND d.status = 'queued';
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE FUNCTION bm.msg_remove(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_own(s.tenant_id, s.actor_id, message, ARRAY['announcements', 'team', 'private']);
  IF m.removed_at IS NULL THEN
    UPDATE bm.msg_messages x SET title = NULL, body = NULL, sender_key_id = NULL, recipient_key_id = NULL, salt = NULL, iv = NULL, ciphertext = NULL, photo_id = NULL,
        pinned = false, removed_at = clock_timestamp(), version = x.version + 1 WHERE x.tenant_id = m.tenant_id AND x.id = m.id;
    UPDATE bm.msg_photos p SET bytes = NULL, message_id = NULL WHERE p.tenant_id = m.tenant_id AND p.message_id = m.id;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- Who read it: for its author, and for nobody else.
CREATE FUNCTION bm.msg_readers(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE; loc uuid; people uuid[]; read_by jsonb; not_yet jsonb;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_find(s.tenant_id, s.actor_id, message, ARRAY['announcements', 'team', 'private'], false);
  IF m.author_id <> s.actor_id THEN RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing'; END IF;
  SELECT h.location_id, CASE WHEN h.kind = 'private' THEN ARRAY[h.user_a, h.user_b] ELSE ARRAY(SELECT a.user_id FROM bm.msg_audience(h.tenant_id, h.location_id, NULL) a) END
    INTO loc, people FROM bm.msg_channels h WHERE h.tenant_id = m.tenant_id AND h.id = m.channel_id;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('person', p.who, 'at', bm.operations_utc_text(r.read_at)) ORDER BY r.read_at, r.user_id) FILTER (WHERE r.read_at IS NOT NULL), '[]'::jsonb),
         COALESCE(jsonb_agg(p.who ORDER BY lower(p.who->>'name'), r.user_id) FILTER (WHERE r.read_at IS NULL AND r.user_id = ANY (people)), '[]'::jsonb)
    INTO read_by, not_yet
    FROM bm.msg_reads r CROSS JOIN LATERAL (SELECT bm.msg_person(r.tenant_id, r.user_id, loc) AS who) p WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id;
  RETURN jsonb_build_object('read', read_by, 'not_yet', not_yet);
END $$;

CREATE FUNCTION bm.msg_unread(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; n integer;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  WITH open AS MATERIALIZED (SELECT q.channel_id FROM (SELECT DISTINCT r.channel_id FROM bm.msg_reads r WHERE r.tenant_id = s.tenant_id AND r.user_id = s.actor_id AND r.read_at IS NULL) q
    WHERE bm.msg_channel_open(s.tenant_id, q.channel_id, s.actor_id))
  SELECT count(*) INTO n FROM (SELECT 1 FROM bm.msg_reads r JOIN open o ON o.channel_id = r.channel_id
      JOIN bm.msg_messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id AND m.removed_at IS NULL
     WHERE r.tenant_id = s.tenant_id AND r.user_id = s.actor_id AND r.read_at IS NULL LIMIT 100) x;
  RETURN jsonb_build_object('unread', n, 'capped', n = 100);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Private chats

CREATE FUNCTION bm.msg_people(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; items jsonb;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', a.user_id, 'name', a.name, 'role', a.role,
      'has_key', EXISTS (SELECT 1 FROM bm.msg_user_keys k WHERE k.tenant_id = c.tenant_id AND k.user_id = a.user_id AND k.active),
      'chat_id', (SELECT h.id FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.kind = 'private'
         AND h.user_a = LEAST(a.user_id, c.actor_id) AND h.user_b = GREATEST(a.user_id, c.actor_id)))
      ORDER BY array_position(ARRAY['owner', 'partner', 'manager', 'employee'], a.role), lower(a.name), a.user_id), '[]'::jsonb)
    INTO items FROM bm.msg_audience(c.tenant_id, loc, NULL) a WHERE a.user_id <> c.actor_id;
  RETURN jsonb_build_object('items', items);
END $$;

CREATE FUNCTION bm.msg_private_open(session_id uuid, other uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  SELECT x.* INTO h FROM bm.msg_channels x WHERE x.tenant_id = s.tenant_id AND x.kind = 'private' AND x.user_a = LEAST(s.actor_id, other) AND x.user_b = GREATEST(s.actor_id, other);
  IF NOT FOUND THEN
    IF other IS NULL OR bm.msg_shared_location(s.tenant_id, s.actor_id, other) IS NULL THEN
      RAISE EXCEPTION 'Person unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_person';
    END IF;
    INSERT INTO bm.msg_channels (tenant_id, kind, user_a, user_b, opened_by)
    VALUES (s.tenant_id, 'private', LEAST(s.actor_id, other), GREATEST(s.actor_id, other), s.actor_id) ON CONFLICT DO NOTHING;
    SELECT x.* INTO STRICT h FROM bm.msg_channels x WHERE x.tenant_id = s.tenant_id AND x.kind = 'private' AND x.user_a = LEAST(s.actor_id, other) AND x.user_b = GREATEST(s.actor_id, other);
  END IF;
  RETURN bm.msg_chat_json(h, s.actor_id);
END $$;

-- One of the person's own private chats. For everyone else, the owner included, it is not there.
CREATE FUNCTION bm.msg_chat(t uuid, who uuid, chat uuid, for_change boolean) RETURNS bm.msg_channels
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE h bm.msg_channels%ROWTYPE;
BEGIN
  IF for_change THEN SELECT x.* INTO h FROM bm.msg_channels x WHERE x.tenant_id = t AND x.id = chat AND x.kind = 'private' AND who IN (x.user_a, x.user_b) FOR NO KEY UPDATE;
  ELSE SELECT x.* INTO h FROM bm.msg_channels x WHERE x.tenant_id = t AND x.id = chat AND x.kind = 'private' AND who IN (x.user_a, x.user_b); END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'Chat unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_chat'; END IF;
  RETURN h;
END $$;
CREATE FUNCTION bm.msg_public_key(k bm.msg_user_keys) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('key_id', k.key_id, 'public_key', bm.msg_b64(k.public_key), 'created_at', bm.operations_utc_text(k.created_at), 'active', k.active)
$$;
CREATE FUNCTION bm.msg_private_messages(session_id uuid, chat uuid, before_seq bigint, after_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE; items jsonb; n integer; keys jsonb;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  h := bm.msg_chat(s.tenant_id, s.actor_id, chat, false);
  IF before_seq IS NOT NULL AND after_seq IS NOT NULL THEN RAISE EXCEPTION 'Invalid page' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_page'; END IF;
  WITH page AS (
    (SELECT x AS m, x.seq, x.seq AS far FROM bm.msg_messages x WHERE after_seq IS NOT NULL AND x.tenant_id = h.tenant_id AND x.channel_id = h.id AND x.seq > after_seq ORDER BY x.seq LIMIT 51)
    UNION ALL
    (SELECT x, x.seq, -x.seq FROM bm.msg_messages x WHERE after_seq IS NULL AND x.tenant_id = h.tenant_id AND x.channel_id = h.id AND (before_seq IS NULL OR x.seq < before_seq) ORDER BY x.seq DESC LIMIT 51)),
  numbered AS (SELECT p.m, p.seq, row_number() OVER (ORDER BY p.far) AS nr FROM page p)
  SELECT COALESCE(jsonb_agg(bm.msg_private_json(q.m, s.actor_id) ORDER BY q.seq) FILTER (WHERE q.nr <= 50), '[]'::jsonb), count(*) INTO items, n FROM numbered q;
  SELECT jsonb_build_object('mine', COALESCE(jsonb_agg(bm.msg_public_key(k) ORDER BY k.created_at, k.key_id) FILTER (WHERE k.user_id = s.actor_id), '[]'::jsonb),
      'theirs', COALESCE(jsonb_agg(bm.msg_public_key(k) ORDER BY k.created_at, k.key_id) FILTER (WHERE k.user_id <> s.actor_id), '[]'::jsonb))
    INTO keys FROM bm.msg_user_keys k WHERE k.tenant_id = h.tenant_id AND k.user_id IN (h.user_a, h.user_b)
     -- The two in use and every key a message still kept in this chat was sent with, on every page: a new device decides
     -- which keys to trust the first time it opens the chat. Keys never used here stay out.
     AND (k.active OR EXISTS (SELECT 1 FROM bm.msg_messages m WHERE m.tenant_id = h.tenant_id AND m.channel_id = h.id AND m.sender_key_id = k.key_id)
       OR EXISTS (SELECT 1 FROM bm.msg_messages m WHERE m.tenant_id = h.tenant_id AND m.channel_id = h.id AND m.recipient_key_id = k.key_id));
  RETURN jsonb_build_object('chat', bm.msg_chat_json(h, s.actor_id), 'items', items, 'has_more', n > 50, 'keys', keys);
END $$;

CREATE FUNCTION bm.msg_private_send(session_id uuid, message uuid, chat uuid, envelope jsonb, photo uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE; m bm.msg_messages%ROWTYPE; saved bm.msg_messages%ROWTYPE; other uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  h := bm.msg_chat(s.tenant_id, s.actor_id, chat, true);
  other := CASE WHEN h.user_a = s.actor_id THEN h.user_b ELSE h.user_a END;
  IF envelope IS NULL OR jsonb_typeof(envelope) <> 'object' OR envelope->'v' IS DISTINCT FROM '1'::jsonb
     OR NOT COALESCE(envelope->>'sender_key_id' ~ '^[a-f0-9]{64}$' AND envelope->>'recipient_key_id' ~ '^[a-f0-9]{64}$', false) THEN
    RAISE EXCEPTION 'Invalid message' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_envelope';
  END IF;
  m.id := message; m.author_id := s.actor_id; m.photo_id := photo;
  m.sender_key_id := envelope->>'sender_key_id'; m.recipient_key_id := envelope->>'recipient_key_id';
  m.salt := bm.msg_bytes(envelope->>'salt', 16, 16); m.iv := bm.msg_bytes(envelope->>'iv', 12, 12); m.ciphertext := bm.msg_bytes(envelope->>'ciphertext', 17, 24576);
  saved := bm.msg_repeat(h, m);
  IF saved.id IS NULL THEN
    IF NOT bm.msg_can_send(s.tenant_id, s.actor_id, other) THEN RAISE EXCEPTION 'Cannot send' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_cannot_send'; END IF;
    -- Held until this is saved, so a new key made at the same time comes after this message.
    PERFORM 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = other AND k.key_id = m.recipient_key_id AND k.active FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Key changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_key_changed'; END IF;
    PERFORM 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.key_id = m.sender_key_id AND k.active FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Own key changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_own_key_changed'; END IF;
    saved := bm.msg_store(h, m, ARRAY[other], bm.msg_shared_location(s.tenant_id, s.actor_id, other));
  END IF;
  RETURN bm.msg_private_json(saved, s.actor_id);
END $$;

CREATE FUNCTION bm.msg_block(session_id uuid, other uuid, blocked boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  IF blocked IS NULL THEN RAISE EXCEPTION 'Invalid block' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_block'; END IF;
  IF NOT blocked THEN DELETE FROM bm.msg_blocks b WHERE b.tenant_id = s.tenant_id AND b.user_id = s.actor_id AND b.blocked_user_id = other;
  ELSE
    IF other IS NULL OR other = s.actor_id OR (bm.msg_shared_location(s.tenant_id, s.actor_id, other) IS NULL AND NOT EXISTS (
         SELECT 1 FROM bm.msg_channels h WHERE h.tenant_id = s.tenant_id AND h.kind = 'private' AND h.user_a = LEAST(s.actor_id, other) AND h.user_b = GREATEST(s.actor_id, other))) THEN
      RAISE EXCEPTION 'Person unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_person';
    END IF;
    INSERT INTO bm.msg_blocks (tenant_id, user_id, blocked_user_id) VALUES (s.tenant_id, s.actor_id, other) ON CONFLICT DO NOTHING;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Photos

CREATE FUNCTION bm.msg_photo_add(session_id uuid, photo uuid, loc uuid, chat uuid, media text, content bytea) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE; stored text; old bm.msg_photos%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  IF photo IS NULL OR num_nonnulls(loc, chat) <> 1 THEN RAISE EXCEPTION 'Invalid photo' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_photo'; END IF;
  IF chat IS NOT NULL THEN
    h := bm.msg_chat(s.tenant_id, s.actor_id, chat, false);
    IF NOT bm.msg_can_send(s.tenant_id, s.actor_id, CASE WHEN h.user_a = s.actor_id THEN h.user_b ELSE h.user_a END) THEN
      RAISE EXCEPTION 'Cannot send' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_cannot_send';
    END IF;
    stored := 'application/octet-stream'; -- What kind of picture it is travels inside the encrypted message.
  ELSE
    PERFORM 1 FROM bm.msg_ctx(session_id, loc);
    stored := lower(media);
    IF stored IS NULL OR stored NOT IN ('image/jpeg', 'image/png', 'image/webp') THEN RAISE EXCEPTION 'Invalid photo type' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_photo_type'; END IF;
  END IF;
  IF content IS NULL OR octet_length(content) NOT BETWEEN 1 AND 1100000 THEN RAISE EXCEPTION 'Invalid photo size' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_photo_size'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('msg-photo:' || s.membership_id::text, 0));
  SELECT p.* INTO old FROM bm.msg_photos p WHERE p.tenant_id = s.tenant_id AND p.id = photo;
  IF FOUND THEN
    IF old.uploaded_by <> s.actor_id OR old.location_id IS DISTINCT FROM loc OR old.chat_id IS DISTINCT FROM chat OR old.media_type <> stored OR old.bytes IS DISTINCT FROM content THEN
      RAISE EXCEPTION 'Photo id already used' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_id_used';
    END IF;
    RETURN jsonb_build_object('id', photo);
  END IF;
  IF (SELECT count(*) FROM bm.msg_photos p WHERE p.tenant_id = s.tenant_id AND p.uploaded_by = s.actor_id AND p.message_id IS NULL AND p.bytes IS NOT NULL) >= 20 THEN
    RAISE EXCEPTION 'Too many photos waiting' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_photo_waiting';
  END IF;
  IF (SELECT count(*) FROM bm.msg_photos p WHERE p.tenant_id = s.tenant_id AND p.uploaded_by = s.actor_id AND p.created_at > statement_timestamp() - interval '24 hours') >= 100 THEN
    RAISE EXCEPTION 'Too many photos today' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_photo_limit';
  END IF;
  INSERT INTO bm.msg_photos (tenant_id, id, location_id, chat_id, uploaded_by, media_type, encrypted, bytes)
  VALUES (s.tenant_id, photo, loc, chat, s.actor_id, stored, chat IS NOT NULL, content) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'Photo id already used' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_id_used'; END IF;
  RETURN jsonb_build_object('id', photo);
END $$;
CREATE FUNCTION bm.msg_photo(session_id uuid, photo uuid) RETURNS TABLE (media_type text, bytes bytea, encrypted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; p bm.msg_photos%ROWTYPE; channel uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  SELECT x.* INTO p FROM bm.msg_photos x WHERE x.tenant_id = s.tenant_id AND x.id = photo;
  SELECT m.channel_id INTO channel FROM bm.msg_messages m WHERE m.tenant_id = s.tenant_id AND m.id = p.message_id;
  -- Before it is sent, only the person who added it.
  IF p.bytes IS NULL OR NOT (CASE WHEN p.message_id IS NULL THEN p.uploaded_by = s.actor_id ELSE bm.msg_channel_open(s.tenant_id, channel, s.actor_id) END) THEN
    RAISE EXCEPTION 'Photo unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_photo';
  END IF;
  RETURN QUERY SELECT p.media_type, p.bytes, p.encrypted;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Keys

-- Every wrapped copy still kept, the ones in use first: an earlier code opens an earlier copy.
CREATE FUNCTION bm.msg_key_state_of(t uuid, who uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('user_id', who, 'key', (SELECT bm.msg_public_key(k) FROM bm.msg_user_keys k WHERE k.tenant_id = t AND k.user_id = who AND k.active),
    'keys', (SELECT COALESCE(jsonb_agg(bm.msg_public_key(k) ORDER BY k.active DESC, k.created_at DESC, k.key_id), '[]'::jsonb) FROM bm.msg_user_keys k WHERE k.tenant_id = t AND k.user_id = who),
    'wraps', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key_id', w.key_id, 'kind', w.kind, 'credential_id', w.credential_id, 'prf_salt', bm.msg_b64(w.prf_salt),
        'salt', bm.msg_b64(w.salt), 'iv', bm.msg_b64(w.iv), 'wrapped', bm.msg_b64(w.wrapped), 'retired_at', bm.operations_utc_text(w.retired_at))
        ORDER BY w.retired_at IS NOT NULL, w.created_at DESC, w.id), '[]'::jsonb)
      FROM bm.msg_key_wraps w WHERE w.tenant_id = t AND w.user_id = who AND (w.keep_until IS NULL OR w.keep_until > statement_timestamp())))
$$;
CREATE FUNCTION bm.msg_key_state(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  RETURN bm.msg_key_state_of(s.tenant_id, s.actor_id);
END $$;
-- Saves one wrapped copy. The one it replaces (same kind, or same passkey) is retired for replaced_for, not deleted.
CREATE FUNCTION bm.msg_wrap_save(t uuid, who uuid, key text, wrap jsonb, later boolean, replaced_for interval) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE k text := wrap->>'kind'; credential text := wrap->>'credential_id';
BEGIN
  IF wrap IS NULL OR jsonb_typeof(wrap) <> 'object' OR k IS NULL OR k NOT IN ('recovery', 'passkey')
     OR (k = 'recovery' AND num_nonnulls(credential, wrap->>'prf_salt') > 0) OR (k = 'passkey' AND NOT COALESCE(credential ~ '^[A-Za-z0-9_-]+$' AND length(credential) <= 1400, false)) THEN
    RAISE EXCEPTION 'Invalid wrap' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_wrap';
  END IF;
  UPDATE bm.msg_key_wraps w SET retired_at = clock_timestamp(), keep_until = clock_timestamp() + replaced_for
   WHERE w.tenant_id = t AND w.user_id = who AND w.key_id = key AND w.kind = k AND w.credential_id IS NOT DISTINCT FROM credential AND w.retired_at IS NULL;
  IF k = 'passkey' AND (SELECT count(*) FROM bm.msg_key_wraps w WHERE w.tenant_id = t AND w.user_id = who AND w.key_id = key AND w.kind = 'passkey' AND w.retired_at IS NULL) >= 10 THEN
    RAISE EXCEPTION 'Too many passkeys' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_wrap';
  END IF;
  INSERT INTO bm.msg_key_wraps (tenant_id, user_id, key_id, kind, credential_id, prf_salt, salt, iv, wrapped, added_later)
  VALUES (t, who, key, k, credential, CASE WHEN k = 'passkey' THEN bm.msg_bytes(wrap->>'prf_salt', 32, 32) END,
    bm.msg_bytes(wrap->>'salt', 16, 64), bm.msg_bytes(wrap->>'iv', 12, 12), bm.msg_bytes(wrap->>'wrapped', 48, 1024), later);
END $$;
CREATE FUNCTION bm.msg_wrap_in_use(t uuid, who uuid, key text, wrap jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.msg_key_wraps w WHERE w.tenant_id = t AND w.user_id = who AND w.key_id = key AND w.retired_at IS NULL AND w.kind = wrap->>'kind'
    AND w.credential_id IS NOT DISTINCT FROM wrap->>'credential_id' AND bm.msg_b64(w.prf_salt) IS NOT DISTINCT FROM wrap->>'prf_salt'
    AND bm.msg_b64(w.salt) = wrap->>'salt' AND bm.msg_b64(w.iv) = wrap->>'iv' AND bm.msg_b64(w.wrapped) = wrap->>'wrapped')
$$;
-- Are these exactly the wrapped copies in use for this key? (A command sent again after a lost answer.)
CREATE FUNCTION bm.msg_wraps_same(t uuid, who uuid, key text, wraps jsonb) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_array_length(wraps) = (SELECT count(*) FROM bm.msg_key_wraps w WHERE w.tenant_id = t AND w.user_id = who AND w.key_id = key AND w.retired_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wraps) x WHERE NOT bm.msg_wrap_in_use(t, who, key, x))
$$;
-- Tells the person, and only them, that their keys changed: the change may not be theirs. It says no more than that.
CREATE FUNCTION bm.msg_key_notice(t uuid, who uuid, member uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE n bm.notification_inbox%ROWTYPE; loc uuid;
BEGIN
  -- An inbox row needs a location; this one is never shown or linked.
  SELECT l.id INTO loc FROM bm.locations l WHERE l.tenant_id = t ORDER BY EXISTS (SELECT 1 FROM bm.msg_audience(t, l.id, who)) DESC, l.id LIMIT 1;
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id = t AND l.id = loc FOR KEY SHARE;
  PERFORM pg_advisory_xact_lock(hashtextextended('inbox:' || member::text, 0));
  INSERT INTO bm.notification_inbox (tenant_id, recipient_id, location_id, source_key, event_id, kind, target_type, target_id, actor, sequence)
  VALUES (t, member, loc, 'msg-key:' || gen_random_uuid()::text, NULL, 'message_key', 'msg_key', member, jsonb_build_object('kind', 'system'),
    (SELECT COALESCE(max(i.sequence), 0) + 1 FROM bm.notification_inbox i WHERE i.tenant_id = t AND i.recipient_id = member))
  RETURNING * INTO n;
  PERFORM bm.notification_queue(n);
  PERFORM pg_notify('bm_worker_wake', '');
END $$;
CREATE FUNCTION bm.msg_key_create(session_id uuid, key text, public_key text, wraps jsonb, replaces text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; current_key text; raw bytea; wrap jsonb;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  raw := bm.msg_bytes(public_key, 65, 65);
  IF key IS DISTINCT FROM encode(sha256(raw), 'hex') OR get_byte(raw, 0) <> 4 THEN RAISE EXCEPTION 'Invalid key' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_key'; END IF;
  IF wraps IS NULL OR jsonb_typeof(wraps) <> 'array' OR jsonb_array_length(wraps) NOT BETWEEN 1 AND 11
     OR (SELECT count(*) FROM jsonb_array_elements(wraps) w WHERE w->>'kind' = 'recovery') <> 1
     OR (SELECT count(*) <> count(DISTINCT COALESCE(w->>'credential_id', '')) FROM jsonb_array_elements(wraps) w) THEN
    RAISE EXCEPTION 'A recovery code is needed' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_wrap';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('msg-key:' || s.membership_id::text, 0));
  SELECT k.key_id INTO current_key FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.active;
  IF current_key = key AND bm.msg_wraps_same(s.tenant_id, s.actor_id, key, wraps) THEN RETURN bm.msg_key_state_of(s.tenant_id, s.actor_id); END IF;
  IF current_key IS DISTINCT FROM replaces OR EXISTS (SELECT 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.key_id = key) THEN
    RAISE EXCEPTION 'Key already exists' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_key_exists';
  END IF;
  IF (SELECT count(*) FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.created_at > statement_timestamp() - interval '24 hours') >= 5 THEN
    RAISE EXCEPTION 'Too many new keys today' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_key_limit';
  END IF;
  UPDATE bm.msg_user_keys k SET active = false, retired_at = clock_timestamp() WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.active;
  -- Every copy of the old key is kept a year from now, whoever replaced it.
  UPDATE bm.msg_key_wraps w SET retired_at = COALESCE(w.retired_at, clock_timestamp()), keep_until = GREATEST(w.keep_until, clock_timestamp() + interval '365 days')
   WHERE w.tenant_id = s.tenant_id AND w.user_id = s.actor_id AND w.key_id = current_key;
  INSERT INTO bm.msg_user_keys (tenant_id, user_id, key_id, public_key) VALUES (s.tenant_id, s.actor_id, key, raw) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'Key already exists' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_key_exists'; END IF;
  FOR wrap IN SELECT value FROM jsonb_array_elements(wraps) LOOP
    PERFORM bm.msg_wrap_save(s.tenant_id, s.actor_id, key, wrap, false, interval '365 days');
  END LOOP;
  IF current_key IS NOT NULL THEN PERFORM bm.msg_key_notice(s.tenant_id, s.actor_id, s.membership_id); END IF;
  RETURN bm.msg_key_state_of(s.tenant_id, s.actor_id);
END $$;
CREATE FUNCTION bm.msg_wrap_set(session_id uuid, key text, wrap jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; part_of_setup boolean;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  PERFORM pg_advisory_xact_lock(hashtextextended('msg-key:' || s.membership_id::text, 0));
  PERFORM 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.key_id = key AND k.active;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own key changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_own_key_changed'; END IF;
  IF bm.msg_wrap_in_use(s.tenant_id, s.actor_id, key, wrap) THEN RETURN bm.msg_key_state_of(s.tenant_id, s.actor_id); END IF; -- Sent again.
  IF (SELECT count(*) FROM bm.msg_key_wraps w WHERE w.tenant_id = s.tenant_id AND w.user_id = s.actor_id AND w.added_later AND w.created_at > statement_timestamp() - interval '24 hours') >= 10 THEN
    RAISE EXCEPTION 'Too many changes today' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_wrap_limit';
  END IF;
  -- The first passkey, right after making the key, is the last step of setup and not a change to warn about.
  part_of_setup := wrap->>'kind' = 'passkey' AND NOT EXISTS (SELECT 1 FROM bm.msg_key_wraps w WHERE w.tenant_id = s.tenant_id AND w.user_id = s.actor_id AND w.key_id = key AND w.kind = 'passkey')
    AND EXISTS (SELECT 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.key_id = key AND k.created_at > statement_timestamp() - interval '15 minutes');
  -- Not refused without a recent passkey (that would lock out someone who lost it), only kept much longer.
  PERFORM bm.msg_wrap_save(s.tenant_id, s.actor_id, key, wrap, true, CASE WHEN bm.session_passkey_recent(session_id) THEN interval '30 days' ELSE interval '365 days' END);
  IF NOT part_of_setup THEN PERFORM bm.msg_key_notice(s.tenant_id, s.actor_id, s.membership_id); END IF;
  RETURN bm.msg_key_state_of(s.tenant_id, s.actor_id);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- The page

CREATE FUNCTION bm.msg_home(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; posts jsonb; team jsonb; chats jsonb; my_key text; news uuid; talk uuid;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  SELECT max(h.id::text) FILTER (WHERE h.kind = 'announcements'), max(h.id::text) FILTER (WHERE h.kind = 'team') INTO news, talk
    FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.location_id = loc;
  SELECT COALESCE(jsonb_agg(bm.msg_post_json(q.m, loc, c.location_name, c.actor_id, c.can_pin, c.people) ORDER BY q.pinned DESC, q.seq DESC), '[]'::jsonb) INTO posts
    FROM (SELECT u.m, u.pinned, u.seq FROM (
        (SELECT x AS m, x.pinned, x.seq FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = news AND x.pinned ORDER BY x.seq DESC LIMIT 20)
        UNION ALL
        (SELECT x, x.pinned, x.seq FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = news AND NOT x.pinned ORDER BY x.seq DESC LIMIT 20)) u
      ORDER BY u.pinned DESC, u.seq DESC LIMIT 20) q;
  team := jsonb_build_object('unread', bm.msg_unread_in(c.tenant_id, talk, c.actor_id),
    'last', (SELECT bm.msg_team_json(x, loc, c.actor_id, c.people) FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = talk ORDER BY x.seq DESC LIMIT 1));
  -- Every private chat of this person, whichever store they are looking at: one with nobody shared any more stays readable.
  SELECT COALESCE(jsonb_agg(bm.msg_chat_json(q.h, c.actor_id) ORDER BY q.at DESC, q.id), '[]'::jsonb) INTO chats
    FROM (SELECT x AS h, x.id, COALESCE((SELECT m.created_at FROM bm.msg_messages m WHERE m.tenant_id = x.tenant_id AND m.channel_id = x.id ORDER BY m.seq DESC LIMIT 1), x.created_at) AS at
            FROM bm.msg_channels x WHERE x.tenant_id = c.tenant_id AND x.kind = 'private' AND c.actor_id IN (x.user_a, x.user_b) AND (x.last_seq > 0 OR x.opened_by = c.actor_id)
           ORDER BY at DESC, x.id LIMIT 100) q;
  SELECT k.key_id INTO my_key FROM bm.msg_user_keys k WHERE k.tenant_id = c.tenant_id AND k.user_id = c.actor_id AND k.active;
  RETURN jsonb_build_object('location', jsonb_build_object('id', loc, 'name', c.location_name), 'people_count', cardinality(c.people), 'can_urgent', c.can_urgent, 'can_pin', c.can_pin,
    'announcements', posts, 'team', team, 'private', chats, 'key', jsonb_build_object('ready', my_key IS NOT NULL, 'key_id', my_key), 'me', bm.msg_person(c.tenant_id, c.actor_id, loc));
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Pin announcements, in People & access: the same people decide as for everything else there.

CREATE FUNCTION bm.msg_pin_access_state(t uuid, member uuid, loc uuid, member_role text, editable boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('on', member_role <> 'employee' OR EXISTS (SELECT 1 FROM bm.msg_pin_access p WHERE p.tenant_id = t AND p.membership_id = member AND p.location_id = loc),
    'editable', editable AND member_role = 'employee')
$$;
CREATE FUNCTION bm.msg_pin_access_read(session_id uuid, member uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.person_access_scope(session_id, member, loc);
  RETURN bm.msg_pin_access_state(c.tenant_id, member, loc, c.member_role, c.editable);
END $$;
CREATE FUNCTION bm.msg_pin_access_set(session_id uuid, member uuid, loc uuid, turn_on boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; was boolean;
BEGIN
  IF NOT bm.session_passkey_recent(session_id) THEN RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up'; END IF;
  SELECT * INTO c FROM bm.person_access_scope(session_id, member, loc);
  IF NOT c.editable OR c.member_role <> 'employee' THEN RAISE EXCEPTION 'Access cannot be changed' USING ERRCODE = 'BM403', CONSTRAINT = 'person_access_fixed'; END IF;
  IF turn_on IS NULL THEN RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422', CONSTRAINT = 'person_access_invalid'; END IF;
  PERFORM 1 FROM bm.tenant_memberships m WHERE m.tenant_id = c.tenant_id AND m.id = member FOR UPDATE;
  was := EXISTS (SELECT 1 FROM bm.msg_pin_access p WHERE p.tenant_id = c.tenant_id AND p.membership_id = member AND p.location_id = loc);
  IF was <> turn_on THEN
    IF turn_on THEN INSERT INTO bm.msg_pin_access (tenant_id, membership_id, location_id, set_by) VALUES (c.tenant_id, member, loc, c.actor_id);
    ELSE DELETE FROM bm.msg_pin_access p WHERE p.tenant_id = c.tenant_id AND p.membership_id = member AND p.location_id = loc; END IF;
    INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (c.tenant_id, gen_random_uuid(), loc, c.actor_id, 'user', 'person_access.changed', 'access', member, 1,
            jsonb_build_object('area', 'pin_announcements', 'before', jsonb_build_object('on', was), 'after', jsonb_build_object('on', turn_on)));
  END IF;
  RETURN bm.msg_pin_access_state(c.tenant_id, member, loc, c.member_role, c.editable);
END $$;
-- It does not follow a person into another role, or back to a store they left (the rule of migration 281).
CREATE FUNCTION bm.msg_pin_access_ends() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE r jsonb := to_jsonb(NEW);
BEGIN
  IF TG_TABLE_NAME = 'tenant_memberships' THEN DELETE FROM bm.msg_pin_access p WHERE p.tenant_id = NEW.tenant_id AND p.membership_id = NEW.id;
  ELSE DELETE FROM bm.msg_pin_access p WHERE p.tenant_id = NEW.tenant_id AND p.membership_id = (r->>'employee_membership_id')::uuid AND p.location_id = (r->>'location_id')::uuid; END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER tenant_memberships_msg_pin_access AFTER UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION bm.msg_pin_access_ends();
CREATE TRIGGER employee_location_msg_pin_access AFTER UPDATE OF status, location_role ON bm.employee_location_assignments
  FOR EACH ROW WHEN (NEW.status <> 'active' OR NEW.location_role <> 'employee') EXECUTE FUNCTION bm.msg_pin_access_ends();

-- ---------------------------------------------------------------------------------------------------------------------
-- What is too old goes, a batch at a time (worker).

CREATE FUNCTION bm.msg_purge(batch_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE chats integer; posts integer; photos integer; copies integer;
BEGIN
  PERFORM bm.queue_worker_principal();
  IF batch_limit IS NULL OR batch_limit NOT BETWEEN 1 AND 1000 THEN RAISE EXCEPTION 'Invalid batch' USING ERRCODE = 'BM422'; END IF;
  -- Reads and photos go with their message.
  WITH old AS (SELECT m.tenant_id, m.id FROM bm.msg_messages m WHERE m.kind IN ('team', 'private') AND m.created_at < statement_timestamp() - interval '1 year'
                ORDER BY m.created_at LIMIT batch_limit FOR UPDATE SKIP LOCKED)
  DELETE FROM bm.msg_messages m USING old WHERE m.tenant_id = old.tenant_id AND m.id = old.id;
  GET DIAGNOSTICS chats = ROW_COUNT;
  WITH old AS (SELECT m.tenant_id, m.id FROM bm.msg_messages m WHERE m.kind = 'announcements' AND m.created_at < statement_timestamp() - interval '3 years'
                ORDER BY m.created_at LIMIT batch_limit FOR UPDATE SKIP LOCKED)
  DELETE FROM bm.msg_messages m USING old WHERE m.tenant_id = old.tenant_id AND m.id = old.id;
  GET DIAGNOSTICS posts = ROW_COUNT;
  WITH old AS (SELECT p.tenant_id, p.id FROM bm.msg_photos p WHERE p.message_id IS NULL AND p.created_at < statement_timestamp() - interval '24 hours'
                ORDER BY p.created_at LIMIT batch_limit FOR UPDATE SKIP LOCKED)
  DELETE FROM bm.msg_photos p USING old WHERE p.tenant_id = old.tenant_id AND p.id = old.id;
  GET DIAGNOSTICS photos = ROW_COUNT;
  WITH old AS (SELECT w.tenant_id, w.id FROM bm.msg_key_wraps w WHERE w.keep_until < statement_timestamp() ORDER BY w.keep_until LIMIT batch_limit FOR UPDATE SKIP LOCKED)
  DELETE FROM bm.msg_key_wraps w USING old WHERE w.tenant_id = old.tenant_id AND w.id = old.id;
  GET DIAGNOSTICS copies = ROW_COUNT;
  RETURN jsonb_build_object('status', CASE WHEN chats + posts + photos + copies = 0 THEN 'idle' ELSE 'processed' END, 'messages', chats, 'announcements', posts, 'photos', photos,
    'key_copies', copies, 'more', GREATEST(chats, posts, photos, copies) = batch_limit);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Notices

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK(kind IN(
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure','schedule_change','import',
  'owner_confirmation','report_replaced','pos_report_due','pos_report_missing','cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced','pos_flag','pos_till_alert','fuel_invoice_missing','pos_rescan','license_expiry','tank_gauge_alarm',
  'tank_compliance','announcement','message','message_key'));

-- These never go out by email.
DO $email$
DECLARE f regprocedure; body text; now_ text := 'n.kind<>''schedule_change''';
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.notification_queue(bm.notification_inbox)', 'bm.notification_email_fallback(bm.notification_inbox)']::regprocedure[] LOOP
    body := pg_get_functiondef(f);
    IF (length(body) - length(replace(body, now_, ''))) / length(now_) <> 1 THEN RAISE EXCEPTION 'Unexpected % definition', f; END IF;
    EXECUTE replace(body, now_, 'n.kind NOT IN (''schedule_change'',''announcement'',''message'',''message_key'')');
  END LOOP;
END $email$;

ALTER FUNCTION bm.notification_visible(bm.notification_inbox) RENAME TO notification_visible_before_messages;
CREATE FUNCTION bm.notification_visible(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind NOT IN ('announcement', 'message', 'message_key') THEN RETURN bm.notification_visible_before_messages(n); END IF;
  RETURN EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = n.tenant_id AND m.id = n.recipient_id AND m.status = 'active'
    AND CASE WHEN n.kind = 'message_key' THEN n.target_id = n.recipient_id ELSE bm.msg_channel_open(n.tenant_id, n.target_id, m.user_id) END);
END $$;
ALTER FUNCTION bm.notification_done(bm.notification_inbox) RENAME TO notification_done_before_messages;
CREATE FUNCTION bm.notification_done(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind NOT IN ('announcement', 'message', 'message_key') THEN RETURN bm.notification_done_before_messages(n); END IF;
  IF n.kind = 'message_key' THEN RETURN false; END IF;
  -- Nothing left to read there: read on another phone, or removed.
  RETURN NOT EXISTS (SELECT 1 FROM bm.tenant_memberships x JOIN bm.msg_reads r ON r.tenant_id = x.tenant_id AND r.user_id = x.user_id AND r.channel_id = n.target_id AND r.read_at IS NULL
      JOIN bm.msg_messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id AND m.removed_at IS NULL
     WHERE x.tenant_id = n.tenant_id AND x.id = n.recipient_id);
END $$;
ALTER FUNCTION bm.notification_allowed(bm.notification_inbox) RENAME TO notification_allowed_before_messages;
CREATE FUNCTION bm.notification_allowed(n bm.notification_inbox) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF n.kind NOT IN ('announcement', 'message', 'message_key') THEN RETURN bm.notification_allowed_before_messages(n); END IF;
  RETURN bm.notification_visible(n) AND NOT bm.notification_done(n);
END $$;
ALTER FUNCTION bm.notification_project(bm.notification_inbox) RENAME TO notification_project_before_messages;
CREATE FUNCTION bm.notification_project(n bm.notification_inbox) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE place text;
BEGIN
  IF n.kind NOT IN ('announcement', 'message', 'message_key') THEN RETURN bm.notification_project_before_messages(n); END IF;
  IF n.target_type NOT IN ('msg_private', 'msg_key') THEN SELECT l.name INTO place FROM bm.locations l WHERE l.tenant_id = n.tenant_id AND l.id = n.location_id; END IF;
  RETURN jsonb_build_object('id', n.id, 'created_at', bm.operations_utc_text(n.created_at), 'kind', n.kind,
    'title', CASE n.target_type WHEN 'msg_announcements' THEN 'New announcement' WHEN 'msg_team' THEN 'New team message' WHEN 'msg_key' THEN 'Your private chat security changed' ELSE 'New private message' END,
    'read', n.read, 'target_id', n.target_id, 'station', place, 'who', NULL, 'summary_line', place, 'details', '[]'::jsonb);
END $$;
ALTER FUNCTION bm.notification_detail(uuid, uuid, boolean) RENAME TO notification_detail_before_messages;
CREATE FUNCTION bm.notification_detail(sid uuid, notification uuid, read_state boolean DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n bm.notification_inbox%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.notification_context(sid);
  SELECT * INTO n FROM bm.notification_inbox WHERE tenant_id = c.tenant_id AND recipient_id = c.membership_id AND id = notification FOR UPDATE;
  IF NOT FOUND OR NOT bm.notification_visible(n) THEN RAISE EXCEPTION 'Notification unavailable' USING ERRCODE = 'BM404'; END IF;
  IF n.kind NOT IN ('announcement', 'message', 'message_key') THEN RETURN bm.notification_detail_before_messages(sid, notification, read_state); END IF;
  IF read_state IS NOT NULL THEN
    UPDATE bm.notification_inbox SET read = read_state, read_at = CASE WHEN read_state THEN clock_timestamp() END WHERE tenant_id = n.tenant_id AND id = n.id;
    n.read := read_state;
  END IF;
  RETURN bm.notification_project(n) || jsonb_build_object('done', bm.notification_done(n), 'action', false,
    'href', CASE n.target_type WHEN 'msg_key' THEN '/messages?view=private' ELSE '/messages?location=' || n.location_id::text
      || CASE n.target_type WHEN 'msg_team' THEN '&view=team' WHEN 'msg_private' THEN '&view=private&id=' || n.target_id::text ELSE '' END END);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Owners and callers

DO $own$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND (p.proname LIKE 'msg\_%'
      OR p.proname IN ('notification_visible', 'notification_done', 'notification_allowed', 'notification_project', 'notification_detail')) LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.msg_home(uuid,uuid), bm.msg_unread(uuid), bm.msg_posts(uuid,uuid,uuid), bm.msg_post(uuid,uuid),
  bm.msg_post_create(uuid,uuid,uuid,text,text,uuid,boolean,boolean), bm.msg_post_edit(uuid,uuid,text,text,integer), bm.msg_post_pin(uuid,uuid,boolean),
  bm.msg_team(uuid,uuid,bigint,bigint), bm.msg_team_send(uuid,uuid,uuid,text,uuid), bm.msg_team_edit(uuid,uuid,text,integer),
  bm.msg_read(uuid,uuid[],integer[]), bm.msg_remove(uuid,uuid), bm.msg_readers(uuid,uuid), bm.msg_people(uuid,uuid), bm.msg_private_open(uuid,uuid),
  bm.msg_private_messages(uuid,uuid,bigint,bigint), bm.msg_private_send(uuid,uuid,uuid,jsonb,uuid), bm.msg_block(uuid,uuid,boolean),
  bm.msg_photo_add(uuid,uuid,uuid,uuid,text,bytea), bm.msg_photo(uuid,uuid), bm.msg_key_state(uuid), bm.msg_key_create(uuid,text,text,jsonb,text),
  bm.msg_wrap_set(uuid,text,jsonb), bm.msg_pin_access_read(uuid,uuid,uuid), bm.msg_pin_access_set(uuid,uuid,uuid,boolean),
  bm.notification_detail(uuid,uuid,boolean) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.msg_purge(integer) TO bm_worker;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;

-- ---------------------------------------------------------------------------------------------------------------------
-- The customer export is the owner's copy of the business. Messages are left out of it on purpose.

INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason)
SELECT 'bm', v.name, ARRAY(SELECT a.attname::text FROM pg_attribute a WHERE a.attrelid = format('bm.%I', v.name)::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum),
  'excluded', NULL, ARRAY[]::text[], v.reason
FROM (VALUES
  ('msg_channels', 'Private chats belong to their two people only, so who talks to whom is not exported.'),
  ('msg_messages', 'Private chats belong to their two people only; staff messages are short-lived and are not business records.'),
  ('msg_reads', 'Who read a message is told only to the person who wrote it.'),
  ('msg_photos', 'Photos inside staff messages and private chats follow their messages.'),
  ('msg_user_keys', 'Private chat keys of each person.'),
  ('msg_key_wraps', 'Private chat keys of each person.'),
  ('msg_blocks', 'Who someone blocked in private chat is told to nobody.'),
  ('msg_pin_access', 'A messages setting; each change is in the audit events.')) AS v(name, reason);
-- A notice about a message says who was written to and when it was read, so those rows are not in the export either.
ALTER POLICY customer_export_reader ON bm.notification_inbox
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid AND kind NOT IN ('announcement', 'message', 'message_key'));
ALTER POLICY customer_export_reader ON bm.notification_dispatches
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid AND EXISTS (SELECT 1 FROM bm.notification_inbox n
    WHERE n.tenant_id = notification_dispatches.tenant_id AND n.id = notification_dispatches.notification_id));
ALTER POLICY customer_export_reader ON bm.notification_attempts
  USING (tenant_id = NULLIF(current_setting('app.customer_export_tenant', true), '')::uuid AND EXISTS (SELECT 1 FROM bm.notification_dispatches d
    WHERE d.tenant_id = notification_attempts.tenant_id AND d.id = notification_attempts.dispatch_id));
