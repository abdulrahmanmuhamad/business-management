-- Managers payable, bank accounts, owner transfers, who owes whom, and forgotten clock-outs (owner, 16 Nov 2026).
--  1. Managers can be paid like employees through "Employee payment" (the payout eligibility check accepted only
--     employee records; it now accepts manager records too).
--  2. Bank accounts per location (bank name, type, account number). The owner adds them; they are tracked only.
--  3. Money transfers can start or end at the Owner (one party) or at a Bank account. Owner and bank steps are
--     tracking only: no balance limit. Cash on hand (1's and 5's, Weekend) still cannot go below zero.
--  4. "Who owes whom": every transfer between two different parties (a location or the owner) makes the receiver owe
--     the sender. Pickups and moves inside one location create no debt. Paying back is a transfer the other way.
--  5. Forgotten clock-out: one hour after a shift ends the system closes the clock at the planned end and saves the
--     time; a manager or owner can close a clock earlier with an end time between the clock-in and the shift end.
--     Extra time is asked through the existing extra-time request. Clocks already stuck are closed the same way.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- 1. Managers are payable ---------------------------------------------------------------------------------------
DO $patch$
DECLARE original text; anchor text := E'AND assignment.location_role = ''employee''\n     FOR UPDATE OF assignment, membership;';
BEGIN
  original := pg_get_functiondef('bm.enforce_bm013_payout_eligibility()'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected enforce_bm013_payout_eligibility definition';
  END IF;
  EXECUTE replace(original, anchor, E'AND assignment.location_role IN (''employee'', ''manager'')\n     FOR UPDATE OF assignment, membership;');
END $patch$;

-- 2. Bank accounts ----------------------------------------------------------------------------------------------
CREATE TABLE bm.bank_accounts (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  bank_name text NOT NULL CHECK (length(bank_name) BETWEEN 1 AND 80),
  account_type text NOT NULL CHECK (account_type IN ('checking', 'savings', 'other')),
  account_number text NOT NULL CHECK (account_number ~ '^[0-9]{4,34}$'),
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX bank_accounts_location ON bm.bank_accounts (tenant_id, location_id, created_at);
ALTER TABLE bm.bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.bank_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.bank_accounts TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT, UPDATE ON bm.bank_accounts TO bm_queue_executor;

CREATE FUNCTION bm.bank_json(b bm.bank_accounts, full_number boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', b.id, 'location_id', b.location_id,
    'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = b.tenant_id AND l.id = b.location_id),
    'bank_name', b.bank_name, 'account_type', b.account_type, 'last4', right(b.account_number, 4),
    'number', CASE WHEN full_number THEN b.account_number END, 'active', b.active)
$function$;

-- Owners and partners: the bank accounts of one location (the full number is shown only here).
CREATE FUNCTION bm.bank_accounts_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role NOT IN ('primary_owner', 'partner') OR bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  RETURN jsonb_build_object('items', COALESCE((SELECT jsonb_agg(bm.bank_json(b, true) ORDER BY b.active DESC, b.created_at)
    FROM bm.bank_accounts b WHERE b.tenant_id = s.tenant_id AND b.location_id = loc), '[]'::jsonb));
END $function$;

-- Owners and partners: add an account (account_id null) or change one (name, type, number, archived or not).
CREATE FUNCTION bm.bank_account_save(session_id uuid, loc uuid, account_id uuid, name text, kind text, number text, is_active boolean)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; b bm.bank_accounts%ROWTYPE; v_name text := btrim(COALESCE(name, '')); v_number text := regexp_replace(COALESCE(number, ''), '[ -]', '', 'g');
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role NOT IN ('primary_owner', 'partner') OR bm.cash_level(s.tenant_id, s.membership_id, s.role, loc) = 0 THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF length(v_name) NOT BETWEEN 1 AND 80 OR kind IS NULL OR kind NOT IN ('checking', 'savings', 'other') OR v_number !~ '^[0-9]{4,34}$' THEN
    RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'bank_fields';
  END IF;
  IF account_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM bm.bank_accounts x WHERE x.tenant_id = s.tenant_id AND x.location_id = loc AND x.account_number = v_number AND lower(x.bank_name) = lower(v_name)) THEN
      RAISE EXCEPTION 'Duplicate' USING ERRCODE = 'BM409', CONSTRAINT = 'bank_duplicate';
    END IF;
    INSERT INTO bm.bank_accounts (tenant_id, id, location_id, bank_name, account_type, account_number, active, created_by)
    VALUES (s.tenant_id, gen_random_uuid(), loc, v_name, kind, v_number, COALESCE(is_active, true), s.actor_id) RETURNING * INTO b;
  ELSE
    UPDATE bm.bank_accounts x SET bank_name = v_name, account_type = kind, account_number = v_number,
           active = COALESCE(is_active, x.active), updated_at = clock_timestamp()
     WHERE x.tenant_id = s.tenant_id AND x.location_id = loc AND x.id = account_id RETURNING * INTO b;
    IF NOT FOUND THEN RAISE EXCEPTION 'Missing' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_missing'; END IF;
  END IF;
  PERFORM bm.cash_audit(s.tenant_id, loc, s.actor_id, CASE WHEN account_id IS NULL THEN 'bank.added' ELSE 'bank.changed' END, b.id,
    jsonb_build_object('bank_name', b.bank_name, 'last4', right(b.account_number, 4), 'active', b.active));
  RETURN jsonb_build_object('status', 'saved', 'item', bm.bank_json(b, true));
END $function$;

-- 3. Transfers with the Owner and Bank accounts -----------------------------------------------------------------
DO $checks$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'bm.cash_movements'::regclass AND contype = 'c' LOOP
    EXECUTE format('ALTER TABLE bm.cash_movements DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $checks$;
ALTER TABLE bm.cash_movements ALTER COLUMN from_location DROP NOT NULL;
ALTER TABLE bm.cash_movements ADD COLUMN from_bank uuid, ADD COLUMN to_bank uuid;
ALTER TABLE bm.cash_movements
  ADD FOREIGN KEY (tenant_id, from_bank) REFERENCES bm.bank_accounts(tenant_id, id) ON DELETE RESTRICT,
  ADD FOREIGN KEY (tenant_id, to_bank) REFERENCES bm.bank_accounts(tenant_id, id) ON DELETE RESTRICT,
  ADD CHECK (kind IN ('pickup', 'convert', 'transfer')),
  ADD CHECK (from_type IN ('ones', 'weekend', 'owner', 'bank')),
  ADD CHECK (to_type IN ('ones', 'weekend', 'pnc', 'owner', 'bank')),
  ADD CHECK (cents BETWEEN 1 AND 100000000000),
  ADD CHECK (note IS NULL OR length(note) <= 500),
  ADD CHECK (undo_reason IS NULL OR length(undo_reason) <= 500),
  ADD CHECK (kind <> 'pickup' OR (to_location IS NULL AND to_type IS NULL AND from_type IN ('ones', 'weekend') AND from_location IS NOT NULL)),
  ADD CHECK (kind <> 'convert' OR (to_location = from_location AND from_type = 'weekend' AND to_type = 'pnc')),
  ADD CHECK (kind <> 'transfer' OR (to_type IS NOT NULL AND NOT (from_type = 'owner' AND to_type = 'owner'))),
  ADD CHECK ((from_type = 'owner') = (from_location IS NULL AND kind = 'transfer')),
  ADD CHECK (kind <> 'transfer' OR (to_type = 'owner') = (to_location IS NULL)),
  ADD CHECK ((from_type = 'bank') = (from_bank IS NOT NULL)),
  ADD CHECK ((to_type = 'bank') = (to_bank IS NOT NULL)),
  ADD CHECK ((to_type = 'pnc') = (pnc_date IS NOT NULL)),
  ADD CHECK (auto = false OR (kind = 'convert' AND created_by IS NULL)),
  ADD CHECK (auto OR created_by IS NOT NULL),
  ADD CHECK ((state = 'undone') = (undone_at IS NOT NULL AND undone_by IS NOT NULL AND undo_reason IS NOT NULL));

-- Two places at once (either may be null: the owner has no location).
CREATE OR REPLACE FUNCTION bm.cash_lock(a uuid, b uuid) RETURNS void
LANGUAGE plpgsql VOLATILE SET search_path = pg_catalog AS $function$
BEGIN
  IF a IS NULL AND b IS NULL THEN RETURN; END IF;
  IF a IS NULL OR b IS NULL OR a = b THEN PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || COALESCE(a, b)::text, 0)); RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || LEAST(a::text, b::text), 0));
  PERFORM pg_advisory_xact_lock(hashtextextended('cash:' || GREATEST(a::text, b::text), 0));
