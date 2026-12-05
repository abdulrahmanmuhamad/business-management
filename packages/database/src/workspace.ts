import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** FX-04 (migration 235): the signed-in person's own active businesses by name. */
export interface BusinessDirectoryItem { readonly tenant_id: string; readonly name: string; readonly role: "primary_owner" | "partner" | "manager" | "employee" }

export async function readBusinessDirectory(pool: DatabasePool, sessionId: string): Promise<readonly BusinessDirectoryItem[]> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: { items: BusinessDirectoryItem[] } }>("SELECT bm.business_directory($1) AS result", [sessionId]);
    return result.rows[0]?.result.items ?? [];
  });
}

/** Selects a business for the session only while the person's membership there is active (rechecked and locked). */
export async function selectSessionBusiness(pool: DatabasePool, sessionId: string, tenantId: string): Promise<void> {
  await withApplicationTransaction(pool, (client) => client.query("SELECT bm.session_select_business($1,$2)", [sessionId, tenantId]));
}
