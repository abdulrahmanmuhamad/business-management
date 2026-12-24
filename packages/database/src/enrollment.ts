import { createHash, createHmac, randomBytes } from "node:crypto";
import type { DatabasePool } from "./pool.js";
import { withApplicationTransaction, withBootstrapTransaction } from "./pool.js";

export type EnrollmentRole = "employee" | "manager" | "partner";

export function hashEnrollmentSecret(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

export function newEnrollmentSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function commandEnrollmentSecret(input: {
  readonly sessionId: string; readonly email: string; readonly role: string;
  readonly expiresInHours: number; readonly idempotencyKey: string;
}): string {
  const key = process.env.BETTER_AUTH_SECRET;
  if (key === undefined || key.length < 32) throw new Error("Enrollment secret generation is unavailable.");
  return createHmac("sha256", key).update(JSON.stringify(input)).digest("base64url");
}

export async function enrollFirstOwner(pool: DatabasePool, email: string): Promise<void> {
  await withBootstrapTransaction(pool, async (client) => {
    await client.query("SELECT bm.enroll_first_owner($1::text)", [email]);
  });
}

export interface EnrollmentInvitationItem {
  readonly id: string;
  readonly recipient_label: string;
  readonly intended_role: EnrollmentRole | "accountant";
  readonly created_at: string;
  readonly expires_at: string;
  readonly version: number;
  readonly state: "pending" | "redeemed" | "expired" | "revoked" | "invalid";
  /** Who sent the invitation, their role, and the store it is for (migration 157). */
  readonly invited_by?: string | null;
  readonly invited_by_role?: string | null;
  readonly location?: string | null;
  /** A partner invitation for only the stores named in `location` (migration 283). */
  readonly some_stores?: boolean;
}

export async function createEnrollmentInvitation(pool: DatabasePool, input: {
  readonly sessionId: string;
  readonly email: string;
  readonly role: EnrollmentRole;
  readonly expiresInHours: number;
  readonly idempotencyKey: string;
  /** For a partner: only these stores (migration 283). Left out: every store. */
  readonly locationIds?: readonly string[];
}): Promise<{ readonly id: string; readonly version: number; readonly expires_at: string; readonly secret: string }> {
  const { locationIds, ...plain } = input;
  if (locationIds !== undefined && input.role !== "partner") throw new TypeError("Only a partner invitation lists stores.");
  const stores = locationIds === undefined ? undefined : [...new Set(locationIds)].sort();
  const secret = commandEnrollmentSecret(stores === undefined ? plain : { ...plain, role: `partner@${stores.join(",")}` });
  const result = await withApplicationTransaction(pool, async (client) => {
    const query = stores !== undefined ? await client.query<{ value: { id: string; version: number; expires_at: string } }>(
      "SELECT bm.create_store_partner_invitation($1::uuid,$2::text,$3::integer,$4::text,$5::text,$6::uuid[]) AS value",
      [input.sessionId, input.email, input.expiresInHours, hashEnrollmentSecret(secret), input.idempotencyKey, stores]
    ) : await client.query<{ value: { id: string; version: number; expires_at: string } }>(
      "SELECT bm.create_user_enrollment_invitation($1::uuid,$2::text,$3::text,$4::integer,$5::text,$6::text) AS value",
      [input.sessionId, input.email, input.role, input.expiresInHours, hashEnrollmentSecret(secret), input.idempotencyKey]
    );
    const value = query.rows[0]?.value;
    if (value === undefined) throw new Error("Enrollment invitation was not created.");
    return value;
  });
  return { ...result, secret };
}

export async function listEnrollmentInvitations(pool: DatabasePool, sessionId: string): Promise<EnrollmentInvitationItem[]> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: { items: EnrollmentInvitationItem[] } }>(
      "SELECT bm.list_user_enrollment_invitations($1::uuid,50) AS value", [sessionId]
    );
    return query.rows[0]?.value.items ?? [];
  });
}

