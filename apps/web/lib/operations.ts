import {
  cancelSafeDrop,
  cancelPayout,
  correctSafeDrop,
  correctPayout,
  createPayout,
  createPermanentVendor,
  createSafeDrop,
  getPayout,
  getPermanentVendor,
  getSafeDrop,
  listPayouts,
  listPayoutRevisions,
  listPermanentVendors,
  listSafeDrops,
  listSafeDropRevisions,
  type DatabasePool,
  type OperationsSessionContext,
  type PayoutPage,
  type PayoutRevisionPage,
  type OperationStatusFilter,
  type PermanentVendorPage,
  type SafeDropContinuation,
  type SafeDropKeyset,
  type SafeDropPage,
  type SafeDropRevisionPage
} from "@bm/database";
import {
  projectPayout,
  projectPayoutMutationResult,
  projectPayoutPage,
  projectPayoutRevision,
  projectPayoutRevisionPage,
  projectPermanentVendor,
  projectPermanentVendorPage,
  projectSafeDrop,
  projectSafeDropMutationResult,
  projectSafeDropPage,
  projectSafeDropRevision,
  projectSafeDropRevisionPage,
  type PublicSafeDrop,
  type PublicSafeDropPage,
  type PayoutCreateCommand,
  type PayoutCancellationCommand,
  type PayoutCorrectionCommand,
  type SafeDropCancellationCommand,
  type SafeDropCorrectionCommand,
  type SafeDropCreateCommand
} from "@bm/domain";

export interface SafeDropApplicationPage {
  readonly foundation: SafeDropPage;
  readonly project: (nextCursor: string | null) => PublicSafeDropPage;
}

export function operationsSession(current: {
  readonly session: { readonly session: { readonly id: string } };
  readonly policy: { readonly supportGrantId?: string };
}): OperationsSessionContext {
  return current.policy.supportGrantId === undefined
    ? { sessionId: current.session.session.id }
    : { sessionId: current.session.session.id, supportGrantId: current.policy.supportGrantId };
}

export function createSafeDropApplication(
  pool: DatabasePool,
  input: OperationsSessionContext & {
    readonly locationId: string;
    readonly body: SafeDropCreateCommand;
    readonly forEmployee?: string;
    readonly idempotencyKey: string;
  }
): Promise<PublicSafeDrop> {
  const body = input.body;
  return createSafeDrop(pool, {
    sessionId: input.sessionId,
    enforceLargeAmountCap: true,
    ...(input.largeAmountConfirmed === true ? { largeAmountConfirmed: true } : {}),
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    ...(input.forEmployee === undefined ? {} : { forEmployee: input.forEmployee }),
    occurredAt: body.occurredAt,
    shiftAssignmentId: body.shiftAssignmentId,
    ...(body.notes === undefined ? {} : { notes: body.notes }),
    ...(body.evidenceIds === undefined ? {} : { evidenceIds: body.evidenceIds }),
    category: body.category,
    amount: body.amount,
    pncMachineId: body.pncMachineId,
    idempotencyKey: input.idempotencyKey
  }).then(projectSafeDrop);
}

export function correctSafeDropApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly body: SafeDropCorrectionCommand;
  readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  const body = input.body;
  return correctSafeDrop(pool, {
    sessionId: input.sessionId,
    enforceLargeAmountCap: true,
    ...(input.largeAmountConfirmed === true ? { largeAmountConfirmed: true } : {}),
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId, recordId: input.recordId,
    ...(body.expectedVersion === undefined ? {} : { expectedVersion: body.expectedVersion }),
    ...(body.expectedRevisionId === undefined ? {} : { expectedRevisionId: body.expectedRevisionId }),
    occurredAt: body.occurredAt,
    ...(body.notes === undefined ? {} : { notes: body.notes }),
    ...(body.evidenceIds === undefined ? {} : { evidenceIds: body.evidenceIds }),
    category: body.category, amount: body.amount, pncMachineId: body.pncMachineId,
    // Always sent: without a chosen day the database refuses a change to PNC (migration 274).
    pncDay: body.pncDay ?? null,
    idempotencyKey: input.idempotencyKey
  }).then((result) => projectSafeDropMutationResult(result));
}

