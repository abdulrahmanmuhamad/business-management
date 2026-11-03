import { withApplicationTransaction, type DatabasePool } from './pool.js';

export type OwnerConfirmationKind = 'own_unscheduled_hours' | 'own_pay_rate' | 'own_advance' | 'payroll_payout' | 'payroll_allocation';
export interface OwnerConfirmation {
  readonly id: string; readonly kind: OwnerConfirmationKind; readonly target_type: string;
  readonly target_id: string; readonly created_at: string;
  readonly location_id?: string; readonly actor_membership_id?: string;
}

async function call<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: T }>(sql, [...values]);
    if (result.rows[0]?.result == null) throw new Error('Owner confirmation capability unavailable.');
    return result.rows[0].result;
  });
}
export function listOwnerConfirmations(pool: DatabasePool, input: { sessionId: string; limit?: number }) {
  return call<readonly OwnerConfirmation[]>(pool, 'SELECT bm.list_owner_confirmations($1,$2) AS result', [input.sessionId, input.limit ?? 50]);
}
export function resolveOwnerConfirmation(pool: DatabasePool, input: { sessionId: string; id: string; decision: 'confirmed' }) {
  return call<{ id: string; status: string }>(pool, 'SELECT bm.resolve_owner_confirmation($1,$2,$3) AS result', [input.sessionId, input.id, input.decision]);
}
/** Runs the existing undo path for the item and marks it reversed, in one transaction. A reason is required. */
export function reverseOwnerConfirmation(pool: DatabasePool, input: { sessionId: string; id: string; reason: string }) {
  return call<{ id: string; status: string }>(pool, 'SELECT bm.reverse_owner_confirmation($1,$2,$3) AS result', [input.sessionId, input.id, input.reason]);
}
export function myPendingOwnerConfirmations(pool: DatabasePool, input: { sessionId: string }) {
  return call<readonly OwnerConfirmation[]>(pool, 'SELECT bm.my_pending_owner_confirmations($1) AS result', [input.sessionId]);
}

export interface LocationAmountLimit {
  readonly location_id: string; readonly large_amount_minor_units: string;
  readonly version: number; readonly can_edit: boolean;
}
export function getLocationAmountLimit(pool: DatabasePool, input: { sessionId: string; locationId: string }) {
  return call<LocationAmountLimit>(pool, 'SELECT bm.get_location_amount_limit($1,$2) AS result', [input.sessionId, input.locationId]);
}
export function setLocationAmountLimit(pool: DatabasePool, input: { sessionId: string; locationId: string; minorUnits: string; expectedVersion: number }) {
  return call<LocationAmountLimit>(pool, 'SELECT bm.set_location_amount_limit($1,$2,$3::bigint,$4) AS result',
    [input.sessionId, input.locationId, input.minorUnits, input.expectedVersion]);
}