END $function$;

CREATE OR REPLACE FUNCTION bm.cash_type_name(v text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE v WHEN 'ones' THEN '1''s and 5''s' WHEN 'weekend' THEN 'Weekend Safe Drop' WHEN 'pnc' THEN 'PNC'
    WHEN 'owner' THEN 'Owner' WHEN 'bank' THEN 'Bank account' ELSE v END
$function$;

-- The name of one end of a movement: "Chase ••••4821" for a bank account.
CREATE FUNCTION bm.cash_end_name(t uuid, money text, bank uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN money = 'bank' THEN COALESCE((SELECT b.bank_name || ' ••••' || right(b.account_number, 4)
      FROM bm.bank_accounts b WHERE b.tenant_id = t AND b.id = bank), 'Bank account') ELSE bm.cash_type_name(money) END
$function$;

CREATE OR REPLACE FUNCTION bm.cash_movement_json(m bm.cash_movements, side text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', m.id, 'kind', m.kind, 'side', side, 'cents', m.cents,
    'at', bm.operations_utc_text(m.occurred_at), 'on', m.occurred_on, 'saved_at', bm.operations_utc_text(m.created_at),
    'by', CASE WHEN m.auto THEN 'Automatic' ELSE bm.cash_user_name(m.created_by) END, 'auto', m.auto, 'full', m.full_amount,
    'note', m.note, 'photo', m.evidence_id, 'pnc_date', m.pnc_date,
    'before', CASE WHEN side = 'out' THEN CASE WHEN m.from_type IN ('ones', 'weekend') THEN m.from_before END
                   ELSE CASE WHEN m.to_type IN ('ones', 'weekend') THEN m.to_before END END,
    'after', CASE WHEN side = 'out' THEN CASE WHEN m.from_type IN ('ones', 'weekend') THEN m.from_before - m.cents END
                  ELSE CASE WHEN m.to_type IN ('ones', 'weekend') THEN m.to_before + m.cents END END,
    'from', jsonb_build_object('location_id', m.from_location,
      'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.from_location),
      'type', m.from_type, 'type_name', bm.cash_end_name(m.tenant_id, m.from_type, m.from_bank), 'bank_id', m.from_bank),
    'to', CASE WHEN m.to_type IS NULL THEN NULL ELSE jsonb_build_object('location_id', m.to_location,
      'location', (SELECT l.name FROM bm.locations l WHERE l.tenant_id = m.tenant_id AND l.id = m.to_location),
      'type', m.to_type, 'type_name', bm.cash_end_name(m.tenant_id, m.to_type, m.to_bank), 'bank_id', m.to_bank) END,
    'state', m.state, 'undone_by', CASE WHEN m.undone_by IS NULL THEN NULL ELSE bm.cash_user_name(m.undone_by) END,
    'undone_at', CASE WHEN m.undone_at IS NULL THEN NULL ELSE bm.operations_utc_text(m.undone_at) END, 'undo_reason', m.undo_reason)
$function$;

-- Owners: undo a pickup or conversion, or cancel a transfer, with a reason. It stays in the history.
CREATE OR REPLACE FUNCTION bm.cash_undo(session_id uuid, movement uuid, reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; m bm.cash_movements%ROWTYPE; why text := bm.cash_clean_note(reason);
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = s.tenant_id AND x.id = movement;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_missing'; END IF;
  IF s.role NOT IN ('primary_owner', 'partner') THEN
    RAISE EXCEPTION 'Owners only' USING ERRCODE = 'BM403', CONSTRAINT = 'cash_owner';
  END IF;
  IF why IS NULL THEN RAISE EXCEPTION 'Reason needed' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_reason'; END IF;
  PERFORM bm.cash_lock(m.from_location, m.to_location);
  SELECT * INTO m FROM bm.cash_movements x WHERE x.tenant_id = s.tenant_id AND x.id = movement FOR UPDATE;
  IF m.state <> 'active' THEN RAISE EXCEPTION 'Already' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_undone'; END IF;
  IF m.to_type IN ('ones', 'weekend') AND bm.cash_balance(s.tenant_id, m.to_location, m.to_type) < m.cents THEN
    RAISE EXCEPTION 'Target short' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_target_short';
  END IF;
  UPDATE bm.cash_movements x SET state = 'undone', undone_by = s.actor_id, undone_at = clock_timestamp(), undo_reason = why
   WHERE x.tenant_id = s.tenant_id AND x.id = movement;
  PERFORM bm.cash_audit(s.tenant_id, COALESCE(m.from_location, m.to_location), s.actor_id, m.kind || '.undone', movement,
    jsonb_build_object('reason', why, 'cents', m.cents));
  RETURN jsonb_build_object('status', 'undone', 'id', movement);
END $function$;

-- The Money transfers page: places, bank accounts (owners), and transfers between dates.
-- Managers see only transfers between cash places they have; owners also see transfers with the owner and banks.
CREATE OR REPLACE FUNCTION bm.cash_transfers_read(session_id uuid, from_date date, to_date date, cancelled boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; v_places jsonb; ids uuid[]; v_list jsonb; v_owner boolean; v_banks jsonb := '[]'::jsonb;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  v_owner := s.role IN ('primary_owner', 'partner');
  v_places := bm.cash_transfer_places(s.tenant_id, s.membership_id, s.role);
  IF jsonb_array_length(v_places) = 0 THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  IF from_date IS NULL OR to_date IS NULL OR to_date < from_date OR to_date - from_date > 400 THEN
    RAISE EXCEPTION 'Dates' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  SELECT array_agg((p->>'id')::uuid) INTO ids FROM jsonb_array_elements(v_places) p;
  IF v_owner THEN
    SELECT COALESCE(jsonb_agg(bm.bank_json(b, false) ORDER BY lower(b.bank_name), b.created_at), '[]'::jsonb) INTO v_banks
      FROM bm.bank_accounts b WHERE b.tenant_id = s.tenant_id AND b.location_id = ANY (ids);
  END IF;
  SELECT COALESCE(jsonb_agg(q.j ORDER BY q.on_ DESC, q.created_at DESC), '[]'::jsonb) INTO v_list
    FROM (SELECT bm.cash_movement_json(m, 'out') AS j, m.occurred_on AS on_, m.created_at
            FROM bm.cash_movements m
           WHERE m.tenant_id = s.tenant_id AND m.kind = 'transfer' AND m.occurred_on BETWEEN from_date AND to_date
             AND (m.from_location IS NULL OR m.from_location = ANY (ids)) AND (m.to_location IS NULL OR m.to_location = ANY (ids))
             AND (v_owner OR (m.from_type IN ('ones', 'weekend') AND m.to_type IN ('ones', 'weekend', 'pnc')))
             AND (cancelled OR m.state = 'active')
           ORDER BY m.occurred_on DESC, m.created_at DESC LIMIT 300) q;
  RETURN jsonb_build_object('owner', v_owner, 'places', v_places, 'banks', v_banks, 'transfers', v_list);
END $function$;

DROP FUNCTION bm.cash_transfer(uuid, uuid, uuid, text, uuid, text, bigint, date, text, uuid);

-- Owners and allowed managers (at both places): move money. The Owner and Bank accounts are for owners and partners;
-- they are tracked only (no balance limit). from_money / to_money: ones, weekend, pnc (to only), owner, bank.
CREATE FUNCTION bm.cash_transfer(session_id uuid, request uuid, from_loc uuid, from_money text, from_account uuid,
  to_loc uuid, to_money text, to_account uuid, amount bigint, d date, note text, photo uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; src bm.locations%ROWTYPE; dst bm.locations%ROWTYPE; cs bm.cash_recon_settings%ROWTYPE; cd bm.cash_recon_settings%ROWTYPE;
  bal bigint := 0; v_note text := bm.cash_clean_note(note); at_instant timestamptz; fl uuid := from_loc; tl uuid := to_loc;
  bf bm.bank_accounts%ROWTYPE; bt bm.bank_accounts%ROWTYPE; ref_loc uuid; ref_tz text; v_owner boolean;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  v_owner := s.role IN ('primary_owner', 'partner');
  IF from_money IS NULL OR from_money NOT IN ('ones', 'weekend', 'owner', 'bank') OR to_money IS NULL
    OR to_money NOT IN ('ones', 'weekend', 'pnc', 'owner', 'bank') OR amount IS NULL OR amount < 1 OR d IS NULL THEN
    RAISE EXCEPTION 'Check' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_amount';
  END IF;
  IF (from_money IN ('owner', 'bank') OR to_money IN ('owner', 'bank')) AND NOT v_owner THEN
    RAISE EXCEPTION 'Owners only' USING ERRCODE = 'BM403', CONSTRAINT = 'cash_owner';
  END IF;
  IF from_money = 'owner' AND to_money = 'owner' THEN RAISE EXCEPTION 'Same' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_same'; END IF;
  IF from_money = 'bank' THEN
    SELECT * INTO bf FROM bm.bank_accounts b WHERE b.tenant_id = s.tenant_id AND b.id = from_account AND b.active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bank' USING ERRCODE = 'BM404', CONSTRAINT = 'bank_missing'; END IF;
    fl := bf.location_id;
  ELSE from_account := NULL; END IF;
  IF to_money = 'bank' THEN
    SELECT * INTO bt FROM bm.bank_accounts b WHERE b.tenant_id = s.tenant_id AND b.id = to_account AND b.active;
    IF NOT FOUND THEN RAISE EXCEPTION 'Bank' USING ERRCODE = 'BM404', CONSTRAINT = 'bank_missing'; END IF;
    tl := bt.location_id;
  ELSE to_account := NULL; END IF;
  IF from_money = 'owner' THEN fl := NULL; END IF;
  IF to_money = 'owner' THEN tl := NULL; END IF;
  IF (from_money <> 'owner' AND (fl IS NULL OR bm.cash_level(s.tenant_id, s.membership_id, s.role, fl) = 0))
    OR (to_money <> 'owner' AND (tl IS NULL OR bm.cash_level(s.tenant_id, s.membership_id, s.role, tl) = 0)) THEN
    RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access';
  END IF;
  IF bm.cash_repeat(s.tenant_id, request, s.actor_id) THEN
    RETURN jsonb_build_object('status', 'saved', 'id', request);
  END IF;
  IF fl IS NOT DISTINCT FROM tl AND from_money = to_money AND from_account IS NOT DISTINCT FROM to_account THEN
    RAISE EXCEPTION 'Same' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_same';
  END IF;
  ref_loc := COALESCE(fl, tl);
  SELECT * INTO src FROM bm.locations x WHERE x.tenant_id = s.tenant_id AND x.id = ref_loc;
  ref_tz := src.timezone;
  PERFORM bm.cash_lock(fl, tl);
  IF from_money IN ('ones', 'weekend') THEN
    SELECT * INTO cs FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = fl;
    IF cs.location_id IS NULL THEN RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing'; END IF;
  END IF;
  IF to_money IN ('ones', 'weekend') THEN
    SELECT * INTO cd FROM bm.cash_recon_settings x WHERE x.tenant_id = s.tenant_id AND x.location_id = tl;
    IF cd.location_id IS NULL THEN RAISE EXCEPTION 'Not set up' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_setup_missing'; END IF;
  END IF;
  IF d > (clock_timestamp() AT TIME ZONE ref_tz)::date OR (cs.location_id IS NOT NULL AND d < cs.start_date)
    OR (cd.location_id IS NOT NULL AND d < cd.start_date) THEN
    RAISE EXCEPTION 'Date' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_time';
  END IF;
  IF from_money IN ('ones', 'weekend') THEN
    bal := bm.cash_balance(s.tenant_id, fl, from_money);
    IF amount > bal THEN RAISE EXCEPTION 'Over' USING ERRCODE = 'BM422', CONSTRAINT = 'cash_over_balance'; END IF;
  END IF;
  PERFORM bm.cash_check_photo(s.tenant_id, ref_loc, s.actor_id, photo);
  at_instant := CASE WHEN d = (clock_timestamp() AT TIME ZONE ref_tz)::date THEN clock_timestamp()
    ELSE ((d + time '12:00') AT TIME ZONE ref_tz) END;
  INSERT INTO bm.cash_movements (tenant_id, id, kind, from_location, from_type, from_bank, to_location, to_type, to_bank, cents, occurred_at,
    occurred_on, pnc_date, full_amount, note, evidence_id, from_before, to_before, created_by)
  VALUES (s.tenant_id, request, 'transfer', fl, from_money, from_account, tl, to_money, to_account, amount, at_instant, d,
    CASE WHEN to_money = 'pnc' THEN bm.cash_pnc_day(d) END, from_money IN ('ones', 'weekend') AND amount = bal, v_note, photo, bal,
    CASE WHEN to_money IN ('ones', 'weekend') THEN bm.cash_balance(s.tenant_id, tl, to_money) ELSE 0 END, s.actor_id);
  PERFORM bm.cash_audit(s.tenant_id, ref_loc, s.actor_id, 'transfer.saved', request, jsonb_build_object('from_location', fl, 'to_location', tl,
    'from_type', from_money, 'to_type', to_money, 'cents', amount, 'date', d));
  RETURN jsonb_build_object('status', 'saved', 'id', request);
END $function$;

-- 4. Who owes whom -----------------------------------------------------------------------------------------------
-- Owners and partners. Parties are the active locations and the owner. For every active transfer between two different
-- parties, the receiving party owes the sending party. Net per pair; only the side that owes is listed.
CREATE FUNCTION bm.cash_owed_read(session_id uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record; v_parties jsonb; v_cells jsonb;
BEGIN
  SELECT * INTO s FROM bm.cash_session(session_id);
  IF s.role NOT IN ('primary_owner', 'partner') THEN RAISE EXCEPTION 'Cash unavailable' USING ERRCODE = 'BM404', CONSTRAINT = 'cash_access'; END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('key', p.key, 'name', p.name) ORDER BY p.ord, lower(p.name)), '[]'::jsonb) INTO v_parties
    FROM (SELECT l.id::text AS key, l.name, 1 AS ord FROM bm.locations l
           WHERE l.tenant_id = s.tenant_id AND bm.location_active_at(s.tenant_id, l.id, statement_timestamp())
          UNION ALL SELECT 'owner', 'Owner', 2) p;
  WITH t AS (
    SELECT m.id, COALESCE(m.from_location::text, 'owner') AS sender, COALESCE(m.to_location::text, 'owner') AS receiver, m.cents
      FROM bm.cash_movements m
     WHERE m.tenant_id = s.tenant_id AND m.kind = 'transfer' AND m.state = 'active'
  ), x AS (SELECT * FROM t WHERE sender <> receiver),
  owed AS (SELECT receiver AS debtor, sender AS creditor, sum(cents) AS cents FROM x GROUP BY 1, 2),
  net AS (
    SELECT a.debtor, a.creditor, a.cents - COALESCE(b.cents, 0) AS cents
      FROM owed a LEFT JOIN owed b ON b.debtor = a.creditor AND b.creditor = a.debtor
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('debtor', n.debtor, 'creditor', n.creditor, 'cents', n.cents,
      'transfers', (SELECT COALESCE(jsonb_agg(bm.cash_movement_json(mv, 'out') ORDER BY mv.occurred_on DESC, mv.created_at DESC), '[]'::jsonb)
        FROM (SELECT mm.* FROM bm.cash_movements mm JOIN x ON x.id = mm.id
               WHERE (x.sender = n.creditor AND x.receiver = n.debtor) OR (x.sender = n.debtor AND x.receiver = n.creditor)
               ORDER BY mm.occurred_on DESC, mm.created_at DESC LIMIT 50) mv))
      ORDER BY n.cents DESC), '[]'::jsonb) INTO v_cells
    FROM net n WHERE n.cents > 0;
  RETURN jsonb_build_object('parties', v_parties, 'cells', v_cells);
END $function$;

-- 5. Forgotten clock-outs ----------------------------------------------------------------------------------------
-- How a clock was closed by the system or by a manager (the person's own clock-out has no row here).
CREATE TABLE bm.clock_stops (
  tenant_id uuid NOT NULL,
  id uuid NOT NULL,
  clock_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  employee_location_assignment_id uuid NOT NULL,
  source_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('auto', 'forced')),
  stopped_at timestamptz NOT NULL,
  stopped_by uuid,
  reason text CHECK (reason IS NULL OR length(reason) <= 500),
  time_log_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  UNIQUE (tenant_id, clock_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((kind = 'forced') = (stopped_by IS NOT NULL))
);
CREATE INDEX clock_stops_source ON bm.clock_stops (tenant_id, source_id);
ALTER TABLE bm.clock_stops ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.clock_stops FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.clock_stops TO bm_queue_executor USING (true) WITH CHECK (true);
GRANT SELECT, INSERT ON bm.clock_stops TO bm_queue_executor;

-- Notices: the person (auto or by a manager) and the team (auto only).
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit','fuel_variance','pnc_receipt_check','schedule_autocopy',
  'clock_autostop','clock_autostop_team','clock_forced'));

DO $patch$
DECLARE original text; anchor text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  anchor := 'WHEN ''schedule_autocopy'' THEN ''Next week was copied from last week''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN ''clock_autostop'' THEN ''You were clocked out automatically'''
    || ' WHEN ''clock_autostop_team'' THEN ''Someone was clocked out automatically'''
    || ' WHEN ''clock_forced'' THEN ''A manager clocked you out''');

  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  anchor := ' IF n.kind=''schedule_autocopy'' THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  EXECUTE replace(original, anchor, ' IF n.kind IN(''clock_autostop'',''clock_forced'') THEN
  RETURN EXISTS(SELECT 1 FROM bm.clock_stops cs WHERE cs.tenant_id=n.tenant_id AND cs.id=n.target_id AND cs.membership_id=m.id);
 END IF;
 IF n.kind=''clock_autostop_team'' THEN
  IF m.role NOT IN(''primary_owner'',''partner'',''manager'') THEN RETURN false; END IF;
  IF NOT EXISTS(SELECT 1 FROM bm.clock_stops cs WHERE cs.tenant_id=n.tenant_id AND cs.id=n.target_id AND cs.membership_id<>m.id) THEN RETURN false; END IF;
  RETURN bm.notification_feature_allowed(n.tenant_id,m.id,n.location_id,''schedules'',ARRAY[''schedule'']);
 END IF;' || anchor);

  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  anchor := 'WHEN n.kind IN(''schedule_change'',''schedule_autocopy'') THEN ''/schedule''';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, anchor || ' WHEN n.kind IN(''clock_autostop'',''clock_autostop_team'',''clock_forced'') THEN ''/workforce''');
