import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

// Per-location cash settings (migration 128): the "alert over" amount for Safe Drops and Payouts and
// the names shown for the three Safe Drop categories. Names are display-only.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export interface CashSettings {
  readonly location_id: string;
  /** The store's names for the standard categories, and the categories it added (migration 293). */
  readonly labels: { readonly pnc_safe: string; readonly reg_safe: string; readonly liquid_cash: string; readonly vendor: string; readonly payroll: string; readonly owner_expense: string;
    readonly added: readonly { readonly key: string; readonly kind: "safe_drop" | "payout"; readonly name: string; readonly removed: boolean }[] };
  /** Only returned to people who can edit; null for everyone else. */
  readonly alert_enabled: boolean | null;
  readonly alert_over_minor_units: string | null;
  readonly version: number;
  readonly can_edit: boolean;
}

function id(value: string, label: string): void {
  if (!UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
}

async function settings(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<CashSettings> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: CashSettings | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === null || row === undefined) throw new Error("Cash settings unavailable.");
    return row;
  });
}

/** Any active member may read the category names; only people who can edit also get the alert amount. */
export function getCashSettings(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  return settings(pool, "SELECT bm.get_location_cash_settings($1,$2) AS result", [input.sessionId, input.locationId]);
}

/** Owners, partners and managers who can edit Operations at the location. A null name means the default. */
export function setCashSettings(pool: DatabasePool, input: {
  sessionId: string; locationId: string; alertOverMinorUnits: string | null;
  pncSafeLabel: string | null; regSafeLabel: string | null; liquidCashLabel: string | null; expectedVersion: number;
}) {
  id(input.sessionId, "sessionId"); id(input.locationId, "locationId");
  return settings(pool, "SELECT bm.set_location_cash_settings($1,$2,$3,$4,$5,$6,$7) AS result", [
    input.sessionId, input.locationId, input.alertOverMinorUnits, input.pncSafeLabel, input.regSafeLabel,
    input.liquidCashLabel, input.expectedVersion
  ]);
}
