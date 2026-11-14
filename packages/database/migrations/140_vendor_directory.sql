-- Vendors page (owner, 14 Nov 2026). One list of vendors for the whole business, managed on its own page.
--  * Owners and managers see every vendor linked to the locations they can see, and what was paid to each in a
--    period (current, not cancelled Vendor payouts; "Other" payouts are grouped by the typed name).
--  * A vendor is added to one, several or all of the locations the person manages in one save (bm.vendor_save).
--    A name that already exists is not an error: the caller is told and can add the existing vendor to more locations.
--  * Renaming changes the name on old payouts too (same vendor). Only a person who manages every location the
--    vendor is linked to can rename, archive or delete it (the owner always can; a manager only a vendor that is
--    used at their own locations alone). A manager can always link or unlink the vendor at their own locations.
--  * Archive hides a vendor from the payout list; its payouts keep the name. A vendor with no payouts can be
--    deleted for good (bm.vendor_delete). The vendor tables stay append-only for everyone else.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

GRANT UPDATE (name, normalized_name, version) ON bm.permanent_vendors TO bm_queue_executor;
GRANT DELETE ON bm.permanent_vendors, bm.permanent_vendor_locations, bm.permanent_vendor_lifecycle_facts,
  bm.permanent_vendor_location_lifecycle_facts TO bm_queue_executor;

-- The vendor row may change its name (only from the vendor functions); nothing else changes.
CREATE FUNCTION bm.guard_permanent_vendor_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
BEGIN
  IF current_user <> 'bm_queue_executor' THEN RAISE EXCEPTION 'permanent_vendors rows are immutable' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(current_setting('bm.vendor_purge', true), '') <> OLD.id::text THEN
      RAISE EXCEPTION 'permanent_vendors rows are immutable' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.tenant_id, NEW.id, NEW.created_by_actor_id, NEW.created_by_support_grant_id, NEW.created_at)
     IS DISTINCT FROM (OLD.tenant_id, OLD.id, OLD.created_by_actor_id, OLD.created_by_support_grant_id, OLD.created_at) THEN
    RAISE EXCEPTION 'permanent_vendors rows are immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $function$;

-- Links and lifecycle facts are never changed; they are removed only together with a vendor that has no payouts.
CREATE FUNCTION bm.guard_permanent_vendor_purge() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $function$
BEGIN
  IF TG_OP = 'DELETE' AND current_user = 'bm_queue_executor'
     AND COALESCE(current_setting('bm.vendor_purge', true), '') = (to_jsonb(OLD)->>'vendor_id') THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION '% rows are immutable', TG_TABLE_NAME USING ERRCODE = '55000';
END $function$;

DROP TRIGGER permanent_vendors_immutable ON bm.permanent_vendors;
CREATE TRIGGER permanent_vendors_guard BEFORE UPDATE OR DELETE ON bm.permanent_vendors
  FOR EACH ROW EXECUTE FUNCTION bm.guard_permanent_vendor_change();
DROP TRIGGER permanent_vendor_locations_immutable ON bm.permanent_vendor_locations;
CREATE TRIGGER permanent_vendor_locations_guard BEFORE UPDATE OR DELETE ON bm.permanent_vendor_locations
  FOR EACH ROW EXECUTE FUNCTION bm.guard_permanent_vendor_purge();
DROP TRIGGER permanent_vendor_lifecycle_facts_immutable ON bm.permanent_vendor_lifecycle_facts;
CREATE TRIGGER permanent_vendor_lifecycle_facts_guard BEFORE UPDATE OR DELETE ON bm.permanent_vendor_lifecycle_facts
  FOR EACH ROW EXECUTE FUNCTION bm.guard_permanent_vendor_purge();
DROP TRIGGER permanent_vendor_location_lifecycle_facts_immutable ON bm.permanent_vendor_location_lifecycle_facts;
CREATE TRIGGER permanent_vendor_location_lifecycle_facts_guard BEFORE UPDATE OR DELETE ON bm.permanent_vendor_location_lifecycle_facts
  FOR EACH ROW EXECUTE FUNCTION bm.guard_permanent_vendor_purge();

