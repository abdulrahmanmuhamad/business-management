/** Read-only catalog audit. Credentials and business rows are never returned.
 * Refuse unsafe existing roles; remediation is an explicit operator decision.
 */
export async function auditRuntimeRoles(client, names = {}, { requireTenantTables = true } = {}) {
  const roles = { web: "bm_web_runtime", worker: "bm_worker_runtime", observer: "bm_observer", ...names };
  if (Object.values(roles).some(name => !/^[a-z][a-z0-9_]{1,62}$/u.test(name))) throw new Error("INVALID_RUNTIME_ROLE_NAME");
  const allowed = new Map([[roles.web, new Set([roles.web, "bm_app"])], [roles.worker, new Set([roles.worker, "bm_worker"])], [roles.observer, new Set([roles.observer])]]);
  const result = await client.query(`WITH RECURSIVE principals AS (
    SELECT r.rolname AS root, r.oid, ARRAY[r.oid] AS path, false AS admin_option
      FROM pg_roles r WHERE r.rolname = ANY($1::text[])
    UNION ALL
    SELECT p.root, m.roleid, p.path || m.roleid, p.admin_option OR m.admin_option
      FROM principals p JOIN pg_auth_members m ON m.member=p.oid WHERE NOT m.roleid=ANY(p.path)
  ) SELECT DISTINCT p.root, r.rolname AS principal, r.rolsuper, r.rolbypassrls, r.rolcreatedb, r.rolcreaterole,
    r.rolreplication, r.rolcanlogin, p.admin_option,
    EXISTS(SELECT 1 FROM pg_database d WHERE d.datname=current_database() AND d.datdba=r.oid) AS database_owner,
    EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname IN ('bm','bm_auth','bm_migrations') AND n.nspowner=r.oid) AS schema_owner,
    EXISTS(SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('bm','bm_auth','bm_migrations') AND c.relowner=r.oid) AS relation_owner,
    EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspname IN ('bm','bm_auth','bm_migrations')
      AND has_schema_privilege(r.oid,n.oid,'CREATE')) AS schema_create
  FROM principals p JOIN pg_roles r ON r.oid=p.oid`, [Object.values(roles)]);
  const roots = new Set(result.rows.map(row => row.root));
  if (Object.values(roles).some(role => !roots.has(role))) throw new Error("RUNTIME_ROLE_MISSING");
  for (const row of result.rows) {
    if (!allowed.get(row.root)?.has(row.principal) || row.admin_option || row.rolsuper || row.rolbypassrls || row.rolcreatedb ||
        row.rolcreaterole || row.rolreplication || row.database_owner || row.schema_owner || row.relation_owner || row.schema_create ||
        (row.principal === row.root ? !row.rolcanlogin : row.rolcanlogin)) throw new Error("UNSAFE_RUNTIME_ROLE");
  }
  if (!result.rows.some(row => row.root === roles.web && row.principal === "bm_app") ||
      !result.rows.some(row => row.root === roles.worker && row.principal === "bm_worker")) throw new Error("RUNTIME_MEMBERSHIP_MISSING");
  if (!requireTenantTables) return { format: "bm-runtime-role-audit-v1", roles: Object.values(roles), tenantTablesChecked: 0, unsafe: false };
  const rls = await client.query(`SELECT count(*)::integer AS checked,
    count(*) FILTER (WHERE NOT c.relrowsecurity OR NOT c.relforcerowsecurity)::integer AS unsafe
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='bm' AND c.relkind IN ('r','p') AND EXISTS (
      SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='tenant_id' AND NOT a.attisdropped)`);
  if (rls.rows[0]?.checked < 1 || rls.rows[0]?.unsafe !== 0) throw new Error("TENANT_TABLE_RLS_UNSAFE");
  return { format: "bm-runtime-role-audit-v1", roles: Object.values(roles), tenantTablesChecked: rls.rows[0].checked, unsafe: false };
}
