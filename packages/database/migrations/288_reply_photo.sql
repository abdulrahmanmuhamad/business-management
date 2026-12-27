-- A team reply shows a small copy of the photo it answers (owner, 27 Dec 2026; docs/engineering/messages-design.md).
--
--   * What a reply quotes now names the photo of the original. The photo itself is still given out by bm.msg_photo alone, with
--     its own check. A guest gets neither for a message from before they had access, and a removed message has no photo.
--   * Nothing changes for private chat: the server does not know what a private reply answers.
-- As before, with photo_id. The function keeps its owner and grants.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE OR REPLACE FUNCTION bm.msg_reply_json(m bm.msg_messages, loc uuid, viewer uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN m.reply_to IS NOT NULL THEN jsonb_build_object('id', m.reply_to, 'hidden', EXISTS (
    SELECT 1 FROM bm.msg_messages o WHERE o.tenant_id = m.tenant_id AND o.id = m.reply_to AND o.channel_id = m.channel_id AND NOT bm.msg_shown(o, viewer)), 'original', (
    SELECT jsonb_build_object('author', bm.msg_person(o.tenant_id, o.author_id, loc), 'mine', o.author_id = viewer, 'body', left(o.body, 300),
        'photo', o.photo_id IS NOT NULL, 'photo_id', o.photo_id, 'removed', o.removed_at IS NOT NULL, 'version', o.version)
      FROM bm.msg_messages o WHERE o.tenant_id = m.tenant_id AND o.id = m.reply_to AND o.channel_id = m.channel_id AND bm.msg_shown(o, viewer))) END
$$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