CREATE FUNCTION bm.vendor_is_active(t uuid, v uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT f.state = 'active' FROM bm.permanent_vendor_lifecycle_facts f
    WHERE f.tenant_id = t AND f.vendor_id = v AND f.effective_at <= statement_timestamp()
    ORDER BY f.effective_at DESC LIMIT 1), false)
$function$;

CREATE FUNCTION bm.vendor_link_is_active(t uuid, v uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT COALESCE((SELECT f.state = 'active' FROM bm.permanent_vendor_location_lifecycle_facts f
    WHERE f.tenant_id = t AND f.vendor_id = v AND f.location_id = loc AND f.effective_at <= statement_timestamp()
    ORDER BY f.effective_at DESC LIMIT 1), false)
$function$;

-- The locations this person can see vendors at, and where they may change them. Owners, partners and managers only.
CREATE FUNCTION bm.vendor_scope(session_id uuid)
RETURNS TABLE (t_id uuid, a_id uuid, m_id uuid, m_role text, is_owner boolean, loc_id uuid, loc_name text, can_manage boolean)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE c record; l record; viewing jsonb; managing jsonb;
BEGIN
  SELECT * INTO c FROM bm.resolve_schedule_session(session_id, NULL);
  IF NOT FOUND OR c.support_grant_id IS NOT NULL OR c.membership_role NOT IN ('primary_owner', 'partner', 'manager') THEN
    RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404';
  END IF;
  FOR l IN SELECT x.id, x.name FROM bm.locations x
            WHERE x.tenant_id = c.tenant_id AND bm.location_active_at(c.tenant_id, x.id, statement_timestamp())
            ORDER BY lower(x.name), x.id LOOP
    viewing := bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, l.id,
      'view', ARRAY['operations.vendors']::text[], false, statement_timestamp());
    CONTINUE WHEN COALESCE((viewing->>'allowed')::boolean, false) IS NOT TRUE;
    managing := bm.resolve_operations_authority(c.tenant_id, c.actor_id, c.membership_id, c.membership_role, NULL, l.id,
      'settings', ARRAY['operations.vendors']::text[], true, statement_timestamp());
    RETURN QUERY SELECT c.tenant_id, c.actor_id, c.membership_id, c.membership_role::text,
      c.membership_role IN ('primary_owner', 'partner'), l.id, l.name, COALESCE((managing->>'allowed')::boolean, false);
  END LOOP;
END $function$;

