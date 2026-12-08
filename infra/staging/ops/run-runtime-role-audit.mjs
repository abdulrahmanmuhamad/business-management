import pg from "pg";
import { auditRuntimeRoles } from "./audit-runtime-roles.mjs";

if (!process.env.OBSERVABILITY_DATABASE_URL) throw new Error("OBSERVABILITY_DATABASE_URL_REQUIRED");
const pool = new pg.Pool({ connectionString: process.env.OBSERVABILITY_DATABASE_URL, max: 1, connectionTimeoutMillis: 5000 });
try {
  const result = await auditRuntimeRoles(pool);
  console.log(`Runtime role safety and FORCE RLS verified read-only (${result.tenantTablesChecked} tenant tables).`);
} catch (error) {
  const codes = ["INVALID_RUNTIME_ROLE_NAME", "RUNTIME_ROLE_MISSING", "UNSAFE_RUNTIME_ROLE", "RUNTIME_MEMBERSHIP_MISSING", "TENANT_TABLE_RLS_UNSAFE"];
  console.error(codes.includes(error.message) ? error.message : "RUNTIME_ROLE_AUDIT_FAILED");
  process.exitCode = 1;
} finally { await pool.end(); }
