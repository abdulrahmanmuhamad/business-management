-- Replies in the team chat, and editing one's own private message (owner, 25 Dec 2026; docs/engineering/messages-design.md).
--
--   * A team message may answer another one of the same team chat. Only its id is kept: what is shown of the original is
--     read each time, so an edit or a removal shows at once. There is no foreign key on purpose: the original can be
--     removed, or cleared after a year, without holding back or taking away its replies.
--   * The server never learns which message a private reply answers: that is inside the encrypted words. A CHECK refuses
--     a private row that names one.
--   * An edited private message is a new envelope in place of the old one, for the keys in use now. The number of the
--     revision is sealed into it by the sender's phone (it is msg_messages.version), so an older envelope can't be passed
--     off as the current one. The old ciphertext is overwritten. Reading starts again, as for a team message.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.msg_messages ADD COLUMN reply_to uuid;
ALTER TABLE bm.msg_messages ADD CONSTRAINT msg_messages_reply CHECK (reply_to IS NULL OR (kind = 'team' AND removed_at IS NULL AND reply_to <> id));
-- Until now a private row could not be edited. Now it can, and it always says so.
ALTER TABLE bm.msg_messages DROP CONSTRAINT msg_messages_private_edit;
ALTER TABLE bm.msg_messages ADD CONSTRAINT msg_messages_private_edit CHECK (kind <> 'private' OR removed_at IS NOT NULL OR (edited_at IS NOT NULL) = (version > 1));
UPDATE bm.customer_export_registry SET columns = columns || 'reply_to'::text WHERE schema_name = 'bm' AND table_name = 'msg_messages';

-- ---------------------------------------------------------------------------------------------------------------------
-- Shapes

-- What a team reply answers, as it is now. original is null when it is no longer kept.
CREATE FUNCTION bm.msg_reply_json(m bm.msg_messages, loc uuid, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN m.reply_to IS NOT NULL THEN jsonb_build_object('id', m.reply_to, 'original', (
    SELECT jsonb_build_object('author', bm.msg_person(o.tenant_id, o.author_id, loc), 'mine', o.author_id = viewer, 'body', left(o.body, 300),
        'photo', o.photo_id IS NOT NULL, 'removed', o.removed_at IS NOT NULL, 'version', o.version)
      FROM bm.msg_messages o WHERE o.tenant_id = m.tenant_id AND o.id = m.reply_to AND o.channel_id = m.channel_id)) END
$$;
CREATE OR REPLACE FUNCTION bm.msg_team_json(m bm.msg_messages, loc uuid, viewer uuid, people uuid[]) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'seq', m.seq, 'author', bm.msg_person(m.tenant_id, m.author_id, loc), 'mine', m.author_id = viewer,
      'body', m.body, 'photo_id', m.photo_id, 'reply_to', bm.msg_reply_json(m, loc, viewer), 'created_at', bm.operations_utc_text(m.created_at),
      'edited_at', bm.operations_utc_text(m.edited_at), 'removed', m.removed_at IS NOT NULL, 'version', m.version)
    || bm.msg_receipt(m, viewer, people)
