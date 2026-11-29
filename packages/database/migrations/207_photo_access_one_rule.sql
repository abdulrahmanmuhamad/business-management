-- One rule for private photos on every path (post-#227 audit F01, SEC209-04; plan W01).
--
--   Documents listed and served every operations photo to any location manager and to whoever uploaded it, without
--   the payroll or fuel cost/review checks that Fuel and Operations apply. The shared evidence record checked them only
--   for people who did not upload the photo, so a manager who uploaded a cost invoice kept access after being made an
--   employee, and an employee who uploaded an old delivery photo could still open it while it waited for review.
--
--   bm.photo_sensitivity_allows(tenant, actor, evidence) is now the one decision, checked before any uploader shortcut:
--     * fuel cost invoices and old photos waiting for the owner's review (any delivery-photo row, active or cancelled):
--       owners, partners, and managers with Operations access at that location; never the uploader on that basis alone;
--     * photos on a Payroll payout (any revision): owners, partners, managers with payroll view at that location, and
--       the person who attached it (their own entry);
--     * everything else: unchanged (this rule adds no access).
--   Applied to the Documents photo list, counts and file, and to the shared entry-photo record. The web evidence loader
--   applies the session form after every path, including the generic fallback, and before each streamed chunk.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

CREATE FUNCTION bm.photo_sensitivity_allows(t uuid, actor uuid, evidence uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE loc uuid; creator uuid; cost boolean; payroll boolean; m record;
BEGIN
  SELECT e.location_id, e.created_by_actor_id INTO loc, creator FROM bm.evidence_objects e WHERE e.tenant_id = t AND e.id = evidence;
  IF NOT FOUND THEN RETURN false; END IF;
  cost := EXISTS (SELECT 1 FROM bm.fuel_ledger_delivery_photos p WHERE p.tenant_id = t AND p.evidence_id = evidence AND (p.kind = 'cost' OR p.needs_review));
  payroll := EXISTS (SELECT 1 FROM bm.operation_revision_evidence link
      JOIN bm.payout_revisions payout ON payout.tenant_id = link.tenant_id AND payout.operation_revision_id = link.operation_revision_id
     WHERE link.tenant_id = t AND link.evidence_id = evidence AND payout.purpose = 'Payroll');
  IF NOT cost AND NOT payroll THEN RETURN true; END IF;
  SELECT x.id, x.role INTO m FROM bm.tenant_memberships x WHERE x.tenant_id = t AND x.user_id = actor AND x.status = 'active';
  IF NOT FOUND THEN RETURN false; END IF;
  IF cost AND NOT (m.role IN ('primary_owner', 'partner') OR (m.role = 'manager' AND COALESCE((bm.resolve_operations_authority(
       t, actor, m.id, m.role, NULL, loc, 'view', ARRAY['operations.*']::text[], false, statement_timestamp())->>'allowed')::boolean, false))) THEN
    RETURN false;
  END IF;
  IF payroll AND NOT (creator = actor OR m.role IN ('primary_owner', 'partner')
       OR (m.role = 'manager' AND bm.payroll_has_authority(t, actor, m.id, m.role, NULL, loc, 'view'))) THEN
    RETURN false;
  END IF;
  RETURN true;
END $function$;
ALTER FUNCTION bm.photo_sensitivity_allows(uuid, uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.photo_sensitivity_allows(uuid, uuid, uuid) FROM PUBLIC;

-- The same decision for a signed-in session (the web evidence loader). Support sessions have no membership, so they
-- get no payroll or cost photo.
CREATE FUNCTION bm.photo_sensitivity_allows_session(session_id uuid, evidence uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
DECLARE s record;
BEGIN
  SELECT x.selected_tenant_id AS t, x.user_id AS a INTO s FROM bm_auth.sessions x
   WHERE x.id = session_id AND x.selected_tenant_id IS NOT NULL AND statement_timestamp() < x.expires_at;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN bm.photo_sensitivity_allows(s.t, s.a, evidence);
END $function$;
ALTER FUNCTION bm.photo_sensitivity_allows_session(uuid, uuid) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.photo_sensitivity_allows_session(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION bm.photo_sensitivity_allows_session(uuid, uuid) TO bm_app;

DO $patch$
DECLARE spec text[]; specs text[][] := ARRAY[
  ARRAY['bm.doc_ops_list(uuid,uuid,text)', '4',
        '(ctx.level >= 1 OR p.added_by = ctx.actor_id)',
        '(ctx.level >= 1 OR p.added_by = ctx.actor_id) AND bm.photo_sensitivity_allows(ctx.tenant_id, ctx.actor_id, p.evidence_id)'],
  ARRAY['bm.doc_ops_list(uuid,uuid,text)', '1',
        'WHERE ctx.level >= 1 OR p.added_by = ctx.actor_id GROUP BY p.section',
        'WHERE (ctx.level >= 1 OR p.added_by = ctx.actor_id) AND bm.photo_sensitivity_allows(ctx.tenant_id, ctx.actor_id, p.evidence_id) GROUP BY p.section'],
  ARRAY['bm.doc_ops_file(uuid,uuid,uuid)', '1',
        'AND (ctx.level >= 1 OR x.added_by = ctx.actor_id) LIMIT 1;',
        'AND (ctx.level >= 1 OR x.added_by = ctx.actor_id) AND bm.photo_sensitivity_allows(ctx.tenant_id, ctx.actor_id, x.evidence_id) LIMIT 1;'],
  ARRAY['bm.get_entry_photo_record(uuid,uuid)', '1',
        '  is_author := draft.actor_membership_id=context.membership_id AND draft.created_by_actor_id=context.actor_id;',
        '  -- Post-#227 audit F01: payroll and fuel cost/review restrictions apply before the uploader shortcut.' || chr(10) ||
        '  IF NOT bm.photo_sensitivity_allows(context.tenant_id, context.actor_id, evidence.id) THEN RETURN NULL; END IF;' || chr(10) ||
        '  is_author := draft.actor_membership_id=context.membership_id AND draft.created_by_actor_id=context.actor_id;']];
  fn text; body text;
BEGIN
  FOREACH spec SLICE 1 IN ARRAY specs LOOP
    fn := spec[1];
    body := pg_get_functiondef(fn::regprocedure);
    IF (length(body) - length(replace(body, spec[3], ''))) / length(spec[3]) <> spec[2]::integer THEN
      RAISE EXCEPTION 'Unexpected % definition: %', fn, spec[3];
    END IF;
    EXECUTE replace(body, spec[3], spec[4]);
    EXECUTE format('ALTER FUNCTION %s OWNER TO bm_queue_executor', fn);
  END LOOP;
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
