import { randomUUID } from "node:crypto";
import { createDatabasePool, revokePermission, type DatabasePool } from "@bm/database";

/**
 * A new partner has the owner's access (migration 280). Tests about exact delegated scope start from a partner the
 * owner has restricted: these modules are taken away through the real command, then the test grants what it needs.
 */
const restrictedModules = ["operations", "schedules", "advances", "retention", "sales_categories", "support_grants",
  "payroll", "financial_reports"];

export async function restrictPartner(pool: DatabasePool, input: {
  readonly tenantId: string; readonly ownerUserId: string; readonly membershipId: string;
  /** For a test with its own temporary database: a pool there that can read the grants. */
  readonly inspector?: DatabasePool;
}): Promise<void> {
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (input.inspector === undefined && url === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
  const inspector = input.inspector ?? createDatabasePool(url ?? "");
  try {
    const grants = await inspector.query<{ id: string; version: number }>(
      `SELECT id, version FROM bm.permission_grants
        WHERE tenant_id = $1 AND membership_id = $2 AND revoked_at IS NULL AND feature = ANY ($3::text[])`,
      [input.tenantId, input.membershipId, restrictedModules]);
    if (grants.rows.length !== restrictedModules.length) throw new Error("The new partner did not start with the owner's access.");
    for (const grant of grants.rows) {
      await revokePermission(pool, { tenantId: input.tenantId, actorUserId: input.ownerUserId, grantId: grant.id,
        expectedVersion: grant.version, idempotencyKey: randomUUID() });
    }
  } finally { if (input.inspector === undefined) await inspector.end(); }
}
