-- Hardening before the first close (owner, 22 Nov 2026; audit findings SEC-06, SEC-09, FIN-07).
--
--   * SEC-06. The POS day report's "Payment out" adds the day's cash payouts, payroll included, and a day report
--     sent by an employee showed it back to every employee with the POS duty. Now only the primary owner, a partner
--     or a manager who holds the Payroll permission for that location sees it (the same check payout amounts use).
--     Everyone else gets the day report without it: no figure, no "cash payouts from Daily operations" figure, no
--     row in the report, the export or the fix form. A manager without it who fixes a report keeps the stored value.
--   * SEC-09. An accountant email is checked again when the worker claims it and again just before it is sent:
--     access still active and not past its end date, the sign-in still active, the person still not a member of the
--     business, the station still in his scope. Otherwise the email is settled "not_authorized" and nothing is sent.
--   * FIN-07. One active reopening per station and month, enforced by the database. A reopening that ran its 24
--     hours is recorded as ended, so it no longer counts, and two owners reopening at once cannot both succeed.
-- Append-only: earlier migrations are untouched.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- SEC-06 -------------------------------------------------------------------------------------------------------

-- Whether this person may see payroll-bearing POS figures at this station: owner, partner or manager with the Payroll
-- permission for it. An employee never does, whatever has been delegated.
CREATE FUNCTION bm.pos_viewer_pay_ok(t uuid, viewer uuid, loc uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT COALESCE((SELECT m.role IN ('primary_owner', 'partner', 'manager')
                          AND bm.payout_payroll_private_authorized(t, viewer, m.id, m.role, NULL, loc)
                     FROM bm.tenant_memberships m
                    WHERE m.tenant_id = t AND m.user_id = viewer AND m.status = 'active'
                    ORDER BY m.created_at, m.id LIMIT 1), false)
$$;

-- The report as shown to someone who may not see payroll: the figure is null and the report says it is hidden.
CREATE FUNCTION bm.pos_hide_pay(doc jsonb, allowed boolean) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $$
  SELECT CASE WHEN allowed OR doc IS NULL OR jsonb_typeof(doc) <> 'object' OR doc->>'kind' IS DISTINCT FROM 'day' THEN doc
    ELSE doc
      || CASE WHEN jsonb_typeof(doc->'values') = 'object' THEN jsonb_build_object('values', (doc->'values') || '{"payment_out": null}'::jsonb) ELSE '{}'::jsonb END
      || CASE WHEN jsonb_typeof(doc->'read_values') = 'object' THEN jsonb_build_object('read_values', (doc->'read_values') || '{"payment_out": null}'::jsonb) ELSE '{}'::jsonb END
      || '{"payment_out_hidden": true}'::jsonb END
$$;

-- Every report any POS function returns goes through this one gate: the old body becomes pos_doc_json_raw.
ALTER FUNCTION bm.pos_doc_json(bm.pos_docs, uuid, boolean) RENAME TO pos_doc_json_raw;
CREATE FUNCTION bm.pos_doc_json(d bm.pos_docs, viewer uuid, full_view boolean) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT bm.pos_hide_pay(bm.pos_doc_json_raw(d, viewer, full_view), bm.pos_viewer_pay_ok(d.tenant_id, viewer, d.location_id))
$$;

DO $patch$
DECLARE original text; anchor text; replacement text; fn text;
BEGIN
  -- The cash figure from Daily operations (safe drops + cash payouts) is payroll-bearing too.
  FOREACH fn IN ARRAY ARRAY['bm.pos_page(uuid,uuid,date)', 'bm.pos_doc_read(uuid,uuid,uuid)'] LOOP
    original := pg_get_functiondef(fn::regprocedure);
    IF fn LIKE 'bm.pos_page%' THEN
      anchor := 'CASE WHEN day_duty THEN bm.pos_ops_payment_out(';
      replacement := 'CASE WHEN day_duty AND bm.pos_viewer_pay_ok(ctx.tenant_id, ctx.actor_id, loc) THEN bm.pos_ops_payment_out(';
    ELSE
      anchor := 'CASE WHEN r.kind = ''day'' THEN bm.pos_ops_payment_out(';
      replacement := 'CASE WHEN r.kind = ''day'' AND bm.pos_viewer_pay_ok(ctx.tenant_id, ctx.actor_id, loc) THEN bm.pos_ops_payment_out(';
    END IF;
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', fn;
    END IF;
    EXECUTE replace(original, anchor, replacement);
  END LOOP;

  -- The period report: day values without the figure, and a flag so the report can leave the column out.
  original := pg_get_functiondef('bm.pos_range(uuid,uuid,date,date)'::regprocedure);
  anchor := '''review'', d.review, ''values'', COALESCE(d.fixed_values, d.read_values),';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pos_range definition'; END IF;
  original := replace(original, anchor, '''review'', d.review, ''values'', CASE WHEN bm.pos_viewer_pay_ok(ctx.tenant_id, ctx.actor_id, loc)
    THEN COALESCE(d.fixed_values, d.read_values) ELSE COALESCE(d.fixed_values, d.read_values) || ''{"payment_out": null}''::jsonb END,');
  anchor := 'RETURN jsonb_build_object(''manage'', ctx.manage,';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pos_range definition'; END IF;
  EXECUTE replace(original, anchor, 'RETURN jsonb_build_object(''pay_ok'', bm.pos_viewer_pay_ok(ctx.tenant_id, ctx.actor_id, loc), ''manage'', ctx.manage,');

  -- Fixing: a viewer who may not see the figure cannot change it; whatever he sends, the stored value stays.
  original := pg_get_functiondef('bm.pos_doc_fix(uuid,uuid,uuid,jsonb,integer,text)'::regprocedure);
  anchor := 'IF NOT bm.pos_values_ok(r.kind, fixed) THEN';
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected pos_doc_fix definition'; END IF;
  EXECUTE replace(original, anchor, 'IF r.kind = ''day'' AND jsonb_typeof(fixed) = ''object'' AND NOT bm.pos_viewer_pay_ok(ctx.tenant_id, ctx.actor_id, loc) THEN
    fixed := (fixed - ''payment_out'') || jsonb_build_object(''payment_out'', COALESCE(r.fixed_values, r.read_values)->''payment_out'');
  END IF;
  ' || anchor);
END $patch$;

-- SEC-09 -------------------------------------------------------------------------------------------------------

-- Who may be emailed about a station's closed month right now: the accountant's areas and address, or nothing.
CREATE FUNCTION bm.accountant_mail_target(t uuid, access uuid, loc uuid) RETURNS TABLE(areas text[], email text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT a.areas, u.email
    FROM bm.accountant_access a JOIN bm_auth.users u ON u.id = a.user_id AND u.status = 'active'
   WHERE a.tenant_id = t AND a.id = access AND a.status = 'active'
     AND (a.ends_on IS NULL OR a.ends_on >= bm.accountant_today(a.tenant_id))
     AND NOT EXISTS (SELECT 1 FROM bm.tenant_memberships m WHERE m.tenant_id = a.tenant_id AND m.user_id = a.user_id AND m.status = 'active')
     AND EXISTS (SELECT 1 FROM bm.accountant_locations(a.tenant_id, a.id) l WHERE l.location_id = loc)
$$;

-- The claim, as in 167, but authorization is read for this station now; an accountant who lost access is settled unsent.
CREATE OR REPLACE FUNCTION bm.accountant_mail_claim() RETURNS TABLE(id uuid, tenant_id uuid, email text, token uuid, content jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q record; t uuid; acct record; reopening bm.month_reopenings; loc record; since timestamptz; upto timestamptz; items jsonb; total integer;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  LOOP
    SELECT m.* INTO q FROM bm.accountant_mail_queue m
     WHERE m.settled_at IS NULL AND m.available_at <= clock_timestamp() AND (m.lease_until IS NULL OR m.lease_until < clock_timestamp())
     ORDER BY m.available_at FOR UPDATE SKIP LOCKED LIMIT 1;
    IF NOT FOUND THEN RETURN; END IF;
    upto := clock_timestamp();
    SELECT * INTO reopening FROM bm.month_reopenings r WHERE r.tenant_id = q.tenant_id AND r.id = q.reopening_id;
    SELECT l.name, l.timezone INTO loc FROM bm.locations l WHERE l.tenant_id = q.tenant_id AND l.id = reopening.location_id;
    SELECT x.areas, x.email INTO acct FROM bm.accountant_mail_target(q.tenant_id, q.access_id, reopening.location_id) x;
    IF acct.email IS NULL THEN
      UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'not_authorized', sent_through = upto,
             lease_token = NULL, lease_until = NULL
       WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
      CONTINUE;
    END IF;
    -- What earlier emails for this reopening already listed.
    SELECT max(m.sent_through) INTO since FROM bm.accountant_mail_queue m
     WHERE m.tenant_id = q.tenant_id AND m.access_id = q.access_id AND m.reopening_id = q.reopening_id
       AND m.settled_at IS NOT NULL AND m.outcome IS DISTINCT FROM 'merged' AND m.outcome IS DISTINCT FROM 'not_authorized';
    SELECT count(*)::integer, COALESCE(jsonb_agg(item ORDER BY at) FILTER (WHERE n <= 10), '[]') INTO total, items FROM (
      SELECT x.changed_at at, row_number() OVER (ORDER BY x.changed_at, x.id) n,
             bm.closed_change_summary(x) || jsonb_build_object(
               'day', to_char(x.business_date, 'FMDD Mon'),
               'who', CASE (SELECT mm.role FROM bm.tenant_memberships mm WHERE mm.tenant_id = x.tenant_id AND mm.user_id = x.actor_id
                             ORDER BY mm.status = 'active' DESC LIMIT 1)
                        WHEN 'manager' THEN 'Manager' WHEN 'partner' THEN 'Partner' ELSE 'Owner' END,
               'when', to_char(x.changed_at AT TIME ZONE loc.timezone, 'FMDD Mon YYYY, FMHH12:MI AM')) item
        FROM bm.closed_month_changes x
       WHERE x.tenant_id = q.tenant_id AND x.reopening_id = q.reopening_id AND x.area = ANY(acct.areas)
         AND x.changed_at > COALESCE(since, '-infinity'::timestamptz) AND x.changed_at <= upto) z;
    IF total = 0 THEN
      UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'nothing_to_send', sent_through = upto
       WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
      CONTINUE;
    END IF;
    t := gen_random_uuid();
    UPDATE bm.accountant_mail_queue m SET lease_token = t, lease_until = clock_timestamp() + interval '2 minutes',
           attempts = m.attempts + 1, sent_through = upto
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
    RETURN QUERY SELECT q.id, q.tenant_id, acct.email, t, jsonb_build_object(
      'month', to_char(reopening.month, 'FMMonth YYYY'), 'location', loc.name, 'reason', reopening.reason,
      'total', total, 'items', items);
    RETURN;
  END LOOP;
END $$;

-- Just before the send: still allowed? If not, the email is settled "not_authorized" and the worker sends nothing.
CREATE FUNCTION bm.accountant_mail_recheck(requested_id uuid, requested_token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE q bm.accountant_mail_queue; loc uuid; ok boolean;
BEGIN
  IF current_setting('role', true) IS DISTINCT FROM 'bm_worker' THEN RAISE EXCEPTION 'worker only' USING ERRCODE = 'BM403'; END IF;
  SELECT * INTO q FROM bm.accountant_mail_queue m
   WHERE m.id = requested_id AND m.lease_token = requested_token AND m.settled_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT r.location_id INTO loc FROM bm.month_reopenings r WHERE r.tenant_id = q.tenant_id AND r.id = q.reopening_id;
  SELECT EXISTS (SELECT 1 FROM bm.accountant_mail_target(q.tenant_id, q.access_id, loc) x WHERE x.email IS NOT NULL) INTO ok;
  IF NOT ok THEN
    UPDATE bm.accountant_mail_queue m SET settled_at = clock_timestamp(), outcome = 'not_authorized', lease_token = NULL, lease_until = NULL
     WHERE m.tenant_id = q.tenant_id AND m.id = q.id;
  END IF;
  RETURN ok;
END $$;

-- FIN-07 -------------------------------------------------------------------------------------------------------

-- Reopenings that ran their 24 hours are over; of any still running together for one month, only the newest stays.
UPDATE bm.month_reopenings x SET closed_at = x.ends_at WHERE x.closed_at IS NULL AND x.ends_at <= transaction_timestamp();
UPDATE bm.month_reopenings x SET closed_at = GREATEST(x.opened_at, transaction_timestamp())
 WHERE x.closed_at IS NULL AND EXISTS (
   SELECT 1 FROM bm.month_reopenings y WHERE y.tenant_id = x.tenant_id AND y.location_id = x.location_id AND y.month = x.month
      AND y.closed_at IS NULL AND (y.opened_at, y.id) > (x.opened_at, x.id));
CREATE UNIQUE INDEX month_reopenings_one_active ON bm.month_reopenings (tenant_id, location_id, month) WHERE closed_at IS NULL;

CREATE OR REPLACE FUNCTION bm.month_reopen(requested_session_id uuid, requested_location_id uuid, requested_month date, requested_reason text,
  requested_managers_may_fix boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE c record; l record; opened jsonb := '[]'; m date := date_trunc('month', requested_month)::date; new_id uuid;
BEGIN
  SELECT * INTO c FROM bm.month_owner_context(requested_session_id, false);
  IF NOT FOUND THEN RAISE EXCEPTION 'months are unavailable' USING ERRCODE = 'BM403'; END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.month_owner_context(requested_session_id, true)) THEN
    RAISE EXCEPTION 'passkey needed' USING ERRCODE = 'BM403', CONSTRAINT = 'month_reopen_passkey';
  END IF;
  IF requested_reason IS NULL OR char_length(btrim(requested_reason)) NOT BETWEEN 3 AND 500 OR requested_reason ~ '[[:cntrl:]]'
     OR requested_managers_may_fix IS NULL OR requested_month IS NULL
     OR (requested_location_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bm.locations x WHERE x.tenant_id = c.tenant_id AND x.id = requested_location_id)) THEN
    RAISE EXCEPTION 'invalid request' USING ERRCODE = 'BM422';
  END IF;
  FOR l IN SELECT x.id FROM bm.locations x WHERE x.tenant_id = c.tenant_id AND (requested_location_id IS NULL OR x.id = requested_location_id)
           ORDER BY x.name, x.id LOOP
    CONTINUE WHEN NOT bm.month_is_closed(c.tenant_id, l.id, m);
    -- A reopening that ran out its 24 hours is over; record it so only a running one counts.
    UPDATE bm.month_reopenings x SET closed_at = x.ends_at
     WHERE x.tenant_id = c.tenant_id AND x.location_id = l.id AND x.month = m AND x.closed_at IS NULL AND statement_timestamp() >= x.ends_at;
    new_id := NULL;
    INSERT INTO bm.month_reopenings (tenant_id, location_id, month, reason, managers_may_fix, opened_by, ends_at)
    VALUES (c.tenant_id, l.id, m, btrim(requested_reason), requested_managers_may_fix, c.actor_id, transaction_timestamp() + interval '24 hours')
    ON CONFLICT (tenant_id, location_id, month) WHERE closed_at IS NULL DO NOTHING
    RETURNING id INTO new_id;
    CONTINUE WHEN new_id IS NULL;
    INSERT INTO bm.audit_events (tenant_id, id, actor_id, actor_kind, action, record_type, record_id, record_version, details)
    VALUES (c.tenant_id, gen_random_uuid(), c.actor_id, 'user', 'month.reopened', 'month_reopening', new_id, 1,
            jsonb_build_object('location_id', l.id, 'month', m, 'reason', btrim(requested_reason), 'managers_may_fix', requested_managers_may_fix));
    opened := opened || jsonb_build_object('id', new_id, 'location_id', l.id);
  END LOOP;
  IF jsonb_array_length(opened) = 0 THEN
    RAISE EXCEPTION 'nothing to reopen' USING ERRCODE = 'BM409', CONSTRAINT = 'month_not_closed';
  END IF;
  RETURN jsonb_build_object('reopened', opened);
END $$;

-- Ownership and grants -----------------------------------------------------------------------------------------

DO $own$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['bm.pos_viewer_pay_ok(uuid,uuid,uuid)', 'bm.pos_hide_pay(jsonb,boolean)', 'bm.pos_doc_json_raw(bm.pos_docs,uuid,boolean)',
                           'bm.pos_doc_json(bm.pos_docs,uuid,boolean)', 'bm.accountant_mail_target(uuid,uuid,uuid)'] LOOP
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', f);
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, bm_app, bm_worker', f);
  END LOOP;
  ALTER FUNCTION bm.accountant_mail_recheck(uuid,uuid) OWNER TO bm_queue_executor;
  REVOKE ALL ON FUNCTION bm.accountant_mail_recheck(uuid,uuid) FROM PUBLIC, bm_app;
  GRANT EXECUTE ON FUNCTION bm.accountant_mail_recheck(uuid,uuid) TO bm_worker;
END $own$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
