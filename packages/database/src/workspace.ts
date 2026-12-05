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

/** FX-05 (migration 236): per-location menu capabilities from the canonical workflow rules. Presentation only. */
export interface NavigationCapabilities { readonly cash_session: boolean; readonly items: readonly { readonly location_id: string; readonly cash: boolean }[] }

export async function readNavigationCapabilities(pool: DatabasePool, sessionId: string, locationIds: readonly string[]): Promise<NavigationCapabilities> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: NavigationCapabilities }>("SELECT bm.navigation_capabilities($1,$2::uuid[]) AS result", [sessionId, [...locationIds]]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Navigation capabilities unavailable.");
    return value;
  });
}

/** FX-08 (migration 238): versioned, server-derived setup readiness per location. */
export interface ReadinessCheck { readonly code: string; readonly state: "ok" | "missing" | "ambiguous" | "redacted"; readonly required: boolean; readonly count?: number }
export interface LocationReadiness {
  readonly location_id: string; readonly location_type: string; readonly version: number; readonly evaluated_at: string;
  readonly status: "draft" | "setup_needed" | "ready"; readonly checks: readonly ReadinessCheck[];
}
export async function readSetupReadiness(pool: DatabasePool, sessionId: string, locationIds: readonly string[]): Promise<{ readonly items: readonly LocationReadiness[] }> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: { items: LocationReadiness[] } }>("SELECT bm.location_setup_readiness($1,$2::uuid[]) AS result", [sessionId, [...locationIds]]);
    return result.rows[0]?.result ?? { items: [] };
  });
}
