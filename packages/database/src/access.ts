import { randomUUID } from "node:crypto";
import {
  OptimisticConflictError,
  authorize,
  canDelegateGrant,
  permissionActions,
  permissionFeatures,
  type ActiveSupportAccess,
  type EffectiveGrant,
  type PermissionAction,
  type PermissionFeature,
  type PermissionRequest,
  type SupportAction,
  type SupportRecordType
} from "@bm/domain";
import { executeIdempotentCommand } from "./command.js";
import type { DatabasePool, TenantClient } from "./pool.js";
import { withApplicationTransaction, withPolicyTransaction } from "./pool.js";

export type TenantRole = "primary_owner" | "partner" | "manager" | "employee";
export type LocationRole = TenantRole;

export interface TenantMembershipSummary {
  readonly tenantId: string;
  readonly membershipId: string;
  readonly role: TenantRole;
  readonly protectedPrimary: boolean;
  /**
   * A partner who has only some of the stores (owner, 24 Dec 2026, migration 283). `role` stays "manager", so every
   * rule keeps him inside his own stores; at those stores he does what a partner does.
   */
  readonly storePartner?: true;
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
      tenant_id: string; id: string; role: TenantRole; protected_primary: boolean; store_partner?: boolean;
    }>(
      `SELECT tenant_id, id, role, protected_primary, (to_jsonb(tenant_memberships)->>'store_partner')::boolean AS store_partner FROM bm.tenant_memberships
       WHERE user_id = $1 AND status = 'active' ORDER BY created_at, id`,
      [userId]
    );
    return result.rows.map(mapMembership);
  });
}

export async function resolvePolicyContext(
  pool: DatabasePool,
  userId: string,
  options: ResolveOptions = {}
): Promise<AuthenticatedPolicyContext> {
  // One round trip for both checks (PR 5): every signed-in request runs this.
  const identity = await pool.query<{ status: string; platform_active: boolean | null }>(
    `SELECT u.status, (SELECT p.status = 'active' FROM bm_auth.platform_administrators p WHERE p.user_id = u.id) AS platform_active
       FROM bm_auth.users u WHERE u.id = $1`, [userId]);
  if (identity.rows[0]?.status !== "active") throw new Error("Authenticated identity is not active.");
  const platformAdministrator = identity.rows[0]?.platform_active ?? false;

  if (options.supportGrantId !== undefined) {
    if (!platformAdministrator || options.selectedTenantId === undefined) throw new Error("Support context is not authorized.");
    return resolveSupportContext(pool, userId, options.selectedTenantId, options.supportGrantId);
  }

  // Review M5 (20 Dec 2026): a session that already has its business selected (every request after the first) is
  // resolved in ONE policy transaction with actor and business set together: membership, locations and grants. That
  // is 7 database round trips and one pooled connection per request instead of 11 and two. Same checks, same answer;
  // nothing is cached between requests.
  if (options.selectedTenantId !== undefined) {
    const tenantId = options.selectedTenantId;
    return withPolicyTransaction(pool, { actorId: userId, tenantId }, async (client) => {
      const current = await client.query<{ tenant_id: string; id: string; role: TenantRole; protected_primary: boolean }>(
        `SELECT tenant_id, id, role, protected_primary, (to_jsonb(tenant_memberships)->>'store_partner')::boolean AS store_partner FROM bm.tenant_memberships
         WHERE tenant_id = $1 AND user_id = $2 AND status = 'active' FOR SHARE`,
        [tenantId, userId]
      );
      const row = current.rows[0];
      if (row === undefined) throw new Error("Selected tenant is not authorized for this identity.");
      return membershipContext(client, userId, platformAdministrator, mapMembership(row));
    });
  }

  const memberships = await listAccessibleMemberships(pool, userId);
  const selected = memberships.length === 1 ? memberships[0] : undefined;
  if (selected === undefined) {
    return { userId, platformAdministrator, pending: true, locations: [], grants: [], extensionPoints };
  }

  return withPolicyTransaction(pool, { actorId: userId, tenantId: selected.tenantId }, async (client) => {
    const current = await client.query<{
      tenant_id: string; id: string; role: TenantRole; protected_primary: boolean; store_partner?: boolean;
    }>(
      `SELECT tenant_id, id, role, protected_primary, (to_jsonb(tenant_memberships)->>'store_partner')::boolean AS store_partner FROM bm.tenant_memberships
       WHERE id = $1 AND user_id = $2 AND status = 'active' FOR SHARE`,
      [selected.membershipId, userId]
    );
    const row = current.rows[0];
    if (row === undefined) throw new Error("Selected tenant authority is no longer active.");
    return membershipContext(client, userId, platformAdministrator, mapMembership(row));
  });
}

