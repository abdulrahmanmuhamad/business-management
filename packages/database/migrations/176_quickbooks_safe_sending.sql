-- The smallest safe QuickBooks sending (owner, 22 Nov 2026; follows the PR #185 audit, migration 173 paused it).
--
--   * Approved company. Each location sends only to the QuickBooks company the owner approved for it (company id and
--     test/real). A different company, or a company that was not approved yet, gets nothing.
--   * Frozen month. A month is sent only after it is closed (not just old), never while reopened, and from one snapshot:
--     the same statement that starts the send reads the month, and the snapshot's fingerprint is kept on the send.
--     Employee pay the accountant may not see stops the send instead of leaving the books short.
--   * One send at a time per company and month (a database rule). A send that stopped is ended after 15 minutes.
--   * Retry-safe writes. Each saved entry remembers its journal number; an entry already in QuickBooks is adopted only
--     when it is ours (number, date and note match). Writes carry a request id so a repeated call cannot book it twice.
--   * Corrections need the accountant. A first send that only adds entries goes through. A send that would change or
--     delete an entry already booked is shown first and runs only after he approves that exact list. The worker never
--     makes corrections: it stops and waits for him.
--   * Sending is switched on. "The change only" files stay paused (they reverse whatever the last file held).
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Tables ------------------------------------------------------------------------------------------------------------

ALTER TABLE bm.qb_locations
  ADD COLUMN approved_realm_id text CHECK (approved_realm_id ~ '^[0-9]{1,30}$'),
  ADD COLUMN approved_environment text CHECK (approved_environment IN ('sandbox', 'production')),
  ADD COLUMN approved_company text CHECK (char_length(approved_company) <= 300),
  ADD COLUMN approved_by uuid REFERENCES bm_auth.users(id),
  ADD COLUMN approved_at timestamptz,
  ADD CONSTRAINT qb_locations_approval_whole CHECK ((approved_realm_id IS NULL) = (approved_environment IS NULL) AND (approved_realm_id IS NULL) = (approved_at IS NULL));

ALTER TABLE bm.qb_sends
  ADD COLUMN source_hash text CHECK (source_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN plan_hash text CHECK (plan_hash ~ '^[0-9a-f]{64}$'),
  ADD COLUMN needs_approval boolean NOT NULL DEFAULT false,
  ADD COLUMN approved_by uuid REFERENCES bm_auth.users(id);
CREATE UNIQUE INDEX qb_sends_one_running ON bm.qb_sends (tenant_id, connection_id, month) WHERE status = 'sending';

ALTER TABLE bm.qb_entries ADD COLUMN doc_number text CHECK (doc_number ~ '^[A-Za-z0-9-]{1,21}$');

ALTER TABLE bm.qb_switches ADD COLUMN change_files_paused boolean NOT NULL DEFAULT true;

-- The switches ------------------------------------------------------------------------------------------------------

CREATE FUNCTION bm.qb_change_files_paused() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT s.change_files_paused FROM bm.qb_switches s WHERE s.only_row), true)
$$;

CREATE FUNCTION bm.qb_switch_on_176() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  UPDATE bm.qb_switches SET sending_paused = false, change_files_paused = true, changed_at = clock_timestamp(),
         reason = 'Sending is on (migration 176): approved company, closed month, one send at a time, corrections approved by the accountant. Change-only files stay paused.'
$$;
ALTER FUNCTION bm.qb_switch_on_176() OWNER TO bm_queue_executor;
SELECT bm.qb_switch_on_176();
DROP FUNCTION bm.qb_switch_on_176();

CREATE OR REPLACE FUNCTION bm.accountant_qb_export(session_id uuid, loc uuid, m date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF bm.qb_change_files_paused() THEN
    RAISE EXCEPTION 'change-only files are paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  RETURN (SELECT jsonb_build_object('entries', e.entries, 'downloaded_at', e.downloaded_at) FROM bm.qb_exports e
           WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.month = m ORDER BY e.downloaded_at DESC LIMIT 1);
END $$;

CREATE OR REPLACE FUNCTION bm.accountant_qb_exported(session_id uuid, loc uuid, m date, requested_kind text, requested_entries jsonb) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') OR jsonb_typeof(requested_entries) <> 'object'
     OR octet_length(requested_entries::text) > 5000000 THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  IF requested_kind = 'change' AND bm.qb_change_files_paused() THEN
    RAISE EXCEPTION 'change-only files are paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  INSERT INTO bm.qb_exports (tenant_id, access_id, location_id, month, kind, entries) VALUES (c.tenant_id, c.access_id, loc, m, requested_kind, requested_entries);
  PERFORM bm.qb_note(c.tenant_id, c.access_id, 'download', 'QuickBooks file · ' || to_char(m, 'FMMonth YYYY') || ' · ' || c.location_name
          || CASE WHEN requested_kind = 'change' THEN ' · the change' ELSE '' END);
