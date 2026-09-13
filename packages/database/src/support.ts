import { randomUUID } from "node:crypto";
import { OptimisticConflictError, type PermissionAction } from "@bm/domain";
import { executeIdempotentCommand } from "./command.js";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withPolicyTransaction } from "./pool.js";

export interface SupportGrantWindow {
  readonly status: "requested" | "approved" | "revoked" | "rejected";
  readonly startsAt: Date;
  readonly endsAt: Date;
}

export function isSupportGrantActive(grant: SupportGrantWindow, serverNow: Date): boolean {
  return grant.status === "approved" && grant.startsAt.getTime() <= serverNow.getTime() &&
    serverNow.getTime() < grant.endsAt.getTime();
}

export interface RequestSupportGrantInput {
  readonly tenantId: string;
  readonly administratorUserId: string;
  readonly mode: "READ_ONLY" | "FULL";
  readonly locations: readonly string[];
  readonly features: readonly string[];
  readonly actions: readonly PermissionAction[];
  readonly fields: readonly string[];
  readonly startsAt: Date;
  readonly endsAt: Date;
  readonly supersedesGrantId?: string;
  readonly supersedesExpectedVersion?: number;
  readonly idempotencyKey: string;
}

export interface SupportMutationResult {
  readonly id: string;
  readonly version: number;
}

export async function requestSupportGrant(
  pool: DatabasePool,
  input: RequestSupportGrantInput
): Promise<string> {
  if (input.endsAt <= input.startsAt) throw new TypeError("Support grant end must be after start.");
  if (input.locations.length === 0) {
    throw new TypeError("Business support grants must enumerate at least one location.");
  }
  if (input.mode === "READ_ONLY" && input.actions.some((action) => !["view", "export"].includes(action))) {
    throw new TypeError("READ_ONLY support grants can contain only view/export actions.");
  }
  if ((input.supersedesGrantId === undefined) !== (input.supersedesExpectedVersion === undefined)) {
    throw new TypeError("Support extensions require both a grant id and expected version.");
  }

  return withPolicyTransaction(pool, {
    actorId: input.administratorUserId, tenantId: input.tenantId
  }, async (client) => {
    const administrator = await client.query<{ active: boolean }>(
      "SELECT bm.is_active_platform_administrator($1) AS active",
      [input.administratorUserId]
    );
    if (administrator.rows[0]?.active !== true) throw new Error("An active platform administrator is required.");
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.administratorUserId, operation: "support_grant.request",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      if (input.supersedesGrantId !== undefined) {
        const previous = await client.query<{ administrator_user_id: string; version: number }>(
          "SELECT administrator_user_id, version FROM bm.support_grants WHERE id = $1 FOR SHARE",
          [input.supersedesGrantId]
        );
        const row = previous.rows[0];
        if (row?.administrator_user_id !== input.administratorUserId) {
          throw new Error("Extension must reference the administrator's existing tenant grant.");
        }
        if (row.version !== input.supersedesExpectedVersion) {
          throw new OptimisticConflictError(input.supersedesExpectedVersion ?? 0, row.version);
        }
      }
      const id = randomUUID();
      await client.query(
        `INSERT INTO bm.support_grants
         (tenant_id, id, administrator_user_id, mode, locations, features, actions, fields,
          starts_at, ends_at, requested_by_user_id, supersedes_grant_id)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7::text[], $8::text[], $9, $10, $3, $11)`,
        [input.tenantId, id, input.administratorUserId, input.mode, [...input.locations],
          [...input.features], [...input.actions], [...input.fields], input.startsAt, input.endsAt,
          input.supersedesGrantId ?? null]
      );
      await writeHistory(client, input.tenantId, id, input.administratorUserId, "requested");
      await writeSupportAudit(client, input.tenantId, id, input.administratorUserId, input, "requested");
      return id;
    });
  });
}

export async function approveSupportGrant(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly grantId: string;
    readonly ownerUserId: string;
    readonly authMethod: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }
): Promise<SupportMutationResult> {
  if (input.authMethod !== "passkey") throw new Error("Passkey reauthentication is required for support approval.");
  return withPolicyTransaction(pool, { actorId: input.ownerUserId, tenantId: input.tenantId }, async (client) => {
    const owner = await primaryOwner(client, input.ownerUserId);
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.ownerUserId, operation: "support_grant.approve",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const grant = await client.query<SupportRow>(
        "SELECT * FROM bm.support_grants WHERE id = $1 AND status = 'requested' FOR UPDATE",
        [input.grantId]
      );
      const row = grant.rows[0];
      if (row === undefined) throw new Error("Requested support grant was not found.");
      if (row.locations.length === 0) {
        throw new TypeError("Business support grants must enumerate at least one location.");
      }
      if (row.version !== input.expectedVersion) {
        throw new OptimisticConflictError(input.expectedVersion, row.version);
      }
      if (row.administrator_user_id === input.ownerUserId) throw new Error("Administrator cannot approve their own grant.");
      const version = row.version + 1;
      await client.query(
        `UPDATE bm.support_grants SET status = 'approved', approved_by_membership_id = $2,
         approved_at = transaction_timestamp(), version = $3, updated_at = transaction_timestamp()
         WHERE id = $1`,
        [input.grantId, owner.membershipId, version]
      );
      await writeHistory(client, input.tenantId, input.grantId, input.ownerUserId, "approved");
      await writeSupportAudit(client, input.tenantId, input.grantId, input.ownerUserId,
        supportAuditInput(input.tenantId, row), "approved", version);
      return { id: input.grantId, version };
    });
  });
}

