-- Guests in Messages (owner, 26 Dec 2026; docs/engineering/messages-design.md):
--
--   * A guest sees the announcements and team messages sent while they had access, and pinned announcements. Nothing
--     from before: not in lists, one by one, in photos, or quoted in a reply. "Sent while they had access" is the row
--     bm.msg_reads gets for each person a message goes to, so a guest who comes back sees both stays and not the time
--     between. Everyone else still sees everything of their store.
--   * People see who is a guest. The mark stays on what a guest wrote after the access ended.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Is this person at the location as a guest now?
CREATE FUNCTION bm.msg_guest_here(t uuid, loc uuid, who uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.guest_passes g WHERE g.tenant_id = t AND g.user_id = who AND g.location_id = loc AND g.status = 'active')
$$;
-- Written by them, sent to them, or pinned.
CREATE FUNCTION bm.msg_was_sent(m bm.msg_messages, who uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT m.author_id = who OR m.pinned OR EXISTS (SELECT 1 FROM bm.msg_reads r WHERE r.tenant_id = m.tenant_id AND r.message_id = m.id AND r.user_id = who)
$$;
-- May this person, who may read the channel, see this message of it? Only a guest may not see everything.
CREATE FUNCTION bm.msg_shown(m bm.msg_messages, who uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT m.kind = 'private' OR bm.msg_was_sent(m, who)
      OR NOT EXISTS (SELECT 1 FROM bm.msg_channels c WHERE c.tenant_id = m.tenant_id AND c.id = m.channel_id AND bm.msg_guest_here(m.tenant_id, c.location_id, who))
$$;

-- ---------------------------------------------------------------------------------------------------------------------
-- As before, now with the guest rule and mark

CREATE OR REPLACE FUNCTION bm.msg_person(t uuid, who uuid, loc uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('user_id', u.id, 'name', u.name, 'role', COALESCE(
      (SELECT a.role FROM bm.msg_audience(t, loc, who) a WHERE loc IS NOT NULL),
      CASE WHEN m.role = 'primary_owner' THEN 'owner' WHEN m.role = 'partner' OR m.store_partner THEN 'partner' ELSE m.role END, 'employee'),
      'guest', EXISTS (SELECT 1 FROM bm.guest_passes g WHERE g.tenant_id = t AND g.user_id = who AND (loc IS NULL OR g.location_id = loc)
        AND (g.status = 'active' OR (g.status = 'ended' AND m.status IS DISTINCT FROM 'active'))))
    FROM bm_auth.users u LEFT JOIN bm.tenant_memberships m ON m.tenant_id = t AND m.user_id = u.id WHERE u.id = who
$$;

CREATE OR REPLACE FUNCTION bm.msg_people(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; items jsonb;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  SELECT COALESCE(jsonb_agg(jsonb_build_object('user_id', a.user_id, 'name', a.name, 'role', a.role, 'guest', bm.msg_guest_here(c.tenant_id, loc, a.user_id),
      'has_key', EXISTS (SELECT 1 FROM bm.msg_user_keys k WHERE k.tenant_id = c.tenant_id AND k.user_id = a.user_id AND k.active),
      'chat_id', (SELECT h.id FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.kind = 'private'
         AND h.user_a = LEAST(a.user_id, c.actor_id) AND h.user_b = GREATEST(a.user_id, c.actor_id)))
      ORDER BY array_position(ARRAY['owner', 'partner', 'manager', 'employee'], a.role), lower(a.name), a.user_id), '[]'::jsonb)
    INTO items FROM bm.msg_audience(c.tenant_id, loc, NULL) a WHERE a.user_id <> c.actor_id;
  RETURN jsonb_build_object('items', items);
END $$;

CREATE OR REPLACE FUNCTION bm.msg_find(t uuid, who uuid, message uuid, kinds text[], for_change boolean) RETURNS bm.msg_messages
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE m bm.msg_messages%ROWTYPE;
BEGIN
  IF for_change THEN SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = t AND x.id = message AND x.kind = ANY (kinds) FOR NO KEY UPDATE;
  ELSE SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = t AND x.id = message AND x.kind = ANY (kinds); END IF;
  IF NOT FOUND OR NOT bm.msg_channel_open(t, m.channel_id, who) OR NOT bm.msg_shown(m, who) THEN
    RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing';
  END IF;
  RETURN m;
END $$;

CREATE OR REPLACE FUNCTION bm.msg_reply_json(m bm.msg_messages, loc uuid, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN m.reply_to IS NOT NULL THEN jsonb_build_object('id', m.reply_to, 'hidden', EXISTS (
    SELECT 1 FROM bm.msg_messages o WHERE o.tenant_id = m.tenant_id AND o.id = m.reply_to AND o.channel_id = m.channel_id AND NOT bm.msg_shown(o, viewer)), 'original', (
    SELECT jsonb_build_object('author', bm.msg_person(o.tenant_id, o.author_id, loc), 'mine', o.author_id = viewer, 'body', left(o.body, 300),
        'photo', o.photo_id IS NOT NULL, 'removed', o.removed_at IS NOT NULL, 'version', o.version)
      FROM bm.msg_messages o WHERE o.tenant_id = m.tenant_id AND o.id = m.reply_to AND o.channel_id = m.channel_id AND bm.msg_shown(o, viewer))) END
$$;

CREATE OR REPLACE FUNCTION bm.msg_posts(session_id uuid, loc uuid, before_post uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; from_seq bigint; items jsonb; last_id uuid; n integer; guest boolean;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  guest := bm.msg_guest_here(c.tenant_id, loc, c.actor_id);
  IF before_post IS NOT NULL THEN
    SELECT m.seq INTO from_seq FROM bm.msg_messages m JOIN bm.msg_channels h ON h.tenant_id = m.tenant_id AND h.id = m.channel_id
     WHERE m.tenant_id = c.tenant_id AND m.id = before_post AND h.location_id = loc AND h.kind = 'announcements';
    IF NOT FOUND THEN RAISE EXCEPTION 'Message unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_missing'; END IF;
  END IF;
  WITH page AS (SELECT m, row_number() OVER (ORDER BY (m).seq DESC) AS nr FROM (
      SELECT x AS m FROM bm.msg_messages x JOIN bm.msg_channels h ON h.tenant_id = x.tenant_id AND h.id = x.channel_id
       WHERE x.tenant_id = c.tenant_id AND h.location_id = loc AND h.kind = 'announcements' AND (from_seq IS NULL OR x.seq < from_seq) AND (NOT guest OR bm.msg_was_sent(x, c.actor_id))
       ORDER BY x.seq DESC LIMIT 21) q)
  SELECT COALESCE(jsonb_agg(bm.msg_post_json(p.m, loc, c.location_name, c.actor_id, c.can_pin, c.people) ORDER BY p.nr) FILTER (WHERE p.nr <= 20), '[]'::jsonb),
         count(*), (array_agg((p.m).id) FILTER (WHERE p.nr = 20))[1] INTO items, n, last_id FROM page p;
  RETURN jsonb_build_object('items', items, 'next', CASE WHEN n > 20 THEN last_id END);
END $$;

CREATE OR REPLACE FUNCTION bm.msg_team(session_id uuid, loc uuid, before_seq bigint, after_seq bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; channel uuid; items jsonb; n integer; guest boolean;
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
  RETURN jsonb_build_object('items', items, 'has_more', n > 50, 'people_count', cardinality(c.people));
END $$;

CREATE OR REPLACE FUNCTION bm.msg_team_send(session_id uuid, message uuid, loc uuid, words text, photo uuid, reply uuid DEFAULT NULL) RETURNS jsonb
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
    IF reply IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bm.msg_messages o WHERE o.tenant_id = c.tenant_id AND o.id = reply AND o.channel_id = h.id AND o.removed_at IS NULL AND bm.msg_shown(o, c.actor_id)) THEN
      RAISE EXCEPTION 'Original unavailable' USING ERRCODE = 'BM409', CONSTRAINT = 'msg_reply';
    END IF;
    saved := bm.msg_store(h, m, array_remove(c.people, c.actor_id), loc);
  END IF;
  RETURN bm.msg_team_json(saved, loc, c.actor_id, c.people);
END $$;

CREATE OR REPLACE FUNCTION bm.msg_read(session_id uuid, ids uuid[], versions integer[] DEFAULT NULL) RETURNS jsonb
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
   WHERE m.tenant_id = s.tenant_id AND m.id = ANY (ids) AND m.channel_id = ANY (channels) AND m.author_id <> s.actor_id AND m.removed_at IS NULL
     -- Never by itself a way in: a row here is what lets a guest see a message.
     AND bm.msg_shown(m, s.actor_id);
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

CREATE OR REPLACE FUNCTION bm.msg_photo(session_id uuid, photo uuid) RETURNS TABLE (media_type text, bytes bytea, encrypted boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; p bm.msg_photos%ROWTYPE; m bm.msg_messages%ROWTYPE;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  SELECT x.* INTO p FROM bm.msg_photos x WHERE x.tenant_id = s.tenant_id AND x.id = photo;
  SELECT x.* INTO m FROM bm.msg_messages x WHERE x.tenant_id = s.tenant_id AND x.id = p.message_id;
  -- Before it is sent, only the person who added it.
  IF p.bytes IS NULL OR NOT (CASE WHEN p.message_id IS NULL THEN p.uploaded_by = s.actor_id ELSE bm.msg_channel_open(s.tenant_id, m.channel_id, s.actor_id) AND bm.msg_shown(m, s.actor_id) END) THEN
    RAISE EXCEPTION 'Photo unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'msg_photo';
  END IF;
  RETURN QUERY SELECT p.media_type, p.bytes, p.encrypted;
END $$;

CREATE OR REPLACE FUNCTION bm.msg_home(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; posts jsonb; team jsonb; chats jsonb; my_key text; news uuid; talk uuid; guest boolean;
BEGIN
  SELECT * INTO c FROM bm.msg_ctx(session_id, loc);
  guest := bm.msg_guest_here(c.tenant_id, loc, c.actor_id);
  SELECT max(h.id::text) FILTER (WHERE h.kind = 'announcements'), max(h.id::text) FILTER (WHERE h.kind = 'team') INTO news, talk
    FROM bm.msg_channels h WHERE h.tenant_id = c.tenant_id AND h.location_id = loc;
  SELECT COALESCE(jsonb_agg(bm.msg_post_json(q.m, loc, c.location_name, c.actor_id, c.can_pin, c.people) ORDER BY q.pinned DESC, q.seq DESC), '[]'::jsonb) INTO posts
    FROM (SELECT u.m, u.pinned, u.seq FROM (
        (SELECT x AS m, x.pinned, x.seq FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = news AND x.pinned ORDER BY x.seq DESC LIMIT 20)
        UNION ALL
        (SELECT x, x.pinned, x.seq FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = news AND NOT x.pinned AND (NOT guest OR bm.msg_was_sent(x, c.actor_id)) ORDER BY x.seq DESC LIMIT 20)) u
      ORDER BY u.pinned DESC, u.seq DESC LIMIT 20) q;
  team := jsonb_build_object('unread', bm.msg_unread_in(c.tenant_id, talk, c.actor_id),
    'last', (SELECT bm.msg_team_json(x, loc, c.actor_id, c.people) FROM bm.msg_messages x WHERE x.tenant_id = c.tenant_id AND x.channel_id = talk AND (NOT guest OR bm.msg_was_sent(x, c.actor_id)) ORDER BY x.seq DESC LIMIT 1));
  -- Every private chat of this person, whichever store they are looking at: one with nobody shared any more stays readable.
  SELECT COALESCE(jsonb_agg(bm.msg_chat_json(q.h, c.actor_id) ORDER BY q.at DESC, q.id), '[]'::jsonb) INTO chats
    FROM (SELECT x AS h, x.id, COALESCE((SELECT m.created_at FROM bm.msg_messages m WHERE m.tenant_id = x.tenant_id AND m.channel_id = x.id ORDER BY m.seq DESC LIMIT 1), x.created_at) AS at
            FROM bm.msg_channels x WHERE x.tenant_id = c.tenant_id AND x.kind = 'private' AND c.actor_id IN (x.user_a, x.user_b) AND (x.last_seq > 0 OR x.opened_by = c.actor_id)
           ORDER BY at DESC, x.id LIMIT 100) q;
  SELECT k.key_id INTO my_key FROM bm.msg_user_keys k WHERE k.tenant_id = c.tenant_id AND k.user_id = c.actor_id AND k.active;
  RETURN jsonb_build_object('location', jsonb_build_object('id', loc, 'name', c.location_name), 'people_count', cardinality(c.people), 'can_urgent', c.can_urgent, 'can_pin', c.can_pin,
    'announcements', posts, 'team', team, 'private', chats, 'key', jsonb_build_object('ready', my_key IS NOT NULL, 'key_id', my_key), 'me', bm.msg_person(c.tenant_id, c.actor_id, loc));
END $$;

DO $own$
DECLARE f regprocedure;
BEGIN
  -- The ones replaced above keep their owner and grants.
  FOREACH f IN ARRAY ARRAY['bm.msg_guest_here(uuid,uuid,uuid)', 'bm.msg_was_sent(bm.msg_messages,uuid)', 'bm.msg_shown(bm.msg_messages,uuid)']::regprocedure[] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
