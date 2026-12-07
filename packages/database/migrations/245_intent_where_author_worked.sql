-- FX-07 (owner, 7 Dec 2026): a save is never sent without its recovery record. Until now an author whose draft/intent
-- scope was narrower than the write's own rule (an own-entry correction or cancellation after leaving a location) got
-- "recorded: false" and the save went out unprotected (D-UX-29). Those own-entry kinds may now keep their record at a
-- location where the author has worked (any assignment there, past or present): the record holds only the author's own
-- command, it is listed only to the author, and the write's own route still decides on every send. Every other form keeps
-- the current-authority rule. Anything outside it is refused, and the app does not send the save. Append-only.

GRANT CREATE ON SCHEMA bm TO bm_queue_executor;

-- Where the author may keep a recovery record of this form: where they may work now, or, for corrections and
-- cancellations of their own entries, where they have worked.
CREATE FUNCTION bm.intent_location_allowed(t uuid, membership uuid, member_role text, loc uuid, kind text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $function$
  SELECT bm.draft_location_allowed(t, membership, member_role, loc)
      OR (kind IN ('operations.correction', 'operations.cancellation', 'hours.time-log') AND EXISTS (
            SELECT 1 FROM bm.employee_location_assignments a
             WHERE a.tenant_id = t AND a.employee_membership_id = membership AND a.location_id = loc))
$function$;
ALTER FUNCTION bm.intent_location_allowed(uuid, uuid, text, uuid, text) OWNER TO bm_queue_executor;
REVOKE ALL ON FUNCTION bm.intent_location_allowed(uuid, uuid, text, uuid, text) FROM PUBLIC;

DO $patch$
DECLARE def text;
BEGIN
  def := pg_get_functiondef('bm.submission_intent_prepare(uuid,uuid,text,text,text,jsonb,text,boolean)'::regprocedure);
  IF position('bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc)' IN def) = 0 THEN RAISE EXCEPTION 'prepare anchor missing'; END IF;
  EXECUTE replace(def, 'bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, loc)', 'bm.intent_location_allowed(a.tenant_id, a.membership_id, a.role, loc, kind)');
  def := pg_get_functiondef('bm.submission_intents_open(uuid)'::regprocedure);
  IF position('bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, i.location_id)' IN def) = 0 THEN RAISE EXCEPTION 'open anchor missing'; END IF;
  EXECUTE replace(def, 'bm.draft_location_allowed(a.tenant_id, a.membership_id, a.role, i.location_id)', 'bm.intent_location_allowed(a.tenant_id, a.membership_id, a.role, i.location_id, i.form_kind)');
END $patch$;

REVOKE CREATE ON SCHEMA bm FROM bm_queue_executor;