export function cancelSafeDropApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly body: SafeDropCancellationCommand;
  readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return cancelSafeDrop(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId, recordId: input.recordId,
    ...(input.body.expectedVersion === undefined ? {} : { expectedVersion: input.body.expectedVersion }),
    ...(input.body.expectedRevisionId === undefined ? {} : {
      expectedRevisionId: input.body.expectedRevisionId
    }),
    cancellationReason: input.body.cancellationReason,
    idempotencyKey: input.idempotencyKey
  }).then((result) => projectSafeDropMutationResult(result));
}

export async function getSafeDropApplication(
  pool: DatabasePool,
  input: OperationsSessionContext & { readonly locationId: string; readonly recordId: string }
): Promise<PublicSafeDrop | null> {
  const result = await getSafeDrop(pool, input);
  return result === null ? null : projectSafeDrop(result);
}

export async function listSafeDropsApplication(
  pool: DatabasePool,
  input: OperationsSessionContext & {
    readonly locationId: string;
    readonly businessDate: string;
    readonly limit: number;
    readonly status?: OperationStatusFilter;
    readonly continuation?: SafeDropContinuation;
  }
): Promise<SafeDropApplicationPage> {
  const foundation = await listSafeDrops(pool, input);
  if (foundation.snapshotId !== foundation.totals.snapshotId ||
      foundation.asOf !== foundation.totals.asOf ||
      foundation.businessDay.businessDate !== foundation.totals.businessDate ||
      foundation.hasMore !== (foundation.nextKey !== null)) {
    throw new SafeDropProjectionConflictError();
  }
  return {
    foundation,
    project: (nextCursor) => projectSafeDropPage({
      items: foundation.items,
      totals: foundation.totals,
      nextCursor
    })
  };
}

export interface SafeDropRevisionApplicationPage {
  readonly foundation: SafeDropRevisionPage;
  readonly project: (nextCursor: string | null) => ReturnType<typeof projectSafeDropRevisionPage>;
}

export async function listSafeDropRevisionsApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly limit: number;
  readonly afterRevisionNumber?: number;
}): Promise<SafeDropRevisionApplicationPage | null> {
  const foundation = await listSafeDropRevisions(pool, input);
  if (foundation === null) return null;
  safeProject(() => foundation.items.map(projectSafeDropRevision));
  return {
    foundation,
    project: (nextCursor) => safeProject(() => projectSafeDropRevisionPage(foundation.items, nextCursor))
  };
}

export class SafeDropProjectionConflictError extends Error {
  public constructor() {
    super("Safe Drop snapshot projection is inconsistent.");
    this.name = "SafeDropProjectionConflictError";
  }
}

export function safeDropContinuation(input: {
  readonly snapshotId: string;
  readonly asOf: string;
  readonly after?: SafeDropKeyset;
}): SafeDropContinuation {
  return input.after === undefined
    ? { snapshotId: input.snapshotId, asOf: input.asOf }
    : { snapshotId: input.snapshotId, asOf: input.asOf, after: input.after };
}

export class OperationsProjectionConflictError extends Error {
  public constructor() {
    super("Operations projection is inconsistent.");
    this.name = "OperationsProjectionConflictError";
  }
}

function safeProject<T>(project: () => T): T {
  try { return project(); } catch { throw new OperationsProjectionConflictError(); }
}

export function createPayoutApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly body: PayoutCreateCommand; readonly forEmployee?: string; readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return createPayout(pool, {
    sessionId: input.sessionId,
    enforceLargeAmountCap: true,
    ...(input.largeAmountConfirmed === true ? { largeAmountConfirmed: true } : {}),
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    ...input.body,
    ...(input.forEmployee === undefined ? {} : { forEmployee: input.forEmployee }),
    idempotencyKey: input.idempotencyKey
  })
    .then((result) => safeProject(() => projectPayout(result)));
}

