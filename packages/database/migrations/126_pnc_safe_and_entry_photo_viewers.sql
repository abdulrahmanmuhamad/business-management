-- Two fixes reported from the stations (owner, 9 Nov 2026).
--
-- 1. PNC could not be used at all. Every PNC Safe drop must name the location's single PNC safe,
--    but nothing in the app creates one, so saving failed with "Safe Drop fields are not semantically
--    valid" (PNC configuration required); the PNC setup and report upload stopped the same way. Now, when
--    the PNC setup is saved, a report is uploaded, or a PNC Safe drop is saved or corrected at a location
--    that has no PNC safe at all, the location's PNC safe is created ("PNC safe", effective from 2000) and
--    used by all of them, so a report's 10 pm-10 pm total is compared with the PNC Safe drops. Locations
--    that already have one or more PNC safes are unchanged (two or more still need the owner to sort out).
--
-- 2. A Safe Drop or Payout photo can be opened by the person who attached it, and by any owner, partner or
--    manager who can view Operations at that location, without the separate report-file permission. Photos
--    on a Payroll payout stay limited to the person who attached them and to owners and partners. Other
--    employees still cannot open someone else's photo.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- 1. The location's PNC safe -------------------------------------------------------------------------
GRANT INSERT ON bm.pnc_machines TO bm_queue_executor;
CREATE POLICY pnc_safe_provision ON bm.pnc_machines FOR INSERT TO bm_queue_executor WITH CHECK (true);

CREATE FUNCTION bm.ensure_pnc_safe(p_tenant uuid, p_location uuid)
RETURNS void
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog AS $function$
BEGIN
  IF p_tenant IS NULL OR p_location IS NULL THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM bm.pnc_machines m WHERE m.tenant_id = p_tenant AND m.location_id = p_location) THEN
    RETURN;
  END IF;
  -- Serialize with other configuration on this location, then look again.
  PERFORM 1 FROM bm.locations l WHERE l.tenant_id = p_tenant AND l.id = p_location FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM bm.pnc_machines m WHERE m.tenant_id = p_tenant AND m.location_id = p_location) THEN
    RETURN;
  END IF;
  INSERT INTO bm.pnc_machines (tenant_id, id, location_id, label, external_reference, active_from, active_until,
                               version, created_at, updated_at)
  VALUES (p_tenant, gen_random_uuid(), p_location, 'PNC safe', NULL, timestamptz '2000-01-01 00:00:00+00', NULL,
          1, statement_timestamp(), statement_timestamp())
  ON CONFLICT (tenant_id, location_id, label) DO NOTHING;
END $function$;
ALTER FUNCTION bm.ensure_pnc_safe(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.ensure_pnc_safe(uuid, uuid) FROM PUBLIC;

DO $patch$
DECLARE f text; original text; anchor text;
BEGIN
  FOREACH f IN ARRAY ARRAY['create_safe_drop', 'correct_safe_drop'] LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = f));
    anchor := 'SELECT * INTO machine_row FROM bm.pnc_single_safe(context.tenant_id,requested_location_id,requested_occurred_at);';
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', f;
    END IF;
    EXECUTE replace(original, anchor,
      'PERFORM bm.ensure_pnc_safe(context.tenant_id,requested_location_id);
    ' || anchor);
  END LOOP;
END $patch$;

-- The PNC setup (site name and safe serial), the source mapping and a report upload use the same safe, so
-- they create it too when the location has none. Reading the settings (no command) changes nothing.
DO $patch$
DECLARE f text; original text; anchor text;
BEGIN
  FOREACH f IN ARRAY ARRAY['pnc_site_settings', 'pnc_configure', 'pnc_capture'] LOOP
    original := pg_get_functiondef((SELECT p.oid FROM pg_proc p WHERE p.pronamespace = 'bm'::regnamespace AND p.proname = f));
    anchor := 'm:=bm.pnc_single_safe(ctx.tenant_id,loc,clock_timestamp());';
    IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
      RAISE EXCEPTION 'Unexpected % definition', f;
    END IF;
    EXECUTE replace(original, anchor, 'PERFORM bm.ensure_pnc_safe(ctx.tenant_id,loc);
    ' || anchor);
  END LOOP;
END $patch$;

-- 2. Who can open a Safe Drop or Payout photo ------------------------------------------------------------
CREATE OR REPLACE FUNCTION bm.get_entry_photo_record(
  requested_session_id uuid, requested_evidence_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog
AS $$
DECLARE context record; evidence bm.evidence_objects%ROWTYPE;
  object bm.evidence_object_versions%ROWTYPE; declaration bm.evidence_intake_declarations%ROWTYPE;
  draft bm.entry_photo_drafts%ROWTYPE; is_author boolean; on_payroll boolean;
BEGIN
  SELECT * INTO context FROM bm.resolve_schedule_session(requested_session_id,NULL);
  IF NOT FOUND OR context.membership_id IS NULL OR context.support_grant_id IS NOT NULL THEN RETURN NULL; END IF;
  SELECT map.* INTO draft FROM bm.entry_photo_drafts AS map
   WHERE map.tenant_id=context.tenant_id AND map.evidence_id=requested_evidence_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT item.* INTO evidence FROM bm.evidence_objects AS item
   WHERE item.tenant_id=context.tenant_id AND item.id=requested_evidence_id
     AND item.purpose='entry_attachment' AND item.sensitivity='operational';
  IF NOT FOUND THEN RETURN NULL; END IF;

  is_author := draft.actor_membership_id=context.membership_id AND draft.created_by_actor_id=context.actor_id;
  IF NOT is_author THEN
    -- Owners, partners and managers who can view Operations at the photo's location.
    IF context.membership_role NOT IN ('primary_owner','partner','manager') OR NOT COALESCE((bm.resolve_operations_authority(
         context.tenant_id, context.actor_id, context.membership_id, context.membership_role, NULL, evidence.location_id,
         'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
      RETURN NULL;
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link
        JOIN bm.payout_revisions payout
          ON payout.tenant_id=link.tenant_id AND payout.operation_revision_id=link.operation_revision_id
       WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id AND payout.purpose='Payroll'
    ) INTO on_payroll;
    IF on_payroll AND context.membership_role NOT IN ('primary_owner','partner') THEN RETURN NULL; END IF;
  END IF;

  SELECT version.* INTO object FROM bm.evidence_object_versions AS version
   WHERE version.tenant_id=evidence.tenant_id AND version.evidence_id=evidence.id
     AND version.object_version=evidence.current_object_version;
  SELECT intake.* INTO declaration FROM bm.evidence_intake_declarations AS intake
   WHERE intake.tenant_id=evidence.tenant_id AND intake.evidence_id=evidence.id;
  RETURN jsonb_build_object(
    'id',evidence.id,'version',evidence.version,'locationId',evidence.location_id,
    'createdBy',evidence.created_by_actor_id,'createdAt',evidence.created_at,
    'status',evidence.status,'sensitivity',evidence.sensitivity,
    'sourceKind',evidence.source_kind,'purpose',evidence.purpose,
    'objectVersion',object.object_version,'filename',object.original_filename,
    'mediaType',object.media_type,'byteSize',object.byte_size::text,
    'sha256',object.checksum_sha256,'storageProvider',object.storage_provider,
    'storageKey',object.storage_key,'providerObjectVersion',object.provider_object_version,
    'declaredFilename',declaration.original_filename,
    'declaredMediaType',declaration.declared_media_type,
    'declaredByteSize',declaration.declared_byte_size,
    'declaredSha256',declaration.declared_checksum_sha256
  );
END
$$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
