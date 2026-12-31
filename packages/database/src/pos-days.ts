import { withApplicationTransaction, withWorkerTransaction, type DatabasePool, type TenantClient } from "./pool.js";
import { entryForPerson } from "./virtual-employees.js";

/**
 * POS day reports and tills (owner, 18 Nov 2026, migration 160). Amounts are whole cents; gallons are text
 * with up to three decimals. A till's short_over is signed: over is positive, short is negative.
 */
export type PosGrade = "regular" | "mid" | "premium" | "diesel" | "not_fuel";
export interface PosGradeLine { readonly name: string; readonly grade: PosGrade; readonly gallons: string | null; readonly cents: number | null }
export interface PosDayValues {
  readonly total_sales: number | null; readonly fuel_sales: number | null; readonly merch_sales: number | null;
  readonly taxes: number | null; readonly discounts: number | null; readonly payment_out: number | null;
  readonly grades: readonly PosGradeLine[];
}
export interface PosTillValues {
  readonly sales: number | null; readonly tax: number | null; readonly total_sales: number | null;
  readonly fuel_sales: number | null; readonly merch_sales: number | null; readonly short_over: number | null;
}
export type PosValues = PosDayValues | PosTillValues;
export interface PosDoc {
  readonly id: string; readonly version: number; readonly kind: "day" | "till"; readonly business_date: string;
  readonly shift_position: number | null; readonly shift_label: string | null; readonly register_no: number | null;
  readonly state: "reading" | "read" | "unreadable" | "slow"; readonly problem: "wrong_paper" | "unreadable" | "reader" | null;
  readonly review: "open" | "saved" | "flagged" | "fixed"; readonly not_used: boolean; readonly mine: boolean;
  readonly submitted_by: string; readonly submitted_at: string;
  /** Only for the person who sent it, managers and owners (and the day report's sender). */
  readonly values?: PosValues | null; readonly read_values?: PosValues | null; readonly fixed?: boolean;
  readonly fixed_by?: string | null; readonly fixed_at?: string | null; readonly flag_note?: string | null; readonly fix_note?: string | null;
  readonly reviewed_by?: string | null; readonly reviewed_at?: string | null;
  readonly paper_date?: string | null; readonly period?: string | null; readonly photos?: readonly string[];
  readonly current?: boolean; readonly ops_payment_out?: number | null;
  /** A new scan of an accepted report: "pending" until a manager or owner uses it or keeps the old one. */
  readonly candidate?: "pending" | "used" | "kept_old" | "replaced" | null;
  /** The server's rule for "this report counts": saved after reading, or fixed. Use it for every label and total. */
  readonly accepted?: boolean;
  readonly decided_by?: string | null; readonly decided_at?: string | null; readonly decide_note?: string | null;
  /** True when the viewer may not see "Payment out" (it adds payroll): the figure is null and must not be shown. */
  readonly payment_out_hidden?: boolean;
}
export interface PosRegister { readonly shift_position: number; readonly register_no: number; readonly pos_number: string | null; readonly required: boolean }
export interface PosShift { readonly position: number; readonly label: string; readonly start: string; readonly end: string; readonly sends_day?: boolean }
export interface PosPage {
  readonly manage: boolean; readonly role: string; readonly today: string; readonly date: string;
  readonly till_on: boolean; readonly alert_minor_units: number | null; readonly can_day: boolean;
  readonly day: PosDoc | null; readonly ops_payment_out: number | null;
  readonly live_shift: { readonly business_date: string; readonly position: number; readonly label: string; readonly starts_at: string; readonly ends_at: string; readonly sends_day: boolean } | null; readonly next_shift?: string | null;
  readonly shifts: readonly PosShift[]; readonly registers: readonly PosRegister[]; readonly till_date: string;
  readonly tills: readonly PosDoc[]; readonly my_tills: readonly PosDoc[];
  /** New scans waiting for review: the date's day report, the till date's tills, and (managers, owners) the store's list. */
  readonly day_pending: PosDoc | null; readonly tills_pending: readonly PosDoc[]; readonly waiting: readonly PosWaiting[];
}
export interface PosWaiting {
  readonly id: string; readonly kind: "day" | "till"; readonly business_date: string; readonly shift_label: string | null;
  readonly register_no: number | null; readonly submitted_by: string; readonly submitted_at: string;
}
export interface PosSetup {
  readonly can_edit: boolean; readonly till_on: boolean; readonly alert_minor_units: number | null; readonly version: number;
  readonly shifts: readonly PosShift[]; readonly registers: readonly PosRegister[];
  readonly fuel_names: readonly { readonly printed: string; readonly grade: PosGrade }[];
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[], before?: (client: TenantClient) => Promise<void>): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    await before?.(client);
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("POS unavailable.");
    return row;
  });
}
type Place = { readonly sessionId: string; readonly locationId: string };

