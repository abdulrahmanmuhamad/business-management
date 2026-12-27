-- Pinned messages in a chat (owner, 27 Dec 2026; docs/engineering/messages-design.md).
--
--   * Everyone in a team chat, and either person in a private one, can pin a message and take a pin away. At most 3 for each
--     chat. This is not the pin of an announcement (msg_messages.pinned), which stays with managers and whoever has pin access
--     and always comes first.
--   * A pin lets nobody see more than before: a guest does not get a pinned message from before they had access.
--   * Private chat: the server is told which message is pinned, never what it says.
ALTER TABLE bm.msg_messages ADD COLUMN chat_pinned_at timestamptz, ADD COLUMN chat_pinned_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  ADD CONSTRAINT msg_messages_chat_pin CHECK ((chat_pinned_at IS NULL) = (chat_pinned_by IS NULL) AND (chat_pinned_at IS NULL OR (kind <> 'announcements' AND removed_at IS NULL)));
CREATE INDEX msg_messages_chat_pins ON bm.msg_messages (tenant_id, channel_id) WHERE chat_pinned_at IS NOT NULL;
UPDATE bm.customer_export_registry SET columns = columns || ARRAY['chat_pinned_at', 'chat_pinned_by'] WHERE schema_name = 'bm' AND table_name = 'msg_messages';

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.msg_chat_pin(session_id uuid, message uuid, turn_on boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE; h bm.msg_channels%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  IF turn_on IS NULL THEN RAISE EXCEPTION 'Invalid pin' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_pin'; END IF;
  m := bm.msg_find(s.tenant_id, s.actor_id, message, ARRAY['team', 'private'], false);
  -- The chat first, then the message, as when sending. Two people pinning at once are counted one after the other.
  SELECT x.* INTO h FROM bm.msg_channels x WHERE x.tenant_id = s.tenant_id AND x.id = m.channel_id FOR NO KEY UPDATE;
  m := bm.msg_find(s.tenant_id, s.actor_id, message, ARRAY['team', 'private'], true);
  IF turn_on = (m.chat_pinned_at IS NOT NULL) THEN RETURN jsonb_build_object('ok', true); END IF;
  IF turn_on THEN
    IF m.removed_at IS NOT NULL THEN RAISE EXCEPTION 'Message changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_changed'; END IF;
    IF m.kind = 'private' AND NOT bm.msg_can_send(s.tenant_id, s.actor_id, CASE WHEN h.user_a = s.actor_id THEN h.user_b ELSE h.user_a END) THEN
      RAISE EXCEPTION 'Cannot send' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_cannot_send';
    END IF;
    IF (SELECT count(*) FROM bm.msg_messages x WHERE x.tenant_id = s.tenant_id AND x.channel_id = h.id AND x.chat_pinned_at IS NOT NULL) >= 3 THEN
      RAISE EXCEPTION 'Too many pins' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_chat_pin_limit';
    END IF;
  END IF;
  UPDATE bm.msg_messages x SET chat_pinned_at = CASE WHEN turn_on THEN clock_timestamp() END, chat_pinned_by = CASE WHEN turn_on THEN s.actor_id END
   WHERE x.tenant_id = m.tenant_id AND x.id = m.id;
  RETURN jsonb_build_object('ok', true);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- As before, now with the pins

CREATE OR REPLACE FUNCTION bm.msg_remove(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_own(s.tenant_id, s.actor_id, message, ARRAY['announcements', 'team', 'private']);
  IF m.removed_at IS NULL THEN
    UPDATE bm.msg_messages x SET title = NULL, body = NULL, sender_key_id = NULL, recipient_key_id = NULL, salt = NULL, iv = NULL, ciphertext = NULL, photo_id = NULL,
        reply_to = NULL, pinned = false, chat_pinned_at = NULL, chat_pinned_by = NULL, removed_at = clock_timestamp(), version = x.version + 1 WHERE x.tenant_id = m.tenant_id AND x.id = m.id;
    UPDATE bm.msg_photos p SET bytes = NULL, message_id = NULL WHERE p.tenant_id = m.tenant_id AND p.message_id = m.id;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

CREATE OR REPLACE FUNCTION bm.msg_team(session_id uuid, loc uuid, before_seq bigint, after_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; channel uuid; items jsonb; n integer; posts jsonb; pins jsonb; guest boolean;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  guest := bm.msg_guest_here(c.tenant_id, loc, c.actor_id);
  IF before_seq IS NOT NULL AND after_seq IS NOT NULL THEN RAISE EXCEPTION 'Invalid page' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_page'; END IF;
  SELECT h.id INTO channel FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.location_id = loc AND h.kind = 'team';
  WITH page AS (
    (SELECT x AS m, x.seq, x.seq AS far FROM bm.msg_messages x WHERE after_seq IS NOT NULL AND x.tenant_id = c.tenant_id AND x.channel_id = channel AND x.seq > after_seq AND (NOT guest OR bm.msg_was_sent(x, c.actor_id)) ORDER BY x.seq LIMIT 51)
    UNION ALL
    (SELECT x, x.seq, -x.seq FROM bm.msg_messages x WHERE after_seq IS NULL AND x.tenant_id = c.tenant_id AND x.channel_id = channel AND (before_seq IS NULL OR x.seq < before_seq) AND (NOT guest OR bm.msg_was_sent(x, c.actor_id)) ORDER BY x.seq DESC LIMIT 51)),
  numbered AS (SELECT p.m, p.seq, row_number() OVER (ORDER BY p.far) AS nr FROM page p)
  SELECT COALESCE(jsonb_agg(bm.msg_team_json(q.m, loc, c.actor_id, c.people) ORDER BY q.seq) FILTER (WHERE q.nr <= 50), '[]'::jsonb), count(*) INTO items, n FROM numbered q;
  -- The announcements pinned at this store, newest first, then what is pinned in this chat.
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.id, 'title', p.title, 'urgent', p.urgent) ORDER BY p.seq DESC), '[]'::jsonb) INTO posts FROM (
    SELECT x.* FROM bm.msg_messages x JOIN bm.msg_channels h ON h.tenant_id = x.tenant_id AND h.id = x.channel_id
     WHERE x.tenant_id = c.tenant_id AND h.location_id = loc AND h.kind = 'announcements' AND x.pinned AND x.removed_at IS NULL ORDER BY x.seq DESC LIMIT 5) p;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('message', bm.msg_team_json(x, loc, c.actor_id, c.people), 'by', bm.msg_person(x.tenant_id, x.chat_pinned_by, loc)) ORDER BY x.chat_pinned_at DESC), '[]'::jsonb) INTO pins
    FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = channel AND x.chat_pinned_at IS NOT NULL AND (NOT guest OR bm.msg_was_sent(x, c.actor_id));
  RETURN jsonb_build_object('items', items, 'has_more', n > 50, 'people_count', cardinality(c.people), 'pinned_posts', posts, 'pins', pins);
END $$;

CREATE OR REPLACE FUNCTION bm.msg_private_messages(session_id uuid, chat uuid, before_seq bigint, after_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE; items jsonb; n integer; keys jsonb; pins jsonb;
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
  SELECT COALESCE(jsonb_agg(jsonb_build_object('message', bm.msg_private_json(x, s.actor_id), 'by_user_id', x.chat_pinned_by) ORDER BY x.chat_pinned_at DESC), '[]'::jsonb) INTO pins
    FROM bm.msg_messages x WHERE x.tenant_id = h.tenant_id AND x.channel_id = h.id AND x.chat_pinned_at IS NOT NULL;
  RETURN jsonb_build_object('chat', bm.msg_chat_json(h, s.actor_id), 'items', items, 'has_more', n > 50, 'keys', keys, 'pins', pins);
END $$;

ALTER FUNCTION bm.msg_chat_pin(uuid, uuid, boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.msg_chat_pin(uuid, uuid, boolean) FROM PUBLIC, bm_app, bm_worker;
GRANT EXECUTE ON FUNCTION bm.msg_chat_pin(uuid, uuid, boolean) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