END
$patch$;

-- Close one open clock at a chosen end: saves the time record exactly like the person's own "Save my time" would
-- (shift time only; minutes before the shift or after its end are asked for through the extra-time request), marks the
-- clock finished and writes the stop with its notices. author is the membership that saves the record (never the person).
CREATE FUNCTION bm.clock_close(c bm.work_clocks, end_at timestamptz, how text, by_membership uuid, why text) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE v_start timestamptz := GREATEST(c.started_at, c.source_starts_at); v_end timestamptz := date_trunc('second', end_at);
  author record; loc bm.locations%ROWTYPE; v_breaks jsonb; v_all jsonb; stop_id uuid := gen_random_uuid(); v_log jsonb;
  v_offset smallint; v_open timestamptz;
BEGIN
  IF v_end <= v_start THEN RAISE EXCEPTION 'The end must be after the start of the shift time.' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO loc FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = c.location_id;
  v_all := c.breaks;
  IF c.break_started_at IS NOT NULL AND v_end > c.break_started_at THEN
    v_all := v_all || jsonb_build_array(jsonb_build_object('starts_at', c.break_started_at, 'ends_at', v_end));
  END IF;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('starts_at', bm.operations_utc_text(b.s), 'ends_at', bm.operations_utc_text(LEAST(b.e, v_end))) ORDER BY b.s), '[]'::jsonb)
    INTO v_breaks FROM (SELECT (x->>'starts_at')::timestamptz AS s, (x->>'ends_at')::timestamptz AS e FROM jsonb_array_elements(v_all) x) b
   WHERE b.s >= v_start AND b.s < v_end AND LEAST(b.e, v_end) > b.s;
  IF by_membership IS NULL THEN
    SELECT m.id, m.user_id, m.role INTO author FROM bm.tenant_memberships m
     WHERE m.tenant_id = c.tenant_id AND m.status = 'active' AND m.role IN ('primary_owner', 'partner') AND m.id <> c.membership_id
     ORDER BY (m.role = 'primary_owner') DESC, m.id LIMIT 1;
  ELSE
    SELECT m.id, m.user_id, m.role INTO author FROM bm.tenant_memberships m WHERE m.tenant_id = c.tenant_id AND m.id = by_membership;
  END IF;
  IF author.id IS NULL THEN RAISE EXCEPTION 'No one is available to save this time.' USING ERRCODE = 'BM422'; END IF;
  v_offset := (EXTRACT(EPOCH FROM ((v_start AT TIME ZONE loc.timezone) - (v_start AT TIME ZONE 'UTC'))) / 60)::smallint;
  v_log := bm.create_time_log_common(NULL, c.tenant_id, author.user_id, 'user', 'tenant_membership', author.id, NULL,
    c.location_id, c.employee_location_assignment_id, CASE WHEN c.kind = 'shift' THEN c.source_id END, v_start, v_end, v_offset, v_breaks,
    CASE WHEN how = 'auto' THEN 'Clocked out automatically at the end of the shift.' ELSE 'Clocked out by a manager.' END
      || CASE WHEN COALESCE(why, '') <> '' THEN ' ' || why ELSE '' END,
    NULL, 'clockstop:' || c.id::text, 'timekeeping.time_log.create');
  UPDATE bm.work_clocks w SET stopped_at = v_end, break_started_at = NULL, breaks = (
      SELECT COALESCE(jsonb_agg(jsonb_build_object('starts_at', x->>'starts_at', 'ends_at', x->>'ends_at')), '[]'::jsonb) FROM jsonb_array_elements(v_breaks) x),
      status = 'finished', version = w.version + 1, updated_at = transaction_timestamp()
   WHERE w.tenant_id = c.tenant_id AND w.id = c.id;
  INSERT INTO bm.clock_stops (tenant_id, id, clock_id, location_id, membership_id, employee_location_assignment_id, source_id, kind, stopped_at,
    stopped_by, reason, time_log_id)
  VALUES (c.tenant_id, stop_id, c.id, c.location_id, c.membership_id, c.employee_location_assignment_id, c.source_id, how, v_end,
    CASE WHEN how = 'forced' THEN by_membership END, NULLIF(btrim(COALESCE(why, '')), ''), (v_log->>'id')::uuid);
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, service_principal, action, record_type, record_id, record_version, details)
  VALUES (c.tenant_id, gen_random_uuid(), c.location_id, CASE WHEN how = 'forced' THEN author.user_id END,
    CASE WHEN how = 'forced' THEN 'user' ELSE 'service' END, CASE WHEN how = 'auto' THEN 'clock-autostop' END,
    'workforce.clock.' || how || '_stop', 'work_clock', c.id, 1,
    jsonb_build_object('clock_id', c.id, 'stop_id', stop_id, 'membership_id', c.membership_id, 'ends_at', bm.operations_utc_text(v_end)));
  IF how = 'auto' THEN
    PERFORM bm.notification_fanout(c.tenant_id, c.location_id, 'clock-autostop:' || c.id::text, NULL, 'clock_autostop', 'clock_stop', stop_id,
      jsonb_build_object('kind', 'service', 'service', 'clock-autostop-v1'));
    PERFORM bm.notification_fanout(c.tenant_id, c.location_id, 'clock-autostop-team:' || c.id::text, NULL, 'clock_autostop_team', 'clock_stop', stop_id,
      jsonb_build_object('kind', 'service', 'service', 'clock-autostop-v1'));
  ELSE
    PERFORM bm.notification_fanout(c.tenant_id, c.location_id, 'clock-forced:' || c.id::text, NULL, 'clock_forced', 'clock_stop', stop_id,
      jsonb_build_object('kind', 'user', 'membership_id', by_membership));
  END IF;
  RETURN stop_id;
