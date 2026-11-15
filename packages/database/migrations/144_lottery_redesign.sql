-- Lottery redesign (owner, 15 Nov 2026).
--  * One lottery day per business day per location: Register (punched on the selling register) and Actual for
--    Lotto sales, Scratch-off and Lotto paid out. Over / short = Actual - Register. Scratch-off Actual is never typed:
--    it is the day's total from the scratch-off table.
--  * Photos of the lottery machine report and the register report (up to 5 each), added any time.
--  * Scratch-off table: cells, each always holding one pack (game name, optional book number, ticket value, opening
--    number, counting down or up). Each day the closing number is typed; the opening is the last closing before that
--    day. Sold = the gap between opening and closing; total = sold x ticket value.
--  * A pack that sells out, is replaced, or whose cell is removed ends on a day with its last number; a new pack in
--    the same cell starts that day. Both count toward that day.
--  * "Carry over a missed day" (per location, on by default): off means a day cannot be entered while the day before
--    has a pack without a closing.
--  * Who: everyone who may open Lottery at the location (Lottery switched on, employees on shift when the shift-only
--    switch is on). Employees write the last 7 days; owners, partners and managers any past day. A saved value is
--    changed by the person who saved it within 36 hours, a manager within 36 hours, the owner or a partner any time.
--    Cells and packs: anyone who may write the day; owners, partners and managers fix a pack's details any time.
--  * The older lottery cells (migration 069) stay in the database untouched; the app no longer shows them.
-- Append-only.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.lottery_settings ADD COLUMN carry_over boolean NOT NULL DEFAULT true;

CREATE TABLE bm.lottery_days (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL, business_date date NOT NULL,
  lotto_register bigint CHECK (lotto_register BETWEEN 0 AND 100000000),
  lotto_actual bigint CHECK (lotto_actual BETWEEN 0 AND 100000000),
  scratch_register bigint CHECK (scratch_register BETWEEN 0 AND 100000000),
  payout_register bigint CHECK (payout_register BETWEEN 0 AND 100000000),
  payout_actual bigint CHECK (payout_actual BETWEEN 0 AND 100000000),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, location_id, business_date),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);

CREATE TABLE bm.lottery_day_revisions (
  tenant_id uuid NOT NULL, day_id uuid NOT NULL, version integer NOT NULL CHECK (version > 0),
  lines jsonb NOT NULL, actor_id uuid NOT NULL REFERENCES bm_auth.users(id), at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, day_id, version),
  FOREIGN KEY (tenant_id, day_id) REFERENCES bm.lottery_days(tenant_id, id)
);

CREATE TABLE bm.lottery_day_photos (
  tenant_id uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(), location_id uuid NOT NULL, day_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('machine', 'register')), evidence_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
  added_by uuid NOT NULL REFERENCES bm_auth.users(id), added_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id), UNIQUE (tenant_id, evidence_id),
  FOREIGN KEY (tenant_id, day_id) REFERENCES bm.lottery_days(tenant_id, id),
  FOREIGN KEY (tenant_id, evidence_id) REFERENCES bm.evidence_objects(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX lottery_day_photos_day ON bm.lottery_day_photos (tenant_id, day_id);

CREATE TABLE bm.lottery_cells (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL,
  cell_number integer NOT NULL CHECK (cell_number BETWEEN 1 AND 999),
  added_on date NOT NULL, removed_on date CHECK (removed_on IS NULL OR removed_on >= added_on),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_by uuid REFERENCES bm_auth.users(id),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id)
);
CREATE UNIQUE INDEX lottery_cells_open_number ON bm.lottery_cells (tenant_id, location_id, cell_number) WHERE removed_on IS NULL;

CREATE TABLE bm.lottery_packs (
  tenant_id uuid NOT NULL, id uuid NOT NULL, location_id uuid NOT NULL, cell_id uuid NOT NULL,
  game_name text NOT NULL CHECK (length(btrim(game_name)) BETWEEN 1 AND 80),
  book_number text NOT NULL DEFAULT '' CHECK (length(book_number) <= 40),
  ticket_cents integer NOT NULL CHECK (ticket_cents BETWEEN 1 AND 100000),
  opening_number integer NOT NULL CHECK (opening_number BETWEEN 0 AND 9999),
  direction text NOT NULL CHECK (direction IN ('down', 'up')),
  started_on date NOT NULL, ended_on date CHECK (ended_on IS NULL OR ended_on >= started_on),
  end_number integer CHECK (end_number BETWEEN 0 AND 9999),
  end_reason text CHECK (end_reason IN ('sold_out', 'replaced', 'removed')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, cell_id) REFERENCES bm.lottery_cells(tenant_id, id),
  CHECK ((ended_on IS NULL) = (end_number IS NULL) AND (ended_on IS NULL) = (end_reason IS NULL))
);
CREATE INDEX lottery_packs_place ON bm.lottery_packs (tenant_id, location_id, started_on);
CREATE UNIQUE INDEX lottery_packs_one_open ON bm.lottery_packs (tenant_id, cell_id) WHERE ended_on IS NULL;

CREATE TABLE bm.lottery_closings (
  tenant_id uuid NOT NULL, location_id uuid NOT NULL, pack_id uuid NOT NULL, business_date date NOT NULL,
  closing_number integer NOT NULL CHECK (closing_number BETWEEN 0 AND 9999),
  entered_by uuid NOT NULL REFERENCES bm_auth.users(id), entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_by uuid NOT NULL REFERENCES bm_auth.users(id), updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  PRIMARY KEY (tenant_id, pack_id, business_date),
  FOREIGN KEY (tenant_id, pack_id) REFERENCES bm.lottery_packs(tenant_id, id)
);

DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['lottery_days', 'lottery_day_revisions', 'lottery_day_photos', 'lottery_cells', 'lottery_packs', 'lottery_closings'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
  END LOOP;
END $tables$;
GRANT SELECT, INSERT, UPDATE ON bm.lottery_days, bm.lottery_day_photos, bm.lottery_cells, bm.lottery_packs, bm.lottery_closings TO bm_queue_executor;
GRANT SELECT, INSERT ON bm.lottery_day_revisions TO bm_queue_executor;

-- Who is asking. manage = owner, partner or manager; owner = owner or partner. A support session only reads.
CREATE FUNCTION bm.lot_ctx(session_id uuid, support_id uuid, loc uuid, mutation boolean)
RETURNS TABLE (tenant_id uuid, actor_id uuid, membership_id uuid, manage boolean, owner boolean, today date)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; d date;
BEGIN
  IF mutation AND support_id IS NOT NULL THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT * INTO ctx FROM bm.lottery_context(session_id, support_id, loc, CASE WHEN mutation THEN 'create' ELSE 'view' END, mutation, NULL, false, true);
  IF ctx.support_grant_id IS NULL AND ctx.membership_id IS NULL THEN RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE = 'BM404'; END IF;
  PERFORM set_config('app.tenant_id', ctx.tenant_id::text, true);
  SELECT day.business_date INTO d FROM bm.operations_business_day_for_instant(ctx.tenant_id, loc, clock_timestamp(), false) day;
  RETURN QUERY SELECT ctx.tenant_id, ctx.actor_id, ctx.membership_id,
    ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner', 'manager'),
    ctx.support_grant_id IS NULL AND ctx.membership_role IN ('primary_owner', 'partner'), d;
END $function$;

CREATE FUNCTION bm.lot_can_write(session_id uuid, loc uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  PERFORM 1 FROM bm.lot_ctx(session_id, NULL, loc, true);
  RETURN true;
EXCEPTION WHEN OTHERS THEN RETURN false;
END $function$;

-- A date someone may write for: not in the future; employees only the last 7 days.
CREATE FUNCTION bm.lot_check_date(manage boolean, today date, d date) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
BEGIN
  IF d IS NULL OR d > today THEN RAISE EXCEPTION 'Lottery cannot be entered for a future day' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_future'; END IF;
  IF NOT manage AND d < today - 6 THEN
    RAISE EXCEPTION 'Only the last 7 days can be entered. Ask a manager.' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_edit_window';
  END IF;
END $function$;

-- May a saved value be changed? The owner or a partner always; the person who saved it and managers within 36 hours.
CREATE FUNCTION bm.lot_may_change(manage boolean, owner boolean, actor uuid, saved_by uuid, saved_at timestamptz) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $function$
  SELECT owner OR ((manage OR saved_by = actor) AND clock_timestamp() < saved_at + interval '36 hours')
$function$;

CREATE FUNCTION bm.lot_audit(t uuid, loc uuid, actor uuid, action text, record uuid, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'lottery.' || action, 'lottery', COALESCE(record, loc), 1, details || jsonb_build_object('actor_kind', 'user'));
$function$;

-- The opening number of a pack on a day: its own opening on its first day, else the last closing before the day.
CREATE FUNCTION bm.lot_opening(t uuid, p bm.lottery_packs, d date) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN p.started_on >= d THEN p.opening_number ELSE COALESCE((
    SELECT c.closing_number FROM bm.lottery_closings c WHERE c.tenant_id = t AND c.pack_id = p.id AND c.business_date < d
     ORDER BY c.business_date DESC LIMIT 1), p.opening_number) END
$function$;

-- Tickets sold between two numbers of a pack (negative = the numbers do not fit the direction).
CREATE FUNCTION bm.lot_sold(direction text, opening integer, closing integer) RETURNS integer
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN closing IS NULL THEN NULL WHEN direction = 'down' THEN opening - closing ELSE closing - opening END
$function$;

-- The scratch-off table of a day: every pack in a cell that day (a pack that ended that day and its replacement both).
CREATE FUNCTION bm.lot_table(t uuid, loc uuid, d date)
RETURNS TABLE (pack_id uuid, pack_version integer, cell_id uuid, cell_number integer, game_name text, book_number text,
  ticket_cents integer, direction text, opening integer, closing integer, sold integer, total_cents bigint,
  started_today boolean, end_reason text, closing_by uuid, closing_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  WITH live AS (
    SELECT p.*, x.cell_number AS cno, bm.lot_opening(t, p, d) AS op,
           CASE WHEN p.ended_on = d THEN p.end_number ELSE c.closing_number END AS cl,
           CASE WHEN p.ended_on = d THEN p.updated_by ELSE c.updated_by END AS cl_by,
           CASE WHEN p.ended_on = d THEN p.updated_at ELSE c.updated_at END AS cl_at
      FROM bm.lottery_packs p
      JOIN bm.lottery_cells x ON x.tenant_id = p.tenant_id AND x.id = p.cell_id
      LEFT JOIN bm.lottery_closings c ON c.tenant_id = p.tenant_id AND c.pack_id = p.id AND c.business_date = d
     WHERE p.tenant_id = t AND p.location_id = loc AND p.started_on <= d AND (p.ended_on IS NULL OR p.ended_on >= d)
  )
  SELECT id, version, cell_id, cno, game_name, book_number, ticket_cents, direction, op, cl, bm.lot_sold(direction, op, cl),
         bm.lot_sold(direction, op, cl)::bigint * ticket_cents, started_on = d, CASE WHEN ended_on = d THEN end_reason END, cl_by, cl_at
    FROM live ORDER BY cno, started_on, created_at
$function$;

-- The three lines of a day (cents; null = not entered). Scratch-off Actual is the table's total once it has rows.
CREATE FUNCTION bm.lot_lines(t uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object(
    'lotto', jsonb_build_object('register', x.lotto_register, 'actual', x.lotto_actual),
    'scratch', jsonb_build_object('register', x.scratch_register,
      'actual', (SELECT CASE WHEN count(*) = 0 THEN NULL ELSE COALESCE(sum(GREATEST(r.total_cents, 0)), 0) END FROM bm.lot_table(t, loc, d) r),
      'missing', (SELECT count(*) FROM bm.lot_table(t, loc, d) r WHERE r.closing IS NULL)),
    'payout', jsonb_build_object('register', x.payout_register, 'actual', x.payout_actual))
  FROM (SELECT 1) one LEFT JOIN bm.lottery_days x ON x.tenant_id = t AND x.location_id = loc AND x.business_date = d
$function$;

-- With "Carry over a missed day" off: the day before that still has a pack without a closing (null when none).
CREATE FUNCTION bm.lot_missed_before(t uuid, loc uuid, d date) RETURNS date
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN COALESCE((SELECT s.carry_over FROM bm.lottery_settings s WHERE s.tenant_id = t AND s.location_id = loc), true) THEN NULL
    WHEN EXISTS (SELECT 1 FROM bm.lottery_packs p
                  WHERE p.tenant_id = t AND p.location_id = loc AND p.started_on <= d - 1 AND (p.ended_on IS NULL OR p.ended_on >= d)
                    AND NOT EXISTS (SELECT 1 FROM bm.lottery_closings c WHERE c.tenant_id = t AND c.pack_id = p.id AND c.business_date = d - 1))
    THEN d - 1 END
$function$;

CREATE FUNCTION bm.lot_refuse_missed(t uuid, loc uuid, d date) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE missed date := bm.lot_missed_before(t, loc, d);
BEGIN
  IF missed IS NOT NULL THEN
    RAISE EXCEPTION 'Enter the scratch-off closings for % first', to_char(missed, 'Mon DD') USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_missed_day';
  END IF;
END $function$;

-- A number that fits a pack's direction from a given opening.
CREATE FUNCTION bm.lot_check_number(direction text, opening integer, closing integer) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $function$
BEGIN
  IF closing IS NULL OR closing < 0 OR closing > 9999 OR bm.lot_sold(direction, opening, closing) < 0 THEN
    RAISE EXCEPTION 'The number % does not fit this pack (opening %, counting %)', closing, opening, direction
      USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_number_range';
  END IF;
END $function$;

CREATE FUNCTION bm.lot_claim_photos(t uuid, loc uuid, actor uuid, day uuid, which text, ids uuid[]) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE one uuid;
BEGIN
  FOREACH one IN ARRAY ids LOOP
    IF one IS NULL OR NOT EXISTS (
      SELECT 1 FROM bm.entry_photo_drafts dr JOIN bm.evidence_objects e ON e.tenant_id = dr.tenant_id AND e.id = dr.evidence_id
       WHERE dr.tenant_id = t AND dr.evidence_id = one AND dr.location_id = loc AND dr.created_by_actor_id = actor
         AND e.status = 'clean' AND e.purpose = 'entry_attachment') THEN
      RAISE EXCEPTION 'The photo is not ready' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo';
    END IF;
    INSERT INTO bm.lottery_day_photos (tenant_id, location_id, day_id, kind, evidence_id, added_by) VALUES (t, loc, day, which, one, actor);
  END LOOP;
EXCEPTION WHEN unique_violation THEN
  RAISE EXCEPTION 'That photo is already used' USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_photo_used';
END $function$;

-- The day row, created empty when missing.
CREATE FUNCTION bm.lot_day_row(t uuid, loc uuid, d date, actor uuid) RETURNS bm.lottery_days
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE x bm.lottery_days%ROWTYPE;
BEGIN
  SELECT * INTO x FROM bm.lottery_days y WHERE y.tenant_id = t AND y.location_id = loc AND y.business_date = d FOR UPDATE;
  IF NOT FOUND THEN
    INSERT INTO bm.lottery_days (tenant_id, id, location_id, business_date, created_by, updated_by)
    VALUES (t, gen_random_uuid(), loc, d, actor, actor) RETURNING * INTO x;
    INSERT INTO bm.lottery_day_revisions (tenant_id, day_id, version, lines, actor_id) VALUES (t, x.id, 1, '{}'::jsonb, actor);
  END IF;
  RETURN x;
END $function$;

-- One day: lines, photos, scratch-off table, who saved what, and what this person may do.
CREATE FUNCTION bm.lottery_day_view(session_id uuid, support_id uuid, loc uuid, d date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; can_write boolean; date_ok boolean; x bm.lottery_days%ROWTYPE; lines jsonb; tbl jsonb; photos jsonb;
  carry boolean; cells integer;
BEGIN
  IF d IS NULL THEN RAISE EXCEPTION 'Lottery date required' USING ERRCODE = 'BM422'; END IF;
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, support_id, loc, false);
  can_write := support_id IS NULL AND bm.lot_can_write(session_id, loc);
  date_ok := d <= ctx.today AND (ctx.manage OR d >= ctx.today - 6);
  SELECT * INTO x FROM bm.lottery_days y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.business_date = d;
  lines := bm.lot_lines(ctx.tenant_id, loc, d);
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
      'pack_id', r.pack_id, 'pack_version', r.pack_version, 'cell_id', r.cell_id, 'cell_number', r.cell_number,
      'game_name', r.game_name, 'book_number', r.book_number, 'ticket_cents', r.ticket_cents, 'direction', r.direction,
      'opening', r.opening, 'closing', r.closing, 'sold', r.sold, 'total_cents', r.total_cents,
      'started_today', r.started_today, 'end_reason', r.end_reason,
      'closing_by', u.name, 'closing_at', CASE WHEN r.closing_at IS NULL THEN NULL ELSE bm.operations_utc_text(r.closing_at) END,
      'can_close', can_write AND date_ok AND r.end_reason IS NULL AND (r.closing IS NULL OR
        bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, r.closing_by, r.closing_at)))
      ORDER BY r.cell_number, r.started_today, r.end_reason NULLS LAST), '[]'::jsonb)
    INTO tbl FROM bm.lot_table(ctx.tenant_id, loc, d) r LEFT JOIN bm_auth.users u ON u.id = r.closing_by;
  SELECT COALESCE(jsonb_agg(jsonb_build_object('evidence_id', p.evidence_id, 'kind', p.kind, 'added_by', u.name,
      'can_remove', can_write AND (ctx.owner OR ((ctx.manage OR p.added_by = ctx.actor_id) AND clock_timestamp() < p.added_at + interval '36 hours')))
      ORDER BY p.added_at, p.id), '[]'::jsonb)
    INTO photos FROM bm.lottery_day_photos p JOIN bm_auth.users u ON u.id = p.added_by
   WHERE p.tenant_id = ctx.tenant_id AND p.day_id = x.id AND p.status = 'active';
  SELECT COALESCE(s.carry_over, true) INTO carry FROM (SELECT 1) one
    LEFT JOIN bm.lottery_settings s ON s.tenant_id = ctx.tenant_id AND s.location_id = loc;
  SELECT count(*) INTO cells FROM bm.lottery_cells c WHERE c.tenant_id = ctx.tenant_id AND c.location_id = loc
     AND c.added_on <= d AND (c.removed_on IS NULL OR c.removed_on > d);
  RETURN jsonb_build_object('business_date', d, 'today', ctx.today, 'manage', ctx.manage, 'owner', ctx.owner,
    'can_write', can_write AND date_ok, 'carry_over', carry, 'currency', 'USD',
    'enter_first', bm.lot_missed_before(ctx.tenant_id, loc, d), 'cells', cells,
    'day', CASE WHEN x.id IS NULL THEN NULL ELSE jsonb_build_object('version', x.version,
      'created_by', (SELECT name FROM bm_auth.users WHERE id = x.created_by), 'created_at', bm.operations_utc_text(x.created_at),
      'updated_by', (SELECT name FROM bm_auth.users WHERE id = x.updated_by), 'updated_at', bm.operations_utc_text(x.updated_at),
      'can_change', can_write AND date_ok AND bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, x.created_by, x.created_at)) END,
    'lines', lines, 'photos', photos, 'table', tbl);