END $$;

-- Approved company --------------------------------------------------------------------------------------------------

-- The company a connection talks to is the one the owner approved for its location.
CREATE FUNCTION bm.qb_company_approved(t uuid, conn uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.qb_connections c JOIN bm.qb_locations s ON s.tenant_id = c.tenant_id AND s.location_id = c.location_id
                  WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active'
                    AND s.approved_realm_id = c.realm_id AND s.approved_environment = c.environment)
$$;

CREATE FUNCTION bm.qb_location_approved(t uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT 1 FROM bm.qb_connections c WHERE c.tenant_id = t AND c.location_id = loc AND c.status = 'active' AND bm.qb_company_approved(t, c.id))
$$;

-- The owner approves the company that is connected now (he names its id so he approves what he saw).
CREATE FUNCTION bm.qb_owner_approve(session_id uuid, loc uuid, requested_realm text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; x record; n text;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = o.tenant_id AND c.location_id = loc AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  IF x.realm_id IS DISTINCT FROM requested_realm THEN
    RAISE EXCEPTION 'the connected company changed' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_company_changed';
  END IF;
  UPDATE bm.qb_locations s SET approved_realm_id = x.realm_id, approved_environment = x.environment, approved_company = x.company_name,
         approved_by = o.actor_id, approved_at = clock_timestamp()
   WHERE s.tenant_id = o.tenant_id AND s.location_id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404'; END IF;
  SELECT l.name INTO n FROM bm.locations l WHERE l.tenant_id = o.tenant_id AND l.id = loc;
  PERFORM bm.qb_note(o.tenant_id, x.access_id, 'send', 'Owner approved QuickBooks company · ' || n || COALESCE(' · ' || x.company_name, ''));
  RETURN bm.qb_owner_read(session_id);
END $$;

CREATE FUNCTION bm.qb_owner_unapprove(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; n text; a uuid;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  UPDATE bm.qb_locations s SET approved_realm_id = NULL, approved_environment = NULL, approved_company = NULL, approved_by = NULL, approved_at = NULL
   WHERE s.tenant_id = o.tenant_id AND s.location_id = loc AND s.approved_realm_id IS NOT NULL;
  IF FOUND THEN
    SELECT l.name INTO n FROM bm.locations l WHERE l.tenant_id = o.tenant_id AND l.id = loc;
    SELECT c.access_id INTO a FROM bm.qb_connections c WHERE c.tenant_id = o.tenant_id AND c.location_id = loc ORDER BY c.connected_at DESC LIMIT 1;
    IF a IS NOT NULL THEN PERFORM bm.qb_note(o.tenant_id, a, 'send', 'Owner withdrew QuickBooks approval · ' || n); END IF;
  END IF;
  RETURN bm.qb_owner_read(session_id);
END $$;

-- The accountant's page and the owner's page say whether the company is approved, and what waits for his approval.
ALTER FUNCTION bm.qb_location_json(uuid, text[], uuid, text, date) RENAME TO qb_location_json_172;
CREATE FUNCTION bm.qb_location_json(t uuid, areas text[], loc uuid, loc_name text, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.qb_location_json_172(t, areas, loc, loc_name, m) || jsonb_build_object(
    'approval', jsonb_build_object('approved', bm.qb_location_approved(t, loc),
      'approved_company', (SELECT s.approved_company FROM bm.qb_locations s WHERE s.tenant_id = t AND s.location_id = loc),
      'approved_at', (SELECT s.approved_at FROM bm.qb_locations s WHERE s.tenant_id = t AND s.location_id = loc)),
    'waiting', (SELECT jsonb_build_object('send_id', w.id, 'plan_hash', w.plan_hash, 'plan', w.counts -> 'plan', 'at', w.finished_at, 'automatic', w.by_user IS NULL)
                  FROM bm.qb_sends w JOIN bm.qb_connections c ON c.tenant_id = w.tenant_id AND c.id = w.connection_id AND c.status = 'active'
                 WHERE w.tenant_id = t AND w.location_id = loc AND w.month = m AND w.needs_approval
                   AND NOT EXISTS (SELECT 1 FROM bm.qb_sends z WHERE z.tenant_id = t AND z.connection_id = w.connection_id AND z.month = m
                                    AND z.started_at > w.started_at AND z.status IN ('sent', 'sending'))
                 ORDER BY w.started_at DESC LIMIT 1))
$$;

ALTER FUNCTION bm.qb_owner_read(uuid) RENAME TO qb_owner_read_172;
CREATE FUNCTION bm.qb_owner_read(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE o record; base jsonb;
BEGIN
  SELECT * INTO o FROM bm.qb_owner(session_id);
  base := bm.qb_owner_read_172(session_id);
  RETURN base || jsonb_build_object('locations', (SELECT COALESCE(jsonb_agg(e.l || jsonb_build_object('approval', jsonb_build_object(
      'approved', bm.qb_location_approved(o.tenant_id, (e.l ->> 'id')::uuid),
      'connected_realm', (SELECT c.realm_id FROM bm.qb_connections c WHERE c.tenant_id = o.tenant_id AND c.location_id = (e.l ->> 'id')::uuid AND c.status <> 'disconnected'),
      'approved_realm', (SELECT s.approved_realm_id FROM bm.qb_locations s WHERE s.tenant_id = o.tenant_id AND s.location_id = (e.l ->> 'id')::uuid),
      'approved_company', (SELECT s.approved_company FROM bm.qb_locations s WHERE s.tenant_id = o.tenant_id AND s.location_id = (e.l ->> 'id')::uuid),
      'approved_at', (SELECT s.approved_at FROM bm.qb_locations s WHERE s.tenant_id = o.tenant_id AND s.location_id = (e.l ->> 'id')::uuid))) ORDER BY e.ord), '[]'::jsonb)
    FROM jsonb_array_elements(base -> 'locations') WITH ORDINALITY e(l, ord)));
END $$;

ALTER FUNCTION bm.accountant_qb(uuid, date) RENAME TO accountant_qb_173;
CREATE FUNCTION bm.accountant_qb(session_id uuid, m date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.accountant_qb_173(session_id, m) || jsonb_build_object('change_files_paused', bm.qb_change_files_paused())
$$;

-- Frozen month, one send at a time ---------------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION bm.qb_send_begin(t uuid, conn uuid, m date, requested_kind text, actor uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record; id uuid;
BEGIN
  IF bm.qb_sending_paused() THEN
    RAISE EXCEPTION 'sending to QuickBooks is paused' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_paused';
  END IF;
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  IF m IS NULL OR m <> date_trunc('month', m)::date OR requested_kind NOT IN ('month', 'change') THEN RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422'; END IF;
  IF NOT bm.qb_company_approved(t, conn) THEN
    RAISE EXCEPTION 'the owner has not approved this QuickBooks company' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_company_not_approved';
  END IF;
  IF NOT bm.month_is_closed(t, x.location_id, m) THEN
    RAISE EXCEPTION 'the month is not closed' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_open';
  END IF;
  IF (bm.month_open_reopening(t, x.location_id, m)).id IS NOT NULL THEN
    RAISE EXCEPTION 'the month is reopened' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_month_reopened';
  END IF;
  UPDATE bm.qb_sends s SET status = 'failed', finished_at = clock_timestamp(), error = 'The send stopped before it finished.'
   WHERE s.tenant_id = t AND s.connection_id = conn AND s.month = m AND s.status = 'sending' AND s.started_at <= clock_timestamp() - interval '15 minutes';
  BEGIN
    INSERT INTO bm.qb_sends (tenant_id, connection_id, location_id, month, kind, by_user) VALUES (t, conn, x.location_id, m, requested_kind, actor)
    RETURNING qb_sends.id INTO id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'already sending' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_busy';
  END;
  RETURN jsonb_build_object('send_id', id, 'entries', (SELECT COALESCE(jsonb_object_agg(e.doc_key, jsonb_build_object('qb_id', e.qb_id,
      'sync_token', e.sync_token, 'hash', e.hash, 'doc', e.doc_number)), '{}'::jsonb) FROM bm.qb_entries e WHERE e.tenant_id = t AND e.connection_id = conn AND e.month = m));
END $$;

-- The month as it is at the moment the send starts (same transaction as the start). Its fingerprint is kept on the send.
CREATE FUNCTION bm.qb_frozen_source(t uuid, areas text[], loc uuid, m date, send uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE src jsonb;
BEGIN
  src := bm.qb_source(t, areas, loc, m, (m + interval '1 month' - interval '1 day')::date) || jsonb_build_object('settings',
    (SELECT jsonb_build_object('entry_per', s.entry_per, 'accounts', s.accounts) FROM bm.qb_locations s WHERE s.tenant_id = t AND s.location_id = loc),
    'month', bm.qb_month(t, loc, m));
  IF src ->> 'payroll_left_out' = 'true' THEN
    RAISE EXCEPTION 'this month has Employee pay payouts the accountant may not see' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_payroll_hidden';
  END IF;
  UPDATE bm.qb_sends s SET source_hash = encode(sha256(convert_to(src::text, 'UTF8')), 'hex') WHERE s.tenant_id = t AND s.id = send;
  RETURN src;
END $$;

CREATE OR REPLACE FUNCTION bm.accountant_qb_send_begin(session_id uuid, loc uuid, m date, requested_kind text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; conn uuid; begun jsonb;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  SELECT x.id INTO conn FROM bm.qb_connections x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.status = 'active';
  IF conn IS NULL THEN RAISE EXCEPTION 'QuickBooks is not connected' USING ERRCODE = 'BM409', CONSTRAINT = 'qb_not_connected'; END IF;
  begun := bm.qb_send_begin(c.tenant_id, conn, m, requested_kind, c.actor_id);
  RETURN begun || jsonb_build_object('connection_id', conn, 'source', bm.qb_frozen_source(c.tenant_id, c.areas, loc, m, (begun ->> 'send_id')::uuid));
END $$;

CREATE OR REPLACE FUNCTION bm.qb_worker_month(t uuid, conn uuid, m date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record; a record; begun jsonb;
BEGIN
  SELECT * INTO x FROM bm.qb_connections c WHERE c.tenant_id = t AND c.id = conn AND c.status = 'active';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO a FROM bm.accountant_access y WHERE y.tenant_id = t AND y.id = x.access_id AND y.status = 'active';
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.accountant_locations(t, x.access_id) z WHERE z.location_id = x.location_id) THEN RETURN NULL; END IF;
  begun := bm.qb_send_begin(t, conn, m, 'month', NULL);
  RETURN begun || jsonb_build_object('keys', bm.qb_connection_keys(t, conn),
    'source', bm.qb_frozen_source(t, a.areas, x.location_id, m, (begun ->> 'send_id')::uuid));
END $$;

-- The worker sends a month only for an approved company, and never one it already stopped on for the accountant's approval.
CREATE OR REPLACE FUNCTION bm.qb_worker_due() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('tenant_id', z.tenant_id, 'connection_id', z.id, 'location_id', z.location_id, 'month', z.m,
      'areas', to_jsonb(z.areas)) ORDER BY z.connected_at), '[]'::jsonb)
    FROM (SELECT c.tenant_id, c.id, c.location_id, c.connected_at, a.areas,
                 (SELECT min(g.m::date) FROM generate_series(s.send_from, date_trunc('month', statement_timestamp())::date - 1, interval '1 month') g(m)
                   WHERE bm.month_is_closed(c.tenant_id, c.location_id, g.m::date) AND (bm.month_open_reopening(c.tenant_id, c.location_id, g.m::date)).id IS NULL
                     AND NOT EXISTS (SELECT 1 FROM bm.qb_sends x WHERE x.tenant_id = c.tenant_id AND x.connection_id = c.id AND x.month = g.m::date
                                      AND (x.status IN ('sent', 'sending') OR x.needs_approval
                                           OR (x.status = 'failed' AND x.by_user IS NULL AND x.started_at > clock_timestamp() - interval '6 hours')))) m
            FROM bm.qb_connections c
            JOIN bm.qb_locations s ON s.tenant_id = c.tenant_id AND s.location_id = c.location_id AND s.auto_send AND s.send_from IS NOT NULL
            JOIN bm.accountant_access a ON a.tenant_id = c.tenant_id AND a.id = c.access_id AND a.status = 'active'
             AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id)) AND a.areas && ARRAY['sales', 'fuel', 'payouts']
           WHERE c.status = 'active' AND NOT bm.qb_sending_paused() AND bm.qb_company_approved(c.tenant_id, c.id)
             AND EXISTS (SELECT 1 FROM bm.accountant_locations(c.tenant_id, c.access_id) x WHERE x.location_id = c.location_id)) z
   WHERE z.m IS NOT NULL
$$;

-- Entries remember their journal number ------------------------------------------------------------------------------

DROP FUNCTION bm.accountant_qb_entry_saved(uuid, uuid, uuid, date, text, text, text, text);
DROP FUNCTION bm.qb_entry_saved(uuid, uuid, date, text, text, text, text);

CREATE FUNCTION bm.qb_entry_saved(t uuid, conn uuid, m date, key text, requested_qb_id text, sync text, requested_hash text, requested_doc text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF requested_qb_id IS NULL THEN
    DELETE FROM bm.qb_entries e WHERE e.tenant_id = t AND e.connection_id = conn AND e.doc_key = key;
  ELSE
    INSERT INTO bm.qb_entries (tenant_id, connection_id, doc_key, month, qb_id, sync_token, hash, doc_number)
    VALUES (t, conn, key, m, requested_qb_id, sync, requested_hash, requested_doc)
    ON CONFLICT (tenant_id, connection_id, doc_key) DO UPDATE SET qb_id = EXCLUDED.qb_id, sync_token = EXCLUDED.sync_token, hash = EXCLUDED.hash,
      month = EXCLUDED.month, doc_number = EXCLUDED.doc_number, saved_at = clock_timestamp();
  END IF;
END $$;

CREATE FUNCTION bm.accountant_qb_entry_saved(session_id uuid, loc uuid, conn uuid, m date, key text, requested_qb_id text, sync text, requested_hash text,
  requested_doc text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF NOT EXISTS (SELECT 1 FROM bm.qb_connections x WHERE x.tenant_id = c.tenant_id AND x.id = conn AND x.location_id = loc) THEN
    RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404';
  END IF;
  PERFORM bm.qb_entry_saved(c.tenant_id, conn, m, key, requested_qb_id, sync, requested_hash, requested_doc);
END $$;

-- Corrections the accountant approves --------------------------------------------------------------------------------

-- Notes on a running send that its plan was shown (waiting) or approved by the accountant who sent it.
CREATE FUNCTION bm.qb_send_plan(t uuid, send uuid, requested_hash text, waiting boolean, actor uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  UPDATE bm.qb_sends s SET plan_hash = requested_hash, needs_approval = waiting, approved_by = CASE WHEN waiting THEN NULL ELSE actor END
   WHERE s.tenant_id = t AND s.id = send AND s.status = 'sending';
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown send' USING ERRCODE = 'BM404'; END IF;
END $$;

CREATE FUNCTION bm.accountant_qb_send_plan(session_id uuid, loc uuid, send uuid, requested_hash text, waiting boolean) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  IF NOT EXISTS (SELECT 1 FROM bm.qb_sends s WHERE s.tenant_id = c.tenant_id AND s.id = send AND s.location_id = loc AND s.by_user = c.actor_id) THEN
    RAISE EXCEPTION 'unknown place' USING ERRCODE = 'BM404';
  END IF;
  PERFORM bm.qb_send_plan(c.tenant_id, send, requested_hash, waiting, c.actor_id);
END $$;

-- True when this accountant was shown exactly this list within the last hour and nothing was sent since.
CREATE FUNCTION bm.accountant_qb_plan_shown(session_id uuid, loc uuid, m date, requested_hash text) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.qb_acct(session_id, loc);
  RETURN EXISTS (SELECT 1 FROM bm.qb_sends s JOIN bm.qb_connections x ON x.tenant_id = s.tenant_id AND x.id = s.connection_id AND x.status = 'active'
                  WHERE s.tenant_id = c.tenant_id AND s.location_id = loc AND s.month = m AND s.needs_approval AND s.plan_hash = requested_hash
                    AND s.by_user = c.actor_id AND s.finished_at > clock_timestamp() - interval '1 hour');
END $$;

CREATE FUNCTION bm.qb_worker_send_plan(t uuid, send uuid, requested_hash text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  PERFORM bm.qb_send_plan(t, send, requested_hash, true, NULL);
END $$;

-- Ownership and access ----------------------------------------------------------------------------------------------

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.qb_change_files_paused()', 'bm.qb_company_approved(uuid,uuid)', 'bm.qb_location_approved(uuid,uuid)',
                           'bm.qb_location_json_172(uuid,text[],uuid,text,date)', 'bm.qb_location_json(uuid,text[],uuid,text,date)',
                           'bm.qb_owner_read_172(uuid)', 'bm.accountant_qb_173(uuid,date)', 'bm.qb_frozen_source(uuid,text[],uuid,date,uuid)',
                           'bm.qb_entry_saved(uuid,uuid,date,text,text,text,text,text)', 'bm.qb_send_plan(uuid,uuid,text,boolean,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.qb_owner_read(uuid)', 'bm.qb_owner_approve(uuid,uuid,text)', 'bm.qb_owner_unapprove(uuid,uuid)', 'bm.accountant_qb(uuid,date)',
                           'bm.accountant_qb_entry_saved(uuid,uuid,uuid,date,text,text,text,text,text)', 'bm.accountant_qb_send_plan(uuid,uuid,uuid,text,boolean)',
                           'bm.accountant_qb_plan_shown(uuid,uuid,date,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY['bm.qb_worker_send_plan(uuid,uuid,text)', 'bm.qb_entry_saved(uuid,uuid,date,text,text,text,text,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_worker', f);
  END LOOP;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
