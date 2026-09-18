/**
 * Compatibility fixture writer used only by pre-BM-011 regression suites.
 * Production support management uses session-derived command capabilities.
 * These fixtures create fully mapped canonical-v1 rows so historical consumer
 * tests do not depend on the legacy authority path removed by BM-011 R1.
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabasePool } from "@bm/database";
import { createDatabasePool } from "@bm/database";
import {
  deriveSupportActions,
  deriveSupportFeatures,
  deriveSupportFields,
  supportRecordTypeFeatures,
  type PermissionAction,
  type SupportAction,
  type SupportRecordType
} from "@bm/domain";

interface LegacyRequestInput {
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

interface LegacyApprovalInput {
  readonly tenantId: string;
  readonly grantId: string;
  readonly ownerUserId: string;
  readonly authMethod: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

interface LegacyRevokeInput {
  readonly tenantId: string;
  readonly grantId: string;
  readonly ownerUserId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}

const replay = new Map<string, { readonly hash: string; readonly id: string }>();

function canonicalScope(input: LegacyRequestInput): {
  readonly recordTypes: readonly SupportRecordType[];
  readonly features: readonly string[];
  readonly publicActions: readonly SupportAction[];
  readonly actions: readonly PermissionAction[];
  readonly publicFields: readonly string[];
  readonly fields: readonly string[];
} {
  const recordTypes = Object.entries(supportRecordTypeFeatures)
    .filter(([, features]) => features.some((feature) => input.features.includes(feature)))
    .map(([recordType]) => recordType as SupportRecordType)
    .sort();
  const features = [...deriveSupportFeatures(recordTypes)].sort();
  if (features.length !== input.features.length ||
      !features.every((feature) => input.features.includes(feature))) {
    throw new TypeError("Compatibility support fixtures require a complete canonical feature mapping.");
  }
  if (input.actions.some((action) => action === "manage_assignments")) {
    throw new TypeError("Compatibility support fixtures require public BM-011 actions.");
  }
  const publicActions = input.actions
    .map((action) => action === "manage_settings" ? "settings" : action)
    .sort() as SupportAction[];
  if (input.fields.includes("*")) {
    throw new TypeError("Legacy wildcard fields cannot be promoted to canonical support authority.");
  }
  return {
    recordTypes,
    features,
    publicActions,
    actions: deriveSupportActions(publicActions),
    publicFields: [...input.fields].sort(),
    fields: deriveSupportFields([...input.fields].sort())
  };
}

function inspector(): DatabasePool {
  const url = process.env.TEST_MIGRATION_DATABASE_URL;
  if (url === undefined) throw new Error("Legacy support fixtures require TEST_MIGRATION_DATABASE_URL.");
  return createDatabasePool(url);
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export async function requestSupportGrant(
  _pool: DatabasePool,
  input: LegacyRequestInput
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
  const key = JSON.stringify([
    input.tenantId, input.administratorUserId, "support_grant.request", input.idempotencyKey
  ]);
  const hash = digest(input);
  const prior = replay.get(key);
  if (prior !== undefined) {
    if (prior.hash !== hash) throw new Error("Idempotency key conflicts with a different request.");
    return prior.id;
  }

  const database = inspector();
  try {
    const scope = canonicalScope(input);
    const administrator = await database.query<{ active: boolean }>(
      "SELECT bm.is_active_platform_administrator($1) AS active",
      [input.administratorUserId]
    );
    if (administrator.rows[0]?.active !== true) {
      throw new Error("An active platform administrator is required.");
    }
    if (input.supersedesGrantId !== undefined) {
      const previous = await database.query<{
        administrator_user_id: string;
        version: number;
      }>(
        "SELECT administrator_user_id,version FROM bm.support_grants WHERE tenant_id=$1 AND id=$2",
        [input.tenantId, input.supersedesGrantId]
      );
      const row = previous.rows[0];
      if (row?.administrator_user_id !== input.administratorUserId) {
        throw new Error("Extension must reference the administrator's existing tenant grant.");
      }
      if (row.version !== input.supersedesExpectedVersion) {
        throw new Error(`Expected version ${String(input.supersedesExpectedVersion)} but found ${String(row.version)}.`);
      }
    }
    const id = randomUUID();
    await database.query("BEGIN");
    try {
      await database.query(
        `INSERT INTO bm.support_grants
         (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
          starts_at,ends_at,requested_by_user_id,supersedes_grant_id,record_types,
          public_actions,public_fields,scope_contract_version)
         VALUES ($1,$2,$3,$4,$5::uuid[],$6::text[],$7::text[],$8::text[],$9,$10,$3,$11,
          $12::text[],$13::text[],$14::text[],1)`,
        [input.tenantId, id, input.administratorUserId, input.mode, [...input.locations],
          [...scope.features], [...scope.actions], [...scope.fields], input.startsAt, input.endsAt,
          input.supersedesGrantId ?? null, [...scope.recordTypes], [...scope.publicActions],
          [...scope.publicFields]]
      );
      await database.query(
        `INSERT INTO bm.support_grant_history
         (tenant_id,id,support_grant_id,actor_user_id,action,snapshot)
         SELECT tenant_id,$2,id,$3,'requested',to_jsonb(support_grants)
           FROM bm.support_grants WHERE tenant_id=$1 AND id=$4`,
        [input.tenantId, randomUUID(), input.administratorUserId, id]
      );
      await database.query(
        `INSERT INTO bm.audit_events
         (tenant_id,id,actor_id,actor_kind,action,record_type,record_id,record_version,details)
         VALUES ($1,$2,$3,'user','support_grant.requested','support_grant',$4,1,$5::jsonb)`,
        [input.tenantId, randomUUID(), input.administratorUserId, id,
          JSON.stringify({ actor_kind: "user", source: "bm-007-legacy-fixture" })]
      );
      await database.query(
        `INSERT INTO bm.outbox_events
         (tenant_id,id,aggregate_type,aggregate_id,aggregate_version,event_type,payload)
         VALUES ($1,$2,'support_grant',$3,1,'support.grant.changed.v1',$4::jsonb)`,
        [input.tenantId, randomUUID(), id, JSON.stringify({
          grant_id: id, version: 1, administrator_id: input.administratorUserId,
          mode: input.mode, state: "requested", starts_at: input.startsAt.toISOString(),
          ends_at: input.endsAt.toISOString()
        })]
      );
      await database.query("COMMIT");
    } catch (error) {
      await database.query("ROLLBACK");
      throw error;
    }
    replay.set(key, { hash, id });
    return id;
  } finally {
    await database.end();
  }
}

export async function approveSupportGrant(
  _pool: DatabasePool,
  input: LegacyApprovalInput
): Promise<{ readonly id: string; readonly version: number }> {
  if (input.authMethod !== "passkey") {
    throw new Error("Passkey reauthentication is required for support approval.");
  }
  const database = inspector();
  try {
    const owner = await database.query<{ id: string }>(
      `SELECT id FROM bm.tenant_memberships
        WHERE tenant_id=$1 AND user_id=$2 AND role='primary_owner'
          AND protected_primary AND status='active'`,
      [input.tenantId, input.ownerUserId]
    );
    const ownerMembershipId = owner.rows[0]?.id;
    if (ownerMembershipId === undefined) throw new Error("Protected primary-owner approval is required.");
    const grant = await database.query<{
      administrator_user_id: string;
      locations: string[];
      version: number;
    }>(
      "SELECT administrator_user_id,locations,version FROM bm.support_grants WHERE tenant_id=$1 AND id=$2",
      [input.tenantId, input.grantId]
    );
    const row = grant.rows[0];
    if (row === undefined) throw new Error("Requested support grant was not found.");
    if (row.locations.length === 0) {
      throw new TypeError("Business support grants must enumerate at least one location.");
    }
    if (row.version !== input.expectedVersion) {
      throw new Error(`Expected version ${String(input.expectedVersion)} but found ${String(row.version)}.`);
    }
    if (row.administrator_user_id === input.ownerUserId) {
      throw new Error("Administrator cannot approve their own grant.");
    }
    const version = row.version + 1;
    await database.query(
      `UPDATE bm.support_grants SET status='approved',approved_by_membership_id=$3,
         approved_at=transaction_timestamp(),version=$4,updated_at=transaction_timestamp()
       WHERE tenant_id=$1 AND id=$2`,
      [input.tenantId, input.grantId, ownerMembershipId, version]
    );
    return { id: input.grantId, version };
  } finally {
    await database.end();
  }
}

export async function revokeSupportGrant(
  _pool: DatabasePool,
  input: LegacyRevokeInput
): Promise<{ readonly id: string; readonly version: number }> {
  const database = inspector();
  try {
    const owner = await database.query<{ id: string }>(
      `SELECT id FROM bm.tenant_memberships
        WHERE tenant_id=$1 AND user_id=$2 AND role='primary_owner'
          AND protected_primary AND status='active'`,
      [input.tenantId, input.ownerUserId]
    );
    const ownerMembershipId = owner.rows[0]?.id;
    if (ownerMembershipId === undefined) throw new Error("Protected primary-owner approval is required.");
    const grant = await database.query<{ version: number }>(
      "SELECT version FROM bm.support_grants WHERE tenant_id=$1 AND id=$2 AND status='approved'",
      [input.tenantId, input.grantId]
    );
    const row = grant.rows[0];
    if (row === undefined) throw new Error("Approved support grant was not found.");
    if (row.version !== input.expectedVersion) {
      throw new Error(`Expected version ${String(input.expectedVersion)} but found ${String(row.version)}.`);
    }
    const version = row.version + 1;
    await database.query(
      `UPDATE bm.support_grants SET status='revoked',revoked_by_membership_id=$3,
         revoked_by_user_id=$4,revoked_actor_kind='owner',revoked_at=transaction_timestamp(),
         version=$5,updated_at=transaction_timestamp()
       WHERE tenant_id=$1 AND id=$2`,
      [input.tenantId, input.grantId, ownerMembershipId, input.ownerUserId, version]
    );
    return { id: input.grantId, version };
  } finally {
    await database.end();
  }
}