END $function$;

-- Save the day's Register and Actual values (null = blank). Blank lines may be filled by anyone who may write the
-- day; a value already saved is changed only as lot_may_change allows.
CREATE FUNCTION bm.lottery_day_save(session_id uuid, loc uuid, d date, expected integer,
  lotto_reg bigint, lotto_act bigint, scratch_reg bigint, payout_reg bigint, payout_act bigint) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; x bm.lottery_days%ROWTYPE; changes boolean; v bigint;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  FOREACH v IN ARRAY ARRAY[lotto_reg, lotto_act, scratch_reg, payout_reg, payout_act] LOOP
    IF v IS NOT NULL AND (v < 0 OR v > 100000000) THEN
      RAISE EXCEPTION 'invalid lottery amount' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_amount';
    END IF;
  END LOOP;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  SELECT * INTO x FROM bm.lottery_days y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.business_date = d FOR UPDATE;
  IF COALESCE(x.version, 0) <> COALESCE(expected, -1) THEN
    RAISE EXCEPTION 'Lottery day changed' USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_version';
  END IF;
  x := bm.lot_day_row(ctx.tenant_id, loc, d, ctx.actor_id);
  changes := (x.lotto_register IS NOT NULL AND x.lotto_register IS DISTINCT FROM lotto_reg)
          OR (x.lotto_actual IS NOT NULL AND x.lotto_actual IS DISTINCT FROM lotto_act)
          OR (x.scratch_register IS NOT NULL AND x.scratch_register IS DISTINCT FROM scratch_reg)
          OR (x.payout_register IS NOT NULL AND x.payout_register IS DISTINCT FROM payout_reg)
          OR (x.payout_actual IS NOT NULL AND x.payout_actual IS DISTINCT FROM payout_act);
  IF changes AND NOT bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, x.created_by, x.created_at) THEN
    RAISE EXCEPTION 'Only the person who saved it (within 36 hours), a manager (within 36 hours) or the owner can change it'
      USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours';
  END IF;
  UPDATE bm.lottery_days SET lotto_register = lotto_reg, lotto_actual = lotto_act, scratch_register = scratch_reg,
         payout_register = payout_reg, payout_actual = payout_act, version = x.version + 1,
         updated_by = ctx.actor_id, updated_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = x.id;
  INSERT INTO bm.lottery_day_revisions (tenant_id, day_id, version, lines, actor_id)
  VALUES (ctx.tenant_id, x.id, x.version + 1, jsonb_build_object('lotto_register', lotto_reg, 'lotto_actual', lotto_act,
    'scratch_register', scratch_reg, 'payout_register', payout_reg, 'payout_actual', payout_act), ctx.actor_id);
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'day_saved', x.id, jsonb_build_object('business_date', d, 'changed', changes));
  RETURN jsonb_build_object('status', 'saved', 'version', x.version + 1);
