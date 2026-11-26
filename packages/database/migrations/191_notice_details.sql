-- Notices with full details (owner, 25 Nov 2026).
--
--   A notice said only what kind of thing happened ("A large cash entry was recorded") and when. It did not say at
--   which station, who did it, or what it was. Every notice already keeps its station, who caused it and the record it
--   is about, so the inbox now reads those when it shows the notice:
--     * station: the station's name;
--     * who: the person's name, or "Automatic" for the app's own checks;
--     * details: label and value pairs from the record, e.g. Safe drop · PNC Safe · $1,250.00 · Business day Nov 25;
--     * summary_line: one line built from them for the list.
--   Payroll payouts and advances keep their privacy: a payroll amount or the person paid shows only to someone who
--   may see payroll at that station (bm.payout_payroll_private_authorized), as on the cash pages.
--   Push and email stay a plain "Business Management update, sign in to review" so nothing private shows on a lock
--   screen. Nothing that is saved changes; a record that cannot be read just gives fewer details.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.notification_money(cents bigint) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN cents IS NULL THEN NULL
    ELSE CASE WHEN cents < 0 THEN '-' ELSE '' END || '$' || to_char(abs(cents) / 100.0, 'FM999,999,999,990.00') END
$function$;
ALTER FUNCTION bm.notification_money(bigint) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_money(bigint) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.notification_money(bigint) TO bm_app, bm_queue_executor;

CREATE FUNCTION bm.notification_day(d date) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $function$
  SELECT CASE WHEN d IS NULL THEN NULL ELSE to_char(d, 'FMMon FMDD, YYYY') END
$function$;
ALTER FUNCTION bm.notification_day(date) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_day(date) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.notification_day(date) TO bm_app, bm_queue_executor;

-- The person a notice's actor names: a user id, a membership id (older notices) or {membership_id}; services are "Automatic".
CREATE FUNCTION bm.notification_actor_name(t uuid, actor jsonb) RETURNS text
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE who text; ref uuid;
BEGIN
  IF actor IS NULL THEN RETURN NULL; END IF;
  IF actor->>'kind' = 'service' THEN RETURN 'Automatic'; END IF;
  BEGIN ref := COALESCE(actor->>'id', actor->>'membership_id')::uuid; EXCEPTION WHEN others THEN RETURN NULL; END;
  IF ref IS NULL THEN RETURN NULL; END IF;
  SELECT u.name INTO who FROM bm_auth.users u WHERE u.id = ref;
  IF who IS NULL THEN
    SELECT u.name INTO who FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id WHERE m.tenant_id = t AND m.id = ref;
  END IF;
  RETURN who;
END $function$;
ALTER FUNCTION bm.notification_actor_name(uuid, jsonb) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_actor_name(uuid, jsonb) FROM PUBLIC, bm_app, bm_worker;

