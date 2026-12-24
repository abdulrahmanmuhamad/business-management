import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from "./pool.js";

/**
 * Cash reconciliation and Money transfers (owner, 16 Nov 2026, migration 149). Amounts are cents.
 * 'ones' = 1's and 5's (Liquid Cash drops), 'weekend' = Weekend Safe Drop (Reg Safe drops), 'pnc' = PNC.
 */
export type CashKind = "ones" | "weekend";
export type CashTarget = CashKind | "pnc";
/** Money transfers also start or end at the Owner or a Bank account (migration 151); those are tracking only. */
export type TransferFrom = CashKind | "owner" | "bank";
export type TransferTo = CashTarget | "owner" | "bank";
export interface CashSide { readonly location_id: string | null; readonly location: string | null; readonly type: TransferTo; readonly type_name: string; readonly bank_id?: string | null }
export interface CashMovement {
  readonly id: string; readonly kind: "pickup" | "convert" | "transfer"; readonly side: "out" | "in"; readonly cents: number;
  readonly at: string; readonly on: string; readonly saved_at: string; readonly by: string; readonly auto: boolean; readonly full: boolean;
  readonly note: string | null; readonly photo: string | null; readonly pnc_date: string | null; readonly before: number | null; readonly after: number | null;
  readonly from: CashSide; readonly to: CashSide | null; readonly state: "active" | "undone";
  readonly undone_by: string | null; readonly undone_at: string | null; readonly undo_reason: string | null;
  /** One side is a store this partner does not have (migration 283): it is named "Another store", and only the owner can undo it. */
  readonly other_store?: true;
}
export interface CashBook {
  readonly balance: number; readonly last_pickup: CashMovement | null; readonly drop_count: number;
  readonly drops: readonly { readonly at: string; readonly cents: number; readonly person: string; readonly changed: boolean }[];
  readonly history: readonly CashMovement[];
}
export interface CashPage {
  readonly location_id: string; readonly location: string; readonly timezone: string; readonly owner: boolean; readonly manage?: boolean; readonly today: string;
  readonly setup: { readonly start_date: string; readonly ones_opening: number; readonly weekend_opening: number; readonly weekend_mode: "all" | "sat_sun";
    readonly auto_convert: boolean; readonly version: number; readonly set_by: string; readonly set_at: string } | null;
  readonly next_convert: string; readonly ones: CashBook | null; readonly weekend: CashBook | null;
  readonly managers: readonly { readonly membership_id: string; readonly name: string; readonly on: boolean }[];
}
export interface CashPlace {
  readonly id: string; readonly name: string; readonly timezone: string; readonly today: string; readonly setup: boolean;
  readonly start_date: string | null; readonly ones: number | null; readonly weekend: number | null;
}
export type BankAccountType = "checking" | "savings" | "other";
export interface BankAccount {
  readonly id: string; readonly location_id: string; readonly location: string; readonly bank_name: string; readonly account_type: BankAccountType;
  readonly last4: string; readonly number: string | null; readonly active: boolean;
}
export interface CashTransfers { readonly owner: boolean; readonly places: readonly CashPlace[]; readonly banks: readonly BankAccount[]; readonly transfers: readonly CashMovement[] }
export interface OwedParty { readonly key: string; readonly name: string }
export interface OwedCell { readonly debtor: string; readonly creditor: string; readonly cents: number; readonly transfers: readonly CashMovement[] }
export interface OwedMatrix { readonly parties: readonly OwedParty[]; readonly cells: readonly OwedCell[] }

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T | null }>(sql, [...values]);
    const row = result.rows[0]?.result;
    if (row === undefined || row === null) throw new Error("Cash unavailable.");
    return row;
  });
}
type Session = { readonly sessionId: string };
type Place = Session & { readonly locationId: string };

export const readCash = (pool: DatabasePool, input: Place) =>
  call<CashPage>(pool, "SELECT bm.cash_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const saveCashStart = (pool: DatabasePool, input: Place & { readonly startDate: string; readonly ones: number; readonly weekend: number;
  readonly expectedVersion: number; readonly reason: string | null }) =>
  call<CashPage>(pool, "SELECT bm.cash_setup($1,$2,$3::date,$4,$5,$6,$7) AS result",
    [input.sessionId, input.locationId, input.startDate, input.ones, input.weekend, input.expectedVersion, input.reason]);