END $function$;

-- Add 1 to 5 photos of the machine report or the register report (at most 5 of each kind on a day).
CREATE FUNCTION bm.lottery_photos_add(session_id uuid, loc uuid, d date, which text, ids uuid[]) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; x bm.lottery_days%ROWTYPE; have integer;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  IF which NOT IN ('machine', 'register') OR ids IS NULL OR cardinality(ids) NOT BETWEEN 1 AND 5 THEN
    RAISE EXCEPTION 'invalid lottery photos' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  x := bm.lot_day_row(ctx.tenant_id, loc, d, ctx.actor_id);
  SELECT count(*) INTO have FROM bm.lottery_day_photos p WHERE p.tenant_id = ctx.tenant_id AND p.day_id = x.id AND p.kind = which AND p.status = 'active';
  IF have + cardinality(ids) > 5 THEN
    RAISE EXCEPTION 'Up to 5 photos of each report' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_photo_limit';
  END IF;
  PERFORM bm.lot_claim_photos(ctx.tenant_id, loc, ctx.actor_id, x.id, which, ids);
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'photos_added', x.id, jsonb_build_object('business_date', d, 'kind', which, 'count', cardinality(ids)));
  RETURN jsonb_build_object('status', 'saved');
END $function$;

CREATE FUNCTION bm.lottery_photo_remove(session_id uuid, loc uuid, evidence uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.lottery_day_photos%ROWTYPE; day_date date;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  SELECT * INTO p FROM bm.lottery_day_photos y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.evidence_id = evidence AND y.status = 'active' FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Lottery photo not found' USING ERRCODE = 'BM404'; END IF;
  SELECT business_date INTO day_date FROM bm.lottery_days WHERE tenant_id = ctx.tenant_id AND id = p.day_id;
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, day_date);
  IF NOT bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, p.added_by, p.added_at) THEN
    RAISE EXCEPTION 'Only the person who added it (within 36 hours), a manager (within 36 hours) or the owner can remove it'
      USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours';
  END IF;
  UPDATE bm.lottery_day_photos SET status = 'removed' WHERE tenant_id = ctx.tenant_id AND id = p.id;
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'photo_removed', p.day_id, jsonb_build_object('evidence_id', evidence));
  RETURN jsonb_build_object('status', 'removed');
