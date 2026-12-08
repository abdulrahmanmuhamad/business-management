import test from "node:test";
import assert from "node:assert/strict";
import { auditRuntimeRoles } from "../../infra/staging/ops/audit-runtime-roles.mjs";

const row = (root, principal = root) => ({ root, principal, rolsuper: false, rolbypassrls: false, rolcreatedb: false,
  rolcreaterole: false, rolreplication: false, rolcanlogin: root === principal, admin_option: false,
  database_owner: false, schema_owner: false, relation_owner: false, schema_create: false });
const safe = () => [row("bm_web_runtime"), row("bm_web_runtime", "bm_app"), row("bm_worker_runtime"),
  row("bm_worker_runtime", "bm_worker"), row("bm_observer")];
const client = (rows = safe(), unsafe = 0) => ({ query: async sql => ({ rows: sql.startsWith("WITH RECURSIVE") ? rows : [{ checked: 200, unsafe }] }) });

test("catalog audit accepts the narrow web/worker and read-only observer graph", async () => {
  assert.deepEqual(await auditRuntimeRoles(client()), { format: "bm-runtime-role-audit-v1", roles: ["bm_web_runtime", "bm_worker_runtime", "bm_observer"], tenantTablesChecked: 200, unsafe: false });
});
test("every dangerous attribute and object-ownership route fails closed", async () => {
  for (const flag of ["rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication", "admin_option", "database_owner", "schema_owner", "relation_owner", "schema_create"]) {
    const rows = safe(); rows[0][flag] = true; await assert.rejects(auditRuntimeRoles(client(rows)), /UNSAFE_RUNTIME_ROLE/u, flag);
  }
});
test("transitive unexpected membership and grant admin cannot widen a runtime", async () => {
  for (const principal of ["bm_migrator", "bm_queue_executor", "pg_read_all_data", "pg_write_all_data", "bm_worker"]) {
    await assert.rejects(auditRuntimeRoles(client([...safe(), row("bm_web_runtime", principal)])), /UNSAFE_RUNTIME_ROLE/u);
  }
  const rows = safe(); rows[1].rolcanlogin = true;
  await assert.rejects(auditRuntimeRoles(client(rows)), /UNSAFE_RUNTIME_ROLE/u);
});
test("missing role, missing canonical membership and disabled tenant RLS are rejected", async () => {
  await assert.rejects(auditRuntimeRoles(client(safe().filter(item => item.root !== "bm_observer"))), /RUNTIME_ROLE_MISSING/u);
  await assert.rejects(auditRuntimeRoles(client(safe().filter(item => item.principal !== "bm_app"))), /RUNTIME_MEMBERSHIP_MISSING/u);
  await assert.rejects(auditRuntimeRoles(client(safe(), 1)), /TENANT_TABLE_RLS_UNSAFE/u);
});
