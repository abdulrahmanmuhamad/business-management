-- Per-location cash settings: the "alert over" amount for Safe Drops and Payouts, and the names
-- shown for the three Safe Drop categories.
--  * bm.location_cash_settings holds one row per location, created the first time it is saved.
--    No row means: alert over 100.00, and the default names below.
--  * alert_over_minor_units: when a Safe Drop or Payout is recorded above this amount, the owners,
--    partners and managers who can see Operations at the location get an in-app notice
--    ('cash_over_limit'). The notice carries no amount. NULL turns the alert off for the location.
--    It is separate from the large-amount limit (bm.location_amount_limits), which blocks employee
--    saves; the owner confirmation flow is untouched.
--  * Category names are display names only. The stored category values ('PNC Safe', 'Reg Safe',
--    'Liquid Cash') and everything that reads them (PNC comparison, totals, exports) are unchanged.
--    Defaults: PNC Safe, Weekend Safe Drop, 1's and 5's.
--  * Read: any active member (the names are shown to employees). The alert amount is returned only
--    to people who can edit it. Write: owners and partners, and managers who can edit Operations at
--    the location; never through support access. Optimistic version and an audit event.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE TABLE bm.location_cash_settings (
  tenant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  alert_over_minor_units bigint CHECK (alert_over_minor_units IS NULL OR alert_over_minor_units BETWEEN 1 AND 100000000000),
  pnc_safe_label text CHECK (pnc_safe_label IS NULL OR (pnc_safe_label = btrim(pnc_safe_label) AND char_length(pnc_safe_label) BETWEEN 1 AND 40)),
  reg_safe_label text CHECK (reg_safe_label IS NULL OR (reg_safe_label = btrim(reg_safe_label) AND char_length(reg_safe_label) BETWEEN 1 AND 40)),
  liquid_cash_label text CHECK (liquid_cash_label IS NULL OR (liquid_cash_label = btrim(liquid_cash_label) AND char_length(liquid_cash_label) BETWEEN 1 AND 40)),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by_actor_id uuid REFERENCES bm_auth.users(id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  PRIMARY KEY (tenant_id, location_id),
  FOREIGN KEY (tenant_id, location_id) REFERENCES bm.locations(tenant_id, id) ON DELETE RESTRICT
);
ALTER TABLE bm.location_cash_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE bm.location_cash_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY executor ON bm.location_cash_settings TO bm_queue_executor USING (true) WITH CHECK (true);
REVOKE ALL ON bm.location_cash_settings FROM PUBLIC, bm_app, bm_worker;
GRANT SELECT, INSERT, UPDATE ON bm.location_cash_settings TO bm_queue_executor;

-- True when the session may change this location's cash settings.
CREATE FUNCTION bm.cash_settings_can_edit(
  p_tenant uuid, p_actor uuid, p_membership uuid, p_role text, p_support_grant uuid, p_location uuid
) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT p_support_grant IS NULL AND (
    p_role IN ('primary_owner','partner')
    OR (p_role = 'manager' AND COALESCE((bm.resolve_operations_authority(
          p_tenant, p_actor, p_membership, p_role, NULL, p_location,
          'edit', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false)))
$function$;

CREATE FUNCTION bm.get_location_cash_settings(requested_session_id uuid, requested_location_id uuid)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE context record; row_value record; editable boolean;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL THEN
    RAISE EXCEPTION 'cash settings are not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  SELECT * INTO row_value FROM bm.location_cash_settings s
   WHERE s.tenant_id = context.tenant_id AND s.location_id = requested_location_id;
  editable := bm.cash_settings_can_edit(context.tenant_id, context.actor_id, context.membership_id, context.membership_role, context.support_grant_id, requested_location_id);
  RETURN jsonb_build_object('location_id', requested_location_id,
    'labels', jsonb_build_object(
      'pnc_safe', COALESCE(row_value.pnc_safe_label, 'PNC Safe'),
      'reg_safe', COALESCE(row_value.reg_safe_label, 'Weekend Safe Drop'),
      'liquid_cash', COALESCE(row_value.liquid_cash_label, '1''s and 5''s')),
    'alert_enabled', CASE WHEN editable THEN CASE WHEN row_value.version IS NULL THEN true ELSE row_value.alert_over_minor_units IS NOT NULL END END,
    'alert_over_minor_units', CASE WHEN editable THEN
      CASE WHEN row_value.version IS NULL THEN '10000' ELSE row_value.alert_over_minor_units::text END END,
    'version', COALESCE(row_value.version, 0),
    'can_edit', editable);
END $function$;

CREATE FUNCTION bm.set_location_cash_settings(
  requested_session_id uuid, requested_location_id uuid, requested_alert_over bigint,
  requested_pnc_label text, requested_reg_label text, requested_liquid_label text, expected_version integer
) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  context record; current_version integer; new_version integer;
  pnc text := NULLIF(btrim(requested_pnc_label), '');
  reg text := NULLIF(btrim(requested_reg_label), '');
  liquid text := NULLIF(btrim(requested_liquid_label), '');
  effective text[];
BEGIN
  IF expected_version IS NULL OR expected_version < 0
     OR (requested_alert_over IS NOT NULL AND requested_alert_over NOT BETWEEN 1 AND 100000000000) THEN
    RAISE EXCEPTION 'invalid cash settings' USING ERRCODE = 'BM422';
  END IF;
  -- Names: 1 to 40 characters, no control characters or angle brackets, different from each other.
  IF (pnc IS NOT NULL AND (char_length(pnc) > 40 OR pnc ~ '[[:cntrl:]<>]'))
     OR (reg IS NOT NULL AND (char_length(reg) > 40 OR reg ~ '[[:cntrl:]<>]'))
     OR (liquid IS NOT NULL AND (char_length(liquid) > 40 OR liquid ~ '[[:cntrl:]<>]')) THEN
    RAISE EXCEPTION 'invalid category name' USING ERRCODE = 'BM422';
  END IF;
  effective := ARRAY[lower(COALESCE(pnc, 'PNC Safe')), lower(COALESCE(reg, 'Weekend Safe Drop')), lower(COALESCE(liquid, '1''s and 5''s'))];
  IF effective[1] = effective[2] OR effective[1] = effective[3] OR effective[2] = effective[3] THEN
    RAISE EXCEPTION 'category names must be different' USING ERRCODE = 'BM422';
  END IF;
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id, NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR NOT bm.cash_settings_can_edit(context.tenant_id, context.actor_id, context.membership_id, context.membership_role, context.support_grant_id, requested_location_id) THEN
    RAISE EXCEPTION 'cash settings are not authorized' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM bm.locations l WHERE l.tenant_id = context.tenant_id AND l.id = requested_location_id) THEN
    RAISE EXCEPTION 'location not found' USING ERRCODE = 'BM404';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(context.tenant_id::text || ':' || requested_location_id::text, 128128));
  SELECT s.version INTO current_version FROM bm.location_cash_settings s
   WHERE s.tenant_id = context.tenant_id AND s.location_id = requested_location_id FOR UPDATE;
  IF COALESCE(current_version, 0) <> expected_version THEN
    RAISE EXCEPTION 'stale cash settings' USING ERRCODE = 'BM409', CONSTRAINT = 'cash_settings_state_conflict';
  END IF;
  new_version := expected_version + 1;
  IF expected_version = 0 THEN
    INSERT INTO bm.location_cash_settings (tenant_id, location_id, alert_over_minor_units, pnc_safe_label, reg_safe_label,
                                          liquid_cash_label, version, updated_by_actor_id)
    VALUES (context.tenant_id, requested_location_id, requested_alert_over, pnc, reg, liquid, new_version, context.actor_id);
  ELSE
    UPDATE bm.location_cash_settings
       SET alert_over_minor_units = requested_alert_over, pnc_safe_label = pnc, reg_safe_label = reg,
           liquid_cash_label = liquid, version = new_version,
           updated_by_actor_id = context.actor_id, updated_at = transaction_timestamp()
     WHERE tenant_id = context.tenant_id AND location_id = requested_location_id;
  END IF;
  INSERT INTO bm.audit_events (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
  VALUES (context.tenant_id, gen_random_uuid(), requested_location_id, context.actor_id,
          'settings.cash_settings.changed', 'location', requested_location_id, new_version,
          jsonb_build_object('actor_kind','user',
            'alert_over_minor_units', requested_alert_over::text,
            'pnc_safe_label', COALESCE(pnc, 'PNC Safe'),
            'reg_safe_label', COALESCE(reg, 'Weekend Safe Drop'),
            'liquid_cash_label', COALESCE(liquid, '1''s and 5''s')));
  RETURN bm.get_location_cash_settings(requested_session_id, requested_location_id);
END $function$;

ALTER FUNCTION bm.cash_settings_can_edit(uuid,uuid,uuid,text,uuid,uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.cash_settings_can_edit(uuid,uuid,uuid,text,uuid,uuid) FROM PUBLIC, bm_app, bm_worker;
REVOKE ALL ON FUNCTION bm.get_location_cash_settings(uuid,uuid) FROM PUBLIC, bm_worker;
REVOKE ALL ON FUNCTION bm.set_location_cash_settings(uuid,uuid,bigint,text,text,text,integer) FROM PUBLIC, bm_worker;
GRANT EXECUTE ON FUNCTION bm.get_location_cash_settings(uuid,uuid) TO bm_app;
GRANT EXECUTE ON FUNCTION bm.set_location_cash_settings(uuid,uuid,bigint,text,text,text,integer) TO bm_app;

-- The notice kind: constraint, title. The recipient rule needs no new branch: Safe Drop and Payout
-- targets already apply the own-entry, payroll-payout and Operations-visibility checks.
ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation','report_replaced','pos_report_due','pos_report_missing',
  'cash_over_limit'));

DO $patch$
DECLARE original text; definition text;
BEGIN
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  IF (length(original) - length(replace(original, 'WHEN ''pos_report_missing'' THEN ''A POS report is missing''', '')))
       / length('WHEN ''pos_report_missing'' THEN ''A POS report is missing''') <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  definition := replace(original, 'WHEN ''pos_report_missing'' THEN ''A POS report is missing''',
    'WHEN ''pos_report_missing'' THEN ''A POS report is missing'' WHEN ''cash_over_limit'' THEN ''A large cash entry was recorded''');
  EXECUTE definition;
END
$patch$;

-- Raises the notice when a Safe Drop or Payout is recorded (or edited) above the location's alert
-- amount. Only entries made by a person (not support access) trigger it, never to the person who made the entry, and an edit
-- only when it newly crosses the amount, so one entry does not alert twice.
CREATE FUNCTION bm.notify_large_cash_entry() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE
  revision record; actor_membership uuid; threshold bigint; has_row boolean; previous_amount bigint;
BEGIN
  SELECT s.alert_over_minor_units, true INTO threshold, has_row FROM bm.location_cash_settings s
   WHERE s.tenant_id = NEW.tenant_id AND s.location_id = NEW.location_id;
  IF NOT COALESCE(has_row, false) THEN threshold := 10000; END IF;
  IF threshold IS NULL OR NEW.amount_minor_units <= threshold THEN RETURN NEW; END IF;
  -- Who made this revision, as recorded on the revision itself. Support access never alerts.
  SELECT v.version, v.actor_user_id, v.actor_kind INTO revision FROM bm.operation_record_revisions v
   WHERE v.tenant_id = NEW.tenant_id AND v.id = NEW.operation_revision_id;
  IF NOT FOUND OR revision.actor_kind <> 'user' THEN RETURN NEW; END IF;
  SELECT m.id INTO actor_membership FROM bm.tenant_memberships m
   WHERE m.tenant_id = NEW.tenant_id AND m.user_id = revision.actor_user_id AND m.status = 'active' LIMIT 1;
  IF actor_membership IS NULL THEN RETURN NEW; END IF;
  IF revision.version > 1 THEN
    EXECUTE format('SELECT t.amount_minor_units FROM bm.%I t JOIN bm.operation_record_revisions v
        ON v.tenant_id = t.tenant_id AND v.id = t.operation_revision_id
      WHERE t.tenant_id = $1 AND t.operation_record_id = $2 AND v.version = $3', TG_TABLE_NAME)
      INTO previous_amount USING NEW.tenant_id, NEW.operation_record_id, revision.version - 1;
    IF previous_amount IS NOT NULL AND previous_amount > threshold THEN RETURN NEW; END IF;
  END IF;
  PERFORM bm.notification_fanout_except(NEW.tenant_id, NEW.location_id, 'cash-over:' || NEW.operation_revision_id::text, NULL,
    'cash_over_limit', CASE TG_TABLE_NAME WHEN 'safe_drop_revisions' THEN 'safe_drop' ELSE 'payout' END,
    NEW.operation_record_id, jsonb_build_object('kind', 'user', 'id', actor_membership), actor_membership);
  RETURN NEW;
END
$function$;
ALTER FUNCTION bm.notify_large_cash_entry() OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.notify_large_cash_entry() FROM PUBLIC, bm_app, bm_worker;
CREATE TRIGGER safe_drop_large_cash_notice AFTER INSERT ON bm.safe_drop_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.notify_large_cash_entry();
CREATE TRIGGER payout_large_cash_notice AFTER INSERT ON bm.payout_revisions
  FOR EACH ROW EXECUTE FUNCTION bm.notify_large_cash_entry();

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