END $function$;

-- Managers and owners: close someone's open clock now, with an end time between the clock-in and the shift end.
CREATE FUNCTION bm.work_clock_force(requested_session_id uuid, requested_location_id uuid, requested_clock_id uuid, end_at timestamptz, why text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; c bm.work_clocks%ROWTYPE; v_start timestamptz;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL OR
     context.membership_role NOT IN ('primary_owner', 'partner', 'manager') OR NOT bm.schedule_action_authorized(
       context.tenant_id, context.actor_id, context.membership_id, NULL, requested_location_id, 'view', false) THEN
    RAISE EXCEPTION 'not authorized' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO c FROM bm.work_clocks w WHERE w.tenant_id = context.tenant_id AND w.id = requested_clock_id
     AND w.location_id = requested_location_id FOR UPDATE;
  IF NOT FOUND OR c.status <> 'open' THEN RAISE EXCEPTION 'This clock is no longer running.' USING ERRCODE = 'BM404'; END IF;
  IF c.membership_id = context.membership_id THEN
    RAISE EXCEPTION 'You cannot clock yourself out this way. Use Clock out.' USING ERRCODE = 'BM422';
  END IF;
  v_start := GREATEST(c.started_at, c.source_starts_at);
  IF end_at IS NULL OR date_trunc('second', end_at) <= v_start OR date_trunc('second', end_at) > c.source_ends_at THEN
    RAISE EXCEPTION 'The end must be after the clock-in and no later than the end of the shift.' USING ERRCODE = 'BM422';
  END IF;
  PERFORM bm.clock_close(c, end_at, 'forced', context.membership_id, why);
  RETURN jsonb_build_object('status', 'stopped');
END $function$;

-- Worker, every few minutes: one hour after a shift ends, an open clock is closed at the planned end of the shift
-- (or where the person already stopped it) and the time is saved. Clocks stuck from before this ran are closed the same way.
CREATE FUNCTION bm.work_clock_autostop(as_of timestamptz DEFAULT NULL) RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE r record; c bm.work_clocks%ROWTYPE; done integer := 0; v_now timestamptz := COALESCE(as_of, clock_timestamp());
BEGIN
  FOR r IN SELECT w.tenant_id, w.id FROM bm.work_clocks w
            WHERE w.status = 'open' AND w.source_ends_at + interval '1 hour' <= v_now ORDER BY w.source_ends_at, w.id LIMIT 200 LOOP
    BEGIN
      PERFORM set_config('app.tenant_id', r.tenant_id::text, true);
      SELECT * INTO c FROM bm.work_clocks w WHERE w.tenant_id = r.tenant_id AND w.id = r.id AND w.status = 'open' FOR UPDATE SKIP LOCKED;
      CONTINUE WHEN NOT FOUND;
      IF EXISTS (SELECT 1 FROM bm.time_log_revisions v JOIN bm.time_logs g ON g.tenant_id = v.tenant_id AND g.current_revision_id = v.id
                  WHERE v.tenant_id = c.tenant_id AND g.subject_membership_id = c.membership_id AND g.current_state = 'active'
                    AND c.kind = 'shift' AND v.shift_assignment_id = c.source_id) THEN
        -- The hours for this shift were saved another way; the clock is simply closed.
        UPDATE bm.work_clocks w SET status = 'cancelled', version = w.version + 1, updated_at = transaction_timestamp()
         WHERE w.tenant_id = c.tenant_id AND w.id = c.id;
        CONTINUE;
      END IF;
      IF COALESCE(c.stopped_at, c.source_ends_at) <= GREATEST(c.started_at, c.source_starts_at) THEN
        UPDATE bm.work_clocks w SET status = 'cancelled', version = w.version + 1, updated_at = transaction_timestamp()
         WHERE w.tenant_id = c.tenant_id AND w.id = c.id;
        CONTINUE;
      END IF;
      PERFORM bm.clock_close(c, COALESCE(c.stopped_at, c.source_ends_at), 'auto', NULL, NULL);
      done := done + 1;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'clock autostop failed for a clock: %', SQLERRM;
    END;
  END LOOP;
  RETURN done;
END $function$;

-- The Hours pages: the clock carries its id (so a manager can close it) and a shift says how its clock was closed.
DO $patch$
DECLARE original text; spec text[];
BEGIN
  original := pg_get_functiondef('bm.hours_week_people(uuid,uuid[],date)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY ARRAY[
    ['SELECT w.employee_location_assignment_id AS rel, w.kind,', 'SELECT w.employee_location_assignment_id AS rel, w.id AS clock_id, w.kind,'],
    ['(SELECT jsonb_build_object(''started_at'', bm.operations_utc_text(c.started_at),', '(SELECT jsonb_build_object(''id'', c.clock_id, ''started_at'', bm.operations_utc_text(c.started_at),'],
    ['''clock_started_at'', CASE WHEN d.clock_started IS NOT NULL THEN bm.operations_utc_text(d.clock_started) END,',
     '''clock_started_at'', CASE WHEN d.clock_started IS NOT NULL THEN bm.operations_utc_text(d.clock_started) END, ''auto_stop'', (SELECT cs.kind FROM bm.clock_stops cs WHERE cs.tenant_id = t AND cs.source_id = d.id LIMIT 1),']
  ] LOOP
    IF (length(original) - length(replace(original, spec[1], ''))) / length(spec[1]) <> 1 THEN
      RAISE EXCEPTION 'Unexpected hours_week_people definition: %', spec[1];
    END IF;
    original := replace(original, spec[1], spec[2]);
  END LOOP;
  EXECUTE original;
END $patch$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.bank_json(bm.bank_accounts,boolean)', 'bm.bank_accounts_read(uuid,uuid)', 'bm.bank_account_save(uuid,uuid,uuid,text,text,text,boolean)',
    'bm.cash_lock(uuid,uuid)', 'bm.cash_type_name(text)', 'bm.cash_end_name(uuid,text,uuid)', 'bm.cash_movement_json(bm.cash_movements,text)',
    'bm.cash_undo(uuid,uuid,text)', 'bm.cash_transfers_read(uuid,date,date,boolean)',
    'bm.cash_transfer(uuid,uuid,uuid,text,uuid,uuid,text,uuid,bigint,date,text,uuid)', 'bm.cash_owed_read(uuid)',
    'bm.clock_close(bm.work_clocks,timestamptz,text,uuid,text)', 'bm.work_clock_force(uuid,uuid,uuid,timestamptz,text)',
    'bm.work_clock_autostop(timestamptz)', 'bm.hours_week_people(uuid,uuid[],date)', 'bm.enforce_bm013_payout_eligibility()',
    'bm.notification_project(bm.notification_inbox)', 'bm.notification_allowed(bm.notification_inbox)', 'bm.notification_detail(uuid,uuid,boolean)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.bank_json(bm.bank_accounts,boolean)', 'bm.bank_accounts_read(uuid,uuid)', 'bm.bank_account_save(uuid,uuid,uuid,text,text,text,boolean)',
    'bm.cash_end_name(uuid,text,uuid)', 'bm.cash_transfer(uuid,uuid,uuid,text,uuid,uuid,text,uuid,bigint,date,text,uuid)', 'bm.cash_owed_read(uuid)',
    'bm.clock_close(bm.work_clocks,timestamptz,text,uuid,text)', 'bm.work_clock_force(uuid,uuid,uuid,timestamptz,text)',
    'bm.work_clock_autostop(timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.bank_accounts_read(uuid,uuid)', 'bm.bank_account_save(uuid,uuid,uuid,text,text,text,boolean)',
    'bm.cash_transfer(uuid,uuid,uuid,text,uuid,uuid,text,uuid,bigint,date,text,uuid)', 'bm.cash_owed_read(uuid)',
    'bm.work_clock_force(uuid,uuid,uuid,timestamptz,text)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
  REVOKE ALL ON FUNCTION bm.bank_json(bm.bank_accounts,boolean), bm.cash_end_name(uuid,text,uuid),
    bm.clock_close(bm.work_clocks,timestamptz,text,uuid,text), bm.work_clock_autostop(timestamptz) FROM bm_app;
  GRANT EXECUTE ON FUNCTION bm.work_clock_autostop(timestamptz) TO bm_worker;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
