import { withApplicationTransaction, type DatabasePool } from "./pool.js";

/** Commercial control-plane metadata. Never includes the customer's finances. */
export interface CustomerSetup {
  readonly id: string;
  readonly business_name: string;
  readonly legal_name: string;
  readonly location_name: string;
  readonly location_type: "gas_station" | "restaurant";
  readonly timezone: string;
  readonly currency: "USD";
  readonly owner_user_id: string;
  readonly owner_verified: boolean;
  readonly owner_accepted_at: string | null;
  readonly expires_at: string;
  readonly tenant_id: string | null;
  readonly legal_entity_id: string | null;
  readonly location_id: string | null;
  readonly owner_membership_id: string | null;
  readonly state: "awaiting_owner_verification" | "awaiting_owner_acceptance" | "ready_to_provision" | "provisioned" | "expired" | "revoked";
  readonly setup_status: "not_provisioned" | "not_evaluated";
  readonly created_at: string;
  readonly provisioned_at: string | null;
}

export interface CustomerSetupIntent {
  readonly owner_email: string;
  readonly business_name: string;
  readonly legal_name: string;
  readonly location_name: string;
  readonly location_type: "gas_station" | "restaurant";
  readonly timezone: string;
  readonly business_day_cutoff?: string;
  readonly pnc_window_cutoff?: string;
}

/** New opt-in views preserve the old CustomerSetup projection and expose its immutable calendar intent separately. */
export interface CustomerSetupReview {
  readonly setup: CustomerSetup;
  readonly intent: Required<CustomerSetupIntent>;
}
export interface CustomerSetupRecovery extends CustomerSetupReview {
  readonly command_key: string;
  readonly intent_sha256: string;
}
export interface CustomerSetupRecoveryCursor {
  readonly created_at: string;
  readonly id: string;
}
export interface CustomerSetupRecoveryPage {
  readonly items: readonly CustomerSetupRecovery[];
  readonly next_cursor: CustomerSetupRecoveryCursor | null;
}

export type CustomerState = "trial" | "active" | "past_due" | "suspended" | "canceled";
export interface CustomerLifecycle {
  readonly tenant_id: string;
  readonly commercial_customer: boolean;
  readonly version: number;
  readonly state: CustomerState;
  readonly effective_at: string | null;
  readonly grace_ends_at: string | null;
  readonly writes_allowed: boolean;
  readonly reads_allowed: true;
  readonly recovery_allowed: true;
  readonly export_allowed: true;
  readonly automatic_deletion: false;
}

async function command<T>(pool: DatabasePool, sql: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async client => {
    const result = await client.query<{ result: T }>(sql, [...values]);
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Customer operation did not return a result.");
    return value;
  });
}

export function startCustomerSetup(pool: DatabasePool, sessionId: string, intent: CustomerSetupIntent, idempotencyKey: string): Promise<CustomerSetup> {
  return command(pool, "SELECT bm.customer_setup_start($1::uuid,$2::jsonb,$3::text) AS result", [sessionId, JSON.stringify(intent), idempotencyKey]);
}

/** Requires the current verified passkey operator AND the separately controlled global/user rollout gates. */
export function startRecoverableCustomerSetup(pool: DatabasePool, sessionId: string, intent: CustomerSetupIntent, idempotencyKey: string): Promise<CustomerSetupRecovery> {
  return command(pool, "SELECT bm.customer_setup_start_recoverable($1::uuid,$2::jsonb,$3::text) AS result", [sessionId, JSON.stringify(intent), idempotencyKey]);
}

export function readOperatorCustomerSetupRecovery(pool: DatabasePool, sessionId: string, cursor?: CustomerSetupRecoveryCursor): Promise<CustomerSetupRecoveryPage> {
  return command(pool, "SELECT bm.customer_setup_operator_recovery($1::uuid,$2::timestamptz,$3::uuid) AS result",
    [sessionId, cursor?.created_at ?? null, cursor?.id ?? null]);
}

/** Exact stored intent is visible only to its verified addressed owner, independently of platform/operator recovery. */
export function readOwnCustomerSetupReview(pool: DatabasePool, sessionId: string, setupId: string): Promise<CustomerSetupReview> {
  return command(pool, "SELECT bm.customer_setup_owner_review($1::uuid,$2::uuid) AS result", [sessionId, setupId]);
}

export function readCustomerSetup(pool: DatabasePool, sessionId: string, setupId: string): Promise<CustomerSetup> {
  return command(pool, "SELECT bm.customer_setup_read($1::uuid,$2::uuid) AS result", [sessionId, setupId]);
}

export function readOwnCustomerSetups(pool: DatabasePool, sessionId: string): Promise<{ readonly items: readonly CustomerSetup[] }> {
  return command(pool, "SELECT bm.customer_setup_own($1::uuid) AS result", [sessionId]);
}

/** Acceptance binds the verified actual identity to an immutable setup intent. */
export function acceptCustomerSetup(pool: DatabasePool, sessionId: string, setupId: string): Promise<CustomerSetup> {
  return command(pool, "SELECT bm.customer_setup_own($1::uuid,$2::uuid,true) AS result", [sessionId, setupId]);
}

/** The setup ID is the durable provision command identity; concurrent retries converge. */
export function provisionCustomerSetup(pool: DatabasePool, sessionId: string, setupId: string): Promise<CustomerSetup> {
  return command(pool, "SELECT bm.customer_setup_provision($1::uuid,$2::uuid) AS result", [sessionId, setupId]);
}

export function readCustomerLifecycle(pool: DatabasePool, sessionId: string, tenantId: string): Promise<CustomerLifecycle> {
  return command(pool, "SELECT bm.customer_lifecycle_read($1::uuid,$2::uuid) AS result", [sessionId, tenantId]);
}

export function transitionCustomerLifecycle(pool: DatabasePool, input: {
  readonly sessionId: string; readonly tenantId: string; readonly state: CustomerState; readonly effectiveAt: string;
  readonly graceEndsAt: string | null; readonly expectedVersion: number; readonly reason: string; readonly idempotencyKey: string;
}): Promise<CustomerLifecycle> {
  return command(pool, "SELECT bm.customer_lifecycle_transition($1::uuid,$2::uuid,$3::text,$4::timestamptz,$5::timestamptz,$6::integer,$7::text,$8::text) AS result",
    [input.sessionId, input.tenantId, input.state, input.effectiveAt, input.graceEndsAt, input.expectedVersion, input.reason, input.idempotencyKey]);
}