END $function$;

-- Save closing numbers for a day: [{pack_id, closing}] (closing null = clear it).
CREATE FUNCTION bm.lottery_closings_save(session_id uuid, loc uuid, d date, items jsonb) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; item jsonb; p bm.lottery_packs%ROWTYPE; c bm.lottery_closings%ROWTYPE; had boolean; num integer; op integer; nxt integer; saved integer := 0;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  IF items IS NULL OR jsonb_typeof(items) <> 'array' OR jsonb_array_length(items) NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'invalid closings' USING ERRCODE = 'BM422';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  PERFORM bm.lot_refuse_missed(ctx.tenant_id, loc, d);
  FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
    SELECT * INTO p FROM bm.lottery_packs y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.id = (item->>'pack_id')::uuid FOR UPDATE;
    IF NOT FOUND OR p.started_on > d OR (p.ended_on IS NOT NULL AND p.ended_on <= d) THEN
      RAISE EXCEPTION 'That pack is not in the table on this day' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_pack_day';
    END IF;
    num := CASE WHEN item->'closing' IS NULL OR jsonb_typeof(item->'closing') = 'null' THEN NULL ELSE (item->>'closing')::integer END;
    SELECT * INTO c FROM bm.lottery_closings y WHERE y.tenant_id = ctx.tenant_id AND y.pack_id = p.id AND y.business_date = d FOR UPDATE;
    had := FOUND;
    IF had AND c.closing_number IS NOT DISTINCT FROM num THEN CONTINUE; END IF;
    IF had AND NOT bm.lot_may_change(ctx.manage, ctx.owner, ctx.actor_id, c.updated_by, c.updated_at) THEN
      RAISE EXCEPTION 'Only the person who entered it (within 36 hours), a manager (within 36 hours) or the owner can change that closing'
        USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours';
    END IF;
    IF num IS NULL THEN
      IF had THEN
        IF NOT ctx.manage THEN RAISE EXCEPTION 'Ask a manager to clear a closing' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours'; END IF;
        RAISE EXCEPTION 'Type the right number instead of clearing it' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_number_range';
      END IF;
      CONTINUE;
    END IF;
    op := bm.lot_opening(ctx.tenant_id, p, d);
    PERFORM bm.lot_check_number(p.direction, op, num);
    -- The next saved number must still fit after this one.
    nxt := NULL;
    SELECT y.closing_number INTO nxt FROM bm.lottery_closings y WHERE y.tenant_id = ctx.tenant_id AND y.pack_id = p.id AND y.business_date > d
     ORDER BY y.business_date LIMIT 1;
    IF nxt IS NULL AND p.ended_on IS NOT NULL THEN nxt := p.end_number; END IF;
    IF nxt IS NOT NULL THEN PERFORM bm.lot_check_number(p.direction, num, nxt); END IF;
    IF had THEN
      UPDATE bm.lottery_closings SET closing_number = num, updated_by = ctx.actor_id, updated_at = clock_timestamp(), version = c.version + 1
       WHERE tenant_id = ctx.tenant_id AND pack_id = p.id AND business_date = d;
    ELSE
      INSERT INTO bm.lottery_closings (tenant_id, location_id, pack_id, business_date, closing_number, entered_by, updated_by)
      VALUES (ctx.tenant_id, loc, p.id, d, num, ctx.actor_id, ctx.actor_id);
    END IF;
    saved := saved + 1;
  END LOOP;
  IF saved > 0 THEN PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'closings_saved', NULL, jsonb_build_object('business_date', d, 'count', saved)); END IF;
  RETURN jsonb_build_object('status', 'saved', 'saved', saved);