-- True when the person manages every location the vendor is currently linked to (needed to rename, archive or delete).
CREATE FUNCTION bm.vendor_can_change(t uuid, v uuid, manageable uuid[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT NOT EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k
    WHERE k.tenant_id = t AND k.vendor_id = v AND bm.vendor_link_is_active(t, v, k.location_id)
      AND NOT k.location_id = ANY (manageable))
$function$;

-- Current (not cancelled) Vendor payouts at the given locations between two business dates.
CREATE FUNCTION bm.vendor_pay_rows(t uuid, chosen uuid[], from_date date, through_date date)
RETURNS TABLE (vendor_id uuid, other_name text, location_id uuid, method text, cents bigint, record_id uuid, on_date date, at timestamptz,
  check_number text, invoice_number text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT p.vendor_id, p.other_vendor_name_snapshot, p.location_id, p.method, p.amount_minor_units, p.operation_record_id, d.business_date,
         p.occurred_at, p.check_number, p.invoice_number
    FROM bm.payout_revisions p
    JOIN bm.operation_records h ON h.tenant_id = p.tenant_id AND h.id = p.operation_record_id
     AND h.current_revision_id = p.operation_revision_id AND h.current_state = 'active'
    JOIN bm.business_days d ON d.tenant_id = p.tenant_id AND d.id = p.business_day_id
   WHERE p.tenant_id = t AND p.purpose = 'Vendor' AND p.location_id = ANY (chosen) AND d.business_date BETWEEN from_date AND through_date
$function$;

-- The Vendors page: every vendor and what was paid to it between two business dates.
CREATE FUNCTION bm.vendor_directory(session_id uuid, loc uuid, from_date date, through_date date, show_archived boolean)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; any_owner boolean; v_scope jsonb; chosen uuid[]; visible uuid[]; manageable uuid[]; result jsonb;
BEGIN
  IF from_date IS NULL OR through_date IS NULL OR from_date > through_date OR through_date - from_date > 800 THEN
    RAISE EXCEPTION 'vendor period' USING ERRCODE = 'BM422';
  END IF;
  SELECT s.t_id, bool_or(s.is_owner),
         jsonb_agg(jsonb_build_object('id', s.loc_id, 'name', s.loc_name, 'can_manage', s.can_manage) ORDER BY lower(s.loc_name), s.loc_id),
         array_agg(s.loc_id), COALESCE(array_agg(s.loc_id) FILTER (WHERE s.can_manage), ARRAY[]::uuid[])
    INTO t, any_owner, v_scope, visible, manageable
    FROM bm.vendor_scope(session_id) s GROUP BY s.t_id;
  IF t IS NULL THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404'; END IF;
  IF loc IS NOT NULL AND NOT loc = ANY (visible) THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404'; END IF;
  chosen := CASE WHEN loc IS NULL THEN visible ELSE ARRAY[loc] END;

  WITH pay AS MATERIALIZED (SELECT * FROM bm.vendor_pay_rows(t, chosen, from_date, through_date)),
  vend AS (
    SELECT lower(v.name) AS sort_name, v.id, jsonb_build_object(
      'id', v.id, 'name', v.name, 'version', v.version, 'archived', NOT bm.vendor_is_active(t, v.id),
      'locations', COALESCE((SELECT jsonb_agg(jsonb_build_object('id', k.location_id, 'name', l.name) ORDER BY lower(l.name), l.id)
          FROM bm.permanent_vendor_locations k JOIN bm.locations l ON l.tenant_id = k.tenant_id AND l.id = k.location_id
         WHERE k.tenant_id = t AND k.vendor_id = v.id AND k.location_id = ANY (visible) AND bm.vendor_link_is_active(t, v.id, k.location_id)), '[]'::jsonb),
      'other_locations', EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = v.id
          AND NOT k.location_id = ANY (visible) AND bm.vendor_link_is_active(t, v.id, k.location_id)),
      'paid_cents', COALESCE((SELECT sum(x.cents) FROM pay x WHERE x.vendor_id = v.id), 0),
      'payouts', (SELECT count(*) FROM pay x WHERE x.vendor_id = v.id),
      'cash_cents', COALESCE((SELECT sum(x.cents) FROM pay x WHERE x.vendor_id = v.id AND x.method = 'Cash'), 0),
      'check_cents', COALESCE((SELECT sum(x.cents) FROM pay x WHERE x.vendor_id = v.id AND x.method = 'Check'), 0),
      'last_paid', (SELECT max(x.on_date) FROM pay x WHERE x.vendor_id = v.id),
      'can_change', bm.vendor_can_change(t, v.id, manageable),
      'can_delete', bm.vendor_can_change(t, v.id, manageable)
        AND NOT EXISTS (SELECT 1 FROM bm.payout_revisions q WHERE q.tenant_id = t AND q.vendor_id = v.id)) AS j
    FROM bm.permanent_vendors v
   WHERE v.tenant_id = t
     AND (EXISTS (SELECT 1 FROM pay x WHERE x.vendor_id = v.id)
          OR (EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = v.id
                 AND k.location_id = ANY (chosen) AND bm.vendor_link_is_active(t, v.id, k.location_id))
              AND (show_archived OR bm.vendor_is_active(t, v.id))))
  ),
  oth AS (
    SELECT min(x.other_name) AS name, sum(x.cents) AS paid, count(*) AS n,
           COALESCE(sum(x.cents) FILTER (WHERE x.method = 'Cash'), 0) AS cash, COALESCE(sum(x.cents) FILTER (WHERE x.method = 'Check'), 0) AS chk,
           max(x.on_date) AS last_on,
           jsonb_agg(DISTINCT jsonb_build_object('id', x.location_id, 'name', l.name)) AS locs
      FROM pay x JOIN bm.locations l ON l.tenant_id = t AND l.id = x.location_id
     WHERE x.vendor_id IS NULL GROUP BY lower(btrim(x.other_name))
  )
  SELECT jsonb_build_object('owner', any_owner, 'locations', v_scope, 'from', from_date, 'through', through_date,
    'vendors', COALESCE((SELECT jsonb_agg(vend.j ORDER BY vend.sort_name, vend.id) FROM vend), '[]'::jsonb),
    'others', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', oth.name, 'paid_cents', oth.paid, 'payouts', oth.n, 'cash_cents', oth.cash,
        'check_cents', oth.chk, 'last_paid', oth.last_on, 'locations', oth.locs) ORDER BY lower(oth.name)) FROM oth), '[]'::jsonb),
    'totals', (SELECT jsonb_build_object('paid_cents', COALESCE(sum(pay.cents), 0), 'payouts', count(*),
        'cash_cents', COALESCE(sum(pay.cents) FILTER (WHERE pay.method = 'Cash'), 0),
        'check_cents', COALESCE(sum(pay.cents) FILTER (WHERE pay.method = 'Check'), 0)) FROM pay))
    INTO result;
  RETURN result;
