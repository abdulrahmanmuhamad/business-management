import type {
  PublicSupportGrant,
  SupportAction,
  SupportMode,
  SupportMutationReceipt,
  SupportRecordType
} from "@bm/domain";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction } from "./pool.js";

export interface SupportGrantWindow {
  readonly status: "requested" | "approved" | "revoked" | "rejected";
  readonly startsAt: Date;
  readonly endsAt: Date;
}

export function isSupportGrantActive(grant: SupportGrantWindow, serverNow: Date): boolean {
  return grant.status === "approved" && grant.startsAt.getTime() <= serverNow.getTime() &&
    serverNow.getTime() < grant.endsAt.getTime();
}

export interface SupportSessionContext {
  readonly sessionId: string;
}

export interface RequestSupportGrantInput extends SupportSessionContext {
  readonly administratorId: string;
  readonly locationIds: readonly string[];
  readonly actions: readonly SupportAction[];
  readonly fields: readonly string[];
  readonly startsAt: string;
  readonly endsAt: string;
  readonly notes?: string;
  readonly mode: SupportMode;
  readonly recordTypes: readonly SupportRecordType[];
  readonly idempotencyKey: string;
}

export interface ApproveOrExtendSupportGrantInput extends SupportSessionContext {
  readonly grantId: string;
  readonly expectedVersion: number;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly actions: readonly SupportAction[];
  readonly fields: readonly string[];
  readonly mode: SupportMode;
  readonly recordTypes: readonly SupportRecordType[];
  readonly idempotencyKey: string;
}

export interface RevokeSupportGrantInput extends SupportSessionContext {
  readonly grantId: string;
  readonly expectedVersion: number;
  readonly notes?: string;
  readonly idempotencyKey: string;
}

function positiveVersion(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError("Support grant expected version must be a positive integer.");
  }
}

async function selectJson<T>(
  client: TenantClient,
  statement: string,
  parameters: readonly unknown[]
): Promise<T> {
  const result = await client.query<{ result: T }>(statement, [...parameters]);
  const value = result.rows[0]?.result;
  if (value === undefined) throw new Error("Support database capability returned no result.");
  return value;
}

export function resolveSupportRequestTenant(
  pool: DatabasePool,
  input: SupportSessionContext & { readonly locationIds: readonly string[] }
): Promise<string> {
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ tenant_id: string }>(
      "SELECT bm.resolve_support_request_tenant($1,$2::uuid[]) AS tenant_id",
      [input.sessionId, [...input.locationIds]]
    );
    const tenantId = result.rows[0]?.tenant_id;
    if (tenantId === undefined) throw new Error("Support tenant capability returned no result.");
    return tenantId;
  });
}

export function requestSupportGrant(
  pool: DatabasePool,
  input: RequestSupportGrantInput
): Promise<PublicSupportGrant> {
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.request_support_grant(
       $1,$2,$3::uuid[],$4::text[],$5::text[],$6::timestamptz,$7::timestamptz,
       $8,$9,$10::text[],$11
     ) AS result`,
    [input.sessionId, input.administratorId, [...input.locationIds], [...input.actions],
      [...input.fields], input.startsAt, input.endsAt, input.notes ?? null, input.mode,
      [...input.recordTypes], input.idempotencyKey]
  ));
}

export function approveOrExtendSupportGrant(
  pool: DatabasePool,
  input: ApproveOrExtendSupportGrantInput
): Promise<PublicSupportGrant> {
  positiveVersion(input.expectedVersion);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    `SELECT bm.approve_or_extend_support_grant(
       $1,$2,$3,$4::timestamptz,$5::timestamptz,$6::text[],$7::text[],$8,$9::text[],$10
     ) AS result`,
    [input.sessionId, input.grantId, input.expectedVersion, input.startsAt, input.endsAt,
      [...input.actions], [...input.fields], input.mode, [...input.recordTypes], input.idempotencyKey]
  ));
}

/** @deprecated Use approveOrExtendSupportGrant. */
export const approveSupportGrant = approveOrExtendSupportGrant;

export function revokeSupportGrant(
  pool: DatabasePool,
  input: RevokeSupportGrantInput
): Promise<SupportMutationReceipt> {
  positiveVersion(input.expectedVersion);
  return withApplicationTransaction(pool, (client) => selectJson(client,
    "SELECT bm.revoke_support_grant($1,$2,$3,$4,$5) AS result",
    [input.sessionId, input.grantId, input.expectedVersion, input.notes ?? null, input.idempotencyKey]
  ));
}