export const saveCashWeekendSettings = (pool: DatabasePool, input: Place & { readonly mode: "all" | "sat_sun"; readonly auto: boolean; readonly expectedVersion: number }) =>
  call<CashPage>(pool, "SELECT bm.cash_weekend_settings($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.locationId, input.mode, input.auto, input.expectedVersion]);
export const saveCashManagerAccess = (pool: DatabasePool, input: Place & { readonly membershipId: string; readonly allowed: boolean }) =>
  call<CashPage>(pool, "SELECT bm.cash_manager_access($1,$2,$3,$4) AS result", [input.sessionId, input.locationId, input.membershipId, input.allowed]);
/**
 * The saved answer of a pickup or weekend conversion (migration 215): what was saved, kept with the request. A repeat
 * of the same request gets exactly this back; a request saved before receipts were kept gets provenance "legacy_replay".
 */
export interface CashReceipt {
  readonly status: "saved"; readonly request_id: string; readonly kind?: "pickup" | "convert"; readonly location?: string; readonly money?: CashKind;
  readonly amount_cents?: number; readonly occurred_at?: string; readonly pnc_date?: string; readonly recorded_at?: string;
  readonly provenance?: "legacy_replay"; readonly answered_at?: string;
}
/** Post-#227 audit (FIN-F): the command's saved receipt, plus the cash page read fresh afterwards for the balances. */
const withFreshPage = async (pool: DatabasePool, input: Place, receipt: CashReceipt): Promise<CashPage & { readonly receipt: CashReceipt }> =>
  ({ ...await readCash(pool, input), receipt });
export const recordCashPickup = async (pool: DatabasePool, input: Place & { readonly requestId: string; readonly kind: CashKind; readonly cents: number;
  readonly full: boolean; readonly at: string | null; readonly note: string | null; readonly photo: string | null }) =>
  withFreshPage(pool, input, await call<CashReceipt>(pool, "SELECT bm.cash_pickup($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9) AS result",
    [input.sessionId, input.requestId, input.locationId, input.kind, input.cents, input.full, input.at, input.note, input.photo]));
export const convertCashWeekend = async (pool: DatabasePool, input: Place & { readonly requestId: string; readonly note: string | null }) =>
  withFreshPage(pool, input, await call<CashReceipt>(pool, "SELECT bm.cash_convert($1,$2,$3,$4) AS result", [input.sessionId, input.requestId, input.locationId, input.note]));
export const undoCashMovement = (pool: DatabasePool, input: Session & { readonly movementId: string; readonly reason: string }) =>
  call<{ status: "undone"; id: string }>(pool, "SELECT bm.cash_undo($1,$2,$3) AS result", [input.sessionId, input.movementId, input.reason]);
export const readCashTransfers = (pool: DatabasePool, input: Session & { readonly from: string; readonly to: string; readonly cancelled: boolean }) =>
  call<CashTransfers>(pool, "SELECT bm.cash_transfers_read($1,$2::date,$3::date,$4) AS result", [input.sessionId, input.from, input.to, input.cancelled]);
export const recordCashTransfer = (pool: DatabasePool, input: Session & { readonly requestId: string; readonly fromLocationId: string | null; readonly fromKind: TransferFrom;
  readonly fromAccountId?: string | null; readonly toLocationId: string | null; readonly toKind: TransferTo; readonly toAccountId?: string | null;
  readonly cents: number; readonly date: string; readonly note: string | null; readonly photo: string | null }) =>
  call<{ status: "saved"; id: string }>(pool, "SELECT bm.cash_transfer($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11,$12) AS result",
    [input.sessionId, input.requestId, input.fromLocationId, input.fromKind, input.fromAccountId ?? null, input.toLocationId, input.toKind, input.toAccountId ?? null,
      input.cents, input.date, input.note, input.photo]);
export const readOwedMatrix = (pool: DatabasePool, input: Session) =>
  call<OwedMatrix>(pool, "SELECT bm.cash_owed_read($1) AS result", [input.sessionId]);
export const readBankAccounts = (pool: DatabasePool, input: Place) =>
  call<{ items: readonly BankAccount[] }>(pool, "SELECT bm.bank_accounts_read($1,$2) AS result", [input.sessionId, input.locationId]);
export const saveBankAccount = (pool: DatabasePool, input: Place & { readonly accountId: string | null; readonly name: string; readonly accountType: BankAccountType;
  readonly number: string; readonly active: boolean | null }) =>
  call<{ status: "saved"; item: BankAccount }>(pool, "SELECT bm.bank_account_save($1,$2,$3,$4,$5,$6,$7) AS result",
    [input.sessionId, input.locationId, input.accountId, input.name, input.accountType, input.number, input.active]);

/** Worker: weekend money still on hand at Monday 9 PM (location time) joins Monday's PNC. Returns how many locations converted. */
export async function convertDueWeekendCash(pool: DatabasePool, asOf?: string): Promise<number> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: number }>("SELECT bm.cash_weekend_autoconvert($1::timestamptz) AS result", [asOf ?? null])).rows[0];
    return row?.result ?? 0;
  });
}

