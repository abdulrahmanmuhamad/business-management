-- Phase 1b: the primary owner also gets an in-app notification (inbox) when something is queued
-- for confirmation. The notification kind, authority branch, title and link are added by patching
-- the live definitions (same technique as 098) and asserting each anchor exists exactly once.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

ALTER TABLE bm.notification_inbox DROP CONSTRAINT notification_inbox_kind_check;
ALTER TABLE bm.notification_inbox ADD CONSTRAINT notification_inbox_kind_check CHECK (kind IN (
  'correction','report_revision','pnc_issue','fuel_issue','advance','void_summary','source_failure',
  'schedule_change','import','owner_confirmation'));

DO $patch$
DECLARE original text; definition text;
BEGIN
  -- Recipient authority: only the primary owner, and only while the item is still pending.
  original := pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
  IF (length(original) - length(replace(original, ' IF n.kind=''report_revision'' THEN', ''))) / length(' IF n.kind=''report_revision'' THEN') <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_allowed definition';
  END IF;
  definition := replace(original, ' IF n.kind=''report_revision'' THEN',
    ' IF n.kind=''owner_confirmation'' THEN
  RETURN m.role=''primary_owner'' AND EXISTS(SELECT 1 FROM bm.owner_confirmations c
    WHERE c.tenant_id=n.tenant_id AND c.id=n.target_id AND c.status=''pending'');
 END IF;
 IF n.kind=''report_revision'' THEN');
  EXECUTE definition;

  -- Title.
  original := pg_get_functiondef('bm.notification_project(bm.notification_inbox)'::regprocedure);
  IF position('WHEN ''advance'' THEN ''Private advance update''' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_project definition';
  END IF;
  definition := replace(original, 'WHEN ''advance'' THEN ''Private advance update''',
    'WHEN ''advance'' THEN ''Private advance update'' WHEN ''owner_confirmation'' THEN ''Something is waiting for your confirmation''');
  EXECUTE definition;

  -- Link target.
  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF position('WHEN n.kind=''advance'' THEN ''/pay''' IN original) = 0 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  definition := replace(original, 'WHEN n.kind=''advance'' THEN ''/pay''',
    'WHEN n.kind=''advance'' THEN ''/pay'' WHEN n.kind=''owner_confirmation'' THEN ''/''');
  EXECUTE definition;
END
$patch$;

-- Queue helper now also raises the inbox notice for the owner (same transaction).
CREATE OR REPLACE FUNCTION bm.record_owner_confirmation(
  p_tenant uuid, p_location uuid, p_kind text, p_target_type text, p_target uuid,
  p_subject_membership uuid, p_require_self boolean
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  actor record;
  actor_user uuid := NULLIF(pg_catalog.current_setting('app.actor_id', true), '')::uuid;
  created_id uuid;
BEGIN
  IF actor_user IS NULL THEN RETURN; END IF;
  SELECT m.id, m.role INTO actor FROM bm.tenant_memberships m
   WHERE m.tenant_id = p_tenant AND m.user_id = actor_user AND m.status = 'active' LIMIT 1;
  IF NOT FOUND OR actor.role = 'primary_owner' THEN RETURN; END IF;
  IF p_require_self AND actor.id IS DISTINCT FROM p_subject_membership THEN RETURN; END IF;
  INSERT INTO bm.owner_confirmations
    (tenant_id, location_id, kind, target_type, target_id, actor_membership_id)
  VALUES (p_tenant, p_location, p_kind, p_target_type, p_target, actor.id)
  ON CONFLICT (tenant_id, kind, target_id) DO NOTHING
  RETURNING id INTO created_id;
  IF created_id IS NOT NULL THEN
    PERFORM bm.notification_fanout(p_tenant, p_location, 'owner-confirmation:' || created_id::text, NULL,
      'owner_confirmation', 'owner_confirmation', created_id,
      jsonb_build_object('kind', 'user', 'id', actor.id));
  END IF;
END
$function$;

ALTER FUNCTION bm.record_owner_confirmation(uuid,uuid,text,text,uuid,uuid,boolean) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.record_owner_confirmation(uuid,uuid,text,text,uuid,uuid,boolean) FROM PUBLIC, bm_worker;
REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
