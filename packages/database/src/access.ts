import { randomUUID } from "node:crypto";
import {
  authorize,
  canDelegateGrant,
  permissionActions,
  permissionFeatures,
  type ActiveSupportAccess,
  type EffectiveGrant,
  type PermissionAction,
  type PermissionFeature,
  type PermissionRequest
} from "@bm/domain";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withPolicyTransaction } from "./pool.js";

export type TenantRole = "primary_owner" | "partner" | "manager" | "employee";
export type LocationRole = TenantRole;

export interface TenantMembershipSummary {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly role: TenantRole;
  readonly protectedPrimary: boolean;
}

export interface LocationAssignmentSummary {
  readonly locationId: string;
  readonly name: string;
  readonly role: LocationRole;
}

export interface AuthenticatedPolicyContext {
  readonly userId: string;
  readonly platformAdministrator: boolean;
  readonly pending: boolean;
  readonly tenantId?: string;
  readonly membership?: TenantMembershipSummary;
  readonly locations: readonly LocationAssignmentSummary[];
  readonly grants: readonly EffectiveGrant[];
  readonly supportGrantId?: string;
  readonly support?: ActiveSupportAccess;
  readonly extensionPoints: {
    readonly scheduleWindow: "not_evaluated";
    readonly temporaryAssignment: "not_evaluated";
    readonly recordOwnership: "not_evaluated";
    readonly correctionDeadline: "not_evaluated";
  };
}

interface ResolveOptions {
  readonly selectedTenantId?: string;
  readonly supportGrantId?: string;
}

const extensionPoints = {
  scheduleWindow: "not_evaluated",
  temporaryAssignment: "not_evaluated",
  recordOwnership: "not_evaluated",
  correctionDeadline: "not_evaluated"
} as const;

export async function listAccessibleMemberships(
  pool: DatabasePool,
  userId: string
): Promise<readonly TenantMembershipSummary[]> {
  return withPolicyTransaction(pool, { actorId: userId }, async (client) => {
    const result = await client.query<{
      tenant_id: string; id: string; role: TenantRole; protected_primary: boolean;
    }>(
      `SELECT tenant_id, id, role, protected_primary FROM bm.tenant_memberships
       WHERE user_id = $1 AND status = 'active' ORDER BY created_at, id`,
      [userId]
    );
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      membershipId: row.id,
      role: row.role,
      protectedPrimary: row.protected_primary
    }));
  });
}

export async function resolvePolicyContext(
  pool: DatabasePool,
  userId: string,
  options: ResolveOptions = {}
): Promise<AuthenticatedPolicyContext> {
  const identity = await pool.query<{ status: string }>("SELECT status FROM bm_auth.users WHERE id = $1", [userId]);
  if (identity.rows[0]?.status !== "active") throw new Error("Authenticated identity is not active.");
  const platform = await pool.query<{ active: boolean }>(
    "SELECT status = 'active' AS active FROM bm_auth.platform_administrators WHERE user_id = $1",
    [userId]
  );
  const platformAdministrator = platform.rows[0]?.active ?? false;

  if (options.supportGrantId !== undefined) {
    if (!platformAdministrator || options.selectedTenantId === undefined) throw new Error("Support context is not authorized.");
    return resolveSupportContext(pool, userId, options.selectedTenantId, options.supportGrantId);
  }

  const memberships = await listAccessibleMemberships(pool, userId);
  const membership = options.selectedTenantId === undefined
    ? (memberships.length === 1 ? memberships[0] : undefined)
    : memberships.find((item) => item.tenantId === options.selectedTenantId);
  if (options.selectedTenantId !== undefined && membership === undefined) {
    throw new Error("Selected tenant is not authorized for this identity.");
  }
  if (membership === undefined) {
    return { userId, platformAdministrator, pending: true, locations: [], grants: [], extensionPoints };
  }

  return withPolicyTransaction(pool, { actorId: userId, tenantId: membership.tenantId }, async (client) => {
    const locations = membership.role === "primary_owner" || membership.role === "partner"
      ? await client.query<{ location_id: string; name: string; location_role: LocationRole }>(
        `SELECT id AS location_id, name, $1::text AS location_role FROM bm.locations ORDER BY name, id`,
        [membership.role]
      )
      : await client.query<{ location_id: string; name: string; location_role: LocationRole }>(
        `SELECT assignment.location_id, location.name, assignment.location_role
         FROM bm.employee_location_assignments assignment
         JOIN bm.locations location ON location.tenant_id = assignment.tenant_id AND location.id = assignment.location_id
         WHERE assignment.employee_membership_id = $1 AND assignment.status = 'active'
           AND assignment.active_from <= CURRENT_DATE
           AND (assignment.active_until IS NULL OR assignment.active_until >= CURRENT_DATE)
         ORDER BY location.name, location.id`,
        [membership.membershipId]
      );
    const grants = await loadEffectiveGrants(client, membership.membershipId);
    return {
      userId,
      platformAdministrator,
      pending: false,
      tenantId: membership.tenantId,
      membership,
      locations: locations.rows.map((row) => ({ locationId: row.location_id, name: row.name, role: row.location_role })),
      grants,
      extensionPoints
    };
  });
}

