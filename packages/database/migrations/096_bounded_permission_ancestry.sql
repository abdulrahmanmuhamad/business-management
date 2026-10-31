-- Bound graph traversal to the subject and every possible delegating ancestor.
-- This only removes unrelated branches. Role, action, field, location, time,
-- support and authority-path predicates remain byte-identical. UNION on member
-- IDs terminates even for a malformed cycle. No permission result is cached.
-- No public capability, ownership or ACL is added or changed.
DO $migration$
DECLARE spec record; definition text; original text; predicate text; bound text;
BEGIN
 FOR spec IN SELECT * FROM (VALUES
  ('bm.resolve_operations_authority(uuid,uuid,uuid,text,uuid,uuid,text,text[],boolean,timestamptz)',
   'resolved_tenant_id','resolved_membership_id','permission'),
  ('bm.reporting_feature_allowed(uuid,uuid,uuid,text,text,text[])','tenant','member','p'),
  ('bm.notification_feature_allowed(uuid,uuid,uuid,text,text[])','tenant','member','p'),
  ('bm.payout_payroll_private_authorized(uuid,uuid,uuid,text,uuid,uuid)',
   'context_tenant_id','context_membership_id','permission')
 ) AS v(signature,tenant_argument,member_argument,table_alias)
 LOOP
  original:=pg_get_functiondef(spec.signature::regprocedure);
  IF position('WITH RECURSIVE ' IN original)=0 OR position('relevant_membership' IN original)>0 THEN
   RAISE EXCEPTION 'Unexpected permission graph definition: %',spec.signature;
  END IF;
  bound:=format('WITH RECURSIVE relevant_membership(id) AS (
 SELECT %s::uuid
 UNION
 SELECT link.granted_by_membership_id FROM bm.permission_grants link
 JOIN relevant_membership child ON child.id=link.membership_id
 WHERE link.tenant_id=%s AND link.granted_by_membership_id IS NOT NULL
), ',spec.member_argument,spec.tenant_argument);
  definition:=replace(original,'WITH RECURSIVE ',bound);
  predicate:=format('%s.tenant_id=%s',spec.table_alias,spec.tenant_argument);
  IF position(predicate IN definition)=0 THEN
   predicate:=format('%s.tenant_id = %s',spec.table_alias,spec.tenant_argument);
  END IF;
  IF position(predicate IN definition)=0 THEN
   RAISE EXCEPTION 'Missing tenant-bound candidate: %',spec.signature;
  END IF;
  definition:=replace(definition,predicate,predicate||format(
   ' AND %s.membership_id IN (SELECT id FROM relevant_membership)',spec.table_alias));
  EXECUTE definition;
 END LOOP;
END
$migration$;