END $function$;

-- Start a pack in a cell on a day (shared by new pack, replace and add cell).
CREATE FUNCTION bm.lot_start_pack(t uuid, loc uuid, actor uuid, cell uuid, d date, game text, book text, ticket integer,
  opening integer, dir text, closing integer) RETURNS uuid
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE pack uuid := gen_random_uuid();
BEGIN
  IF game IS NULL OR length(btrim(game)) NOT BETWEEN 1 AND 80 OR length(COALESCE(book, '')) > 40 OR ticket IS NULL OR ticket NOT BETWEEN 1 AND 100000
     OR opening IS NULL OR opening NOT BETWEEN 0 AND 9999 OR dir NOT IN ('down', 'up') THEN
    RAISE EXCEPTION 'Check the pack details' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_pack_details';
  END IF;
  INSERT INTO bm.lottery_packs (tenant_id, id, location_id, cell_id, game_name, book_number, ticket_cents, opening_number, direction,
    started_on, created_by, updated_by)
  VALUES (t, pack, loc, cell, btrim(game), btrim(COALESCE(book, '')), ticket, opening, dir, d, actor, actor);
  IF closing IS NOT NULL THEN
    PERFORM bm.lot_check_number(dir, opening, closing);
    INSERT INTO bm.lottery_closings (tenant_id, location_id, pack_id, business_date, closing_number, entered_by, updated_by)
    VALUES (t, loc, pack, d, closing, actor, actor);
  END IF;
  RETURN pack;
END $function$;

-- End the open pack of a cell on a day with its last number.
CREATE FUNCTION bm.lot_end_pack(t uuid, loc uuid, actor uuid, cell uuid, expected_pack uuid, d date, last integer, why text) RETURNS bm.lottery_packs
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE p bm.lottery_packs%ROWTYPE;
BEGIN
  SELECT * INTO p FROM bm.lottery_packs y WHERE y.tenant_id = t AND y.location_id = loc AND y.cell_id = cell AND y.ended_on IS NULL FOR UPDATE;
  IF NOT FOUND OR p.id IS DISTINCT FROM expected_pack THEN
    RAISE EXCEPTION 'This cell changed. Reload and try again.' USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_version';
  END IF;
  IF p.started_on > d THEN RAISE EXCEPTION 'That pack went in after this day' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_pack_day'; END IF;
  IF EXISTS (SELECT 1 FROM bm.lottery_closings c WHERE c.tenant_id = t AND c.pack_id = p.id AND c.business_date > d) THEN
    RAISE EXCEPTION 'This pack has closings after this day. Change the latest day instead.' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_later_days';
  END IF;
  PERFORM bm.lot_check_number(p.direction, bm.lot_opening(t, p, d), last);
  UPDATE bm.lottery_packs SET ended_on = d, end_number = last, end_reason = why, version = p.version + 1, updated_by = actor, updated_at = clock_timestamp()
   WHERE tenant_id = t AND id = p.id RETURNING * INTO p;
  RETURN p;
END $function$;

-- A pack ends (sold out or replaced) and a new one goes in the same cell that day.
CREATE FUNCTION bm.lottery_pack_change(session_id uuid, loc uuid, d date, cell uuid, expected_pack uuid, last integer, why text,
  game text, book text, ticket integer, opening integer, dir text, closing integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; old bm.lottery_packs%ROWTYPE; pack uuid;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  IF why NOT IN ('sold_out', 'replaced') THEN RAISE EXCEPTION 'invalid pack change' USING ERRCODE = 'BM422'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  PERFORM bm.lot_refuse_missed(ctx.tenant_id, loc, d);
  old := bm.lot_end_pack(ctx.tenant_id, loc, ctx.actor_id, cell, expected_pack, d, last, why);
  pack := bm.lot_start_pack(ctx.tenant_id, loc, ctx.actor_id, cell, d, game, book, ticket, opening, dir, closing);
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'pack_' || why, pack, jsonb_build_object('business_date', d, 'old_pack', old.id,
    'last_number', last, 'game', game, 'ticket_cents', ticket, 'opening', opening, 'direction', dir));
  RETURN jsonb_build_object('status', 'saved', 'pack_id', pack);
END $function$;

