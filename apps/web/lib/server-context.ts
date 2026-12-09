import { createDatabasePool, resolvePolicyContext, type AuthenticatedPolicyContext } from "@bm/database";
import { headers } from "next/headers";
import { auth } from "./auth";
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

// PR 5: a page asks for several things at once (Home sends about nine reads together). Requests for the same person
// and business that arrive while one policy check is still running share that check's answer. Nothing is kept
// after it finishes, so the next request checks again; the database checks every read on its own as well.
const inFlight = new Map<string, Promise<AuthenticatedPolicyContext>>();
function sharedPolicy(pool: ReturnType<typeof policyPool>, userId: string, selectedTenantId?: string, supportGrantId?: string) {
  const key = `${userId}|${selectedTenantId ?? ""}|${supportGrantId ?? ""}`;
  const running = inFlight.get(key);
  if (running !== undefined) return running;
  const started = resolvePolicyContext(pool, userId, {
    ...(selectedTenantId === undefined ? {} : { selectedTenantId }),
    ...(supportGrantId === undefined ? {} : { supportGrantId })
  }).finally(() => { if (inFlight.get(key) === started) inFlight.delete(key); });
  inFlight.set(key, started);
  return started;
}

/** Streaming route callbacks retain the original server Request headers so
 * each fresh session/policy check also works after Next's request store closes.
 * This carries credentials, never a previously accepted authorization result.
 */
export async function authenticatedContext(requestHeaders?: Headers): Promise<{
  readonly session: NonNullable<Awaited<ReturnType<typeof auth.api.getSession>>>;
  readonly policy: AuthenticatedPolicyContext;
} | null> {
  const session = await auth.api.getSession({ headers: requestHeaders ?? await headers() });
  if (session === null || !isSessionValidAt(new Date(session.session.expiresAt), new Date())) return null;
  try {
    const selectedTenantId = typeof session.session.selectedTenantId === "string"
      ? session.session.selectedTenantId : undefined;
    const supportGrantId = typeof session.session.selectedSupportGrantId === "string"
      ? session.session.selectedSupportGrantId : undefined;
    const pool = policyPool();
    const policy = await sharedPolicy(pool, session.user.id, selectedTenantId, supportGrantId);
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
