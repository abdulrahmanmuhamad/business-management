import {
  createSafeDrop,
  getSafeDrop,
  listSafeDrops,
  type DatabasePool,
  type OperationsSessionContext,
  type SafeDropContinuation,
  type SafeDropKeyset,
  type SafeDropPage
} from "@bm/database";
import {
  projectSafeDrop,
  projectSafeDropPage,
  type PublicSafeDrop,
  type PublicSafeDropPage,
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
    readonly idempotencyKey: string;
  }
): Promise<PublicSafeDrop> {
  const body = input.body;
  return createSafeDrop(pool, {
    sessionId: input.sessionId,
    ...(input.supportGrantId === undefined ? {} : { supportGrantId: input.supportGrantId }),
    locationId: input.locationId,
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