export async function revokeSupportGrant(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly grantId: string;
    readonly ownerUserId: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }
): Promise<SupportMutationResult> {
  return withPolicyTransaction(pool, { actorId: input.ownerUserId, tenantId: input.tenantId }, async (client) => {
    const owner = await primaryOwner(client, input.ownerUserId);
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.ownerUserId, operation: "support_grant.revoke",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const grant = await client.query<SupportRow>(
        "SELECT * FROM bm.support_grants WHERE id = $1 AND status = 'approved' FOR UPDATE",
        [input.grantId]
      );
      const row = grant.rows[0];
      if (row === undefined) throw new Error("Approved support grant was not found.");
      if (row.version !== input.expectedVersion) {
        throw new OptimisticConflictError(input.expectedVersion, row.version);
      }
      const version = row.version + 1;
      await client.query(
        `UPDATE bm.support_grants SET status = 'revoked', revoked_by_membership_id = $2,
         revoked_at = transaction_timestamp(), version = $3, updated_at = transaction_timestamp()
         WHERE id = $1`,
        [input.grantId, owner.membershipId, version]
      );
      await writeHistory(client, input.tenantId, input.grantId, input.ownerUserId, "revoked");
      await writeSupportAudit(client, input.tenantId, input.grantId, input.ownerUserId,
        supportAuditInput(input.tenantId, row), "revoked", version);
      return { id: input.grantId, version };
    });
  });
}

interface SupportRow {
  readonly administrator_user_id: string;
  readonly mode: "READ_ONLY" | "FULL";
  readonly locations: string[];
  readonly features: string[];
  readonly actions: PermissionAction[];
  readonly fields: string[];
  readonly starts_at: Date;
  readonly ends_at: Date;
  readonly version: number;
}

function supportAuditInput(tenantId: string, row: SupportRow): RequestSupportGrantInput {
  return {
    tenantId, administratorUserId: row.administrator_user_id, mode: row.mode,
    locations: row.locations, features: row.features, actions: row.actions, fields: row.fields,
    startsAt: row.starts_at, endsAt: row.ends_at, idempotencyKey: "history-snapshot"
  };
}

async function primaryOwner(client: TenantClient, userId: string): Promise<{ membershipId: string }> {
  const result = await client.query<{ id: string }>(
    `SELECT id FROM bm.tenant_memberships
     WHERE user_id = $1 AND role = 'primary_owner' AND protected_primary AND status = 'active' FOR SHARE`,
    [userId]
  );
  const id = result.rows[0]?.id;
  if (id === undefined) throw new Error("Protected primary-owner approval is required.");
  return { membershipId: id };
}

async function writeHistory(
  client: TenantClient, tenantId: string, grantId: string, actorUserId: string,
  action: "requested" | "approved" | "revoked"
): Promise<void> {
  await client.query(
    `INSERT INTO bm.support_grant_history (tenant_id, id, support_grant_id, actor_user_id, action, snapshot)
     SELECT tenant_id, $2, id, $3, $4, to_jsonb(support_grants) FROM bm.support_grants
     WHERE id = $1 AND tenant_id = $5`,
    [grantId, randomUUID(), actorUserId, action, tenantId]
  );
}

async function writeSupportAudit(
  client: TenantClient,
  tenantId: string,
  grantId: string,
  actorUserId: string,
  grant: RequestSupportGrantInput,
  state: "requested" | "approved" | "revoked",
  version = 1
): Promise<void> {
  await client.query(
    `INSERT INTO bm.audit_events
     (tenant_id, id, actor_id, action, record_type, record_id, record_version, details)
     VALUES ($1, $2, $3, $4, 'support_grant', $5, $6, $7::jsonb)`,
    [tenantId, randomUUID(), actorUserId, `support_grant.${state}`, grantId, version,
      JSON.stringify({ actor_kind: "user", administrator_id: grant.administratorUserId, mode: grant.mode, source: "bm-007" })]
  );
  await client.query(
    `INSERT INTO bm.outbox_events
     (tenant_id, id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
     VALUES ($1, $2, 'support_grant', $3, $4, 'support.grant.changed.v1', $5::jsonb)`,
    [tenantId, randomUUID(), grantId, version, JSON.stringify({
      grant_id: grantId, version, administrator_id: grant.administratorUserId, mode: grant.mode,
      state, starts_at: grant.startsAt.toISOString(), ends_at: grant.endsAt.toISOString()
    })]
  );
}
