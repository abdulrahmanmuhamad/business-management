import { createDatabasePool, resolvePolicyContext, type AuthenticatedPolicyContext } from "@bm/database";
import { headers } from "next/headers";
import { businessAuth } from "./auth";
import { isSessionValidAt } from "./session-validity";

const globalPolicy = globalThis as typeof globalThis & {
  bmPolicyPool?: ReturnType<typeof createDatabasePool>;
};

export function policyPool() {
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("DATABASE_URL is required.");
  globalPolicy.bmPolicyPool ??= createDatabasePool(databaseUrl);
  return globalPolicy.bmPolicyPool;
}

export async function authenticatedContext(): Promise<{
  readonly session: NonNullable<Awaited<ReturnType<ReturnType<typeof businessAuth>["api"]["getSession"]>>>;
  readonly policy: AuthenticatedPolicyContext;
} | null> {
  const requestHeaders = await headers();
  // Next may evaluate dynamic page modules while collecting build metadata.
  // There is no request/session to authenticate in that phase, and opening the
  // Better Auth adapter there produces misleading schema diagnostics.
  if (process.env.NEXT_PHASE === "phase-production-build") return null;
  const session = await businessAuth().api.getSession({ headers: requestHeaders });
  if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) return null;
  try {
    const selectedTenantId = typeof session.session.selectedTenantId === "string"
      ? session.session.selectedTenantId : undefined;
    const supportGrantId = typeof session.session.selectedSupportGrantId === "string"
      ? session.session.selectedSupportGrantId : undefined;
    const pool = policyPool();
    const policy = await resolvePolicyContext(pool, session.user.id, {
      ...(selectedTenantId === undefined ? {} : { selectedTenantId }),
      ...(supportGrantId === undefined ? {} : { supportGrantId })
    });
    if (selectedTenantId === undefined && supportGrantId === undefined && policy.tenantId !== undefined) {
      // A sole active membership is selected by the server policy resolver.
      // Persist that server decision so session-bound Foundation commands see
      // the same authoritative tenant without accepting one from the client.
      const synchronized = await pool.query(
        `UPDATE bm_auth.sessions
            SET selected_tenant_id = $1, updated_at = transaction_timestamp()
          WHERE id = $2 AND user_id = $3
            AND selected_tenant_id IS NULL AND selected_support_grant_id IS NULL
          RETURNING id`,
        [policy.tenantId, session.session.id, session.user.id]
      );
      if (synchronized.rowCount !== 1) {
        // Concurrent server renders can resolve the same sole membership. A
        // second statement sees the winner's committed selection; any deleted
        // session or different tenant/support selection still fails closed.
        const currentSelection = await pool.query(
          `SELECT 1 FROM bm_auth.sessions
            WHERE id = $1 AND user_id = $2
              AND selected_tenant_id = $3 AND selected_support_grant_id IS NULL`,
          [session.session.id, session.user.id, policy.tenantId]
        );
        if (currentSelection.rowCount !== 1) return null;
      }
    }
    return {
      session,
      policy
    };
  } catch {
    return null;
  }
}
