-- Which store the unread messages are at (owner, 31 Dec 2026). The menu number adds up every store and the private chats;
-- choosing a store showed only names. The same answer now also says how many are at each store, and how many are private.
-- Counts only, for channels this person may open, exactly as before.
CREATE OR REPLACE FUNCTION bm.msg_unread(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE s record; answer jsonb;
BEGIN
  SELECT * INTO s FROM bm.msg_session(session_id);
  WITH open AS MATERIALIZED (SELECT q.channel_id FROM (SELECT DISTINCT r.channel_id FROM bm.msg_reads r WHERE r.tenant_id = s.tenant_id AND r.user_id = s.actor_id AND r.read_at IS NULL) q
    WHERE bm.msg_channel_open(s.tenant_id, q.channel_id, s.actor_id)),
  counted AS MATERIALIZED (SELECT h.location_id, n.n FROM open o JOIN bm.msg_channels h ON h.tenant_id = s.tenant_id AND h.id = o.channel_id
    CROSS JOIN LATERAL (SELECT count(*)::integer AS n FROM (SELECT 1 FROM bm.msg_reads r
      JOIN bm.msg_messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id AND m.removed_at IS NULL
     WHERE r.tenant_id = s.tenant_id AND r.user_id = s.actor_id AND r.channel_id = o.channel_id AND r.read_at IS NULL LIMIT 100) x) n
    WHERE n.n > 0)
  SELECT jsonb_build_object('unread', LEAST(COALESCE(sum(c.n), 0), 100), 'capped', COALESCE(sum(c.n), 0) >= 100,
      'private', LEAST(COALESCE(sum(c.n) FILTER (WHERE c.location_id IS NULL), 0), 100),
      'stores', COALESCE((SELECT jsonb_agg(jsonb_build_object('location_id', p.location_id, 'unread', p.n) ORDER BY p.location_id)
         FROM (SELECT k.location_id, LEAST(sum(k.n), 100) AS n FROM counted k WHERE k.location_id IS NOT NULL GROUP BY k.location_id) p), '[]'::jsonb))
    INTO answer FROM counted c;
  RETURN answer;
END $$;