END $function$;

-- The payouts behind one row of the table (a vendor, or one typed "Other" name).
CREATE FUNCTION bm.vendor_payouts_read(session_id uuid, vendor uuid, other_label text, loc uuid, from_date date, through_date date)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; visible uuid[]; chosen uuid[]; title text; result jsonb;
BEGIN
  IF (vendor IS NULL) = (other_label IS NULL) OR from_date IS NULL OR through_date IS NULL OR from_date > through_date
     OR through_date - from_date > 800 THEN
    RAISE EXCEPTION 'vendor payouts' USING ERRCODE = 'BM422';
  END IF;
  SELECT s.t_id, array_agg(s.loc_id) INTO t, visible FROM bm.vendor_scope(session_id) s GROUP BY s.t_id;
  IF t IS NULL OR (loc IS NOT NULL AND NOT loc = ANY (visible)) THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404'; END IF;
  chosen := CASE WHEN loc IS NULL THEN visible ELSE ARRAY[loc] END;
  IF vendor IS NOT NULL THEN
    SELECT v.name INTO title FROM bm.permanent_vendors v WHERE v.tenant_id = t AND v.id = vendor;
    IF NOT FOUND THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = 'BM404'; END IF;
  ELSE
    title := btrim(other_label);
  END IF;
  WITH r AS MATERIALIZED (
    SELECT x.*, l.name AS location_name FROM bm.vendor_pay_rows(t, chosen, from_date, through_date) x
      JOIN bm.locations l ON l.tenant_id = t AND l.id = x.location_id
     WHERE (vendor IS NOT NULL AND x.vendor_id = vendor)
        OR (vendor IS NULL AND x.vendor_id IS NULL AND lower(btrim(x.other_name)) = lower(btrim(other_label)))
  )
  SELECT jsonb_build_object('name', title, 'from', from_date, 'through', through_date,
    'payouts', COALESCE((SELECT jsonb_agg(jsonb_build_object('record_id', q.record_id, 'date', q.on_date, 'location_id', q.location_id,
        'location_name', q.location_name, 'method', q.method, 'check_number', q.check_number, 'invoice_number', q.invoice_number,
        'amount_cents', q.cents) ORDER BY q.on_date DESC, q.at DESC, q.record_id)
        FROM (SELECT * FROM r ORDER BY on_date DESC, at DESC, record_id LIMIT 300) q), '[]'::jsonb),
    'truncated', (SELECT count(*) FROM r) > 300,
    'by_location', COALESCE((SELECT jsonb_agg(jsonb_build_object('location_id', g.location_id, 'location_name', g.location_name, 'amount_cents', g.cents)
        ORDER BY lower(g.location_name), g.location_id)
        FROM (SELECT r.location_id, r.location_name, sum(r.cents) AS cents FROM r GROUP BY r.location_id, r.location_name) g), '[]'::jsonb),
    'totals', (SELECT jsonb_build_object('amount_cents', COALESCE(sum(r.cents), 0), 'payouts', count(*)) FROM r))
    INTO result;
  RETURN result;
