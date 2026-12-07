-- R1 (FX-07, UX-02): at most one unresolved save per tenant + author + location + form, enforced by the database.
--
-- Migration 237 checked "is an earlier save of this form still unresolved?" and then inserted the new intent as two
-- separate steps under READ COMMITTED. Two tabs or devices preparing DIFFERENT request keys at the same moment could
-- both pass the check before either committed, leaving two unresolved saves for one form (reproduced in
-- tests/integration/intent-scope-race.test.ts: the second preparation succeeded while the first was uncommitted).
-- Uniqueness on (tenant, user, request key) alone could not stop it.
--
-- Now:
--   * a partial unique index admits one 'prepared' intent per (tenant_id, user_id, location_id, form_kind). A competing
--     insert waits for the first transaction and then fails on the index instead of passing a stale check;
--   * bm.submission_intent_prepare turns that failure into the same answer the check gives (BM409 intent_outstanding),
--     or, when the winner used the SAME key, converges on it (identical command) or refuses it (intent_changed);
--   * resolved intents ('confirmed', 'refused', 'dismissed') are outside the index, so a deliberately separate entry is
--     possible once the earlier save is known, whatever its amount.
-- The original command, key and body are never rewritten; financial writers and receipts are unchanged.
--
-- Upgrade: if a database already holds more than one unresolved intent in one scope (possible only through the race
-- above), the earliest stays in the index and the later ones are marked scope_legacy = true. They stay unresolved and
-- are still listed by bm.submission_intents_open, so each original command can still be checked and finished; they
-- only sit outside the new index. New rows always have scope_legacy = false.
-- Grants: unchanged (function keeps its owner bm_queue_executor and EXECUTE for bm_app; the table stays private).
-- Locking: the index adds one btree entry per prepared intent; a competing preparation in the same scope waits only for
-- the other preparation's short transaction.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.submission_intents ADD COLUMN scope_legacy boolean NOT NULL DEFAULT false;

UPDATE bm.submission_intents i SET scope_legacy = true
  FROM (SELECT tenant_id, id, row_number() OVER (PARTITION BY tenant_id, user_id, location_id, form_kind ORDER BY created_at, id) AS n
          FROM bm.submission_intents WHERE state = 'prepared') d
 WHERE i.tenant_id = d.tenant_id AND i.id = d.id AND d.n > 1;

CREATE UNIQUE INDEX submission_intents_one_open_per_scope
  ON bm.submission_intents (tenant_id, user_id, location_id, form_kind)
  WHERE state = 'prepared' AND NOT scope_legacy;

CREATE OR REPLACE FUNCTION bm.submission_intent_prepare(sid uuid, loc uuid, kind text, p_method text, p_path text, p_body jsonb, p_key text, p_confirm_large boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE a record; digest text := encode(sha256(convert_to(p_body::text, 'UTF8')), 'hex'); existing bm.submission_intents; row bm.submission_intents;
BEGIN
  SELECT * INTO a FROM bm.draft_actor(sid);
  IF bm.form_draft_fields(kind) IS NULL THEN RAISE EXCEPTION 'Unknown form' USING ERRCODE = 'BM422'; END IF;
  IF NOT bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc) THEN RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404'; END IF;
  -- The same key again (a retry from this or another tab): the same intent, but only with the same command.
  SELECT * INTO existing FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND idempotency_key = p_key FOR UPDATE;
  IF existing.id IS NOT NULL THEN
    IF existing.body_sha256 <> digest OR existing.method <> p_method OR existing.path <> p_path OR existing.location_id <> loc OR existing.form_kind <> kind THEN
      RAISE EXCEPTION 'Changed submission under the same key' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_changed';
    END IF;
    RETURN jsonb_build_object('id', existing.id, 'state', existing.state, 'created_at', existing.created_at);
  END IF;
  -- Fast answer when an earlier save is already committed and unresolved.
  IF EXISTS (SELECT 1 FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND location_id = loc
                AND form_kind = kind AND state = 'prepared') THEN
    RAISE EXCEPTION 'An earlier save is not resolved' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_outstanding';
  END IF;
  BEGIN
    INSERT INTO bm.submission_intents (tenant_id, user_id, location_id, form_kind, method, path, body, body_sha256, idempotency_key, confirm_large)
    VALUES (a.tenant_id, a.user_id, loc, kind, p_method, p_path, p_body, digest, p_key, COALESCE(p_confirm_large, false))
    RETURNING * INTO row;
  EXCEPTION WHEN unique_violation THEN
    -- A concurrent preparation committed first, either with this key (key constraint) or with another key in the same
    -- scope (submission_intents_one_open_per_scope). Read the winner now that it is visible.
    SELECT * INTO row FROM bm.submission_intents WHERE tenant_id = a.tenant_id AND user_id = a.user_id AND idempotency_key = p_key;
    IF row.id IS NULL THEN
      RAISE EXCEPTION 'An earlier save is not resolved' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_outstanding';
    END IF;
    IF row.body_sha256 <> digest OR row.method <> p_method OR row.path <> p_path OR row.location_id <> loc OR row.form_kind <> kind THEN
      RAISE EXCEPTION 'Changed submission under the same key' USING ERRCODE = 'BM409', CONSTRAINT = 'intent_changed';
    END IF;
  END;
  RETURN jsonb_build_object('id', row.id, 'state', row.state, 'created_at', row.created_at);
END $function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