CREATE FUNCTION bm.notification_person(t uuid, membership uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT u.name FROM bm.tenant_memberships m JOIN bm_auth.users u ON u.id = m.user_id WHERE m.tenant_id = t AND m.id = membership
$function$;
ALTER FUNCTION bm.notification_person(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_person(uuid, uuid) FROM PUBLIC, bm_app, bm_worker;

-- Station, who and details of one notice, for the person it was sent to.
CREATE FUNCTION bm.notification_facts(n bm.notification_inbox) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  loc record; viewer record; d jsonb := '[]'::jsonb; who text; r record; x record; tz text;
  part text; tail text; pay_ok boolean := false;
BEGIN
  SELECT l.name, l.timezone INTO loc FROM bm.locations l WHERE l.tenant_id = n.tenant_id AND l.id = n.location_id;
  tz := COALESCE(loc.timezone, 'UTC');
  who := bm.notification_actor_name(n.tenant_id, n.actor);
  tail := split_part(n.source_key, ':', 3);

  BEGIN
    IF n.target_type IN ('payout', 'safe_drop') THEN
      SELECT v.version, v.state, v.notes, v.occurred_at, b.business_date INTO r
        FROM bm.operation_records o
        JOIN bm.operation_record_revisions v ON v.tenant_id = o.tenant_id AND v.id = o.current_revision_id
        LEFT JOIN bm.business_days b ON b.tenant_id = v.tenant_id AND b.id = v.business_day_id
       WHERE o.tenant_id = n.tenant_id AND o.id = n.target_id;
      IF n.target_type = 'safe_drop' THEN
        SELECT s.category, s.amount_minor_units INTO x FROM bm.safe_drop_revisions s
          JOIN bm.operation_records o ON o.tenant_id = s.tenant_id AND o.id = s.operation_record_id AND s.operation_revision_id = o.current_revision_id
         WHERE s.tenant_id = n.tenant_id AND s.operation_record_id = n.target_id;
        d := d || jsonb_build_array(jsonb_build_object('label', 'Entry', 'value', 'Safe drop'));
        IF x.category IS NOT NULL THEN
          SELECT COALESCE(CASE x.category WHEN 'PNC Safe' THEN c.pnc_safe_label WHEN 'Reg Safe' THEN c.reg_safe_label WHEN 'Liquid Cash' THEN c.liquid_cash_label END,
                          CASE x.category WHEN 'PNC Safe' THEN 'PNC Safe' WHEN 'Reg Safe' THEN 'Weekend Safe Drop' WHEN 'Liquid Cash' THEN '1''s and 5''s' ELSE x.category END)
            INTO part FROM (SELECT 1) one LEFT JOIN bm.location_cash_settings c ON c.tenant_id = n.tenant_id AND c.location_id = n.location_id;
          d := d || jsonb_build_array(jsonb_build_object('label', 'Safe', 'value', part));
        END IF;
        IF x.amount_minor_units IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Amount', 'value', bm.notification_money(x.amount_minor_units))); END IF;
      ELSE
        SELECT p.purpose, p.method, p.amount_minor_units, p.invoice_number, p.check_number, p.pay_subject_id,
               COALESCE(pv.name, p.other_vendor_name_snapshot) AS vendor INTO x
          FROM bm.payout_revisions p
          JOIN bm.operation_records o ON o.tenant_id = p.tenant_id AND o.id = p.operation_record_id AND p.operation_revision_id = o.current_revision_id
          LEFT JOIN bm.permanent_vendors pv ON pv.tenant_id = p.tenant_id AND pv.id = p.vendor_id
         WHERE p.tenant_id = n.tenant_id AND p.operation_record_id = n.target_id;
        d := d || jsonb_build_array(jsonb_build_object('label', 'Entry',
          'value', CASE x.purpose WHEN 'Vendor' THEN 'Vendor payout' WHEN 'Payroll' THEN 'Payroll payout' WHEN 'Owner Expense' THEN 'Owner expense' ELSE 'Payout' END
                   || CASE WHEN x.method IS NOT NULL THEN ' (' || lower(x.method) || ')' ELSE '' END));
        IF x.purpose = 'Payroll' THEN
          SELECT m.id, m.user_id, m.role INTO viewer FROM bm.tenant_memberships m WHERE m.tenant_id = n.tenant_id AND m.id = n.recipient_id;
          pay_ok := viewer.id IS NOT NULL AND bm.payout_payroll_private_authorized(n.tenant_id, viewer.user_id, viewer.id, viewer.role, NULL, n.location_id);
          IF pay_ok THEN
            d := d || jsonb_build_array(jsonb_build_object('label', 'Paid to', 'value',
                  (SELECT bm.notification_person(n.tenant_id, e.employee_membership_id) FROM bm.employee_location_assignments e
                    WHERE e.tenant_id = n.tenant_id AND e.id = x.pay_subject_id)),
                  jsonb_build_object('label', 'Amount', 'value', bm.notification_money(x.amount_minor_units)));
          ELSE
            d := d || jsonb_build_array(jsonb_build_object('label', 'Amount', 'value', 'Private (payroll)'));
          END IF;
        ELSE
          IF x.vendor IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Vendor', 'value', x.vendor)); END IF;
          IF x.amount_minor_units IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Amount', 'value', bm.notification_money(x.amount_minor_units))); END IF;
          IF x.invoice_number IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Invoice', 'value', x.invoice_number)); END IF;
          IF x.check_number IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Check', 'value', x.check_number)); END IF;
        END IF;
      END IF;
      IF r.business_date IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Business day', 'value', bm.notification_day(r.business_date))); END IF;
      IF r.occurred_at IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Time', 'value', to_char(r.occurred_at AT TIME ZONE tz, 'FMHH12:MI AM'))); END IF;
      IF n.kind = 'correction' AND r.version IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Change', 'value', 'Version ' || r.version || CASE WHEN r.state = 'cancelled' THEN ' (cancelled)' ELSE '' END)); END IF;
      -- A payroll payout's note is payroll detail too.
      IF r.notes IS NOT NULL AND btrim(r.notes) <> '' AND (n.target_type = 'safe_drop' OR x.purpose IS DISTINCT FROM 'Payroll' OR pay_ok) THEN
        d := d || jsonb_build_array(jsonb_build_object('label', 'Note', 'value', left(r.notes, 140)));
      END IF;

    ELSIF n.target_type = 'pos_doc' THEN
      SELECT p.kind, p.business_date, p.shift_label, p.register_no, p.flag_note, p.review, p.submitted_membership, p.decide_note INTO r
        FROM bm.pos_docs p WHERE p.tenant_id = n.tenant_id AND p.id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Report', 'value',
             CASE r.kind WHEN 'day' THEN 'Day report' ELSE 'Till report' || CASE WHEN r.register_no IS NOT NULL THEN ' · register ' || r.register_no ELSE '' END END
             || CASE WHEN r.shift_label IS NOT NULL THEN ' · ' || r.shift_label ELSE '' END));
      IF r.business_date IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Business day', 'value', bm.notification_day(r.business_date))); END IF;
      IF r.submitted_membership IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Sent by', 'value', bm.notification_person(n.tenant_id, r.submitted_membership))); END IF;
      IF n.kind = 'pos_till_alert' AND tail ~ '^-?[0-9]+$' THEN
        d := d || jsonb_build_array(jsonb_build_object('label', CASE WHEN tail::bigint < 0 THEN 'Short' ELSE 'Over' END, 'value', bm.notification_money(abs(tail::bigint))));
      END IF;
      IF n.kind = 'pos_flag' AND r.flag_note IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Reason', 'value', left(r.flag_note, 140))); END IF;

    ELSIF n.target_type = 'pos_report_reminder' THEN
      SELECT rr.business_date, rr.shift_assignment_id INTO r FROM bm.pos_report_reminders rr WHERE rr.tenant_id = n.tenant_id AND rr.id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Report', 'value', 'POS day report'));
      IF r.business_date IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Business day', 'value', bm.notification_day(r.business_date))); END IF;
      SELECT bm.notification_person(n.tenant_id, e.employee_membership_id) AS person INTO x
        FROM bm.shift_assignments a JOIN bm.employee_location_assignments e ON e.tenant_id = a.tenant_id AND e.id = a.employee_location_assignment_id
       WHERE a.tenant_id = n.tenant_id AND a.id = r.shift_assignment_id;
      IF x.person IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'On duty', 'value', x.person)); END IF;

    ELSIF n.target_type = 'fuel_invoice' THEN
      SELECT min(f.business_date) AS day, string_agg(initcap(f.product) || ' ' || to_char(f.net, 'FM999,999,990') || ' gal', ', ' ORDER BY f.product) AS gallons INTO r
        FROM bm.fuel_ledger_deliveries f WHERE f.tenant_id = n.tenant_id AND f.record_id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Entry', 'value', 'Fuel delivery'));
      IF r.day IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Delivered', 'value', bm.notification_day(r.day))); END IF;
      IF r.gallons IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Gallons (net)', 'value', r.gallons)); END IF;

    ELSIF n.target_type = 'fuel_month' THEN
      SELECT fm.month, fm.product INTO r FROM bm.fuel_ledger_months fm WHERE fm.tenant_id = n.tenant_id AND fm.id = n.target_id;
      IF r.month IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Month', 'value', to_char(r.month, 'FMMonth YYYY'))); END IF;
      IF r.product IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Grade', 'value', initcap(r.product))); END IF;
      IF tail <> '' THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Reason', 'value', replace(tail, '_', ' '))); END IF;

    ELSIF n.target_type = 'pnc_receipt' THEN
      SELECT p.receipt_date, p.chosen_date, p.report_number, p.total_cents, p.submitted_by INTO r FROM bm.pnc_receipts p WHERE p.tenant_id = n.tenant_id AND p.id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Entry', 'value', 'PNC receipt' || CASE WHEN r.report_number IS NOT NULL THEN ' #' || r.report_number ELSE '' END));
      IF COALESCE(r.chosen_date, r.receipt_date) IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Receipt day', 'value', bm.notification_day(COALESCE(r.chosen_date, r.receipt_date)))); END IF;
      IF r.total_cents IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Receipt total', 'value', bm.notification_money(r.total_cents))); END IF;
      IF n.kind = 'pnc_issue' AND tail ~ '^-?[0-9]+$' THEN
        d := d || jsonb_build_array(jsonb_build_object('label', 'Safe drops', 'value', bm.notification_money(tail::bigint)));
        IF r.total_cents IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Difference', 'value', bm.notification_money(r.total_cents - tail::bigint))); END IF;
      END IF;
      IF r.submitted_by IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Sent by', 'value', (SELECT u.name FROM bm_auth.users u WHERE u.id = r.submitted_by))); END IF;

    ELSIF n.target_type IN ('pnc_candidate', 'pnc_report') THEN
      d := d || jsonb_build_array(jsonb_build_object('label', 'Entry', 'value', 'PNC report'));
      IF tail ~ '^-?[0-9]+$' THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Safe drops', 'value', bm.notification_money(tail::bigint))); END IF;

    ELSIF n.target_type = 'clock_stop' THEN
      SELECT c.membership_id, c.kind, c.stopped_at, c.stopped_by, c.reason INTO r FROM bm.clock_stops c WHERE c.tenant_id = n.tenant_id AND c.id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Person', 'value', bm.notification_person(n.tenant_id, r.membership_id)));
      IF r.stopped_at IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Clocked out', 'value', to_char(r.stopped_at AT TIME ZONE tz, 'FMMon FMDD, FMHH12:MI AM'))); END IF;
      d := d || jsonb_build_array(jsonb_build_object('label', 'How', 'value', CASE r.kind WHEN 'forced' THEN 'By a manager' ELSE 'Automatically at the end of the shift' END));
      IF r.reason IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Reason', 'value', left(r.reason, 140))); END IF;

    ELSIF n.kind = 'schedule_autocopy' THEN
      IF tail ~ '^\d{4}-\d{2}-\d{2}$' THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Week of', 'value', bm.notification_day(tail::date))); END IF;

    ELSIF n.kind = 'schedule_change' THEN
      SELECT s.label, s.published_at INTO r FROM bm.schedule_versions s WHERE s.tenant_id = n.tenant_id AND s.id = n.target_id;
      IF r.label IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Schedule', 'value', r.label)); END IF;
      IF r.published_at IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Published', 'value', to_char(r.published_at AT TIME ZONE tz, 'FMMon FMDD, FMHH12:MI AM'))); END IF;

    ELSIF n.target_type = 'owner_confirmation' THEN
      SELECT o.kind, o.actor_membership_id, o.status INTO r FROM bm.owner_confirmations o WHERE o.tenant_id = n.tenant_id AND o.id = n.target_id;
      d := d || jsonb_build_array(jsonb_build_object('label', 'Needs', 'value', CASE r.kind
            WHEN 'own_unscheduled_hours' THEN 'Their own unscheduled hours' WHEN 'own_pay_rate' THEN 'Their own pay rate'
            WHEN 'own_advance' THEN 'Their own advance' WHEN 'payroll_payout' THEN 'A payroll payout' WHEN 'payroll_allocation' THEN 'A payroll allocation' ELSE 'A change' END));
      IF r.actor_membership_id IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Entered by', 'value', bm.notification_person(n.tenant_id, r.actor_membership_id))); END IF;
      IF r.status IS NOT NULL AND r.status <> 'pending' THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Status', 'value', initcap(r.status))); END IF;

    ELSIF n.kind = 'advance' THEN
      SELECT a.subject_membership_id, a.state, a.requested_amount_minor_units, a.approved_amount_minor_units, a.requested_date INTO r
        FROM bm.payroll_advances a WHERE a.tenant_id = n.tenant_id AND a.id = n.target_id;
      IF r.subject_membership_id IS NOT NULL THEN
        IF r.subject_membership_id <> n.recipient_id THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Person', 'value', bm.notification_person(n.tenant_id, r.subject_membership_id))); END IF;
        d := d || jsonb_build_array(jsonb_build_object('label', 'Amount', 'value', bm.notification_money(COALESCE(r.approved_amount_minor_units, r.requested_amount_minor_units))),
                                    jsonb_build_object('label', 'Status', 'value', initcap(replace(r.state, '_', ' '))));
        IF r.requested_date IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Asked on', 'value', bm.notification_day(r.requested_date))); END IF;
      END IF;

    ELSIF n.kind = 'void_summary' THEN
      SELECT b.business_date, s2.void_minor_units INTO r FROM bm.notification_void_summaries v
        JOIN bm.business_days b ON b.tenant_id = v.tenant_id AND b.id = v.business_day_id
        LEFT JOIN bm.evidenced_sales s2 ON s2.tenant_id = v.tenant_id AND s2.id = v.sales_id
       WHERE v.tenant_id = n.tenant_id AND v.id = n.target_id;
      IF r.business_date IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Business day', 'value', bm.notification_day(r.business_date))); END IF;
      IF r.void_minor_units IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Voids', 'value', bm.notification_money(r.void_minor_units))); END IF;
    END IF;
  EXCEPTION WHEN others THEN
    -- A record that cannot be read gives fewer details; the notice itself always shows.
    NULL;
  END;

  -- Values that came back empty are left out.
  SELECT COALESCE(jsonb_agg(e ORDER BY o), '[]'::jsonb) INTO d
    FROM jsonb_array_elements(d) WITH ORDINALITY AS a(e, o) WHERE COALESCE(e->>'value', '') <> '';
  SELECT string_agg(e->>'value', ' · ' ORDER BY o) INTO part
    FROM (SELECT e, o FROM jsonb_array_elements(d) WITH ORDINALITY AS a(e, o)
           WHERE e->>'label' NOT IN ('Time', 'Note', 'Reason', 'Sent by', 'Entered by', 'Change', 'How', 'Published') ORDER BY o LIMIT 4) s;
  RETURN jsonb_build_object('station', loc.name, 'who', who, 'details', d,
    'summary_line', concat_ws(' · ', loc.name, part, CASE WHEN who IS NOT NULL THEN 'by ' || who END));
END $function$;
ALTER FUNCTION bm.notification_facts(bm.notification_inbox) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notification_facts(bm.notification_inbox) FROM PUBLIC, bm_app, bm_worker;

-- Every notice the inbox shows carries its facts (list, page, bell detail).
DO $patch$
DECLARE body text;
  anchor text := '''read'',n.read,''target_id'',n.target_id)';
BEGIN
  body := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  IF (length(body) - length(replace(body, anchor, ''))) / length(anchor) <> 1 THEN RAISE EXCEPTION 'Unexpected notification_project definition'; END IF;
  EXECUTE replace(body, anchor, '''read'',n.read,''target_id'',n.target_id)||bm.notification_facts(n)');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