END $function$;

CREATE FUNCTION bm.vendor_json(t uuid, v uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT jsonb_build_object('id', x.id, 'name', x.name, 'version', x.version, 'archived', NOT bm.vendor_is_active(t, x.id),
    'location_ids', COALESCE((SELECT jsonb_agg(k.location_id ORDER BY k.location_id) FROM bm.permanent_vendor_locations k
       WHERE k.tenant_id = t AND k.vendor_id = x.id AND bm.vendor_link_is_active(t, x.id, k.location_id)), '[]'::jsonb))
    FROM bm.permanent_vendors x WHERE x.tenant_id = t AND x.id = v
$function$;

CREATE FUNCTION bm.vendor_audit(t uuid, actor uuid, loc uuid, what text, v uuid, ver integer, details jsonb) RETURNS void
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
  VALUES (t, gen_random_uuid(), loc, actor, 'user', what, 'vendor', v, ver, details || jsonb_build_object('actual_actor_id', actor, 'tenant_id', t, 'vendor_id', v))
$function$;

-- Add a vendor (to the chosen locations) or edit one: rename and set which of the person's locations it is used at.
--   vendor NULL, join_existing false: a new vendor, or { status: 'exists' | 'archived', vendor } when the name is taken.
--   vendor NULL, join_existing true: add the existing vendor with that name to the chosen locations.
--   vendor set: rename (needs authority over every location the vendor is used at) and link / unlink the chosen
--   locations among those the person manages; locations the person does not manage are never touched.
CREATE FUNCTION bm.vendor_save(session_id uuid, vendor uuid, display_name text, normalized_name text, location_ids uuid[],
  join_existing boolean, command_key text)
RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; actor uuid; visible uuid[]; manageable uuid[]; wanted uuid[]; v_id uuid := vendor; cur bm.permanent_vendors%ROWTYPE; replay record;
  l uuid; now_active boolean; renamed boolean := false; payload jsonb; existing uuid; first_loc uuid; remaining integer; effective timestamptz := transaction_timestamp();
BEGIN
  IF display_name IS NULL OR length(btrim(display_name)) NOT BETWEEN 1 AND 200 OR normalized_name IS NULL OR length(normalized_name) NOT BETWEEN 1 AND 200
     OR location_ids IS NULL OR array_position(location_ids, NULL) IS NOT NULL OR (vendor IS NULL AND cardinality(location_ids) = 0)
     OR (vendor IS NOT NULL AND join_existing) THEN
    RAISE EXCEPTION 'invalid vendor input' USING ERRCODE = 'BM422';
  END IF;
  SELECT s.t_id, s.a_id, array_agg(s.loc_id), COALESCE(array_agg(s.loc_id) FILTER (WHERE s.can_manage), ARRAY[]::uuid[])
    INTO t, actor, visible, manageable FROM bm.vendor_scope(session_id) s GROUP BY s.t_id, s.a_id;
  IF t IS NULL OR cardinality(manageable) = 0 THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = '42501'; END IF;
  SELECT COALESCE(array_agg(DISTINCT x ORDER BY x), ARRAY[]::uuid[]) INTO wanted FROM unnest(location_ids) x;
  IF EXISTS (SELECT 1 FROM unnest(wanted) x WHERE NOT x = ANY (manageable)) THEN
    RAISE EXCEPTION 'vendor locations not authorized' USING ERRCODE = '42501';
  END IF;
  first_loc := wanted[1];

  IF vendor IS NULL THEN
    SELECT p.id INTO existing FROM bm.permanent_vendors p WHERE p.tenant_id = t AND p.normalized_name = vendor_save.normalized_name;
    IF existing IS NOT NULL AND NOT join_existing THEN
      RETURN jsonb_build_object('status', 'exists', 'vendor', bm.vendor_json(t, existing));
    END IF;
    IF existing IS NOT NULL AND NOT bm.vendor_is_active(t, existing) THEN
      RETURN jsonb_build_object('status', 'archived', 'vendor', bm.vendor_json(t, existing));
    END IF;
    IF existing IS NULL AND join_existing THEN RAISE EXCEPTION 'vendor not found' USING ERRCODE = 'BM404'; END IF;
    payload := jsonb_build_object('name', display_name, 'normalized', normalized_name, 'locations', to_jsonb(wanted), 'join', join_existing);
    SELECT * INTO replay FROM bm.reserve_operations_command(t, actor, 'operations.vendor.save', command_key, payload);
    IF replay.replayed THEN
      RETURN jsonb_build_object('status', replay.stored_response->>'status', 'vendor', bm.vendor_json(t, (replay.stored_response->>'vendorId')::uuid));
    END IF;
    IF existing IS NULL THEN
      v_id := gen_random_uuid();
      BEGIN
        INSERT INTO bm.permanent_vendors (tenant_id, id, name, normalized_name, created_by_actor_id)
        VALUES (t, v_id, btrim(display_name), normalized_name, actor);
      EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'permanent vendor state conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'permanent_vendor_normalized_name_state_conflict';
      END;
      INSERT INTO bm.permanent_vendor_lifecycle_facts (tenant_id, vendor_id, effective_at, state) VALUES (t, v_id, effective, 'active');
      PERFORM bm.vendor_audit(t, actor, first_loc, 'operations.vendor.created', v_id, 1, jsonb_build_object('location_ids', to_jsonb(wanted)));
    ELSE
      v_id := existing;
      PERFORM bm.vendor_audit(t, actor, first_loc, 'operations.vendor.linked', v_id, 1, jsonb_build_object('location_ids', to_jsonb(wanted)));
    END IF;
    FOREACH l IN ARRAY wanted LOOP
      IF NOT bm.vendor_link_is_active(t, v_id, l) THEN
        INSERT INTO bm.permanent_vendor_locations (tenant_id, vendor_id, location_id) VALUES (t, v_id, l) ON CONFLICT DO NOTHING;
        INSERT INTO bm.permanent_vendor_location_lifecycle_facts (tenant_id, vendor_id, location_id, effective_at, state) VALUES (t, v_id, l, effective, 'active');
      END IF;
    END LOOP;
    PERFORM bm.complete_operations_command(t, actor, 'operations.vendor.save', command_key,
      jsonb_build_object('vendorId', v_id, 'status', CASE WHEN existing IS NULL THEN 'created' ELSE 'linked' END));
    RETURN jsonb_build_object('status', CASE WHEN existing IS NULL THEN 'created' ELSE 'linked' END, 'vendor', bm.vendor_json(t, v_id));
  END IF;

  -- Edit.
  SELECT * INTO cur FROM bm.permanent_vendors p WHERE p.tenant_id = t AND p.id = vendor FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = vendor
      AND k.location_id = ANY (visible) AND bm.vendor_link_is_active(t, vendor, k.location_id)) THEN
    RAISE EXCEPTION 'vendor not found' USING ERRCODE = 'BM404';
  END IF;
  IF cur.normalized_name IS DISTINCT FROM normalized_name OR cur.name IS DISTINCT FROM btrim(display_name) THEN
    IF NOT bm.vendor_can_change(t, vendor, manageable) THEN RAISE EXCEPTION 'vendor rename not authorized' USING ERRCODE = '42501'; END IF;
    BEGIN
      UPDATE bm.permanent_vendors p SET name = btrim(display_name), normalized_name = vendor_save.normalized_name, version = p.version + 1
       WHERE p.tenant_id = t AND p.id = vendor;
    EXCEPTION WHEN unique_violation THEN
      RAISE EXCEPTION 'permanent vendor state conflict' USING ERRCODE = 'BM409', CONSTRAINT = 'permanent_vendor_normalized_name_state_conflict';
    END;
    renamed := true;
  END IF;
  FOREACH l IN ARRAY manageable LOOP
    now_active := bm.vendor_link_is_active(t, vendor, l);
    IF l = ANY (wanted) AND NOT now_active THEN
      INSERT INTO bm.permanent_vendor_locations (tenant_id, vendor_id, location_id) VALUES (t, vendor, l) ON CONFLICT DO NOTHING;
      INSERT INTO bm.permanent_vendor_location_lifecycle_facts (tenant_id, vendor_id, location_id, effective_at, state) VALUES (t, vendor, l, effective, 'active');
    ELSIF NOT l = ANY (wanted) AND now_active THEN
      INSERT INTO bm.permanent_vendor_location_lifecycle_facts (tenant_id, vendor_id, location_id, effective_at, state) VALUES (t, vendor, l, effective, 'inactive');
    END IF;
  END LOOP;
  SELECT count(*) INTO remaining FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = vendor
     AND bm.vendor_link_is_active(t, vendor, k.location_id);
  IF remaining = 0 THEN RAISE EXCEPTION 'a vendor must stay linked to a location' USING ERRCODE = 'BM422', CONSTRAINT = 'vendor_needs_location'; END IF;
  PERFORM bm.vendor_audit(t, actor, NULL, 'operations.vendor.updated', vendor, cur.version + CASE WHEN renamed THEN 1 ELSE 0 END,
    jsonb_build_object('renamed', renamed, 'previous_name', cur.name, 'location_ids', to_jsonb(wanted)));
  RETURN jsonb_build_object('status', 'saved', 'vendor', bm.vendor_json(t, vendor));