export const readPosPage = (pool: DatabasePool, input: Place & { readonly date: string }) =>
  call<PosPage>(pool, "SELECT bm.pos_page($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.date]);
export const readPosDoc = (pool: DatabasePool, input: Place & { readonly docId: string }) =>
  call<PosDoc>(pool, "SELECT bm.pos_doc_read($1,$2,$3) AS result", [input.sessionId, input.locationId, input.docId]);
export const submitPosDoc = (pool: DatabasePool, input: Place & { readonly key: string; /** The virtual employee it is for (migration 291). */ readonly forEmployee?: string | undefined; readonly command: {
  readonly kind: "day" | "till"; readonly business_date: string; readonly shift_position?: number | null; readonly register_no?: number | null;
  readonly photos: readonly string[]; readonly not_used?: boolean;
} }) => call<PosDoc>(pool, "SELECT bm.pos_doc_submit($1,$2,$3::jsonb,$4) AS result",
  [input.sessionId, input.locationId, JSON.stringify(input.command), input.key], (client) => entryForPerson(client, input));
export const reviewPosDoc = (pool: DatabasePool, input: Place & { readonly docId: string; readonly action: "save" | "flag"; readonly note: string | null; readonly expectedVersion: number }) =>
  call<PosDoc>(pool, "SELECT bm.pos_doc_review($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.locationId, input.docId, input.action, input.note, input.expectedVersion]);
/** "Use the new scan" (use) or "Keep the one in use" (keep): managers and owners, on a pending scan. */
export const decidePosDoc = (pool: DatabasePool, input: Place & { readonly docId: string; readonly action: "use" | "keep"; readonly note: string | null; readonly expectedVersion: number }) =>
  call<PosDoc>(pool, "SELECT bm.pos_doc_decide($1,$2,$3,$4,$5,$6) AS result",
    [input.sessionId, input.locationId, input.docId, input.action, input.note, input.expectedVersion]);
export const fixPosDoc = (pool: DatabasePool, input: Place & { readonly docId: string; readonly values: PosValues; readonly expectedVersion: number; readonly note?: string | null }) =>
  call<PosDoc>(pool, "SELECT bm.pos_doc_fix($1,$2,$3,$4::jsonb,$5,$6) AS result",
    [input.sessionId, input.locationId, input.docId, JSON.stringify(input.values), input.expectedVersion, input.note ?? null]);
export const readPosSetup = (pool: DatabasePool, input: Place) =>
  call<PosSetup>(pool, "SELECT bm.pos_setup_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const savePosSetup = (pool: DatabasePool, input: Place & { readonly command: {
  readonly expected_version: number; readonly till_on: boolean; readonly alert_minor_units: number | null; readonly registers: readonly PosRegister[];
} }) => call<PosSetup>(pool, "SELECT bm.pos_setup_save($1,$2,$3::jsonb) AS result", [input.sessionId, input.locationId, JSON.stringify(input.command)]);
export const savePosFuelNames = (pool: DatabasePool, input: Place & { readonly names: readonly { readonly printed: string; readonly grade: PosGrade }[] }) =>
  call<PosSetup>(pool, "SELECT bm.pos_fuel_names_save($1,$2,$3::jsonb) AS result", [input.sessionId, input.locationId, JSON.stringify({ names: input.names })]);
export async function posTillOn(pool: DatabasePool, input: Place): Promise<boolean> {
  return withApplicationTransaction(pool, async (client) =>
    (await client.query<{ result: boolean }>("SELECT bm.pos_till_on_for($1,$2) AS result", [input.sessionId, input.locationId])).rows[0]?.result === true);
}

// Worker side: claim a report to read, then settle what the reader returned (or that it could not answer).
export interface PosReadPhoto {
  readonly evidence_id: string; readonly evidence_version: number; readonly storage_key: string; readonly media_type: string;
  readonly checksum_sha256: string; readonly byte_size: string; readonly provider_object_version: string | null;
}
export type PosReadClaim = { readonly status: "idle" } | {
  readonly status: "claimed"; readonly doc_id: string; readonly tenant_id: string; readonly token: string; readonly kind: "day" | "till";
  readonly business_date: string; readonly photos: readonly PosReadPhoto[]; readonly fuel_names: readonly { readonly printed: string; readonly grade: PosGrade }[];
};
export interface PosReading {
  readonly ok: boolean; readonly problem: "wrong_paper" | "unreadable" | null;
  readonly values: PosValues | null; readonly paper_date: string | null; readonly period: string | null;
}
async function worker<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: T }>(sql, [...values])).rows[0]?.result;
    if (row === undefined || row === null) throw new Error("POS reading unavailable.");
    return row;
  });
}
export const claimPosReading = (pool: DatabasePool, leaseSeconds = 90) =>
  worker<PosReadClaim>(pool, "SELECT bm.pos_read_claim($1) AS result", [leaseSeconds]);