async function resolveSupportContext(
  pool: DatabasePool,
  userId: string,
  tenantId: string,
  grantId: string
): Promise<AuthenticatedPolicyContext> {
  return withPolicyTransaction(pool, { actorId: userId, tenantId, supportGrantId: grantId }, async (client) => {
    const result = await client.query<{
      mode: "READ_ONLY" | "FULL"; locations: string[]; features: string[]; actions: PermissionAction[]; fields: string[];
    }>(
      `SELECT mode, locations, features, actions, fields FROM bm.support_grants
       WHERE id = $1 AND administrator_user_id = $2 AND status = 'approved'
         AND starts_at <= statement_timestamp() AND statement_timestamp() < ends_at`,
      [grantId, userId]
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Support grant is not active.");
    const support: ActiveSupportAccess = row;
    return {
      userId, platformAdministrator: true, pending: false, tenantId, locations: [], grants: [],
      supportGrantId: grantId, support, extensionPoints
    };
  });
}

async function loadEffectiveGrants(client: TenantClient, membershipId: string): Promise<readonly EffectiveGrant[]> {
  const result = await client.query<{
    location_id: string | null; feature: PermissionFeature; actions: PermissionAction[]; fields: string[]; can_delegate: boolean;
  }>(
    `SELECT location_id, feature, actions, fields, can_delegate FROM bm.permission_grants
     WHERE membership_id = $1 AND revoked_at IS NULL AND starts_at <= statement_timestamp()
       AND (ends_at IS NULL OR statement_timestamp() < ends_at)`,
    [membershipId]
  );
  return result.rows.map((row) => ({
    locationId: row.location_id,
    feature: row.feature,
    actions: row.actions,
    fields: row.fields,
    canDelegate: row.can_delegate
  }));
}

export function requirePermission(context: AuthenticatedPolicyContext, request: PermissionRequest): void {
  const decision = authorize({ grants: context.grants, ...(context.support === undefined ? {} : { support: context.support }) }, request);
  if (!decision.allowed) throw new Error(`Permission denied: ${decision.reason}.`);
}

const allActions = [...permissionActions];
const allFields = ["*"];

function roleTemplate(role: TenantRole, locationId: string | null): readonly EffectiveGrant[] {
  if (role === "primary_owner") {
    return permissionFeatures.map((feature) => ({ locationId: null, feature, actions: allActions, fields: allFields, canDelegate: true }));
  }
  if (role === "partner") {
    return permissionFeatures.map((feature) => ({ locationId: null, feature, actions: allActions, fields: allFields, canDelegate: true }));
  }
  if (role === "manager") {
    if (locationId === null) return [];
    return [
      { locationId, feature: "about", actions: ["view"], fields: allFields, canDelegate: false },
      { locationId, feature: "location_assignments", actions: ["view", "manage_assignments"], fields: allFields, canDelegate: true }
    ];
  }
  return locationId === null ? [] : [
    { locationId, feature: "about", actions: ["view"], fields: ["name", "location_type", "timezone", "currency"], canDelegate: false }
  ];
}

export async function provisionTenantPrimaryOwner(
  pool: DatabasePool,
  tenantId: string,
  userId: string
): Promise<string> {
  const membershipId = randomUUID();
  await withPolicyTransaction(pool, { actorId: userId, tenantId }, async (client) => {
    await client.query(
      `INSERT INTO bm.tenant_memberships
       (tenant_id, id, user_id, role, status, protected_primary, activated_at)
       VALUES ($1, $2, $3, 'primary_owner', 'active', true, transaction_timestamp())`,
      [tenantId, membershipId, userId]
    );
    await insertGrantRows(client, tenantId, membershipId, membershipId, roleTemplate("primary_owner", null), "role_template");
    await recordAccessChange(client, tenantId, userId, membershipId, 1, "created", "membership.provisioned", null);
  });
  return membershipId;
}

export interface AddMembershipInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly subjectUserId: string;
  readonly role: Exclude<TenantRole, "primary_owner">;
}

