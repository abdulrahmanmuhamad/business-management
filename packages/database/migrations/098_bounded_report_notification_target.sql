-- Bind the immutable report target before evaluating recipient authority.
-- With stale/small-table statistics the former join could evaluate permission
-- predicates for unrelated series. No result, permission predicate, public
-- capability, ownership, ACL or persisted business fact is changed.
DO $migration$
DECLARE original text; definition text; first_position integer; next_position integer; branch text;
BEGIN
 original:=pg_get_functiondef('bm.notification_allowed(bm.notification_inbox)'::regprocedure);
 first_position:=position(' IF n.kind=''report_revision'' THEN' IN original);
 next_position:=position(' IF n.kind=''advance'' THEN' IN original);
 IF first_position=0 OR next_position<=first_position THEN
  RAISE EXCEPTION 'Unexpected report notification definition';
 END IF;
 branch:=substring(original FROM first_position FOR next_position-first_position);
 IF position('RETURN EXISTS(SELECT 1 FROM bm.reporting_revisions' IN branch)=0
  OR position('metadata_policy_version=2' IN branch)=0
  OR (length(branch)-length(replace(branch,'bm.reporting_feature_allowed','')))/length('bm.reporting_feature_allowed')<>4 THEN
  RAISE EXCEPTION 'Unexpected report notification authority predicates';
 END IF;
 definition:=left(original,first_position-1)||$body$ IF n.kind='report_revision' THEN
  SELECT rr.metadata_policy_version,s.scope,s.command INTO r
   FROM bm.reporting_revisions rr JOIN bm.reporting_series s ON s.tenant_id=rr.tenant_id AND s.id=rr.series_id
   WHERE rr.tenant_id=n.tenant_id AND rr.id=n.target_id;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (r.metadata_policy_version=2 OR NOT EXISTS(SELECT 1 FROM jsonb_each(r.scope) x WHERE NOT (x.value->>'payroll')::boolean)) IS NOT TRUE THEN RETURN false; END IF;
  RETURN NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(r.command->'location_ids') loc
    WHERE NOT bm.location_active_at(n.tenant_id,loc::uuid,statement_timestamp())
    OR NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'financial_reports','view',ARRAY['reports.*'])
    OR NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'operations','view',ARRAY['operations.*'])
    OR (r.scope->loc->>'payroll')::boolean AND NOT (bm.payout_payroll_private_authorized(n.tenant_id,m.user_id,m.id,m.role,NULL,loc::uuid) AND bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'payroll','view',ARRAY['payroll.*']))
    OR (r.scope->loc->>'sales')::boolean AND NOT bm.reporting_feature_allowed(n.tenant_id,m.id,loc::uuid,'sales_categories','view',ARRAY['operations.*']));
 END IF;
$body$||substring(original FROM next_position);
 EXECUTE definition;
END
$migration$;