$$;
CREATE OR REPLACE FUNCTION bm.msg_private_json(m bm.msg_messages, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('id', m.id, 'seq', m.seq, 'sender_user_id', m.author_id, 'mine', m.author_id = viewer,
      'envelope', CASE WHEN m.removed_at IS NULL THEN jsonb_build_object('v', 1, 'sender_key_id', m.sender_key_id, 'recipient_key_id', m.recipient_key_id,
        'salt', bm.msg_b64(m.salt), 'iv', bm.msg_b64(m.iv), 'ciphertext', bm.msg_b64(m.ciphertext)) END,
      'photo_id', m.photo_id, 'created_at', bm.operations_utc_text(m.created_at), 'edited_at', bm.operations_utc_text(m.edited_at),
      'removed', m.removed_at IS NOT NULL, 'version', m.version)
    || CASE WHEN m.author_id = viewer THEN jsonb_build_object('read', EXISTS (SELECT 1 FROM bm.msg_reads r
         WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.read_at IS NOT NULL)) ELSE '{}'::jsonb END
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Sending and removing: as before, now with what is answered

CREATE OR REPLACE FUNCTION bm.msg_store(c bm.msg_channels, m bm.msg_messages, recipients uuid[], notice_location uuid) RETURNS bm.msg_messages
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE saved bm.msg_messages%ROWTYPE;
BEGIN
  INSERT INTO bm.msg_messages (tenant_id, id, channel_id, kind, seq, author_id, title, body, sender_key_id, recipient_key_id, salt, iv, ciphertext, photo_id, pinned, urgent, reply_to)
  VALUES (c.tenant_id, m.id, c.id, c.kind, c.last_seq + 1, m.author_id, m.title, m.body, m.sender_key_id, m.recipient_key_id, m.salt, m.iv, m.ciphertext, m.photo_id,
    COALESCE(m.pinned, false), COALESCE(m.urgent, false), m.reply_to)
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
CREATE OR REPLACE FUNCTION bm.msg_repeat(c bm.msg_channels, m bm.msg_messages) RETURNS bm.msg_messages
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE old bm.msg_messages%ROWTYPE;
BEGIN
  IF m.id IS NULL THEN RAISE EXCEPTION 'Message id needed' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_id'; END IF;
  SELECT x.* INTO old FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.id = m.id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF old.channel_id <> c.id OR old.author_id <> m.author_id OR old.removed_at IS NOT NULL OR old.photo_id IS DISTINCT FROM m.photo_id
     OR old.reply_to IS DISTINCT FROM m.reply_to
     OR old.urgent <> COALESCE(m.urgent, false) OR (old.title, old.body, old.sender_key_id, old.recipient_key_id, old.salt, old.iv, old.ciphertext)
        IS DISTINCT FROM (m.title, m.body, m.sender_key_id, m.recipient_key_id, m.salt, m.iv, m.ciphertext) THEN
    RAISE EXCEPTION 'Message id already used' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_id_used';
  END IF;
  RETURN old;
END $$;
CREATE OR REPLACE FUNCTION bm.msg_remove(session_id uuid, message uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; m bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  m := bm.msg_own(s.tenant_id, s.actor_id, message, ARRAY['announcements', 'team', 'private']);
  IF m.removed_at IS NULL THEN
    UPDATE bm.msg_messages x SET title = NULL, body = NULL, sender_key_id = NULL, recipient_key_id = NULL, salt = NULL, iv = NULL, ciphertext = NULL, photo_id = NULL,
        reply_to = NULL, pinned = false, removed_at = clock_timestamp(), version = x.version + 1 WHERE x.tenant_id = m.tenant_id AND x.id = m.id;
    UPDATE bm.msg_photos p SET bytes = NULL, message_id = NULL WHERE p.tenant_id = m.tenant_id AND p.message_id = m.id;
  END IF;
  RETURN jsonb_build_object('ok', true);
END $$;

-- The default keeps the release before this one working: it calls this without the last value.
DROP FUNCTION bm.msg_team_send(uuid, uuid, uuid, text, uuid);
CREATE FUNCTION bm.msg_team_send(session_id uuid, message uuid, loc uuid, words text, photo uuid, reply uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; h bm.msg_channels%ROWTYPE; m bm.msg_messages%ROWTYPE; saved bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  m.id := message; m.author_id := c.actor_id; m.body := bm.msg_text(words, 4000, 'msg_body'); m.photo_id := photo; m.reply_to := reply;
  h := bm.msg_lock_location_channel(c.tenant_id, loc, 'team');
  saved := bm.msg_repeat(h, m);
  IF saved.id IS NULL THEN
    -- Checked only for a new message: one sent again after a lost answer is given back even if the original was removed
    -- since. One answer for removed, gone, and somewhere else, so nothing is told about other chats.
    IF reply IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bm.msg_messages o WHERE o.tenant_id = c.tenant_id AND o.id = reply AND o.channel_id = h.id AND o.removed_at IS NULL) THEN
      RAISE EXCEPTION 'Original unavailable' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_reply';
    END IF;
    saved := bm.msg_store(h, m, array_remove(c.people, c.actor_id), loc);
  END IF;
  RETURN bm.msg_team_json(saved, loc, c.actor_id, c.people);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Editing one's own private message

-- expected: the version on the author's screen. The envelope is sealed as version expected + 1.
CREATE FUNCTION bm.msg_private_edit(session_id uuid, chat uuid, message uuid, envelope jsonb, expected integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; h bm.msg_channels%ROWTYPE; m bm.msg_messages%ROWTYPE; n bm.msg_messages%ROWTYPE; other uuid;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  h := bm.msg_chat(s.tenant_id, s.actor_id, chat, false);
  other := CASE WHEN h.user_a = s.actor_id THEN h.user_b ELSE h.user_a END;
  IF envelope IS NULL OR jsonb_typeof(envelope) <> 'object' OR envelope->'v' IS DISTINCT FROM '1'::jsonb
     OR NOT COALESCE(envelope->>'sender_key_id' ~ '^[a-f0-9]{64}$' AND envelope->>'recipient_key_id' ~ '^[a-f0-9]{64}$', false) THEN
    RAISE EXCEPTION 'Invalid message' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_envelope';
  END IF;
  n.sender_key_id := envelope->>'sender_key_id'; n.recipient_key_id := envelope->>'recipient_key_id';
  n.salt := bm.msg_bytes(envelope->>'salt', 16, 16); n.iv := bm.msg_bytes(envelope->>'iv', 12, 12); n.ciphertext := bm.msg_bytes(envelope->>'ciphertext', 17, 24576);
  -- Held until this is saved: two edits, or an edit and a removal, come one after the other.
  m := bm.msg_own(s.tenant_id, s.actor_id, message, ARRAY['private']);
  IF m.channel_id <> h.id THEN RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing'; END IF;
  -- The same edit sent again after a lost answer.
  IF m.removed_at IS NULL AND m.version - 1 = expected AND (m.sender_key_id, m.recipient_key_id, m.salt, m.iv, m.ciphertext) = (n.sender_key_id, n.recipient_key_id, n.salt, n.iv, n.ciphertext) THEN
    RETURN bm.msg_private_json(m, s.actor_id);
  END IF;
  IF m.removed_at IS NOT NULL OR m.version IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Message changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_changed';
  END IF;
  IF NOT bm.msg_can_send(s.tenant_id, s.actor_id, other) THEN RAISE EXCEPTION 'Cannot send' USING ERRCODE = 'BM403', CONSTRAINT = 'msg_cannot_send'; END IF;
  -- Every envelope is sealed with a new salt and IV.
  IF n.salt = m.salt OR n.iv = m.iv THEN RAISE EXCEPTION 'Invalid message' USING ERRCODE = 'BM422', CONSTRAINT = 'msg_envelope'; END IF;
  PERFORM 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = other AND k.key_id = n.recipient_key_id AND k.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Key changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_key_changed'; END IF;
  PERFORM 1 FROM bm.msg_user_keys k WHERE k.tenant_id = s.tenant_id AND k.user_id = s.actor_id AND k.key_id = n.sender_key_id AND k.active FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Own key changed' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_own_key_changed'; END IF;
  UPDATE bm.msg_messages x SET sender_key_id = n.sender_key_id, recipient_key_id = n.recipient_key_id, salt = n.salt, iv = n.iv, ciphertext = n.ciphertext,
      edited_at = clock_timestamp(), version = x.version + 1 WHERE x.tenant_id = m.tenant_id AND x.id = m.id RETURNING x.* INTO m;
  UPDATE bm.msg_reads r SET read_at = NULL WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.read_at IS NOT NULL;
  RETURN bm.msg_private_json(m, s.actor_id);
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- Owners and callers

DO $own$
DECLARE f regprocedure;
BEGIN
  -- The ones replaced above keep their owner and grants.
  FOREACH f IN ARRAY ARRAY['bm.msg_reply_json(bm.msg_messages,uuid,uuid)', 'bm.msg_team_send(uuid,uuid,uuid,text,uuid,uuid)', 'bm.msg_private_edit(uuid,uuid,uuid,jsonb,integer)']::regprocedure[] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.msg_team_send(uuid,uuid,uuid,text,uuid,uuid), bm.msg_private_edit(uuid,uuid,uuid,jsonb,integer) TO bm_app;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
