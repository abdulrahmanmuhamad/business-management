-- Categories for payouts and safe drops (owner, 31 Dec 2026; approved canvas "Payout and safe drop categories").
--
--   * A store can add its own categories beside the standard ones (ATM, Change fund ...), rename any of them and remove the
--     ones it added. An entry keeps the category itself (purpose or category 'cat:<id>'), never its name, so a new name shows
--     on old entries too. Nothing is deleted: a removed category is not offered for new entries, keeps its entries and totals
--     and can come back.
--   * The owner and partners change categories, and the managers they allow, store by store (bm.category_managers). Adding to
--     several stores needs that right at each of them.
--   * bm.cash_category_changes keeps who added, renamed, removed or brought back what, and when.
--   * An added payout category is a payout like any other: it counts in the payout total, in the POS report's payment out when
--     it was cash, in the accountant's money out and in QuickBooks under its own line. An added safe drop category counts in the
--     safe drop total and never touches the PNC report or the cash on hand of the others.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.cash_categories (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  kind text NOT NULL CHECK (kind IN ('safe_drop', 'payout')),
  -- A standard payout category with its own name at this store. Standard safe drop names stay in location_cash_settings.
  standard text CHECK (standard IN ('Vendor', 'Payroll', 'Owner Expense')),
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40 AND name = btrim(name) AND name !~ '[[:cntrl:]<>]'),
  created_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  removed_by uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  removed_at timestamptz,
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  CHECK ((removed_at IS NULL) = (removed_by IS NULL)),
  CHECK (standard IS NULL OR (kind = 'payout' AND removed_at IS NULL))
);
CREATE UNIQUE INDEX cash_categories_name ON bm.cash_categories (tenant_id, location_id, kind, lower(name)) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX cash_categories_standard ON bm.cash_categories (tenant_id, location_id, standard) WHERE standard IS NOT NULL;
CREATE TABLE bm.cash_category_changes (
  tenant_id uuid NOT NULL,
  id bigint GENERATED ALWAYS AS IDENTITY,
  location_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('safe_drop', 'payout')),
  category text NOT NULL,
  action text NOT NULL CHECK (action IN ('added', 'renamed', 'removed', 'restored')),
  old_name text,
  new_name text,
  changed_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
