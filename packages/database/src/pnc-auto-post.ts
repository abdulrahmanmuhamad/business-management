import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** D-47: per-location switch for posting a PNC report automatically when its total matches the PNC Safe Drops. */
export interface PncAutoPostSetting {
  readonly location_id: string;
  readonly enabled: boolean;
  readonly version: number;
  readonly can_edit: boolean;
}

export interface PncAutoPostEntry {
  readonly report_id: string;
  readonly report_version: number;
  readonly candidate_id: string;
  readonly local_date: string;
  readonly report_identifier: string | null;
  readonly report_total: { readonly currency: string; readonly minor_units: string };
  readonly safe_drop_total_at_post: { readonly currency: string; readonly minor_units: string };
  readonly safe_drop_total_now: { readonly currency: string; readonly minor_units: string };
  readonly still_matches: boolean;
  readonly is_current: boolean;
  readonly posted_at: string;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("PNC auto-post capability unavailable.");
    return row;
  });
}

/** Any active member may read the switch; only owners and partners can change it. */
export function getPncAutoPost(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call<PncAutoPostSetting>(pool, "SELECT bm.get_pnc_auto_post($1,$2) AS result", [input.sessionId, input.locationId]);
}

export function setPncAutoPost(pool: DatabasePool, input: {
  sessionId: string; locationId: string; enabled: boolean; expectedVersion: number;
}) {
  return call<PncAutoPostSetting>(pool, "SELECT bm.set_pnc_auto_post($1,$2,$3,$4) AS result",
    [input.sessionId, input.locationId, input.enabled, input.expectedVersion]);
}

/** Reports posted automatically between two local dates (at most 92 days apart), newest first. */
export function listPncAutoPosts(pool: DatabasePool, input: {
  sessionId: string; locationId: string; fromDate: string; toDate: string;
}) {
  return call<readonly PncAutoPostEntry[]>(pool, "SELECT bm.list_pnc_auto_posts($1,$2,$3::date,$4::date) AS result",
    [input.sessionId, input.locationId, input.fromDate, input.toDate]);
}