export const settlePosReading = (pool: DatabasePool, docId: string, token: string, reading: PosReading) =>
  worker<{ readonly status: string }>(pool, "SELECT bm.pos_read_settle($1,$2,$3::jsonb) AS result", [docId, token, JSON.stringify(reading)]);
export const failPosReading = (pool: DatabasePool, docId: string, token: string) =>
  worker<{ readonly status: string }>(pool, "SELECT bm.pos_read_fail($1,$2) AS result", [docId, token]);

/** The checked day report's gallons per grade, rounded to whole gallons (.5 or more up). Migration 161. */
export interface PosDayGallons { readonly report: boolean; readonly doc_id?: string; readonly gallons: Partial<Record<"regular" | "mid" | "premium" | "diesel", number>>; readonly exact?: Partial<Record<"regular" | "mid" | "premium" | "diesel", string>> }
export const readPosDayGallons = (pool: DatabasePool, input: Place & { readonly date: string }) =>
  call<PosDayGallons>(pool, "SELECT bm.pos_day_gallons($1,$2,$3::date) AS result", [input.sessionId, input.locationId, input.date]);

/** Day reports and tills of a period, for the dashboard and the reports (migration 162). */
export interface PosRangeDay { readonly id: string; readonly date: string; readonly state: PosDoc["state"]; readonly review: PosDoc["review"]; readonly values: PosDayValues | null; readonly submitted_by: string; readonly flag_note: string | null; readonly accepted: boolean }
export interface PosRangeTill {
  readonly id: string; readonly date: string; readonly shift_position: number; readonly shift_label: string | null; readonly register_no: number; readonly pos_number: string | null;
  readonly person: string; readonly state: PosDoc["state"]; readonly review: PosDoc["review"]; readonly not_used: boolean; readonly values: PosTillValues | null;
  readonly accepted: boolean;
}
/** A new scan of an accepted report, waiting for a manager or owner (managers and owners only). */
export interface PosRangeWaiting { readonly id: string; readonly kind: "day" | "till"; readonly date: string; readonly shift_label: string | null; readonly register_no: number | null; readonly person: string; readonly state: PosDoc["state"] }
export interface PosRange { readonly pay_ok: boolean; readonly manage: boolean; readonly today: string; readonly alert_minor_units: number | null; readonly days: readonly PosRangeDay[]; readonly tills: readonly PosRangeTill[]; readonly waiting: readonly PosRangeWaiting[] }
export const readPosRange = (pool: DatabasePool, input: Place & { readonly from: string; readonly through: string }) =>
  call<PosRange>(pool, "SELECT bm.pos_range($1,$2,$3::date,$4::date) AS result", [input.sessionId, input.locationId, input.from, input.through]);

/**
 * "My work" (owner, 23 Nov 2026; Codex DASH-01, migration 180): what the signed-in person still owes on their own
 * published shifts at one store, each task for its own date. No whole-store status and no monthly fuel variance.
 */
export type MyWorkState = "todo" | "reading" | "check" | "sent" | "done";
export interface MyWorkItem {
  readonly key: string; readonly kind: "pos_day" | "pos_till" | "pnc" | "ebt" | "fuel"; readonly date: string;
  readonly shift?: string; readonly register?: number; readonly state: MyWorkState;
  /** Why a report is with a manager, or why a PNC receipt must be sent again. */
  readonly note?: "rescan" | "flagged" | "unreadable" | null;
  readonly due_at: string; readonly phase: "later" | "now" | "ended"; readonly doc_id?: string | null;
  /** Fuel: the grades whose tank closing is not entered yet. */
  readonly missing?: readonly string[];
}
export interface MyWork {
  readonly today: string; readonly timezone: string; readonly as_of: string; readonly location_type: "gas_station" | "restaurant";
  readonly duties: { readonly pos: boolean; readonly pnc: boolean };
  readonly shifts: readonly { readonly id: string; readonly date: string; readonly phase: "later" | "now" | "ended"; readonly label: string; readonly starts_at: string; readonly ends_at: string }[];
  readonly items: readonly MyWorkItem[];
}
export const readMyWork = (pool: DatabasePool, input: Place) =>
  call<MyWork>(pool, "SELECT bm.my_work($1,$2) AS result", [input.sessionId, input.locationId]);

/** While photos are read: only whether each reading finished (PR 5, migration 181). Reports you sent, or any if you manage. */
export const readPosReadStates = (pool: DatabasePool, input: Place & { readonly ids: readonly string[] }) =>
  call<readonly { readonly id: string; readonly read_state: "reading" | "read" | "unreadable"; readonly version: number }[]>(
    pool, "SELECT bm.pos_read_states($1,$2,$3::uuid[]) AS result", [input.sessionId, input.locationId, [...input.ids]]);