export async function addTenantMembership(pool: DatabasePool, input: AddMembershipInput): Promise<string> {
  const actor = await resolvePolicyContext(pool, input.actorUserId, { selectedTenantId: input.tenantId });
  requirePermission(actor, { feature: "memberships", action: "manage_assignments", mutation: true });
  const actorMembership = actor.membership;
  if (actorMembership === undefined) throw new Error("Tenant membership is required.");
  const membershipId = randomUUID();
  await withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    await client.query(
      `INSERT INTO bm.tenant_memberships
       (tenant_id, id, user_id, role, status, protected_primary, activated_at)
       VALUES ($1, $2, $3, $4, 'active', false, transaction_timestamp())`,
      [input.tenantId, membershipId, input.subjectUserId, input.role]
    );
    if (input.role === "partner") {
      await insertGrantRows(client, input.tenantId, membershipId, actorMembership.membershipId, roleTemplate("partner", null), "role_template");
    }
    await recordAccessChange(client, input.tenantId, input.actorUserId, membershipId, 1, "created", "membership.created", null);
  });
  return membershipId;
}

export interface AssignLocationInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly membershipId: string;
  readonly locationId: string;
  readonly role: "manager" | "employee";
  readonly activeFrom: string;
  readonly activeUntil?: string;
}

export async function assignLocation(pool: DatabasePool, input: AssignLocationInput): Promise<string> {
  const actor = await resolvePolicyContext(pool, input.actorUserId, { selectedTenantId: input.tenantId });
  const actorMembership = actor.membership;
  if (actorMembership === undefined) throw new Error("Tenant membership is required.");
  requirePermission(actor, {
    feature: "location_assignments", action: "manage_assignments", locationId: input.locationId, mutation: true,
    protectedOwnerMutation: actor.membership?.membershipId === input.membershipId
  });
  if (actorMembership.membershipId === input.membershipId) throw new Error("Managers cannot assign themselves.");
  if (actorMembership.role === "manager" && input.role !== "employee") {
    throw new Error("Manager delegation cannot create another manager.");
  }
  const assignmentId = randomUUID();
  await withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const subject = await client.query<{ protected_primary: boolean; role: TenantRole }>(
      "SELECT protected_primary, role FROM bm.tenant_memberships WHERE id = $1 AND status = 'active'", [input.membershipId]
    );
    if (subject.rows[0] === undefined || subject.rows[0].protected_primary) throw new Error("Protected owner assignments cannot be changed here.");
    if (actorMembership.role === "manager" && subject.rows[0].role !== "employee") {
      throw new Error("Managers can assign only employee memberships.");
    }
    await client.query(
      `INSERT INTO bm.employee_location_assignments
       (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from, active_until)
       VALUES ($1, $2, $3, $4, $5, 'active', $6::date, $7::date)`,
      [input.tenantId, assignmentId, input.membershipId, input.locationId, input.role, input.activeFrom, input.activeUntil ?? null]
    );
    await insertGrantRows(client, input.tenantId, input.membershipId, actorMembership.membershipId,
      roleTemplate(input.role, input.locationId), "role_template");
    await recordAccessChange(client, input.tenantId, input.actorUserId, assignmentId, 1, "created", "location_assignment.created", input.locationId);
  });
  return assignmentId;
}