END $function$;

-- Archive (hide from the payout list, payouts keep the name) or bring a vendor back.
CREATE FUNCTION bm.vendor_archive(session_id uuid, vendor uuid, archive boolean) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; actor uuid; manageable uuid[]; visible uuid[]; cur bm.permanent_vendors%ROWTYPE;
BEGIN
  IF vendor IS NULL OR archive IS NULL THEN RAISE EXCEPTION 'invalid vendor input' USING ERRCODE = 'BM422'; END IF;
  SELECT s.t_id, s.a_id, array_agg(s.loc_id), COALESCE(array_agg(s.loc_id) FILTER (WHERE s.can_manage), ARRAY[]::uuid[])
    INTO t, actor, visible, manageable FROM bm.vendor_scope(session_id) s GROUP BY s.t_id, s.a_id;
  IF t IS NULL OR cardinality(manageable) = 0 THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = '42501'; END IF;
  SELECT * INTO cur FROM bm.permanent_vendors p WHERE p.tenant_id = t AND p.id = vendor FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = vendor
      AND k.location_id = ANY (visible) AND bm.vendor_link_is_active(t, vendor, k.location_id)) THEN
    RAISE EXCEPTION 'vendor not found' USING ERRCODE = 'BM404';
  END IF;
  IF NOT bm.vendor_can_change(t, vendor, manageable) THEN RAISE EXCEPTION 'vendor change not authorized' USING ERRCODE = '42501'; END IF;
  IF bm.vendor_is_active(t, vendor) = archive THEN
    INSERT INTO bm.permanent_vendor_lifecycle_facts (tenant_id, vendor_id, effective_at, state)
    VALUES (t, vendor, transaction_timestamp(), CASE WHEN archive THEN 'inactive' ELSE 'active' END);
    PERFORM bm.vendor_audit(t, actor, NULL, CASE WHEN archive THEN 'operations.vendor.archived' ELSE 'operations.vendor.restored' END, vendor, cur.version, '{}'::jsonb);
  END IF;
  RETURN jsonb_build_object('status', CASE WHEN archive THEN 'archived' ELSE 'restored' END, 'vendor', bm.vendor_json(t, vendor));