-- Add a cell; it always starts with a pack.
CREATE FUNCTION bm.lottery_cell_add(session_id uuid, loc uuid, d date, num integer, game text, book text, ticket integer,
  opening integer, dir text, closing integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; cell uuid := gen_random_uuid(); pack uuid;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  IF num IS NULL OR num NOT BETWEEN 1 AND 999 THEN RAISE EXCEPTION 'Cell numbers go from 1 to 999' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_cell_number'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  IF EXISTS (SELECT 1 FROM bm.lottery_cells c WHERE c.tenant_id = ctx.tenant_id AND c.location_id = loc AND c.cell_number = num AND c.removed_on IS NULL) THEN
    RAISE EXCEPTION 'Cell % is already in the table', num USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_cell_taken';
  END IF;
  INSERT INTO bm.lottery_cells (tenant_id, id, location_id, cell_number, added_on, created_by) VALUES (ctx.tenant_id, cell, loc, num, d, ctx.actor_id);
  pack := bm.lot_start_pack(ctx.tenant_id, loc, ctx.actor_id, cell, d, game, book, ticket, opening, dir, closing);
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'cell_added', cell, jsonb_build_object('business_date', d, 'cell', num, 'pack', pack));
  RETURN jsonb_build_object('status', 'saved', 'cell_id', cell, 'pack_id', pack);
END $function$;

-- Remove a cell on a day: its pack ends with the number now in it (tickets sold before count; the rest come out).
CREATE FUNCTION bm.lottery_cell_remove(session_id uuid, loc uuid, d date, cell uuid, expected_pack uuid, last integer) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; old bm.lottery_packs%ROWTYPE; x bm.lottery_cells%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  PERFORM bm.lot_check_date(ctx.manage, ctx.today, d);
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  SELECT * INTO x FROM bm.lottery_cells c WHERE c.tenant_id = ctx.tenant_id AND c.location_id = loc AND c.id = cell AND c.removed_on IS NULL FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Cell not found' USING ERRCODE = 'BM404'; END IF;
  IF x.added_on > d THEN RAISE EXCEPTION 'That cell was added after this day' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_pack_day'; END IF;
  old := bm.lot_end_pack(ctx.tenant_id, loc, ctx.actor_id, cell, expected_pack, d, last, 'removed');
  UPDATE bm.lottery_cells SET removed_on = d, removed_by = ctx.actor_id WHERE tenant_id = ctx.tenant_id AND id = cell;
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'cell_removed', cell, jsonb_build_object('business_date', d, 'cell', x.cell_number, 'last_number', last));
  RETURN jsonb_build_object('status', 'removed');
END $function$;

-- Owner, partner or manager: fix a pack's details any time (a typo in the value, opening, name or direction).
CREATE FUNCTION bm.lottery_pack_fix(session_id uuid, loc uuid, pack uuid, expected integer, game text, book text, ticket integer,
  opening integer, dir text, reason text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; p bm.lottery_packs%ROWTYPE;
BEGIN
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, true);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Only a manager or the owner can fix a pack' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_not_yours'; END IF;
  IF reason IS NULL OR length(btrim(reason)) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Say why the pack is fixed' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_reason';
  END IF;
  IF game IS NULL OR length(btrim(game)) NOT BETWEEN 1 AND 80 OR length(COALESCE(book, '')) > 40 OR ticket IS NULL OR ticket NOT BETWEEN 1 AND 100000
     OR opening IS NULL OR opening NOT BETWEEN 0 AND 9999 OR dir NOT IN ('down', 'up') THEN
    RAISE EXCEPTION 'Check the pack details' USING ERRCODE = 'BM422', CONSTRAINT = 'lottery_pack_details';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(ctx.tenant_id::text || ':lottery:' || loc::text, 144));
  SELECT * INTO p FROM bm.lottery_packs y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.id = pack FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Pack not found' USING ERRCODE = 'BM404'; END IF;
  IF p.version IS DISTINCT FROM expected THEN RAISE EXCEPTION 'This pack changed' USING ERRCODE = 'BM409', CONSTRAINT = 'lottery_version'; END IF;
  UPDATE bm.lottery_packs SET game_name = btrim(game), book_number = btrim(COALESCE(book, '')), ticket_cents = ticket, opening_number = opening,
         direction = dir, version = p.version + 1, updated_by = ctx.actor_id, updated_at = clock_timestamp()
   WHERE tenant_id = ctx.tenant_id AND id = pack;
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'pack_fixed', pack, jsonb_build_object('reason', btrim(reason),
    'before', jsonb_build_object('game', p.game_name, 'book', p.book_number, 'ticket_cents', p.ticket_cents, 'opening', p.opening_number, 'direction', p.direction),
    'after', jsonb_build_object('game', btrim(game), 'book', btrim(COALESCE(book, '')), 'ticket_cents', ticket, 'opening', opening, 'direction', dir)));
  RETURN jsonb_build_object('status', 'saved', 'version', p.version + 1);
END $function$;

