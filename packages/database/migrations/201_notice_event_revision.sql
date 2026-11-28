-- An event notice describes its own change (audit UXN-04, 28 Nov 2026).
--
--   Notice details for payouts and safe drops read the entry's current revision, so Alice's 10 a.m. correction to
--   $100, opened after Bob changed it to $500 at 11 a.m., said Alice made it $500 (and a large-cash notice could show
--   an amount below the threshold that raised it). The event behind each notice records the version it produced
--   (outbox payload new_version / previous_version; a large-cash notice names its revision), so the details now show that version: its amount, day, time,
--   note and version number. A correction also shows the amount before it, and a notice whose entry changed again
--   since says so ("Since then: changed again, now version N"). Payroll stays private exactly as before (amounts and
--   notes only with the payroll gate, for both versions). Notices without such an event keep showing the current entry.
-- Append-only: existing functions are patched with exact anchors.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

DO $patch$
DECLARE body text; spec text[]; n integer;
  specs text[] := ARRAY[
    ['o.current_revision_id', '3', 'COALESCE(ev_rev, o.current_revision_id)'],
    ['  part text; tail text; pay_ok boolean := false;', '1',
     '  part text; tail text; pay_ok boolean := false; ev_version integer; ev_prev integer; ev_rev uuid; ev_prev_rev uuid; cur_version integer; before_x record; x_purpose text;'],
    [$a$  tail := split_part(n.source_key, ':', 3);$a$, '1',
     $a$  tail := split_part(n.source_key, ':', 3);
  -- UXN-04: the version this notice's event produced, and the one before it.
  IF n.source_key ~ '^event:[0-9a-f-]{36}$' AND n.target_type IN ('payout', 'safe_drop') THEN
    SELECT (e.payload->>'new_version')::integer, (e.payload->>'previous_version')::integer INTO ev_version, ev_prev
      FROM bm.outbox_events e WHERE e.tenant_id = n.tenant_id AND e.id = split_part(n.source_key, ':', 2)::uuid;
    SELECT v.id INTO ev_rev FROM bm.operation_record_revisions v WHERE v.tenant_id = n.tenant_id AND v.operation_record_id = n.target_id AND v.version = ev_version;
    SELECT v.id INTO ev_prev_rev FROM bm.operation_record_revisions v WHERE v.tenant_id = n.tenant_id AND v.operation_record_id = n.target_id AND v.version = ev_prev;
    SELECT v.version INTO cur_version FROM bm.operation_records o JOIN bm.operation_record_revisions v ON v.tenant_id = o.tenant_id AND v.id = o.current_revision_id
     WHERE o.tenant_id = n.tenant_id AND o.id = n.target_id;
  ELSIF n.source_key ~ '^cash-over:[0-9a-f-]{36}$' AND n.target_type IN ('payout', 'safe_drop') THEN
    -- A large-cash notice names the revision that crossed the amount.
    SELECT v.id, v.version INTO ev_rev, ev_version FROM bm.operation_record_revisions v
     WHERE v.tenant_id = n.tenant_id AND v.operation_record_id = n.target_id AND v.id = split_part(n.source_key, ':', 2)::uuid;
    SELECT v.version INTO cur_version FROM bm.operation_records o JOIN bm.operation_record_revisions v ON v.tenant_id = o.tenant_id AND v.id = o.current_revision_id
     WHERE o.tenant_id = n.tenant_id AND o.id = n.target_id;
  END IF;$a$],
    -- The payout's purpose in a plain variable, so the new "Before" check never reads x.purpose for a safe drop
    -- (x has no purpose field there; the error would be swallowed by the details' guard and drop the lines after it).
    ['         WHERE p.tenant_id = n.tenant_id AND p.operation_record_id = n.target_id;', '1',
     E'         WHERE p.tenant_id = n.tenant_id AND p.operation_record_id = n.target_id;\n        x_purpose := x.purpose;'],
    ['(n.target_type = ''safe_drop'' OR x.purpose IS DISTINCT FROM ''Payroll'' OR pay_ok)', '1',
     '(n.target_type = ''safe_drop'' OR x_purpose IS DISTINCT FROM ''Payroll'' OR pay_ok)'],
    [$a$      IF n.kind = 'correction' AND r.version IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Change', 'value', 'Version ' || r.version || CASE WHEN r.state = 'cancelled' THEN ' (cancelled)' ELSE '' END)); END IF;$a$, '1',
     $a$      IF n.kind = 'correction' AND r.version IS NOT NULL THEN d := d || jsonb_build_array(jsonb_build_object('label', 'Change', 'value', 'Version ' || r.version || CASE WHEN r.state = 'cancelled' THEN ' (cancelled)' ELSE '' END)); END IF;
      IF n.kind = 'correction' AND ev_prev_rev IS NOT NULL THEN
        SELECT COALESCE(s.amount_minor_units, p.amount_minor_units) AS amount, p.purpose INTO before_x FROM (SELECT 1) one
          LEFT JOIN bm.safe_drop_revisions s ON s.tenant_id = n.tenant_id AND s.operation_revision_id = ev_prev_rev
          LEFT JOIN bm.payout_revisions p ON p.tenant_id = n.tenant_id AND p.operation_revision_id = ev_prev_rev;
        IF before_x.amount IS NOT NULL AND before_x.amount IS DISTINCT FROM x.amount_minor_units
           AND (n.target_type = 'safe_drop' OR ((x_purpose IS DISTINCT FROM 'Payroll' AND before_x.purpose IS DISTINCT FROM 'Payroll') OR pay_ok)) THEN
          d := d || jsonb_build_array(jsonb_build_object('label', 'Before', 'value', bm.notification_money(before_x.amount)));
        END IF;
      END IF;
      IF ev_rev IS NOT NULL AND cur_version > ev_version THEN
        d := d || jsonb_build_array(jsonb_build_object('label', 'Since then', 'value', 'Changed again, now version ' || cur_version));
      END IF;$a$]];
BEGIN
  body := pg_get_functiondef('bm.notification_facts(bm.notification_inbox)'::regprocedure);
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    n := (length(body) - length(replace(body, spec[1], ''))) / length(spec[1]);
    IF n <> spec[2]::integer THEN RAISE EXCEPTION 'Unexpected notification_facts definition (% matches): %', n, spec[1]; END IF;
    body := replace(body, spec[1], spec[3]);
  END LOOP;
  EXECUTE body;
  ALTER FUNCTION bm.notification_facts(bm.notification_inbox) OWNER TO bm_queue_executor;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
