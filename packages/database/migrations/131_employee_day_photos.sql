-- Station fixes C (owner, 12 Nov 2026): employees see the whole day's Safe Drops and Payouts at their location,
-- with photos. An employee who can view Operations at a location may now open the photo on another person's saved
-- Safe Drop or Payout there. Unsaved uploads stay with their uploader; Payroll payout photos stay with the person who
-- attached them, owners and partners. Everything else in the rule is unchanged (migration 126).
-- Also: a Safe Drop or Payout notice now links to that exact entry (...&module=cash&open=<kind>:<id>), so one tap on
-- the notice opens the entry with its photo. Who may open it is still decided when the entry is read.
-- Append-only: earlier migrations are untouched.
GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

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
    -- Owners, partners, managers and (since 12 Nov 2026) employees who can view Operations at the photo's location.
    IF context.membership_role NOT IN ('primary_owner','partner','manager','employee') OR NOT COALESCE((bm.resolve_operations_authority(
         context.tenant_id, context.actor_id, context.membership_id, context.membership_role, NULL, evidence.location_id,
         'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
      RETURN NULL;
    END IF;
    -- An employee sees another person's photo only once it is on a saved Safe Drop or Payout.
    IF context.membership_role = 'employee' AND NOT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id
    ) THEN RETURN NULL; END IF;
    SELECT EXISTS (
      SELECT 1 FROM bm.operation_revision_evidence link
        JOIN bm.payout_revisions payout
          ON payout.tenant_id=link.tenant_id AND payout.operation_revision_id=link.operation_revision_id
       WHERE link.tenant_id=context.tenant_id AND link.evidence_id=evidence.id AND payout.purpose='Payroll'
    ) INTO on_payroll;
    -- Payroll payout photos stay with the person who attached them, owners and partners.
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

-- A Safe Drop or Payout notice links to that exact entry: one tap opens it with its photo.
DO $patch$
DECLARE original text; anchor text := $a$||'&module=cash'));$a$;
BEGIN
  original := pg_get_functiondef('bm.notification_detail(uuid,uuid,boolean)'::regprocedure);
  IF (length(original) - length(replace(original, anchor, ''))) / length(anchor) <> 1 THEN
    RAISE EXCEPTION 'Unexpected notification_detail definition';
  END IF;
  EXECUTE replace(original, anchor, $r$||'&module=cash&open='||n.target_type||':'||n.target_id::text));$r$);
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