export async function changeMembership(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly membershipId: string;
    readonly role: Exclude<TenantRole, "primary_owner">;
    readonly status: "active" | "suspended" | "revoked";
  }
): Promise<void> {
  const actor = await resolvePolicyContext(pool, input.actorUserId, { selectedTenantId: input.tenantId });
  requirePermission(actor, { feature: "memberships", action: "manage_assignments", mutation: true });
  if (actor.membership?.membershipId === input.membershipId) throw new Error("Self-service privilege changes are forbidden.");
  await withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const result = await client.query<{ version: number }>(
      `UPDATE bm.tenant_memberships SET role = $2, status = $3,
         revoked_at = CASE WHEN $3 = 'revoked' THEN transaction_timestamp() ELSE NULL END,
         version = version + 1, updated_at = transaction_timestamp()
       WHERE id = $1 RETURNING version`,
      [input.membershipId, input.role, input.status]
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("Membership was not found.");
    await recordAccessChange(client, input.tenantId, input.actorUserId, input.membershipId, row.version,
      input.status === "revoked" ? "revoked" : "corrected", "membership.changed", null);
  });
}

export interface DelegatePermissionInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly subjectMembershipId: string;
  readonly grant: EffectiveGrant;
}

export async function delegatePermission(pool: DatabasePool, input: DelegatePermissionInput): Promise<string> {
  const actor = await resolvePolicyContext(pool, input.actorUserId, { selectedTenantId: input.tenantId });
  const actorMembership = actor.membership;
  if (actorMembership === undefined || !canDelegateGrant(actorMembership.membershipId, input.subjectMembershipId, actor.grants, input.grant)) {
    throw new Error("Delegation exceeds the actor's authority.");
  }
  const id = randomUUID();
  await withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const subject = await client.query<{ protected_primary: boolean }>(
      "SELECT protected_primary FROM bm.tenant_memberships WHERE id = $1 AND status = 'active'", [input.subjectMembershipId]
    );
    if (subject.rows[0] === undefined || subject.rows[0].protected_primary) throw new Error("Protected owner permissions cannot be changed here.");
    await insertGrantRows(client, input.tenantId, input.subjectMembershipId, actorMembership.membershipId,
      [input.grant], "owner_delegation", [id]);
    await recordAccessChange(client, input.tenantId, input.actorUserId, id, 1, "created", "permission.delegated", input.grant.locationId);
  });
  return id;
}

async function insertGrantRows(
  client: TenantClient,
  tenantId: string,
  membershipId: string,
  grantedByMembershipId: string,
  grants: readonly EffectiveGrant[],
  source: "role_template" | "owner_delegation",
  ids?: readonly string[]
): Promise<void> {
  for (const [index, grant] of grants.entries()) {
    await client.query(
      `INSERT INTO bm.permission_grants
       (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate, granted_by_membership_id, grant_source)
       VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8, $9, $10)`,
      [tenantId, ids?.[index] ?? randomUUID(), membershipId, grant.locationId, grant.feature,
        [...grant.actions], [...grant.fields], grant.canDelegate, grantedByMembershipId, source]
    );
  }
}

export async function recordAccessChange(
  client: TenantClient,
  tenantId: string,
  actorUserId: string,
  recordId: string,
  version: number,
  change: "created" | "corrected" | "cancelled" | "revoked",
  action: string,
  locationId: string | null
): Promise<void> {
  const eventId = randomUUID();
  await client.query(
    `INSERT INTO bm.audit_events
     (tenant_id, id, location_id, actor_id, action, record_type, record_id, record_version, details)
     VALUES ($1, $2, $3, $4, $5, 'access', $6, $7, $8::jsonb)`,
    [tenantId, randomUUID(), locationId, actorUserId, action, recordId, version,
      JSON.stringify({ actor_kind: "user", source: "bm-007" })]
  );
  await client.query(
    `INSERT INTO bm.outbox_events
     (tenant_id, id, location_id, aggregate_type, aggregate_id, aggregate_version, event_type, payload)
     VALUES ($1, $2, $3, 'access', $4, $5, 'access.changed.v1', $6::jsonb)`,
    [tenantId, eventId, locationId, recordId, version, JSON.stringify({
      record_id: recordId, record_kind: "access", previous_version: version === 1 ? null : version - 1,
      new_version: version, affected_periods: [], change
    })]
  );
}
