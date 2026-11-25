-- Accountant changes and delivery, batch 7 (owner, 23 Nov 2026; Codex post-#192 audit NTF-04 and NTF-05).
--
--   * Accountant Changes (NTF-05): pages of 50 with older pages (newest first; a cursor of the last change's time
--     and id), and "Mark as unread" after "Mark as read". Read marks stay this accountant's own; nothing about the
--     change itself is altered. Counts and items come only from places and areas he may still see.
--   * Which delivery channels really work (NTF-04): the worker reports, every few minutes, whether notice email,
--     notice push and accountant email are set up. Settings show only channels reported within the last 15 minutes.
--   * Delivery status for the owner: accountant emails in the last 30 days by result (sent, held back because
--     access or the changes went away, failed, not sure) and how many wait and for how long; the same for notice
--     push and email.
--   * Cutover: a notice push or email still waiting more than 12 hours after the notice was made is not sent (the
--     notice stays in the inbox). So turning delivery on later doesn't send a backlog of old notices.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.delivery_channels (
  channel text PRIMARY KEY CHECK (channel IN ('notice_email', 'notice_push', 'accountant_email')),
  available boolean NOT NULL,
  reported_at timestamptz NOT NULL
);
REVOKE ALL ON TABLE bm.delivery_channels FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON TABLE bm.delivery_channels TO bm_queue_executor;
ALTER TABLE bm.delivery_channels ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.delivery_channels FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.delivery_channels TO bm_queue_executor USING (true) WITH CHECK (true);

-- The worker says what it can send. Worker only.
CREATE FUNCTION bm.delivery_channels_report(notice_email boolean, notice_push boolean, accountant_email boolean) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  IF notice_email IS NULL OR notice_push IS NULL OR accountant_email IS NULL THEN RAISE EXCEPTION 'channels' USING ERRCODE = 'BM422'; END IF;
  INSERT INTO bm.delivery_channels (channel, available, reported_at)
  VALUES ('notice_email', notice_email, clock_timestamp()), ('notice_push', notice_push, clock_timestamp()), ('accountant_email', accountant_email, clock_timestamp())
  ON CONFLICT (channel) DO UPDATE SET available = excluded.available, reported_at = excluded.reported_at;
END $$;

-- What works now: reported available within the last 15 minutes. Nothing tenant-specific.
CREATE FUNCTION bm.delivery_channels_read() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object(
    'email', COALESCE(bool_or(c.available AND c.reported_at > clock_timestamp() - interval '15 minutes') FILTER (WHERE c.channel = 'notice_email'), false),
    'push', COALESCE(bool_or(c.available AND c.reported_at > clock_timestamp() - interval '15 minutes') FILTER (WHERE c.channel = 'notice_push'), false),
    'accountant_email', COALESCE(bool_or(c.available AND c.reported_at > clock_timestamp() - interval '15 minutes') FILTER (WHERE c.channel = 'accountant_email'), false),
    'reported_at', bm.operations_utc_text(max(c.reported_at)))
  FROM bm.delivery_channels c
$$;