END $function$;

-- Delete a vendor that has no payouts at all.
CREATE FUNCTION bm.vendor_delete(session_id uuid, vendor uuid) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE t uuid; actor uuid; manageable uuid[]; visible uuid[]; cur bm.permanent_vendors%ROWTYPE;
BEGIN
  IF vendor IS NULL THEN RAISE EXCEPTION 'invalid vendor input' USING ERRCODE = 'BM422'; END IF;
  SELECT s.t_id, s.a_id, array_agg(s.loc_id), COALESCE(array_agg(s.loc_id) FILTER (WHERE s.can_manage), ARRAY[]::uuid[])
    INTO t, actor, visible, manageable FROM bm.vendor_scope(session_id) s GROUP BY s.t_id, s.a_id;
  IF t IS NULL OR cardinality(manageable) = 0 THEN RAISE EXCEPTION 'vendors unavailable' USING ERRCODE = '42501'; END IF;
  SELECT * INTO cur FROM bm.permanent_vendors p WHERE p.tenant_id = t AND p.id = vendor FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = vendor
      AND k.location_id = ANY (visible) AND bm.vendor_link_is_active(t, vendor, k.location_id)) THEN
    RAISE EXCEPTION 'vendor not found' USING ERRCODE = 'BM404';
  END IF;
  IF NOT bm.vendor_can_change(t, vendor, manageable) THEN RAISE EXCEPTION 'vendor change not authorized' USING ERRCODE = '42501'; END IF;
  IF EXISTS (SELECT 1 FROM bm.payout_revisions q WHERE q.tenant_id = t AND q.vendor_id = vendor) THEN
    RAISE EXCEPTION 'vendor has payouts' USING ERRCODE = 'BM409', CONSTRAINT = 'vendor_has_payouts';
  END IF;
  PERFORM set_config('bm.vendor_purge', vendor::text, true);
  DELETE FROM bm.permanent_vendor_location_lifecycle_facts f WHERE f.tenant_id = t AND f.vendor_id = vendor;
  DELETE FROM bm.permanent_vendor_locations k WHERE k.tenant_id = t AND k.vendor_id = vendor;
  DELETE FROM bm.permanent_vendor_lifecycle_facts f WHERE f.tenant_id = t AND f.vendor_id = vendor;
  DELETE FROM bm.permanent_vendors p WHERE p.tenant_id = t AND p.id = vendor;
  PERFORM set_config('bm.vendor_purge', '', true);
  PERFORM bm.vendor_audit(t, actor, NULL, 'operations.vendor.deleted', vendor, cur.version, jsonb_build_object('name', cur.name));
  RETURN jsonb_build_object('status', 'deleted');