/** Worker: one hour after a shift ends an open clock is closed at the planned end (stuck clocks too). Returns how many were closed. */
export async function closeForgottenClocks(pool: DatabasePool, asOf?: string): Promise<number> {
  return withWorkerTransaction(pool, async (client) => {
    const row = (await client.query<{ result: number }>("SELECT bm.work_clock_autostop($1::timestamptz) AS result", [asOf ?? null])).rows[0];
    return row?.result ?? 0;
  });
}

// Owner, 17 Nov 2026: a manager has everything the owner has at their stores; the owner switches areas off (migration 154).
export type ManagerArea = "operations" | "schedules" | "pay" | "cash" | "reports" | "team" | "settings" | "invite";
export interface ManagerAccess { readonly areas: readonly { readonly area: ManagerArea; readonly on: boolean }[] }
export const readManagerAccess = (pool: DatabasePool, input: Place & { readonly membershipId: string }) =>
  call<ManagerAccess>(pool, "SELECT bm.manager_access_read($1,$2,$3) AS result", [input.sessionId, input.locationId, input.membershipId]);
export const setManagerAccess = (pool: DatabasePool, input: Place & { readonly membershipId: string; readonly area: ManagerArea; readonly on: boolean }) =>
  call<ManagerAccess>(pool, "SELECT bm.manager_access_set($1,$2,$3,$4,$5) AS result", [input.sessionId, input.locationId, input.membershipId, input.area, input.on]);

// Owner, 18 Nov 2026 (migration 157): who changed each setup box last, and when.
export type SetupBox = "entry_rules" | "shift_pattern" | "cash_settings" | "modules" | "sales_categories" | "pnc_setup" | "location_settings";
export interface SetupChange { readonly by: string; readonly role: string; readonly at: string }
export interface SetupChanges { readonly mine: string; readonly changes: Partial<Record<SetupBox, SetupChange>> }
export const readSetupChanges = (pool: DatabasePool, input: Place) =>
  call<SetupChanges>(pool, "SELECT bm.setup_last_changes($1,$2) AS result", [input.sessionId, input.locationId]);

// Managers invite people to the stores where the owner turned Invite people on (migration 157).
export interface ManagerInvites {
  readonly stores: readonly { readonly location_id: string; readonly name: string }[];
  readonly items: readonly { readonly id: string; readonly version: number; readonly recipient_label: string; readonly intended_role: "employee" | "manager";
    readonly location: string | null; readonly created_at: string; readonly expires_at: string; readonly state: "pending" | "redeemed" | "expired" | "revoked" | "invalid" }[];
}
export const readManagerInvites = (pool: DatabasePool, sessionId: string) =>
  call<ManagerInvites>(pool, "SELECT bm.manager_invites_read($1) AS result", [sessionId]);
export const revokeManagerInvite = (pool: DatabasePool, input: { readonly sessionId: string; readonly id: string; readonly version: number }) =>
  call<ManagerInvites>(pool, "SELECT bm.manager_invite_revoke($1,$2,$3) AS result", [input.sessionId, input.id, input.version]);