export function correctPayoutApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly body: PayoutCorrectionCommand;
  readonly personalEvidenceRecordId?: string;
  readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return correctPayout(pool, {
    sessionId: input.sessionId,
    enforceLargeAmountCap: true,
    ...(input.largeAmountConfirmed === true ? { largeAmountConfirmed: true } : {}),
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    recordId: input.recordId,
    ...(input.personalEvidenceRecordId === undefined ? {} : {
      personalEvidenceRecordId: input.personalEvidenceRecordId
    }),
    ...input.body,
    idempotencyKey: input.idempotencyKey
  }).then((result) => safeProject(() => projectPayoutMutationResult(result)));
}

export function cancelPayoutApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly body: PayoutCancellationCommand;
  readonly idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  return cancelPayout(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    recordId: input.recordId,
    ...input.body,
    idempotencyKey: input.idempotencyKey
  }).then((result) => safeProject(() => projectPayoutMutationResult(result)));
}

export async function getPayoutApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string;
}): Promise<Record<string, unknown> | null> {
  const result = await getPayout(pool, input);
  return result === null ? null : safeProject(() => projectPayout(result));
}

export interface PayoutApplicationPage {
  readonly foundation: PayoutPage;
  readonly project: (nextCursor: string | null) => ReturnType<typeof projectPayoutPage>;
}

export async function listPayoutsApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly businessDate: string; readonly limit: number;
  readonly status?: OperationStatusFilter;
  readonly continuation?: Parameters<typeof listPayouts>[1]["continuation"];
}): Promise<PayoutApplicationPage> {
  const foundation = await listPayouts(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    businessDate: input.businessDate,
    limit: input.limit,
    ...(input.status === undefined ? {} : { status: input.status }),
    ...(input.continuation === undefined ? {} : { continuation: input.continuation })
  });
  if (foundation.hasMore !== (foundation.nextKey !== null)) throw new OperationsProjectionConflictError();
  safeProject(() => foundation.items.map(projectPayout));
  return { foundation, project: (nextCursor) => safeProject(() => projectPayoutPage(foundation.items, nextCursor)) };
}

export interface PayoutRevisionApplicationPage {
  readonly foundation: PayoutRevisionPage;
  readonly project: (nextCursor: string | null) => ReturnType<typeof projectPayoutRevisionPage>;
}

export async function listPayoutRevisionsApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly locationId: string; readonly recordId: string; readonly limit: number; readonly afterRevisionNumber?: number;
}): Promise<PayoutRevisionApplicationPage | null> {
  const foundation = await listPayoutRevisions(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
    recordId: input.recordId,
    limit: input.limit,
    ...(input.afterRevisionNumber === undefined ? {} : { afterRevisionNumber: input.afterRevisionNumber })
  });
  if (foundation === null) return null;
  safeProject(() => foundation.items.map(projectPayoutRevision));
  return { foundation, project: (nextCursor) => safeProject(() => projectPayoutRevisionPage(foundation.items, nextCursor)) };
}

export function createPermanentVendorApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly pathLocationId: string; readonly name: string; readonly locationIds: readonly string[];
  readonly idempotencyKey: string;
}) {
  return createPermanentVendor(pool, input).then((result) => safeProject(() => projectPermanentVendor(result)));
}

export async function getPermanentVendorApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly pathLocationId: string; readonly vendorId: string;
}) {
  const result = await getPermanentVendor(pool, input);
  return result === null ? null : safeProject(() => projectPermanentVendor(result));
}

export interface PermanentVendorApplicationPage {
  readonly foundation: PermanentVendorPage;
  readonly project: (nextCursor: string | null) => ReturnType<typeof projectPermanentVendorPage>;
}

export async function listPermanentVendorsApplication(pool: DatabasePool, input: OperationsSessionContext & {
  readonly pathLocationId: string; readonly limit: number; readonly afterVendorId?: string;
}): Promise<PermanentVendorApplicationPage> {
  const foundation = await listPermanentVendors(pool, input);
  safeProject(() => foundation.items.map(projectPermanentVendor));
  return { foundation,
    project: (nextCursor) => safeProject(() => projectPermanentVendorPage(foundation.items, nextCursor)) };
}
