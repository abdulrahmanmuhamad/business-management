-- One photo sensitivity decision for accountants and for support, too (post-#240 audit CP02 and CP08; plan R02).
--
-- CP02: bm.accountant_photo let an accountant open a photo through an allowed record (a Vendor or Owner expense
-- payout, or a fuel delivery) without asking whether the same photo is also on a Payroll payout. One image filed on
-- Payroll and on a Vendor payout was readable by an accountant whose Employee pay area is off. Now, before any
-- record gives access:
--   * a photo on any Payroll payout revision (current, historical or cancelled) needs the accountant's pay area;
--   * a fuel photo still waiting for the owner's review (migration 207) is not shown to accountants.
-- The same decision filters the photo lists of the accountant's Payouts and Fuel pages, which plan the package and
-- the month copies (built through the same pages), so a hidden photo is neither listed nor downloadable.
--
-- CP08: migration 207's session decision needed a business membership, so a support administrator with an
-- owner-approved grant that covers the photo was refused it. A support session is now judged by its selected grant
-- alone (bm.resolve_operations_authority with that grant: approved, in its window, at that location, for the fields):
-- payroll photos need the grant's payroll field, fuel cost and review photos its operations.* field. Memberships play
-- no part in support mode, so they cannot widen it.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Whether a photo's other uses keep it from an accountant with these areas.
CREATE FUNCTION bm.accountant_photo_allows(t uuid, areas text[], evidence uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT ('pay' = ANY(areas) OR NOT EXISTS (
            SELECT 1 FROM bm.operation_revision_evidence link
              JOIN bm.payout_revisions payout ON payout.tenant_id = link.tenant_id AND payout.operation_revision_id = link.operation_revision_id
             WHERE link.tenant_id = t AND link.evidence_id = evidence AND payout.purpose = 'Payroll'))
     AND NOT EXISTS (SELECT 1 FROM bm.fuel_ledger_delivery_photos p WHERE p.tenant_id = t AND p.evidence_id = evidence AND p.needs_review)
$function$;
ALTER FUNCTION bm.accountant_photo_allows(uuid, text[], uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.accountant_photo_allows(uuid, text[], uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.accountant_photo_allows(uuid, text[], uuid) TO bm_bootstrap_owner;

-- The photo itself, and the two page lists that offer photos.
DO $patch$
DECLARE spec text[]; body text; n integer;
  specs text[][] := ARRAY[
    ARRAY['bm.accountant_photo(uuid,uuid)', '  IF NOT ok THEN RETURN NULL; END IF;',
          '  IF NOT ok OR NOT bm.accountant_photo_allows(c.tenant_id, c.areas, evidence) THEN RETURN NULL; END IF;'],
    ARRAY['bm.accountant_payouts(uuid,text,date,date)',
          'FROM bm.operation_revision_evidence e WHERE e.tenant_id = c.tenant_id AND e.operation_revision_id = p.revision_id)',
          'FROM bm.operation_revision_evidence e WHERE e.tenant_id = c.tenant_id AND e.operation_revision_id = p.revision_id AND bm.accountant_photo_allows(c.tenant_id, c.areas, e.evidence_id))'],
    ARRAY['bm.accountant_fuel(uuid,text,date,date)', '''photos'', CASE WHEN show_photos THEN x.photos ELSE ''[]''::jsonb END',
          '''photos'', CASE WHEN show_photos THEN (SELECT COALESCE(jsonb_agg(v ORDER BY o), ''[]'') FROM jsonb_array_elements(x.photos) WITH ORDINALITY j(v, o) WHERE bm.accountant_photo_allows(c.tenant_id, c.areas, (v #>> ''{}'')::uuid)) ELSE ''[]''::jsonb END']];
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    body := pg_get_functiondef(spec[1]::regprocedure);
    n := (length(body) - length(replace(body, spec[2], ''))) / length(spec[2]);
    IF n <> 1 THEN RAISE EXCEPTION '% anchor found % times', spec[1], n; END IF;
    EXECUTE replace(body, spec[2], spec[3]);
  END LOOP;
END $patch$;

-- A support session is judged by the grant it selected, never by memberships.
CREATE FUNCTION bm.photo_sensitivity_allows_support(t uuid, actor uuid, grant_id uuid, evidence uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE loc uuid; cost boolean; payroll boolean;
BEGIN
  SELECT e.location_id INTO loc FROM bm.evidence_objects e WHERE e.tenant_id = t AND e.id = evidence;
  IF NOT FOUND THEN RETURN false; END IF;
  cost := EXISTS (SELECT 1 FROM bm.fuel_ledger_delivery_photos p WHERE p.tenant_id = t AND p.evidence_id = evidence AND (p.kind = 'cost' OR p.needs_review));
  payroll := EXISTS (SELECT 1 FROM bm.operation_revision_evidence link
      JOIN bm.payout_revisions payout ON payout.tenant_id = link.tenant_id AND payout.operation_revision_id = link.operation_revision_id
     WHERE link.tenant_id = t AND link.evidence_id = evidence AND payout.purpose = 'Payroll');
  IF NOT cost AND NOT payroll THEN RETURN true; END IF;
  IF cost AND NOT COALESCE((bm.resolve_operations_authority(t, actor, NULL, NULL, grant_id, loc, 'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
    RETURN false;
  END IF;
  IF payroll AND NOT COALESCE((bm.resolve_operations_authority(t, actor, NULL, NULL, grant_id, loc, 'view', ARRAY['payroll']::text[], false, statement_timestamp())->>'allowed')::boolean, false) THEN
    RETURN false;
  END IF;
  RETURN true;
END $function$;
ALTER FUNCTION bm.photo_sensitivity_allows_support(uuid, uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.photo_sensitivity_allows_support(uuid, uuid, uuid, uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION bm.photo_sensitivity_allows_session(session_id uuid, evidence uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record;
BEGIN
  SELECT x.selected_tenant_id AS t, x.user_id AS a, x.selected_support_grant_id AS g INTO s FROM bm_auth.sessions x
   WHERE x.id = session_id AND x.selected_tenant_id IS NOT NULL AND statement_timestamp() < x.expires_at;
  IF NOT FOUND THEN RETURN false; END IF;
  IF s.g IS NOT NULL THEN RETURN bm.photo_sensitivity_allows_support(s.t, s.a, s.g, evidence); END IF;
  RETURN bm.photo_sensitivity_allows(s.t, s.a, evidence);
END $function$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