async function membershipContext(
  client: TenantClient, userId: string, platformAdministrator: boolean, membership: TenantMembershipSummary
): Promise<AuthenticatedPolicyContext> {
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
         AND assignment.active_from <= (statement_timestamp() AT TIME ZONE location.timezone)::date
         AND (assignment.active_until IS NULL OR
              assignment.active_until >= (statement_timestamp() AT TIME ZONE location.timezone)::date)
       ORDER BY location.name, location.id`,
      [membership.membershipId]
    );
  const grants = await loadEffectiveGrants(client, membership.membershipId);
  return {
    userId, platformAdministrator, pending: false, tenantId: membership.tenantId, membership,
    locations: locations.rows.map((item) => ({
      locationId: item.location_id, name: item.name, role: item.location_role
    })),
    grants, extensionPoints
  };
}

function mapMembership(row: {
  tenant_id: string; id: string; role: TenantRole; protected_primary: boolean; store_partner?: boolean;
}): TenantMembershipSummary {
  return {
    tenantId: row.tenant_id, membershipId: row.id, role: row.role,
    protectedPrimary: row.protected_primary, ...(row.store_partner === true ? { storePartner: true as const } : {})
  };
}

async function resolveSupportContext(
  pool: DatabasePool,
  userId: string,
  tenantId: string,
  grantId: string
): Promise<AuthenticatedPolicyContext> {
  return withPolicyTransaction(pool, { actorId: userId, tenantId, supportGrantId: grantId }, async (client) => {
    const support = await loadCurrentSupportAccess(client, userId, grantId);
    return {
      userId, platformAdministrator: true, pending: false, tenantId, locations: [], grants: [],
      supportGrantId: grantId, support, extensionPoints
    };
  });
}

export async function loadCurrentSupportAccess(
  client: TenantClient,
  userId: string,
  grantId: string
): Promise<ActiveSupportAccess> {
  const result = await client.query<{
    mode: "READ_ONLY" | "FULL"; locations: string[]; scope_contract_version: number;
    public_actions: SupportAction[]; public_fields: string[]; record_types: SupportRecordType[];
  }>(
    `SELECT support.mode, support.locations, support.scope_contract_version,
       support.public_actions, support.public_fields, support.record_types
     FROM bm.support_grants AS support
     WHERE support.id = $1 AND support.administrator_user_id = $2 AND support.status = 'approved'
       AND support.scope_contract_version = 1
       AND bm.is_active_platform_administrator(support.administrator_user_id)
       AND support.starts_at <= statement_timestamp() AND statement_timestamp() < support.ends_at`,
    [grantId, userId]
  );
  const row = result.rows[0];
  if (row === undefined) throw new Error("Support grant is not active.");
  return {
    scopeContractVersion: row.scope_contract_version,
    mode: row.mode,
    locations: row.locations,
    recordTypes: row.record_types,
    publicActions: row.public_actions,
    publicFields: row.public_fields
  };
}

export async function loadEffectiveGrants(
  client: TenantClient,
  membershipId: string
): Promise<readonly EffectiveGrant[]> {
  const result = await client.query<{
    location_id: string | null; feature: PermissionFeature; actions: PermissionAction[];
    fields: string[]; can_delegate: boolean;
  }>(
    `WITH RECURSIVE relevant_membership(id) AS (
       SELECT $1::uuid
       UNION
       SELECT grant_row.granted_by_membership_id
       FROM bm.permission_grants grant_row
       JOIN relevant_membership child ON child.id = grant_row.membership_id
       WHERE grant_row.tenant_id = bm.current_tenant_id()
         AND grant_row.granted_by_membership_id IS NOT NULL
     ), candidate AS (
       SELECT grant_row.*, membership.role AS membership_role, membership.protected_primary
       FROM bm.permission_grants grant_row
       JOIN bm.tenant_memberships membership
         ON membership.tenant_id = grant_row.tenant_id AND membership.id = grant_row.membership_id
       WHERE grant_row.membership_id IN (SELECT id FROM relevant_membership)
         AND membership.status = 'active' AND grant_row.revoked_at IS NULL
         AND grant_row.starts_at <= statement_timestamp()
         AND (grant_row.ends_at IS NULL OR statement_timestamp() < grant_row.ends_at)
     ), role_valid AS (
       SELECT grant_row.* FROM candidate grant_row
       WHERE grant_row.grant_source = 'role_template' AND (
         (grant_row.protected_primary AND grant_row.membership_role = 'primary_owner' AND grant_row.location_id IS NULL) OR
         (grant_row.membership_role = 'partner' AND grant_row.location_id IS NULL) OR
         EXISTS (
           SELECT 1 FROM bm.employee_location_assignments assignment
           JOIN bm.locations assignment_location
             ON assignment_location.tenant_id = assignment.tenant_id
            AND assignment_location.id = assignment.location_id
           WHERE assignment.tenant_id = grant_row.tenant_id
             AND assignment.employee_membership_id = grant_row.membership_id
             AND assignment.location_id = grant_row.location_id
             AND assignment.status = 'active'
             AND assignment.active_from <= (statement_timestamp() AT TIME ZONE assignment_location.timezone)::date
             AND (assignment.active_until IS NULL OR
                  assignment.active_until >= (statement_timestamp() AT TIME ZONE assignment_location.timezone)::date)
             AND (
               (assignment.location_role = 'manager' AND grant_row.membership_role = 'manager' AND (
                 (grant_row.feature = 'about' AND grant_row.actions <@ ARRAY['view']::text[] AND NOT grant_row.can_delegate) OR
                 (grant_row.feature = 'location_assignments' AND
                   grant_row.actions <@ ARRAY['view','manage_assignments']::text[])
               )) OR
               (assignment.location_role = 'employee' AND grant_row.membership_role IN ('manager','employee') AND
                 grant_row.feature = 'about' AND grant_row.actions <@ ARRAY['view']::text[] AND
                 grant_row.fields <@ ARRAY['name','location_type','timezone','currency']::text[] AND
                 NOT grant_row.can_delegate)
             )
         )
       )
     ), effective AS (
       SELECT * FROM role_valid
       UNION
       SELECT child.* FROM candidate child
       JOIN effective parent ON parent.membership_id = child.granted_by_membership_id
       WHERE child.grant_source = 'owner_delegation'
         AND parent.can_delegate AND parent.feature = child.feature
         AND (parent.location_id IS NOT DISTINCT FROM child.location_id OR
              (parent.location_id IS NULL AND parent.feature IN ('about','evidence','schedules','operations','sales_categories','financial_reports') AND
               child.location_id IS NOT NULL))
         AND child.actions <@ parent.actions
         AND (ARRAY['*']::text[] <@ parent.fields OR child.fields <@ parent.fields)
         AND (
           child.membership_role = 'partner' OR
           (child.membership_role = 'manager' AND child.feature = 'memberships' AND child.location_id IS NULL) OR
           (child.feature = 'sales_categories' AND child.location_id IS NULL AND child.membership_role = 'manager' AND EXISTS (
             SELECT 1 FROM bm.employee_location_assignments tenant_assignment
             JOIN bm.locations tenant_assignment_location
               ON tenant_assignment_location.tenant_id = tenant_assignment.tenant_id
              AND tenant_assignment_location.id = tenant_assignment.location_id
             WHERE tenant_assignment.tenant_id = child.tenant_id
               AND tenant_assignment.employee_membership_id = child.membership_id
               AND tenant_assignment.status = 'active'
               AND tenant_assignment.active_from <=
                 (statement_timestamp() AT TIME ZONE tenant_assignment_location.timezone)::date
               AND (tenant_assignment.active_until IS NULL OR tenant_assignment.active_until >=
                 (statement_timestamp() AT TIME ZONE tenant_assignment_location.timezone)::date)
           )) OR
           EXISTS (
             SELECT 1 FROM bm.employee_location_assignments assignment
             JOIN bm.locations assignment_location
               ON assignment_location.tenant_id = assignment.tenant_id
              AND assignment_location.id = assignment.location_id
             WHERE assignment.tenant_id = child.tenant_id
               AND assignment.employee_membership_id = child.membership_id
               AND assignment.location_id = child.location_id
               AND assignment.status = 'active'
               AND assignment.active_from <= (statement_timestamp() AT TIME ZONE assignment_location.timezone)::date
               AND (assignment.active_until IS NULL OR
                    assignment.active_until >= (statement_timestamp() AT TIME ZONE assignment_location.timezone)::date)
           )
         )
     )
     SELECT DISTINCT location_id, feature, actions, fields, can_delegate
     FROM effective WHERE membership_id = $1`,
    [membershipId]
  );
  return result.rows.map((row) => ({
    locationId: row.location_id, feature: row.feature, actions: row.actions,
    fields: row.fields, canDelegate: row.can_delegate
  }));
}

export function requirePermission(context: AuthenticatedPolicyContext, request: PermissionRequest): void {
  requireGrants(context.grants, request, context.support);
}

function requireGrants(
  grants: readonly EffectiveGrant[],
  request: PermissionRequest,
  support?: ActiveSupportAccess
): void {
  const decision = authorize({ grants, ...(support === undefined ? {} : { support }) }, request);
  if (!decision.allowed) throw new Error(`Permission denied: ${decision.reason}.`);
}

async function lockAndLoadActor(
  client: TenantClient,
  userId: string,
  serializeMutation = true
): Promise<{ membership: TenantMembershipSummary; grants: readonly EffectiveGrant[] }> {
  // Mutations in this boundary share a tenant-scoped lock. Row locks below also
  // coordinate with direct SQL revocation, while this lock prevents lock-upgrade
  // deadlocks between two compliant access commands.
  if (serializeMutation) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended(bm.current_tenant_id()::text, 0))");
  }
  const current = await client.query<{
    tenant_id: string; id: string; role: TenantRole; protected_primary: boolean; store_partner?: boolean;
  }>(
    `SELECT tenant_id, id, role, protected_primary, (to_jsonb(tenant_memberships)->>'store_partner')::boolean AS store_partner FROM bm.tenant_memberships
     WHERE tenant_id = bm.current_tenant_id() AND user_id = $1 AND status = 'active' FOR SHARE`,
    [userId]
  );
  const row = current.rows[0];
  if (row === undefined) throw new Error("Active tenant membership is required.");
  await client.query("SELECT id FROM bm.permission_grants ORDER BY id FOR SHARE");
  await client.query(
    "SELECT id FROM bm.employee_location_assignments WHERE employee_membership_id = $1 ORDER BY id FOR SHARE",
    [row.id]
  );
  return { membership: mapMembership(row), grants: await loadEffectiveGrants(client, row.id) };
}

const allActions = [...permissionActions];
const allFields = ["*"];

/**
 * A partner gets everything the person adding them holds for the whole business (owner, 21 Dec 2026): all of it
 * from the owner, never more than they hold from a restricted partner. Accepting an invitation does the same in
 * the database (bm.partner_access_seed, migration 280).
 */
function partnerGrants(actorGrants: readonly EffectiveGrant[]): readonly EffectiveGrant[] {
  const widest = new Map<PermissionFeature, EffectiveGrant>();
  for (const grant of actorGrants) {
    if (grant.locationId !== null || !grant.canDelegate || !grant.fields.includes("*")) continue;
    const held = widest.get(grant.feature);
    if (held === undefined || grant.actions.length > held.actions.length) {
      widest.set(grant.feature, { ...grant, fields: allFields });
    }
  }
  return [...widest.values()];
}

function roleTemplate(role: Exclude<TenantRole, "partner">, locationId: string | null): readonly EffectiveGrant[] {
  if (role === "primary_owner") {
    // Later migrations seed their reviewed feature roots with database
    // triggers. Keeping the original template list stable also lets current
    // binaries operate while a rolling migration has applied only 001-026.
    const roleFeatures = permissionFeatures.filter((feature) =>
      !["schedules", "operations", "advances", "retention", "sales_categories"].includes(feature)
    );
    return roleFeatures.map((feature) => ({
      locationId: null, feature, actions: allActions, fields: allFields, canDelegate: true
    }));
  }
  if (role === "manager") {
    if (locationId === null) return [];
    return [
      { locationId, feature: "about", actions: ["view"], fields: allFields, canDelegate: false },
      {
        locationId, feature: "location_assignments", actions: ["view", "manage_assignments"],
        fields: allFields, canDelegate: true
      }
    ];
  }
  return locationId === null ? [] : [{
    locationId, feature: "about", actions: ["view"],
    fields: ["name", "location_type", "timezone", "currency"], canDelegate: false
  }];
}

function hasManagerSetupAuthority(grants: readonly EffectiveGrant[], locationId: string): boolean {
  const operations = grants.find((grant) => grant.feature === "operations" && grant.locationId === locationId
    && grant.canDelegate && ["view", "create", "edit"].every((action) => grant.actions.includes(action as PermissionAction))
    && (grant.fields.includes("*") || grant.fields.includes("operations.*")));
  const schedules = grants.find((grant) => grant.feature === "schedules" && grant.locationId === locationId
    && grant.canDelegate && ["view", "create", "edit", "cancel", "approve"].every((action) => grant.actions.includes(action as PermissionAction))
    && (grant.fields.includes("*") || (grant.fields.includes("schedule") && grant.fields.includes("operations.*"))));
  return operations !== undefined && schedules !== undefined;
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
  readonly idempotencyKey: string;
}

export async function addTenantMembership(pool: DatabasePool, input: AddMembershipInput): Promise<string> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    requireGrants(actor.grants, { feature: "memberships", action: "manage_assignments", mutation: true });
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "membership.create",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const membershipId = randomUUID();
      await client.query(
        `INSERT INTO bm.tenant_memberships
         (tenant_id, id, user_id, role, status, protected_primary, activated_at)
         VALUES ($1, $2, $3, $4, 'active', false, transaction_timestamp())`,
        [input.tenantId, membershipId, input.subjectUserId, input.role]
      );
      if (input.role === "partner") {
        await insertGrantRows(client, input.tenantId, membershipId, actor.membership.membershipId,
          partnerGrants(actor.grants), "owner_delegation");
      }
      await recordAccessChange(client, input.tenantId, input.actorUserId, membershipId, 1,
        "created", "membership.created", null);
      return membershipId;
    });
  });
}

export interface AssignLocationInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly membershipId: string;
  readonly locationId: string;
  readonly role: "manager" | "employee";
  readonly activeFrom: string;
  readonly activeUntil?: string;
  readonly idempotencyKey: string;
}

export async function assignLocation(pool: DatabasePool, input: AssignLocationInput): Promise<string> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    requireGrants(actor.grants, {
      feature: "location_assignments", action: "manage_assignments", locationId: input.locationId,
      mutation: true, protectedOwnerMutation: actor.membership.membershipId === input.membershipId
    });
    if (actor.membership.membershipId === input.membershipId) throw new Error("Managers cannot assign themselves.");
    const partner = actor.membership.storePartner === true;
    if (actor.membership.role === "manager" && input.role !== "employee" && !partner) {
      throw new Error("Manager delegation cannot create another manager.");
    }
    if (actor.membership.role === "manager" && !hasManagerSetupAuthority(actor.grants, input.locationId)) {
      throw new Error("Manager location setup authority is not active.");
    }
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "location_assignment.create",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const subject = await client.query<{ protected_primary: boolean; role: TenantRole }>(
        "SELECT protected_primary, role FROM bm.tenant_memberships WHERE id = $1 AND status = 'active' FOR SHARE",
        [input.membershipId]
      );
      const subjectRow = subject.rows[0];
      if (subjectRow === undefined || subjectRow.protected_primary) {
        throw new Error("Protected owner assignments cannot be changed here.");
      }
      if (input.role === "manager" && subjectRow.role !== "manager") {
        throw new Error("Only manager memberships can receive manager assignments.");
      }
      if (actor.membership.role === "manager" && subjectRow.role !== "employee" && !(partner && subjectRow.role === "manager" && input.role === "manager")) {
        throw new Error("Managers can assign only employee memberships.");
      }
      const assignmentId = randomUUID();
      await client.query(
        `INSERT INTO bm.employee_location_assignments
         (tenant_id, id, employee_membership_id, location_id, location_role, status, active_from, active_until)
         VALUES ($1, $2, $3, $4, $5, 'active', $6::date, $7::date)`,
        [input.tenantId, assignmentId, input.membershipId, input.locationId, input.role,
          input.activeFrom, input.activeUntil ?? null]
      );
      await insertGrantRows(client, input.tenantId, input.membershipId, actor.membership.membershipId,
        roleTemplate(input.role, input.locationId), "role_template");
      await recordAccessChange(client, input.tenantId, input.actorUserId, assignmentId, 1,
        "created", "location_assignment.created", input.locationId);
      return assignmentId;
    });
  });
}

export interface AccessMutationResult {
  readonly id: string;
  readonly version: number;
}

export async function changeMembership(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly membershipId: string;
    readonly role: Exclude<TenantRole, "primary_owner">;
    readonly status: "active" | "suspended" | "revoked";
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }
): Promise<AccessMutationResult> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    if (actor.membership.role === "manager") {
      // Owner, 17 Nov 2026: a manager may move people at their own stores between Employee and Manager, nothing more.
      if (input.status !== "active" || (input.role !== "employee" && input.role !== "manager")) {
        throw new Error("Permission denied: managers only switch people between Employee and Manager.");
      }
      const reachable = await client.query<{ location_id: string; role: TenantRole; status: string }>(
        `SELECT a.location_id, m.role, m.status FROM bm.employee_location_assignments a
           JOIN bm.tenant_memberships m ON m.tenant_id = a.tenant_id AND m.id = a.employee_membership_id
          WHERE a.employee_membership_id = $1 AND a.status = 'active'`, [input.membershipId]);
      const subject = reachable.rows[0];
      if (subject === undefined || subject.status !== "active" || (subject.role !== "employee" && subject.role !== "manager") ||
          !reachable.rows.some((row) => authorize({ grants: actor.grants }, {
            feature: "location_assignments", action: "manage_assignments", locationId: row.location_id, mutation: true }).allowed)) {
        throw new Error("Permission denied: denied_by_default.");
      }
    } else {
      requireGrants(actor.grants, { feature: "memberships", action: "manage_assignments", mutation: true });
    }
    if (actor.membership.membershipId === input.membershipId) {
      throw new Error("Self-service privilege changes are forbidden.");
    }
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "membership.change",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const current = await client.query<{ version: number; role: TenantRole; status: string; protected_primary: boolean; store_partner: boolean | null }>(
        "SELECT version, role, status, protected_primary, (to_jsonb(tenant_memberships)->>'store_partner')::boolean AS store_partner FROM bm.tenant_memberships WHERE id = $1 FOR UPDATE",
        [input.membershipId]
      );
      const row = current.rows[0];
      if (row === undefined) throw new Error("Membership was not found.");
      if (row.protected_primary) throw new Error("protected primary owner authority cannot be changed.");
      if (row.version !== input.expectedVersion) {
        throw new OptimisticConflictError(input.expectedVersion, row.version);
      }
      // A partner with only some stores is kept as a manager of those stores (migration 283). Suspending him and
      // bringing him back never makes him a partner for every store: he comes back with no stores until the owner
      // chooses them again. Any other role ends that.
      const storePartner = row.store_partner === true;
      if (storePartner && input.role !== "partner") await client.query("SELECT bm.store_partner_end($1)", [input.membershipId]);
      const nextRole = storePartner && input.role === "partner" ? "manager" : input.role;
      const result = await client.query<{ version: number }>(
        `UPDATE bm.tenant_memberships SET role = $2, status = $3,
           revoked_at = CASE WHEN $3 = 'revoked' THEN transaction_timestamp() ELSE NULL END,
           version = version + 1, updated_at = transaction_timestamp()
         WHERE id = $1 RETURNING version`,
        [input.membershipId, nextRole, input.status]
      );
      const version = result.rows[0]?.version;
      if (version === undefined) throw new Error("Membership mutation did not persist.");
      // Employee <-> Manager while staying active: the database keeps the person at their locations with the
      // new role and the standard preset for it (migration 153), so nothing is deactivated here.
      const carriedOver = row.status === "active" && input.status === "active" && row.role !== nextRole &&
        (row.role === "employee" || row.role === "manager") && (nextRole === "employee" || nextRole === "manager");
      // A suspended or revoked partner lost every grant, so coming back needs them again (migration 280).
      const partnerReturns = nextRole === "partner" && input.status === "active" && row.status !== "active";
      if (!carriedOver && (row.role !== nextRole || input.status !== "active" || partnerReturns)) {
        await client.query(
          `UPDATE bm.permission_grants AS grant_row
           SET revoked_at = transaction_timestamp(), version = grant_row.version + 1
           WHERE membership_id = $1 AND revoked_at IS NULL
             AND NOT COALESCE((to_jsonb(grant_row)->>'assignment_default')::boolean, false)`,
          [input.membershipId]
        );
        await client.query(
          `UPDATE bm.employee_location_assignments SET status = 'inactive', version = version + 1,
             updated_at = transaction_timestamp()
           WHERE employee_membership_id = $1 AND status = 'active'`,
          [input.membershipId]
        );
        if (input.status === "active" && nextRole === "partner") {
          await insertGrantRows(client, input.tenantId, input.membershipId, actor.membership.membershipId,
            partnerGrants(actor.grants), "owner_delegation");
        }
      }
      await recordAccessChange(client, input.tenantId, input.actorUserId, input.membershipId, version,
        input.status === "revoked" ? "revoked" : "corrected", "membership.changed", null);
      return { id: input.membershipId, version };
    });
  });
}

export async function changeLocationAssignment(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly assignmentId: string;
    readonly role: "manager" | "employee";
    readonly status: "active" | "inactive";
    readonly activeFrom: string;
    readonly activeUntil?: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }
): Promise<AccessMutationResult> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    const current = await client.query<{
      version: number; location_id: string; employee_membership_id: string; protected_primary: boolean;
      membership_role: TenantRole;
    }>(
      `SELECT assignment.version, assignment.location_id, assignment.employee_membership_id,
         membership.protected_primary, membership.role AS membership_role
       FROM bm.employee_location_assignments assignment
       JOIN bm.tenant_memberships membership
         ON membership.tenant_id = assignment.tenant_id AND membership.id = assignment.employee_membership_id
       WHERE assignment.id = $1 FOR UPDATE OF assignment, membership`,
      [input.assignmentId]
    );
    const row = current.rows[0];
    if (row === undefined) throw new Error("Location assignment was not found.");
    requireGrants(actor.grants, {
      feature: "location_assignments", action: "manage_assignments", locationId: row.location_id,
      mutation: true, protectedOwnerMutation: row.protected_primary
    });
    if (actor.membership.role === "manager" && !hasManagerSetupAuthority(actor.grants, row.location_id)) {
      throw new Error("Manager location setup authority is not active.");
    }
    if (actor.membership.membershipId === row.employee_membership_id) {
      throw new Error("Managers cannot change their own assignment.");
    }
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "location_assignment.change",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      if (row.version !== input.expectedVersion) {
        throw new OptimisticConflictError(input.expectedVersion, row.version);
      }
      if (input.role === "manager" && row.membership_role !== "manager") {
        throw new Error("Only manager memberships can receive manager assignments.");
      }
      const result = await client.query<{ version: number }>(
        `UPDATE bm.employee_location_assignments SET location_role = $2, status = $3,
           active_from = $4::date, active_until = $5::date, version = version + 1,
           updated_at = transaction_timestamp()
         WHERE id = $1 RETURNING version`,
        [input.assignmentId, input.role, input.status, input.activeFrom, input.activeUntil ?? null]
      );
      const version = result.rows[0]?.version;
      if (version === undefined) throw new Error("Assignment mutation did not persist.");
      // Assignment state and effective dates already fence every location grant.
      // Keep explicit grants and their history intact; the database trigger applies
      // the narrow employee Operations default when the resulting assignment is
      // eligible, without erasing an owner's separate restrictions or grants.
      if (input.status === "active") {
        await insertGrantRows(client, input.tenantId, row.employee_membership_id,
          actor.membership.membershipId, roleTemplate(input.role, row.location_id), "role_template");
      }
      await recordAccessChange(client, input.tenantId, input.actorUserId, input.assignmentId, version,
        input.status === "inactive" ? "revoked" : "corrected", "location_assignment.changed", row.location_id);
      return { id: input.assignmentId, version };
    });
  });
}

export interface DelegatePermissionInput {
  readonly tenantId: string;
  readonly actorUserId: string;
  readonly subjectMembershipId: string;
  readonly grant: EffectiveGrant;
  readonly idempotencyKey: string;
}

export async function delegatePermission(pool: DatabasePool, input: DelegatePermissionInput): Promise<string> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    if (!canDelegateGrant(actor.membership.membershipId, input.subjectMembershipId, actor.grants, input.grant)) {
      throw new Error("Delegation exceeds the actor's current authority.");
    }
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "permission.delegate",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      const subject = await client.query<{ protected_primary: boolean }>(
        "SELECT protected_primary FROM bm.tenant_memberships WHERE id = $1 AND status = 'active' FOR SHARE",
        [input.subjectMembershipId]
      );
      if (subject.rows[0] === undefined || subject.rows[0].protected_primary) {
        throw new Error("Protected owner permissions cannot be changed here.");
      }
      const id = randomUUID();
      await insertGrantRows(client, input.tenantId, input.subjectMembershipId,
        actor.membership.membershipId, [input.grant], "owner_delegation", [id]);
      await recordAccessChange(client, input.tenantId, input.actorUserId, id, 1,
        "created", "permission.delegated", input.grant.locationId);
      return id;
    });
  });
}

export async function revokePermission(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly grantId: string;
    readonly expectedVersion: number;
    readonly idempotencyKey: string;
  }
): Promise<AccessMutationResult> {
  return withPolicyTransaction(pool, { actorId: input.actorUserId, tenantId: input.tenantId }, async (client) => {
    const actor = await lockAndLoadActor(client, input.actorUserId);
    const current = await client.query<{
      version: number; membership_id: string; location_id: string | null; feature: PermissionFeature;
      actions: PermissionAction[]; fields: string[]; can_delegate: boolean; protected_primary: boolean;
      revoked_at: Date | null;
    }>(
      `SELECT grant_row.version, grant_row.membership_id, grant_row.location_id, grant_row.feature,
         grant_row.actions, grant_row.fields, grant_row.can_delegate, grant_row.revoked_at,
         membership.protected_primary
       FROM bm.permission_grants grant_row
       JOIN bm.tenant_memberships membership
         ON membership.tenant_id = grant_row.tenant_id AND membership.id = grant_row.membership_id
       WHERE grant_row.id = $1 FOR UPDATE OF grant_row`,
      [input.grantId]
    );
    const row = current.rows[0];
    if (row === undefined) throw new Error("Permission grant was not found.");
    const grant: EffectiveGrant = {
      locationId: row.location_id, feature: row.feature, actions: row.actions,
      fields: row.fields, canDelegate: row.can_delegate
    };
    if (row.protected_primary ||
        !canDelegateGrant(actor.membership.membershipId, row.membership_id, actor.grants, grant)) {
      throw new Error("Permission revocation exceeds the actor's current authority.");
    }
    return executeIdempotentCommand(client, {
      tenantId: input.tenantId, actorId: input.actorUserId, operation: "permission.revoke",
      idempotencyKey: input.idempotencyKey, payload: input
    }, async () => {
      if (row.revoked_at !== null) throw new Error("Permission grant is no longer active.");
      if (row.version !== input.expectedVersion) {
        throw new OptimisticConflictError(input.expectedVersion, row.version);
      }
      const result = await client.query<{ version: number }>(
        `UPDATE bm.permission_grants SET revoked_at = transaction_timestamp(), version = version + 1
         WHERE id = $1 RETURNING version`,
        [input.grantId]
      );
      const version = result.rows[0]?.version;
      if (version === undefined) throw new Error("Permission revocation did not persist.");
      await recordAccessChange(client, input.tenantId, input.actorUserId, input.grantId, version,
        "revoked", "permission.revoked", row.location_id);
      return { id: input.grantId, version };
    });
  });
}

export interface LocationAboutRecord {
  readonly id: string;
  readonly name: string;
  readonly location_type: string;
  readonly timezone: string;
  readonly currency: string;
  readonly current_business_date: string;
  readonly business_day_cutoff: string;
}

export interface ApplyLocationOperationsPresetInput {
  readonly sessionId: string;
  readonly locationId: string;
  readonly membershipId: string;
  readonly kind: "employee" | "manager" | "manager_no_payroll";
  readonly includeCancel: boolean;
  readonly expectedAssignmentVersion: number;
  readonly idempotencyKey: string;
}

export interface LocationOperationsPresetResult {
  readonly locationId: string;
  readonly membershipId: string;
  readonly assignmentId: string;
  readonly assignmentVersion: number;
  readonly kind: "employee" | "manager" | "manager_no_payroll";
  readonly includeCancel: boolean;
  readonly operationsGrantId: string;
  readonly schedulesGrantId: string;
  readonly createdGrantIds: readonly string[];
}

export function applyLocationOperationsPreset(
  pool: DatabasePool,
  input: ApplyLocationOperationsPresetInput
): Promise<LocationOperationsPresetResult> {
  if (!Number.isSafeInteger(input.expectedAssignmentVersion) || input.expectedAssignmentVersion < 1) {
    throw new TypeError("Expected assignment version must be a positive integer.");
  }
  if (input.idempotencyKey.trim().length < 1 || input.idempotencyKey.length > 200) {
    throw new TypeError("Idempotency key must contain 1 to 200 characters.");
  }
  const includeCancel = input.kind === "employee" ? true : input.includeCancel;
  return withApplicationTransaction(pool, async (client) => {
    const result = await client.query<{ result: LocationOperationsPresetResult }>(
      "SELECT bm.apply_location_operations_preset($1,$2,$3,$4,$5,$6,$7) AS result",
      [input.sessionId, input.locationId, input.membershipId, input.kind,
        includeCancel, input.expectedAssignmentVersion, input.idempotencyKey]
    );
    const value = result.rows[0]?.result;
    if (value === undefined) throw new Error("Operations preset returned no result.");
    return value;
  });
}

export async function readAuthorizedLocationAbout(
  pool: DatabasePool,
  input: {
    readonly tenantId: string;
    readonly actorUserId: string;
    readonly locationId: string;
    readonly supportGrantId?: string;
  }
): Promise<LocationAboutRecord | undefined> {
  return withPolicyTransaction(pool, {
    actorId: input.actorUserId,
    tenantId: input.tenantId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId })
  }, async (client) => {
    const request: PermissionRequest = {
      locationId: input.locationId,
      feature: "about",
      action: "view",
      fields: ["name", "location_type", "timezone", "currency"]
    };
    if (input.supportGrantId === undefined) {
      const actor = await lockAndLoadActor(client, input.actorUserId, false);
      requireGrants(actor.grants, request);
    } else {
      const support = await loadCurrentSupportAccess(client, input.actorUserId, input.supportGrantId);
      requireGrants([], request, support);
    }
    const result = await client.query<LocationAboutRecord>(
      `SELECT id, name, location_type, timezone, currency,
         to_char(business_day_cutoff, 'HH24:MI:SS') AS business_day_cutoff,
         to_char(
           CASE WHEN (statement_timestamp() AT TIME ZONE timezone)::time < business_day_cutoff
             THEN (statement_timestamp() AT TIME ZONE timezone)::date - 1
             ELSE (statement_timestamp() AT TIME ZONE timezone)::date
           END,
           'YYYY-MM-DD'
         ) AS current_business_date
       FROM bm.locations WHERE id = $1`,
      [input.locationId]
    );
    return result.rows[0];
  });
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
       (tenant_id, id, membership_id, location_id, feature, actions, fields, can_delegate,
        granted_by_membership_id, grant_source)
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
    [tenantId, randomUUID(), locationId, recordId, version, JSON.stringify({
      record_id: recordId, record_kind: "access", previous_version: version === 1 ? null : version - 1,
      new_version: version, affected_periods: [], change
    })]
  );
}