END $function$;

DO $owners$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'bm.guard_permanent_vendor_change()', 'bm.guard_permanent_vendor_purge()', 'bm.vendor_is_active(uuid,uuid)',
    'bm.vendor_link_is_active(uuid,uuid,uuid)', 'bm.vendor_scope(uuid)', 'bm.vendor_can_change(uuid,uuid,uuid[])', 'bm.vendor_pay_rows(uuid,uuid[],date,date)',
    'bm.vendor_directory(uuid,uuid,date,date,boolean)', 'bm.vendor_payouts_read(uuid,uuid,text,uuid,date,date)', 'bm.vendor_json(uuid,uuid)',
    'bm.vendor_audit(uuid,uuid,uuid,text,uuid,integer,jsonb)', 'bm.vendor_save(uuid,uuid,text,text,uuid[],boolean,text)',
    'bm.vendor_archive(uuid,uuid,boolean)', 'bm.vendor_delete(uuid,uuid)'
  ] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  FOREACH f IN ARRAY ARRAY[
    'bm.vendor_directory(uuid,uuid,date,date,boolean)', 'bm.vendor_payouts_read(uuid,uuid,text,uuid,date,date)',
    'bm.vendor_save(uuid,uuid,text,text,uuid[],boolean,text)', 'bm.vendor_archive(uuid,uuid,boolean)', 'bm.vendor_delete(uuid,uuid)'
  ] LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO bm_app', f);
  END LOOP;
END $owners$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