-- Owners, partners and managers: every day of a period (at most 400 days) with its lines and photo counts.
CREATE FUNCTION bm.lottery_period(session_id uuid, loc uuid, from_date date, through_date date) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record; d date; days jsonb := '[]'::jsonb; lines jsonb; x bm.lottery_days%ROWTYPE; first_day date;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR through_date < from_date OR through_date - from_date > 400 THEN
    RAISE EXCEPTION 'invalid lottery period' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO ctx FROM bm.lot_ctx(session_id, NULL, loc, false);
  IF NOT ctx.manage THEN RAISE EXCEPTION 'Lottery history unavailable' USING ERRCODE = 'BM404'; END IF;
  SELECT least((SELECT min(business_date) FROM bm.lottery_days WHERE tenant_id = ctx.tenant_id AND location_id = loc),
               (SELECT min(started_on) FROM bm.lottery_packs WHERE tenant_id = ctx.tenant_id AND location_id = loc)) INTO first_day;
  IF first_day IS NOT NULL THEN
    d := greatest(from_date, first_day);
    WHILE d <= least(through_date, ctx.today) LOOP
      SELECT * INTO x FROM bm.lottery_days y WHERE y.tenant_id = ctx.tenant_id AND y.location_id = loc AND y.business_date = d;
      lines := bm.lot_lines(ctx.tenant_id, loc, d);
      days := days || jsonb_build_object('date', d, 'entered', x.id IS NOT NULL, 'lines', lines,
        'machine_photos', (SELECT count(*) FROM bm.lottery_day_photos p WHERE p.tenant_id = ctx.tenant_id AND p.day_id = x.id AND p.kind = 'machine' AND p.status = 'active'),
        'register_photos', (SELECT count(*) FROM bm.lottery_day_photos p WHERE p.tenant_id = ctx.tenant_id AND p.day_id = x.id AND p.kind = 'register' AND p.status = 'active'),
        'saved_by', (SELECT name FROM bm_auth.users WHERE id = x.created_by));
      d := d + 1;
    END LOOP;
  END IF;
  RETURN jsonb_build_object('today', ctx.today, 'first_date', first_day, 'days', days);
END $function$;

-- Lottery settings: switched on/off (existing) and "Carry over a missed day". Owner, partner or a manager with
-- settings access there (the rule of the existing Lottery switch).
CREATE FUNCTION bm.lottery_carry_over_save(session_id uuid, loc uuid, carry boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE ctx record;
BEGIN
  SELECT * INTO ctx FROM bm.lottery_context(session_id, NULL, loc, 'settings', true, NULL, false, false);
  IF ctx.membership_role NOT IN ('primary_owner', 'partner', 'manager') OR carry IS NULL THEN
    RAISE EXCEPTION 'Lottery unavailable' USING ERRCODE = 'BM404';
  END IF;
  UPDATE bm.lottery_settings SET carry_over = carry WHERE tenant_id = ctx.tenant_id AND location_id = loc;
  IF NOT FOUND THEN RAISE EXCEPTION 'Switch Lottery on first' USING ERRCODE = 'BM404'; END IF;
  PERFORM bm.lot_audit(ctx.tenant_id, loc, ctx.actor_id, 'carry_over', NULL, jsonb_build_object('carry_over', carry));
  RETURN jsonb_build_object('carry_over', carry);
END $function$;

-- Anyone who can open Lottery can open the report photos of a saved lottery day.
DO $photos$
DECLARE patched text; sig regprocedure := 'bm.get_entry_photo_record(uuid,uuid)'::regprocedure;
  anchor text := E'AND x.status=''active''\n    ) THEN RETURN NULL; END IF;';
BEGIN
  patched := pg_get_functiondef(sig);
  IF position(anchor IN patched) = 0 THEN RAISE EXCEPTION 'Unexpected get_entry_photo_record definition'; END IF;
  patched := replace(patched, anchor, E'AND x.status=''active''\n    ) AND NOT EXISTS (\n      SELECT 1 FROM bm.lottery_day_photos lot WHERE lot.tenant_id=context.tenant_id AND lot.evidence_id=evidence.id AND lot.status=''active''\n    ) THEN RETURN NULL; END IF;');
  EXECUTE patched;
END $photos$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.lot_ctx(uuid,uuid,uuid,boolean)', 'bm.lot_can_write(uuid,uuid)', 'bm.lot_check_date(boolean,date,date)',
    'bm.lot_may_change(boolean,boolean,uuid,uuid,timestamptz)', 'bm.lot_audit(uuid,uuid,uuid,text,uuid,jsonb)',
    'bm.lot_opening(uuid,bm.lottery_packs,date)', 'bm.lot_sold(text,integer,integer)', 'bm.lot_table(uuid,uuid,date)',
    'bm.lot_lines(uuid,uuid,date)', 'bm.lot_missed_before(uuid,uuid,date)', 'bm.lot_refuse_missed(uuid,uuid,date)',
    'bm.lot_check_number(text,integer,integer)', 'bm.lot_claim_photos(uuid,uuid,uuid,uuid,text,uuid[])',
    'bm.lot_day_row(uuid,uuid,date,uuid)',
    'bm.lot_start_pack(uuid,uuid,uuid,uuid,date,text,text,integer,integer,text,integer)',
    'bm.lot_end_pack(uuid,uuid,uuid,uuid,uuid,date,integer,text)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.lottery_day_view(uuid,uuid,uuid,date)',
    'bm.lottery_day_save(uuid,uuid,date,integer,bigint,bigint,bigint,bigint,bigint)',
    'bm.lottery_photos_add(uuid,uuid,date,text,uuid[])', 'bm.lottery_photo_remove(uuid,uuid,uuid)',
    'bm.lottery_closings_save(uuid,uuid,date,jsonb)',
    'bm.lottery_pack_change(uuid,uuid,date,uuid,uuid,integer,text,text,text,integer,integer,text,integer)',
    'bm.lottery_cell_add(uuid,uuid,date,integer,text,text,integer,integer,text,integer)',
    'bm.lottery_cell_remove(uuid,uuid,date,uuid,uuid,integer)',
    'bm.lottery_pack_fix(uuid,uuid,uuid,integer,text,text,integer,integer,text,text)',
    'bm.lottery_period(uuid,uuid,date,date)', 'bm.lottery_carry_over_save(uuid,uuid,boolean)',
    'bm.get_entry_photo_record(uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_worker', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