export async function revokeEnrollmentInvitation(pool: DatabasePool, sessionId: string, id: string, version: number, idempotencyKey: string) {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: Record<string, unknown> }>(
      "SELECT bm.revoke_user_enrollment_invitation($1::uuid,$2::uuid,$3::integer,$4::text) AS value", [sessionId, id, version, idempotencyKey]
    );
    return query.rows[0]?.value;
  });
}

export async function rotateEnrollmentInvitation(pool: DatabasePool, input: {
  readonly sessionId: string; readonly id: string; readonly version: number; readonly expiresInHours: number;
  readonly replacementSecret: string; readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: Record<string, unknown> }>(
      "SELECT bm.rotate_user_enrollment_invitation($1::uuid,$2::uuid,$3::integer,$4::text,$5::integer,$6::text) AS value",
      [input.sessionId, input.id, input.version, hashEnrollmentSecret(input.replacementSecret), input.expiresInHours, input.idempotencyKey]
    );
    return query.rows[0]?.value ?? {};
  });
}

export async function enrollmentInvitationStatus(pool: DatabasePool, secret: string) {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: Record<string, unknown> }>(
      "SELECT bm.user_enrollment_invitation_status($1::text) AS value", [hashEnrollmentSecret(secret)]
    );
    return query.rows[0]?.value ?? { available: false, state: "unavailable" };
  });
}

export async function enrollmentEmailEligible(pool: DatabasePool, email: string, options?: {
  readonly invitationSecret?: string;
  readonly statementTimeoutMilliseconds?: number;
  readonly absoluteDeadlineMilliseconds?: number;
  readonly now?: () => number;
}): Promise<boolean> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ eligible: boolean }>(
      `SELECT bm.user_enrollment_email_eligible($1::text)
        AND ($2::text IS NULL OR bm.user_enrollment_token_allows_email($2::text,$1::text)) AS eligible`,
      [email, options?.invitationSecret === undefined ? null : hashEnrollmentSecret(options.invitationSecret)]
    );
    return query.rows[0]?.eligible === true;
  }, options?.absoluteDeadlineMilliseconds === undefined ? options?.statementTimeoutMilliseconds : {
    absoluteMilliseconds: options.absoluteDeadlineMilliseconds,
    ...(options.now === undefined ? {} : { now: options.now })
  });
}

export async function enrollmentTokenAllowsEmail(pool: DatabasePool, secret: string, email: string): Promise<boolean> {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ allowed: boolean }>(
      "SELECT bm.user_enrollment_token_allows_email($1::text,$2::text) AS allowed",
      [hashEnrollmentSecret(secret), email]
    );
    return query.rows[0]?.allowed === true;
  });
}

export async function redeemEnrollmentInvitation(pool: DatabasePool, sessionId: string, secret: string, idempotencyKey: string) {
  return withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: Record<string, unknown> }>(
      "SELECT bm.redeem_user_enrollment_invitation($1::uuid,$2::text,$3::text) AS value",
      [sessionId, hashEnrollmentSecret(secret), idempotencyKey]
    );
    return query.rows[0]?.value ?? { state: "unavailable" };
  });
}

/** A manager invites someone to one of their stores (owner, 18 Nov 2026, migration 157). The link is shown once. */
export async function createManagerInvite(pool: DatabasePool, input: {
  readonly sessionId: string; readonly email: string; readonly role: "employee" | "manager"; readonly locationId: string;
  readonly expiresInHours: number; readonly idempotencyKey: string;
}): Promise<{ readonly id: string; readonly version: number; readonly expires_at: string; readonly secret: string }> {
  const secret = commandEnrollmentSecret({ ...input, role: `${input.role}@${input.locationId}` });
  const result = await withApplicationTransaction(pool, async (client) => {
    const query = await client.query<{ value: { id: string; version: number; expires_at: string } }>(
      "SELECT bm.manager_invite_create($1::uuid,$2::text,$3::text,$4::uuid,$5::integer,$6::text) AS value",
      [input.sessionId, input.email, input.role, input.locationId, input.expiresInHours, hashEnrollmentSecret(secret)]
    );
    const value = query.rows[0]?.value;
    if (value === undefined) throw new Error("Invitation was not created.");
    return value;
  });
  return { ...result, secret };
}