-- Accountant Changes, one page at a time (newest first). before_at/before_id: the last change of the previous page.
CREATE FUNCTION bm.accountant_changes_page(session_id uuid, unseen boolean, before_at timestamptz, before_id uuid, page_limit integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; total bigint; not_read bigint; items jsonb := '[]'; n integer := 0; next_at timestamptz; next_id uuid; more boolean := false; r record;
BEGIN
  IF unseen IS NULL OR page_limit IS NULL OR page_limit NOT BETWEEN 1 AND 100 OR (before_at IS NULL) <> (before_id IS NULL) THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  SELECT count(*), count(*) FILTER (WHERE s.change_id IS NULL) INTO total, not_read
    FROM bm.closed_month_changes ch JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = ch.location_id
    LEFT JOIN bm.accountant_change_seen s ON s.tenant_id = c.tenant_id AND s.access_id = c.access_id AND s.change_id = ch.id
   WHERE ch.tenant_id = c.tenant_id AND ch.area = ANY (c.areas);
  FOR r IN
    SELECT ch, l.location_name, l.timezone, s.change_id IS NOT NULL AS seen
      FROM bm.closed_month_changes ch JOIN bm.accountant_locations(c.tenant_id, c.access_id) l ON l.location_id = ch.location_id
      LEFT JOIN bm.accountant_change_seen s ON s.tenant_id = c.tenant_id AND s.access_id = c.access_id AND s.change_id = ch.id
     WHERE ch.tenant_id = c.tenant_id AND ch.area = ANY (c.areas) AND (NOT unseen OR s.change_id IS NULL)
       AND (before_at IS NULL OR (ch.changed_at, ch.id) < (before_at, before_id))
     ORDER BY ch.changed_at DESC, ch.id DESC LIMIT page_limit + 1
  LOOP
    IF n = page_limit THEN more := true; EXIT; END IF;
    items := items || jsonb_build_array(bm.acct_change_json(r.ch, r.location_name, r.timezone, r.seen));
    next_at := (r.ch).changed_at; next_id := (r.ch).id; n := n + 1;
  END LOOP;
  RETURN jsonb_build_object('all', total, 'unseen', not_read, 'items', items,
    'next', CASE WHEN more THEN jsonb_build_object('at', to_char(next_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'), 'id', next_id) END);
END $$;

-- "Mark as unread": removes this accountant's own read marks for changes he may see.
GRANT DELETE ON TABLE bm.accountant_change_seen TO bm_queue_executor;
CREATE FUNCTION bm.accountant_changes_unseen(session_id uuid, ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; n integer;
BEGIN
  SELECT * INTO c FROM bm.acct_ctx(session_id, NULL);
  IF ids IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  DELETE FROM bm.accountant_change_seen s USING bm.closed_month_changes ch, bm.accountant_locations(c.tenant_id, c.access_id) l
   WHERE s.tenant_id = c.tenant_id AND s.access_id = c.access_id AND s.change_id = ANY (ids)
     AND ch.tenant_id = s.tenant_id AND ch.id = s.change_id AND ch.area = ANY (c.areas) AND l.location_id = ch.location_id;
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN jsonb_build_object('unmarked', n);
END $$;

-- The owner's delivery status: accountant emails and notice push/email at this business.
CREATE FUNCTION bm.delivery_status(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE ctx record; since timestamptz := clock_timestamp() - interval '30 days';
BEGIN
  SELECT * INTO ctx FROM bm.notification_context(session_id);
  IF NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = ctx.tenant_id AND m.id = ctx.membership_id AND m.role = 'primary_owner' AND m.status = 'active') THEN
    RAISE EXCEPTION 'owner only' USING ERRCODE = 'BM404';
  END IF;
  RETURN jsonb_build_object(
    'channels', bm.delivery_channels_read(),
    'accountant', (SELECT jsonb_build_object(
        'sent', count(*) FILTER (WHERE q.settled_at >= since AND q.outcome = 'accepted'),
        'held', count(*) FILTER (WHERE q.settled_at >= since AND q.outcome IN ('not_authorized', 'nothing_to_send', 'merged')),
        'failed', count(*) FILTER (WHERE q.settled_at >= since AND q.outcome IN ('retryable', 'invalid_endpoint', 'unconfigured')),
        'unsure', count(*) FILTER (WHERE q.settled_at >= since AND q.outcome = 'unknown'),
        'waiting', count(*) FILTER (WHERE q.settled_at IS NULL),
        'oldest_waiting_at', bm.operations_utc_text(min(q.created_at) FILTER (WHERE q.settled_at IS NULL)))
      FROM bm.accountant_mail_queue q WHERE q.tenant_id = ctx.tenant_id),
    'notices', (SELECT jsonb_build_object(
        'sent', count(*) FILTER (WHERE d.status = 'accepted' AND n.created_at >= since),
        'not_sent', count(*) FILTER (WHERE d.status = 'suppressed' AND n.created_at >= since),
        'failed', count(*) FILTER (WHERE d.status = 'failed' AND n.created_at >= since),
        'unsure', count(*) FILTER (WHERE d.status = 'unknown' AND n.created_at >= since),
        'waiting', count(*) FILTER (WHERE d.status IN ('queued', 'attempted')),
        'oldest_waiting_at', bm.operations_utc_text(min(n.created_at) FILTER (WHERE d.status IN ('queued', 'attempted'))))
      FROM bm.notification_dispatches d JOIN bm.notification_inbox n ON n.tenant_id = d.tenant_id AND n.id = d.notification_id
     WHERE d.tenant_id = ctx.tenant_id));
END $$;

DO $patch$
DECLARE original text; anchor text;
BEGIN
  -- Cutover: don't send a push or email for a notice made more than 12 hours ago; it stays in the inbox.
  original := pg_get_functiondef('bm.notification_dispatch_claim()'::regprocedure);
  anchor := ' SELECT * INTO pref FROM bm.notification_preferences WHERE tenant_id=n.tenant_id AND recipient_id=n.recipient_id;';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_dispatch_claim definition'; END IF;
  EXECUTE replace(original, anchor, ' IF n.created_at < clock_timestamp() - interval ''12 hours'' THEN
  UPDATE bm.notification_dispatches SET status=''suppressed'',outcome_code=''STALE_AT_CUTOVER'' WHERE tenant_id=d.tenant_id AND id=d.id;
  RETURN jsonb_build_object(''status'',''suppressed'');
 END IF;
' || anchor);
END $patch$;

DO $own$
BEGIN
  ALTER FUNCTION bm.delivery_channels_report(boolean, boolean, boolean) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.delivery_channels_report(boolean, boolean, boolean) FROM PUBLIC, bm_app;
  GRANT EXECUTE ON FUNCTION bm.delivery_channels_report(boolean, boolean, boolean) TO bm_worker;
  ALTER FUNCTION bm.delivery_channels_read() OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.delivery_channels_read() FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.delivery_channels_read() TO bm_app;
  ALTER FUNCTION bm.accountant_changes_page(uuid, boolean, timestamptz, uuid, integer) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.accountant_changes_page(uuid, boolean, timestamptz, uuid, integer) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.accountant_changes_page(uuid, boolean, timestamptz, uuid, integer) TO bm_app;
  ALTER FUNCTION bm.accountant_changes_unseen(uuid, uuid[]) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.accountant_changes_unseen(uuid, uuid[]) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.accountant_changes_unseen(uuid, uuid[]) TO bm_app;
  ALTER FUNCTION bm.delivery_status(uuid) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.delivery_status(uuid) FROM PUBLIC, bm_worker;
  GRANT EXECUTE ON FUNCTION bm.delivery_status(uuid) TO bm_app;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