CREATE INDEX cash_category_changes_place ON bm.cash_category_changes (tenant_id, location_id, category, id DESC);
CREATE TABLE bm.category_managers (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  membership_id uuid NOT NULL,
  set_by uuid NOT NULL REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  set_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, location_id, membership_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, membership_id) REFERENCES bm.tenant_memberships(tenant_id, id) ON DELETE RESTRICT
);
DO $tables$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['cash_categories', 'cash_category_changes', 'category_managers'] LOOP
    EXECUTE format('ALTER TABLE bm.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bm.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY executor ON bm.%I TO bm_queue_executor USING (true) WITH CHECK (true)', t);
    EXECUTE format('REVOKE ALL ON bm.%I FROM PUBLIC, bm_app, bm_worker', t);
    EXECUTE format('GRANT SELECT, INSERT ON bm.%I TO bm_queue_executor', t);
    EXECUTE format('GRANT SELECT ON bm.%I TO bm_bootstrap_owner', t);
    EXECUTE format('CREATE POLICY customer_export_reader ON bm.%I FOR SELECT TO bm_bootstrap_owner USING(tenant_id=NULLIF(current_setting(''app.customer_export_tenant'',true),'''')::uuid)', t);
  END LOOP;
END $tables$;
GRANT UPDATE ON bm.cash_categories TO bm_queue_executor;
GRANT DELETE ON bm.category_managers TO bm_queue_executor;
INSERT INTO bm.customer_export_registry(schema_name, table_name, columns, row_scope, actor_column, excluded_fields, reason) VALUES
  ('bm', 'cash_categories', ARRAY['tenant_id','location_id','id','kind','standard','name','created_by','created_at','removed_by','removed_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Categories a store added for payouts and safe drops, and their names.'),
  ('bm', 'cash_category_changes', ARRAY['tenant_id','id','location_id','kind','category','action','old_name','new_name','changed_by','changed_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Who added, renamed, removed or brought back a category.'),
  ('bm', 'category_managers', ARRAY['tenant_id','location_id','membership_id','set_by','set_at']::text[],
    'tenant', NULL, ARRAY[]::text[], 'Managers who may change categories.');

-- Entries may point at an added category.
ALTER TABLE bm.payout_revisions DROP CONSTRAINT payout_revisions_purpose_check;
ALTER TABLE bm.payout_revisions ADD CONSTRAINT payout_revisions_purpose_check
  CHECK (purpose = ANY (ARRAY['Vendor', 'Payroll', 'Owner Expense']) OR purpose ~ '^cat:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');
ALTER TABLE bm.safe_drop_revisions DROP CONSTRAINT safe_drop_revisions_category_check;
ALTER TABLE bm.safe_drop_revisions ADD CONSTRAINT safe_drop_revisions_category_check
  CHECK (category = ANY (ARRAY['PNC Safe', 'Reg Safe', 'Liquid Cash']) OR category ~ '^cat:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$');

-- Names ---------------------------------------------------------------------------------------------------------------
-- The name of an added category; NULL for a standard one.
CREATE FUNCTION bm.added_category_name(key text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE WHEN key LIKE 'cat:%' THEN COALESCE((SELECT c.name FROM bm.cash_categories c WHERE 'cat:' || c.id = key), 'Other') END
$$;
CREATE FUNCTION bm.cash_category_name(t uuid, loc uuid, key text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE
    WHEN key LIKE 'cat:%' THEN bm.added_category_name(key)
    WHEN key IN ('Vendor', 'Payroll', 'Owner Expense') THEN COALESCE((SELECT c.name FROM bm.cash_categories c WHERE c.tenant_id = t AND c.location_id = loc AND c.standard = key),
      CASE key WHEN 'Payroll' THEN 'Employee payment' WHEN 'Owner Expense' THEN 'Owner expense' ELSE key END)
    ELSE COALESCE((SELECT CASE key WHEN 'PNC Safe' THEN s.pnc_safe_label WHEN 'Reg Safe' THEN s.reg_safe_label WHEN 'Liquid Cash' THEN s.liquid_cash_label END
        FROM bm.location_cash_settings s WHERE s.tenant_id = t AND s.location_id = loc),
      CASE key WHEN 'Reg Safe' THEN 'Weekend Safe Drop' WHEN 'Liquid Cash' THEN '1''s and 5''s' ELSE key END) END
$$;
-- Every category of a store with its name, standard ones first. Removed ones at the end.
CREATE FUNCTION bm.cash_category_list(t uuid, loc uuid) RETURNS TABLE (ord integer, key text, kind text, standard boolean, name text, removed_at timestamptz, removed_by uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT v.ord, v.key, v.kind, true, bm.cash_category_name(t, loc, v.key), NULL::timestamptz, NULL::uuid
    FROM (VALUES (1, 'PNC Safe', 'safe_drop'), (2, 'Reg Safe', 'safe_drop'), (3, 'Liquid Cash', 'safe_drop'),
                 (1, 'Vendor', 'payout'), (2, 'Payroll', 'payout'), (3, 'Owner Expense', 'payout')) v(ord, key, kind)
  UNION ALL
  SELECT 3 + (row_number() OVER (PARTITION BY c.kind ORDER BY c.removed_at IS NOT NULL, c.created_at, c.id))::integer, 'cat:' || c.id, c.kind, false, c.name, c.removed_at, c.removed_by
    FROM bm.cash_categories c WHERE c.tenant_id = t AND c.location_id = loc AND c.standard IS NULL
$$;

-- Who may change them ---------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.categories_can_change(t uuid, actor uuid, member uuid, role text, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.cash_settings_can_edit(t, actor, member, role, NULL, loc) AND (role IN ('primary_owner', 'partner') OR bm.is_store_partner(t, member)
    OR EXISTS (SELECT 1 FROM bm.category_managers m WHERE m.tenant_id = t AND m.location_id = loc AND m.membership_id = member))
$$;
CREATE FUNCTION bm.category_manager_read(session_id uuid, loc uuid, member uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_rights_scope(session_id, loc, member);
  RETURN jsonb_build_object('can_edit', c.editable, 'allowed', EXISTS (SELECT 1 FROM bm.category_managers m
    WHERE m.tenant_id = c.tenant_id AND m.location_id = loc AND m.membership_id = member));
END $$;
CREATE FUNCTION bm.category_manager_set(session_id uuid, loc uuid, member uuid, allowed boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_rights_scope(session_id, loc, member);
  IF allowed IS NULL THEN RAISE EXCEPTION 'Invalid access' USING ERRCODE = 'BM422'; END IF;
  IF NOT c.editable THEN RAISE EXCEPTION 'Owner only' USING ERRCODE = 'BM403', CONSTRAINT = 'virtual_owner_only'; END IF;
  IF NOT bm.session_passkey_recent(session_id) THEN RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'passkey_step_up'; END IF;
  IF allowed THEN INSERT INTO bm.category_managers (tenant_id, location_id, membership_id, set_by) VALUES (c.tenant_id, loc, member, c.actor_id) ON CONFLICT DO NOTHING;
  ELSE DELETE FROM bm.category_managers m WHERE m.tenant_id = c.tenant_id AND m.location_id = loc AND m.membership_id = member; END IF;
  PERFORM bm.virtual_audit(c.tenant_id, loc, c.actor_id, 'people.categories.manager', 'membership', member, jsonb_build_object('allowed', allowed));
  RETURN jsonb_build_object('can_edit', true, 'allowed', allowed);
END $$;
-- The right ends with the role or the account.
CREATE FUNCTION bm.category_managers_end() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  DELETE FROM bm.category_managers m WHERE m.tenant_id = NEW.tenant_id AND m.membership_id = NEW.id;
  RETURN NULL;
END $$;
CREATE TRIGGER tenant_memberships_category_managers AFTER UPDATE OF role, status ON bm.tenant_memberships
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role OR OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION bm.category_managers_end();

-- Changing them ---------------------------------------------------------------------------------------------------------
-- The same lock as the store's cash settings: standard safe drop names live there.
CREATE FUNCTION bm.categories_lock(session_id uuid, loc uuid) RETURNS TABLE (tenant_id uuid, actor_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF loc IS NULL OR NOT bm.cash_settings_can_edit(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, loc)
     OR NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'category_access';
  END IF;
  IF NOT bm.categories_can_change(c.tenant_id, c.actor_id, c.membership_id, c.role, loc) THEN
    RAISE EXCEPTION 'Not allowed' USING ERRCODE = 'BM403', CONSTRAINT = 'category_not_allowed';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(c.tenant_id::text || ':' || loc::text, 128128));
  RETURN QUERY SELECT c.tenant_id, c.actor_id;
END $$;
CREATE FUNCTION bm.category_clean_name(wanted text) RETURNS text
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $$
DECLARE v text := btrim(regexp_replace(COALESCE(wanted, ''), '\s+', ' ', 'g'));
BEGIN
  IF char_length(v) NOT BETWEEN 1 AND 40 OR v ~ '[[:cntrl:]<>]' THEN RAISE EXCEPTION 'invalid name' USING ERRCODE = 'BM422', CONSTRAINT = 'category_name'; END IF;
  RETURN v;
END $$;
-- One name once in a store's list, standard names included ("except": the one being renamed).
CREATE FUNCTION bm.category_name_free(t uuid, loc uuid, wanted_kind text, wanted text, except_key text) RETURNS void
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM bm.cash_category_list(t, loc) x WHERE x.kind = wanted_kind AND x.removed_at IS NULL AND lower(x.name) = lower(wanted) AND x.key IS DISTINCT FROM except_key) THEN
    RAISE EXCEPTION 'name taken' USING ERRCODE = 'BM409', CONSTRAINT = 'category_name_taken';
  END IF;
END $$;
CREATE FUNCTION bm.category_noted(t uuid, loc uuid, actor uuid, which text, key text, what text, was text, now_ text) RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO bm.cash_category_changes (tenant_id, location_id, kind, category, action, old_name, new_name, changed_by) VALUES (t, loc, which, key, what, was, now_, actor);
  PERFORM bm.virtual_audit(t, loc, actor, 'settings.category.' || what, 'location', loc, jsonb_build_object('kind', which, 'category', key, 'was', was, 'now', now_));
END $$;
CREATE FUNCTION bm.categories_add(session_id uuid, locs uuid[], which text, wanted text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; loc uuid; clean text := bm.category_clean_name(wanted); made uuid; out jsonb := '[]'::jsonb;
BEGIN
  IF which IS NULL OR which NOT IN ('safe_drop', 'payout') OR locs IS NULL OR cardinality(locs) NOT BETWEEN 1 AND 200 OR array_position(locs, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'invalid category' USING ERRCODE = 'BM422';
  END IF;
  -- Every store or none. In one order, so two people adding at once wait for each other.
  FOR loc IN SELECT DISTINCT x FROM unnest(locs) x ORDER BY x LOOP
    SELECT * INTO c FROM bm.categories_lock(session_id, loc);
    PERFORM bm.category_name_free(c.tenant_id, loc, which, clean, NULL);
    IF (SELECT count(*) FROM bm.cash_categories x WHERE x.tenant_id = c.tenant_id AND x.location_id = loc AND x.kind = which AND x.standard IS NULL AND x.removed_at IS NULL) >= 30 THEN
      RAISE EXCEPTION 'too many categories' USING ERRCODE = 'BM409', CONSTRAINT = 'category_limit';
    END IF;
    INSERT INTO bm.cash_categories (tenant_id, location_id, kind, name, created_by) VALUES (c.tenant_id, loc, which, clean, c.actor_id) RETURNING id INTO made;
    PERFORM bm.category_noted(c.tenant_id, loc, c.actor_id, which, 'cat:' || made, 'added', NULL, clean);
    out := out || jsonb_build_array(jsonb_build_object('location_id', loc, 'key', 'cat:' || made));
  END LOOP;
  RETURN jsonb_build_object('added', out);
END $$;
-- "was": the name the person saw. Someone else's newer name is not written over.
CREATE FUNCTION bm.categories_rename(session_id uuid, loc uuid, wanted_key text, was text, wanted text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; x record; clean text := bm.category_clean_name(wanted);
BEGIN
  SELECT * INTO c FROM bm.categories_lock(session_id, loc);
  SELECT * INTO x FROM bm.cash_category_list(c.tenant_id, loc) q WHERE q.key = wanted_key;
  IF NOT FOUND OR x.removed_at IS NOT NULL THEN RAISE EXCEPTION 'no category' USING ERRCODE = 'BM404', CONSTRAINT = 'category_missing'; END IF;
  IF x.name IS DISTINCT FROM was THEN RAISE EXCEPTION 'changed meanwhile' USING ERRCODE = 'BM409', CONSTRAINT = 'category_changed'; END IF;
  IF x.name = clean THEN RETURN jsonb_build_object('key', wanted_key, 'name', clean); END IF;
  PERFORM bm.category_name_free(c.tenant_id, loc, x.kind, clean, wanted_key);
  IF wanted_key IN ('PNC Safe', 'Reg Safe', 'Liquid Cash') THEN
    -- The trigger on the settings notes the change.
    INSERT INTO bm.location_cash_settings (tenant_id, location_id, alert_over_minor_units, pnc_safe_label, reg_safe_label, liquid_cash_label, version, updated_by_actor_id)
      VALUES (c.tenant_id, loc, 10000, CASE wanted_key WHEN 'PNC Safe' THEN clean END, CASE wanted_key WHEN 'Reg Safe' THEN clean END, CASE wanted_key WHEN 'Liquid Cash' THEN clean END, 1, c.actor_id)
    ON CONFLICT (tenant_id, location_id) DO UPDATE SET
      pnc_safe_label = CASE wanted_key WHEN 'PNC Safe' THEN clean ELSE location_cash_settings.pnc_safe_label END,
      reg_safe_label = CASE wanted_key WHEN 'Reg Safe' THEN clean ELSE location_cash_settings.reg_safe_label END,
      liquid_cash_label = CASE wanted_key WHEN 'Liquid Cash' THEN clean ELSE location_cash_settings.liquid_cash_label END,
      version = location_cash_settings.version + 1, updated_by_actor_id = c.actor_id, updated_at = transaction_timestamp();
  ELSE
    IF x.standard THEN
      INSERT INTO bm.cash_categories (tenant_id, location_id, kind, standard, name, created_by) VALUES (c.tenant_id, loc, 'payout', wanted_key, clean, c.actor_id)
      ON CONFLICT (tenant_id, location_id, standard) WHERE standard IS NOT NULL DO UPDATE SET name = clean;
    ELSE UPDATE bm.cash_categories q SET name = clean WHERE q.tenant_id = c.tenant_id AND q.location_id = loc AND 'cat:' || q.id = wanted_key; END IF;
    PERFORM bm.category_noted(c.tenant_id, loc, c.actor_id, x.kind, wanted_key, 'renamed', x.name, clean);
  END IF;
  RETURN jsonb_build_object('key', wanted_key, 'name', clean);
END $$;
CREATE FUNCTION bm.categories_remove(session_id uuid, loc uuid, wanted_key text, back boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; x bm.cash_categories%ROWTYPE;
BEGIN
  SELECT * INTO c FROM bm.categories_lock(session_id, loc);
  SELECT * INTO x FROM bm.cash_categories q WHERE q.tenant_id = c.tenant_id AND q.location_id = loc AND q.standard IS NULL AND 'cat:' || q.id = wanted_key;
  IF NOT FOUND OR back IS NULL THEN RAISE EXCEPTION 'no category' USING ERRCODE = 'BM404', CONSTRAINT = 'category_missing'; END IF;
  IF back = (x.removed_at IS NULL) THEN RETURN jsonb_build_object('key', wanted_key, 'name', x.name); END IF;
  IF back THEN
    PERFORM bm.category_name_free(c.tenant_id, loc, x.kind, x.name, wanted_key);
    UPDATE bm.cash_categories q SET removed_at = NULL, removed_by = NULL WHERE q.tenant_id = c.tenant_id AND q.id = x.id;
  ELSE UPDATE bm.cash_categories q SET removed_at = clock_timestamp(), removed_by = c.actor_id WHERE q.tenant_id = c.tenant_id AND q.id = x.id; END IF;
  PERFORM bm.category_noted(c.tenant_id, loc, c.actor_id, x.kind, wanted_key, CASE WHEN back THEN 'restored' ELSE 'removed' END, x.name, x.name);
  RETURN jsonb_build_object('key', wanted_key, 'name', x.name);
END $$;
-- For the people who manage a store: the list, its changes, and the stores where this person may add one.
CREATE FUNCTION bm.categories_read(session_id uuid, loc uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.cash_settings_can_edit(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, loc)
     OR NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = c.tenant_id AND l.id = loc) THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'category_access';
  END IF;
  RETURN jsonb_build_object('can_change', bm.categories_can_change(c.tenant_id, c.actor_id, c.membership_id, c.role, loc),
    'stores', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', l.id, 'name', l.name) ORDER BY l.id <> loc, lower(l.name), l.id), '[]'::jsonb) FROM bm.locations l
      WHERE l.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, l.id, statement_timestamp()) AND bm.categories_can_change(c.tenant_id, c.actor_id, c.membership_id, c.role, l.id)),
    'items', (SELECT jsonb_agg(jsonb_build_object('key', x.key, 'kind', x.kind, 'standard', x.standard, 'name', x.name,
        'removed_at', bm.operations_utc_text(x.removed_at), 'removed_by', CASE WHEN x.removed_by IS NOT NULL THEN COALESCE(bm.pnc_user_name(x.removed_by), 'Someone') END,
        'changes', (SELECT COALESCE(jsonb_agg(jsonb_build_object('action', h.action, 'was', h.old_name, 'now', h.new_name, 'by', COALESCE(bm.pnc_user_name(h.changed_by), 'Someone'),
            'at', bm.operations_utc_text(h.changed_at)) ORDER BY h.id DESC), '[]'::jsonb)
          FROM (SELECT * FROM bm.cash_category_changes y WHERE y.tenant_id = c.tenant_id AND y.location_id = loc AND y.category = x.key ORDER BY y.id DESC LIMIT 50) h)) ORDER BY x.kind DESC, x.ord)
      FROM bm.cash_category_list(c.tenant_id, loc) x));
END $$;

-- The standard safe drop names, whichever way they are changed.
CREATE FUNCTION bm.cash_settings_names_noted() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE x record;
BEGIN
  FOR x IN SELECT v.key, COALESCE(v.was, v.def) AS was, COALESCE(v.now_, v.def) AS now_ FROM (VALUES
      ('PNC Safe', CASE WHEN TG_OP = 'UPDATE' THEN OLD.pnc_safe_label END, NEW.pnc_safe_label, 'PNC Safe'),
      ('Reg Safe', CASE WHEN TG_OP = 'UPDATE' THEN OLD.reg_safe_label END, NEW.reg_safe_label, 'Weekend Safe Drop'),
      ('Liquid Cash', CASE WHEN TG_OP = 'UPDATE' THEN OLD.liquid_cash_label END, NEW.liquid_cash_label, '1''s and 5''s')) v(key, was, now_, def) LOOP
    IF x.was <> x.now_ THEN PERFORM bm.category_noted(NEW.tenant_id, NEW.location_id, NEW.updated_by_actor_id, 'safe_drop', x.key, 'renamed', x.was, x.now_); END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER location_cash_settings_names AFTER INSERT OR UPDATE ON bm.location_cash_settings FOR EACH ROW EXECUTE FUNCTION bm.cash_settings_names_noted();

-- An entry names a category of its own store and kind. A removed one only stays where it already was.
CREATE FUNCTION bm.entry_category_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE key text; which text; gone timestamptz; before_ text;
BEGIN
  IF TG_TABLE_NAME = 'payout_revisions' THEN key := to_jsonb(NEW)->>'purpose'; which := 'payout'; ELSE key := to_jsonb(NEW)->>'category'; which := 'safe_drop'; END IF;
  IF key NOT LIKE 'cat:%' THEN RETURN NEW; END IF;
  SELECT c.removed_at INTO gone FROM bm.cash_categories c
   WHERE c.tenant_id = NEW.tenant_id AND c.location_id = NEW.location_id AND c.kind = which AND c.standard IS NULL AND 'cat:' || c.id = key FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown category' USING ERRCODE = 'BM422', CONSTRAINT = 'entry_category_missing'; END IF;
  IF gone IS NOT NULL THEN
    SELECT COALESCE((SELECT p.purpose FROM bm.payout_revisions p WHERE which = 'payout' AND p.tenant_id = h.tenant_id AND p.operation_revision_id = h.current_revision_id),
                    (SELECT s.category FROM bm.safe_drop_revisions s WHERE which = 'safe_drop' AND s.tenant_id = h.tenant_id AND s.operation_revision_id = h.current_revision_id)) INTO before_
      FROM bm.operation_records h WHERE h.tenant_id = NEW.tenant_id AND h.id = NEW.operation_record_id;
    IF before_ IS DISTINCT FROM key THEN RAISE EXCEPTION 'removed category' USING ERRCODE = 'BM422', CONSTRAINT = 'entry_category_removed'; END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER payout_revisions_category BEFORE INSERT ON bm.payout_revisions FOR EACH ROW EXECUTE FUNCTION bm.entry_category_check();
CREATE TRIGGER safe_drop_revisions_category BEFORE INSERT ON bm.safe_drop_revisions FOR EACH ROW EXECUTE FUNCTION bm.entry_category_check();

-- The Categories page -------------------------------------------------------------------------------------------------
CREATE FUNCTION bm.category_page_scope(session_id uuid, loc uuid, f date, th date) RETURNS TABLE (tenant_id uuid, pay_ok boolean, can_change boolean, today date)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; now_ date;
BEGIN
  SELECT * INTO c FROM bm.virtual_session(session_id);
  IF NOT bm.location_active_at(c.tenant_id, loc, statement_timestamp()) OR COALESCE((bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, loc,
       'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'Not available' USING ERRCODE = 'BM404', CONSTRAINT = 'category_access';
  END IF;
  SELECT d.business_date INTO now_ FROM bm.operations_business_day_for_instant(c.tenant_id, loc, statement_timestamp(), false) d;
  IF (f IS NULL) <> (th IS NULL) OR f > th OR th - f > 366 THEN RAISE EXCEPTION 'invalid period' USING ERRCODE = 'BM422', CONSTRAINT = 'category_period'; END IF;
  RETURN QUERY SELECT c.tenant_id, bm.payout_payroll_private_authorized(c.tenant_id, c.actor_id, c.membership_id, c.role, NULL, loc),
    bm.categories_can_change(c.tenant_id, c.actor_id, c.membership_id, c.role, loc), now_;
END $$;
-- The active entries of a period, one row each.
CREATE FUNCTION bm.category_rows(t uuid, loc uuid, f date, th date) RETURNS TABLE (record_id uuid, revision_id uuid, kind text, key text, business_date date, occurred_at timestamptz, cents bigint, method text,
  vendor_id uuid, other_name text, person uuid, author_kind text, author_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT h.id, h.current_revision_id, h.kind, COALESCE(p.purpose, s.category), d.business_date, COALESCE(p.occurred_at, s.occurred_at), COALESCE(p.amount_minor_units, s.amount_minor_units), p.method,
         p.vendor_id, p.other_vendor_name_snapshot, p.pay_subject_id, h.original_author_kind, h.original_author_id
    FROM bm.business_days d
    JOIN bm.operation_record_revisions r ON r.tenant_id = d.tenant_id AND r.location_id = d.location_id AND r.business_day_id = d.id
    JOIN bm.operation_records h ON h.tenant_id = r.tenant_id AND h.id = r.operation_record_id AND h.current_revision_id = r.id AND h.current_state = 'active' AND h.kind IN ('payout', 'safe_drop')
    LEFT JOIN bm.payout_revisions p ON h.kind = 'payout' AND p.tenant_id = h.tenant_id AND p.operation_revision_id = r.id
    LEFT JOIN bm.safe_drop_revisions s ON h.kind = 'safe_drop' AND s.tenant_id = h.tenant_id AND s.operation_revision_id = r.id
   WHERE d.tenant_id = t AND d.location_id = loc AND d.business_date BETWEEN f AND th
$$;
-- Without a period: today. A private employee payment is counted in no amount for someone without pay access.
CREATE FUNCTION bm.category_totals(session_id uuid, loc uuid, f date, th date) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; a date; b date; out jsonb; ebt bigint;
BEGIN
  SELECT * INTO c FROM bm.category_page_scope(session_id, loc, f, th);
  a := COALESCE(f, c.today); b := COALESCE(th, c.today);
  IF EXISTS (SELECT 1 FROM bm.ebt_settings e WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.enabled) THEN
    SELECT COALESCE(sum(e.amount_cents), 0) INTO ebt FROM bm.ebt_entries e WHERE e.tenant_id = c.tenant_id AND e.location_id = loc AND e.status = 'active' AND e.business_date BETWEEN a AND b;
  END IF;
  WITH r AS MATERIALIZED (SELECT x.key, count(*) AS n, sum(x.cents) AS cents FROM bm.category_rows(c.tenant_id, loc, a, b) x GROUP BY x.key),
  shown AS (SELECT l.ord, l.key, l.kind, l.standard, l.name, l.removed_at IS NOT NULL AS removed, COALESCE(r.n, 0) AS n, COALESCE(r.cents, 0) AS cents, l.key = 'Payroll' AND NOT c.pay_ok AS hidden
      FROM bm.cash_category_list(c.tenant_id, loc) l LEFT JOIN r ON r.key = l.key WHERE l.removed_at IS NULL OR r.n > 0)
  SELECT jsonb_build_object('items', jsonb_agg(jsonb_build_object('key', s.key, 'kind', s.kind, 'standard', s.standard, 'name', s.name, 'removed', s.removed, 'entries', s.n,
      'cents', CASE WHEN NOT s.hidden THEN s.cents END) ORDER BY s.kind DESC, s.ord),
    'safe_drops_cents', COALESCE(sum(s.cents) FILTER (WHERE s.kind = 'safe_drop'), 0),
    'payouts_cents', COALESCE(sum(s.cents) FILTER (WHERE s.kind = 'payout' AND NOT s.hidden), 0) + COALESCE(ebt, 0)) INTO out FROM shown s;
  RETURN out || jsonb_build_object('from', a, 'through', b, 'today', c.today, 'ebt_cents', ebt, 'can_change', c.can_change);
END $$;
CREATE FUNCTION bm.category_entries(session_id uuid, loc uuid, wanted_key text, f date, th date, skip_ integer) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; x record; a date; b date; out jsonb;
BEGIN
  SELECT * INTO c FROM bm.category_page_scope(session_id, loc, f, th);
  a := COALESCE(f, c.today); b := COALESCE(th, c.today);
  SELECT * INTO x FROM bm.cash_category_list(c.tenant_id, loc) l WHERE l.key = wanted_key;
  IF NOT FOUND OR skip_ IS NULL OR skip_ NOT BETWEEN 0 AND 100000 THEN RAISE EXCEPTION 'no category' USING ERRCODE = 'BM404', CONSTRAINT = 'category_missing'; END IF;
  out := jsonb_build_object('key', x.key, 'kind', x.kind, 'name', x.name, 'removed', x.removed_at IS NOT NULL, 'from', a, 'through', b);
  IF wanted_key = 'Payroll' AND NOT c.pay_ok THEN RETURN out || jsonb_build_object('hidden', true, 'entries', 0, 'cents', 0, 'items', '[]'::jsonb); END IF;
  RETURN out || (WITH r AS MATERIALIZED (SELECT * FROM bm.category_rows(c.tenant_id, loc, a, b) q WHERE q.key = wanted_key),
    page AS (SELECT * FROM r ORDER BY r.business_date DESC, r.occurred_at DESC, r.record_id LIMIT 100 OFFSET skip_)
    SELECT jsonb_build_object('hidden', false, 'entries', (SELECT count(*) FROM r), 'cents', (SELECT COALESCE(sum(r.cents), 0) FROM r),
      'items', (SELECT COALESCE(jsonb_agg(jsonb_build_object('id', p.record_id, 'date', p.business_date, 'occurred_at', bm.operations_utc_text(p.occurred_at), 'cents', p.cents, 'method', p.method,
          'payee', COALESCE((SELECT v.name FROM bm.permanent_vendors v WHERE v.tenant_id = c.tenant_id AND v.id = p.vendor_id), p.other_name,
            CASE WHEN p.person IS NOT NULL THEN bm.record_person_name(c.tenant_id, p.person) END),
          'by', COALESCE(CASE WHEN p.author_kind = 'tenant_membership' THEN (SELECT bm.pnc_user_name(m.user_id) FROM bm.tenant_memberships m WHERE m.tenant_id = c.tenant_id AND m.id = p.author_id)
            ELSE bm.pnc_user_name(p.author_id) END, 'Someone'),
          'for_person', bm.entry_person_name(c.tenant_id, 'operation', p.record_id),
          'photos', (SELECT count(*) FROM bm.operation_revision_evidence e WHERE e.tenant_id = c.tenant_id AND e.operation_revision_id = p.revision_id))
          ORDER BY p.business_date DESC, p.occurred_at DESC, p.record_id), '[]'::jsonb) FROM page p)));
END $$;
-- For a day's report: the added categories by name, or nothing.
CREATE FUNCTION bm.report_added_categories(t uuid, loc uuid, day uuid, which text, currency text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT jsonb_build_object('categories', jsonb_object_agg(q.name, bm.reporting_money(currency, q.cents) ORDER BY q.name)) FROM (
    SELECT bm.added_category_name(x.key) AS name, sum(x.cents) AS cents FROM (
      SELECT p.purpose AS key, p.amount_minor_units AS cents, p.operation_revision_id AS rev, p.operation_record_id AS rec FROM bm.payout_revisions p WHERE which = 'payout' AND p.tenant_id = t AND p.location_id = loc AND p.business_day_id = day AND p.purpose LIKE 'cat:%'
      UNION ALL
      SELECT s.category, s.amount_minor_units, s.operation_revision_id, s.operation_record_id FROM bm.safe_drop_revisions s WHERE which = 'safe_drop' AND s.tenant_id = t AND s.location_id = loc AND s.business_day_id = day AND s.category LIKE 'cat:%') x
      JOIN bm.operation_records h ON h.tenant_id = t AND h.id = x.rec AND h.current_revision_id = x.rev AND h.current_state = 'active' GROUP BY 1) q HAVING count(*) > 0), '{}'::jsonb)
$$;

-- What was there before -------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION bm.acct_drop_kind(category text) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT CASE category WHEN 'PNC Safe' THEN 'PNC safe (to the bank)' WHEN 'Liquid Cash' THEN '1''s and 5''s'
    WHEN 'Reg Safe' THEN 'Weekend safe drop' ELSE COALESCE(bm.added_category_name(category), category, 'Other') END
$$;
DO $patch$
DECLARE
  f record; body text; x text[]; n integer; total integer := 0;
  cat constant text := '^cat:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';
  edits constant text[][] := ARRAY[
    ARRAY['create_payout', $a$requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') OR$a$, $b$(requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') AND requested_purpose !~ '@cat') OR$b$],
    ARRAY['payout_validate_payload', $a$requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') OR$a$, $b$(requested_purpose NOT IN ('Vendor','Payroll','Owner Expense') AND requested_purpose !~ '@cat') OR$b$],
    ARRAY['create_safe_drop', $a$requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR$a$, $b$(requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') AND requested_category !~ '@cat') OR$b$],
    ARRAY['correct_safe_drop', $a$requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') OR$a$, $b$(requested_category NOT IN ('PNC Safe','Reg Safe','Liquid Cash') AND requested_category !~ '@cat') OR$b$],
    ARRAY['transactions_day_entries', $a$'purpose', s.p->>'purpose',$a$, $b$'purpose', s.p->>'purpose', 'category_name', bm.added_category_name(COALESCE(s.p->>'purpose', s.p->>'category')),$b$],
    ARRAY['accountant_payouts', $a$ELSE 'Owner' END,$a$, $b$ELSE COALESCE(bm.added_category_name(p.purpose), 'Owner') END, 'category_name', bm.added_category_name(p.purpose),$b$],
    ARRAY['qb_source', $a$'purpose', x.purpose,$a$, $b$'purpose', x.purpose, 'category_name', bm.added_category_name(x.purpose),$b$],
    ARRAY['accountant_summary', $a$WHERE p.purpose = 'Owner Expense'), 0), 'count', count(*))$a$, $b$WHERE p.purpose = 'Owner Expense'), 0), 'count', count(*),
         'added', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', z.purpose, 'name', bm.added_category_name(z.purpose), 'cents', z.cents) ORDER BY lower(bm.added_category_name(z.purpose)), z.purpose), '[]'::jsonb)
           FROM (SELECT y.purpose, sum(y.cents) AS cents FROM bm.acct_payouts(c.tenant_id, ARRAY[l.id], f, th) y WHERE y.purpose LIKE 'cat:%' GROUP BY y.purpose) z))$b$],
    ARRAY['acct_change_effect', $a$ELSE 'Owner expenses' END;$a$, $b$ELSE COALESCE(bm.added_category_name(cur.purpose), 'Owner expenses') END;$b$],
    ARRAY['closed_change_summary', $a$ELSE 'Owner expense' END;$a$, $b$ELSE COALESCE(bm.added_category_name(rev.purpose), 'Owner expense') END;$b$],
    ARRAY['closed_change_summary', $a$'Safe drop · ' || s.category AS label$a$, $b$'Safe drop · ' || COALESCE(bm.added_category_name(s.category), s.category) AS label$b$],
    ARRAY['notification_facts', $a$WHEN 'Liquid Cash' THEN '1''s and 5''s' ELSE x.category END)$a$, $b$WHEN 'Liquid Cash' THEN '1''s and 5''s' ELSE COALESCE(bm.added_category_name(x.category), x.category) END)$b$],
    ARRAY['notification_facts', $a$WHEN 'Owner Expense' THEN 'Owner expense' ELSE 'Payout' END$a$, $b$WHEN 'Owner Expense' THEN 'Owner expense' ELSE COALESCE(bm.added_category_name(x.purpose), 'Payout') END$b$],
    ARRAY['reporting_day', $a$ pos:=jsonb_build_object('receipt','missing',$a$, $b$ drops:=drops||bm.report_added_categories(tenant,loc,d.id,'safe_drop',d.currency_snapshot);
 payouts:=payouts||bm.report_added_categories(tenant,loc,d.id,'payout',d.currency_snapshot);
 pos:=jsonb_build_object('receipt','missing',$b$],
    ARRAY['get_location_cash_settings', $a$'liquid_cash', COALESCE(row_value.liquid_cash_label, '1''s and 5''s')),$a$, $b$'liquid_cash', COALESCE(row_value.liquid_cash_label, '1''s and 5''s'),
      'vendor', bm.cash_category_name(context.tenant_id, requested_location_id, 'Vendor'), 'payroll', bm.cash_category_name(context.tenant_id, requested_location_id, 'Payroll'),
      'owner_expense', bm.cash_category_name(context.tenant_id, requested_location_id, 'Owner Expense'),
      'added', (SELECT COALESCE(jsonb_agg(jsonb_build_object('key', x.key, 'kind', x.kind, 'name', x.name, 'removed', x.removed_at IS NOT NULL) ORDER BY x.kind DESC, x.ord), '[]'::jsonb)
        FROM bm.cash_category_list(context.tenant_id, requested_location_id) x WHERE NOT x.standard)),$b$],
    ARRAY['set_location_cash_settings', $a$  new_version := expected_version + 1;$a$, $b$  -- A name is a category change: only the owner, partners and the managers they allow (migration 293).
  IF EXISTS (SELECT 1 FROM (VALUES ('PNC Safe', effective[1]), ('Reg Safe', effective[2]), ('Liquid Cash', effective[3])) v(key, wanted)
             WHERE lower(bm.cash_category_name(context.tenant_id, requested_location_id, v.key)) <> v.wanted)
     OR EXISTS (SELECT 1 FROM bm.location_cash_settings s WHERE s.tenant_id = context.tenant_id AND s.location_id = requested_location_id
                 AND (s.pnc_safe_label, s.reg_safe_label, s.liquid_cash_label) IS DISTINCT FROM (pnc, reg, liquid)
                 AND (COALESCE(s.pnc_safe_label, 'PNC Safe'), COALESCE(s.reg_safe_label, 'Weekend Safe Drop'), COALESCE(s.liquid_cash_label, '1''s and 5''s'))
                   IS DISTINCT FROM (COALESCE(pnc, 'PNC Safe'), COALESCE(reg, 'Weekend Safe Drop'), COALESCE(liquid, '1''s and 5''s'))) THEN
    IF NOT bm.categories_can_change(context.tenant_id, context.actor_id, context.membership_id, context.membership_role, requested_location_id) THEN
      RAISE EXCEPTION 'category names are not authorized' USING ERRCODE = 'BM403', CONSTRAINT = 'category_not_allowed';
    END IF;
    IF EXISTS (SELECT 1 FROM bm.cash_category_list(context.tenant_id, requested_location_id) q WHERE q.kind = 'safe_drop' AND NOT q.standard AND q.removed_at IS NULL AND lower(q.name) = ANY (effective)) THEN
      RAISE EXCEPTION 'name taken' USING ERRCODE = 'BM409', CONSTRAINT = 'category_name_taken';
    END IF;
  END IF;
  new_version := expected_version + 1;$b$]
  ];
BEGIN
  FOREACH x SLICE 1 IN ARRAY edits LOOP
    n := 0;
    FOR f IN SELECT p.oid, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = x[1] LOOP
      IF position(x[2] IN f.def) > 0 THEN
        body := replace(f.def, x[2], replace(x[3], '@cat', cat));
        EXECUTE body; n := n + 1;
      END IF;
    END LOOP;
    IF n <> 1 THEN RAISE EXCEPTION 'could not change % (% places)', x[1], n; END IF;
    total := total + n;
  END LOOP;
  -- Both pages of safe drops: the total is every category, not the three standard ones.
  n := 0;
  FOR f IN SELECT p.oid, pg_get_functiondef(p.oid) AS def FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = 'list_safe_drops' LOOP
    body := regexp_replace(f.def, '(WHERE safe_drop\.category\s*=\s*''Liquid Cash'' AND day_heads\.state\s*=\s*''active''\),\s*0\))(\s*INTO pnc_total,\s*reg_total,\s*liquid_total)',
      E'\\1,\n         COALESCE(sum(safe_drop.amount_minor_units) FILTER (WHERE day_heads.state = ''active''), 0)\\2, grand_total');
    body := regexp_replace(body, 'grand_total\s*:=\s*pnc_total\s*\+\s*reg_total\s*\+\s*liquid_total;', '');
    IF body !~ 'liquid_total, grand_total' OR body ~ 'grand_total\s*:=' THEN RAISE EXCEPTION 'could not change list_safe_drops'; END IF;
    EXECUTE body; n := n + 1;
  END LOOP;
  IF n <> 2 THEN RAISE EXCEPTION 'list_safe_drops: % places', n; END IF;
END $patch$;

DO $own$
DECLARE f regprocedure;
BEGIN
  FOR f IN SELECT p.oid::regprocedure FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname IN ('added_category_name', 'cash_category_name', 'cash_category_list', 'categories_can_change',
      'category_manager_read', 'category_manager_set', 'category_managers_end', 'categories_lock', 'category_clean_name', 'category_name_free', 'category_noted', 'categories_add', 'categories_rename',
      'categories_remove', 'categories_read', 'cash_settings_names_noted', 'entry_category_check', 'category_page_scope', 'category_rows', 'category_totals', 'category_entries', 'report_added_categories') LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
END $own$;
GRANT EXECUTE ON FUNCTION bm.category_manager_read(uuid,uuid,uuid), bm.category_manager_set(uuid,uuid,uuid,boolean), bm.categories_add(uuid,uuid[],text,text), bm.categories_rename(uuid,uuid,text,text,text),
  bm.categories_remove(uuid,uuid,text,boolean), bm.categories_read(uuid,uuid), bm.category_totals(uuid,uuid,date,date), bm.category_entries(uuid,uuid,text,date,date,integer) TO bm_app;
-- bm.get_location_cash_settings and bm.set_location_cash_settings (migration 128) run as the role that made them.
GRANT EXECUTE ON FUNCTION bm.cash_category_name(uuid,uuid,text), bm.cash_category_list(uuid,uuid), bm.categories_can_change(uuid,uuid,uuid,text,uuid) TO CURRENT_USER;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
