// Security review L4 (20 Dec 2026), accepted: these limits live in this process's memory. They reset on each deploy
// and are per web container. That is correct for the single web container staging runs today. Before running a
// second web container, move them to bm_auth.rate_limits (the table the sign-in limits already share).
export const BUSINESS_MUTATION_LIMIT = 30;
export const BUSINESS_MUTATION_WINDOW_MILLISECONDS = 60_000;
export const BUSINESS_READ_LIMIT = BUSINESS_MUTATION_LIMIT;
export const BUSINESS_READ_WINDOW_MILLISECONDS = BUSINESS_MUTATION_WINDOW_MILLISECONDS;
export const ENROLLMENT_OPERATION_LIMIT = 30;
export const ENROLLMENT_OPERATION_WINDOW_MILLISECONDS = 60_000;

const MAXIMUM_RATE_LIMIT_ENTRIES = 10_000;

/**
 * Messages (25 Dec 2026) has its own limits per minute. An open chat asks for news every 5 seconds (12 a minute) on every
 * tab and device of the person, the menu badge asks too, and reading is recorded by itself while scrolling.
 */
export const MESSAGE_OPERATION_LIMITS = {
  "messages.chat.read": 120,
  "messages.unread.read": 60,
  "messages.read": 120,
  "messages.photo.read": 240,
  "messages.send": 60,
  "messages.write": 60,
  "messages.reads.write": 120,
  "messages.photo.write": 30,
  "messages.keys.write": 10,
  "messages.pin_access.write": 30
} as const;
type MessageOperation = keyof typeof MESSAGE_OPERATION_LIMITS;
export type MessageReadOperation = Extract<MessageOperation, `${string}.read`>;
export type MessageMutationOperation = Exclude<MessageOperation, MessageReadOperation>;
const limitFor = (operation: string, standard: number): number => Object.hasOwn(MESSAGE_OPERATION_LIMITS, operation) ? MESSAGE_OPERATION_LIMITS[operation as MessageOperation] : standard;

export type BusinessMutationOperation =
  | MessageMutationOperation
  | "reports.request"
  | "notifications.write"
  | "owner_confirmations.write"
  | "shift_access.write"
  | "entry_photo_rule.write"
  | "cash_settings.write"
  | "schedule.calendar.write"
  | "workforce.clock.write"
  | "location.settings"
  | "dashboard.sales_history.write"
  | "guests.write"
  | "people.virtual.write"
  | "cash_categories.write"
  | "workforce.auto_clock.write"
  | "documents.write"
  | "documents.upload"
  | "documents.part"
  | "cash.write"
  | "pnc.reconciliation.mutate"
  | "operations.lottery.mutate"
  | "operations.ebt.mutate"
  | "operations.pnc.mutate"
  | "operations.pos.mutate"
  | "operations.vendors.mutate"
  | "workforce.hours.settings"
  | "payroll.pay.mutate"
  | "operations.fuel.mutate"
  | "operations.fuel.configure"
  | "access.location_operations_preset.apply"
  | "operations.payout.cancel"
  | "operations.payout.create"
  | "operations.payout.correct"
  | "operations.vendor.create"
  | "operations.safe_drop.create"
  | "operations.safe_drop.correct"
  | "operations.safe_drop.cancel"
  | "schedule.template.create"
  | "schedule.draft.create"
  | "schedule.publish"
  | "schedule.override.apply"
  | "schedule.coverage.create"
  | "schedule.coverage.revoke"
  | "support.request"
  | "support.approve_or_extend"
  | "support.revoke"
  | "workforce.time_log.create"
  | "workforce.time_log.correct"
  | "workforce.employee_location.create"
  | "workforce.employee_location.update"
  | "workforce.rate.set"
  | "workforce.payday.set"
  | "workforce.unscheduled.submit"
  | "workforce.unscheduled.correct"
  | "workforce.unscheduled.cancel"
  | "workforce.unscheduled.review"
  | "payroll.advance.request"
  | "payroll.advance.decide"
  | "payroll.advance.manager_create"
  | "payroll.payment.allocate"
  | "payroll.advance.cancel"
  | "payroll.repayment.record"
  | "payroll.repayment.reverse"
  | "ingestion.pos_report.submit"
  | "ingestion.sales.record"
  | "ingestion.pnc.mutate";

export type BusinessReadOperation =
  | MessageReadOperation
  | "reports.read"
  | "notifications.read"
  | "owner_confirmations.read"
  | "shift_access.read"
  | "entry_photo_rule.read"
  | "cash_settings.read"
  | "workforce.clock.read"
  | "schedule.calendar.read"
  | "dashboard.read"
  | "guests.read"
  | "people.virtual.read"
  | "cash_categories.read"
  | "workforce.auto_clock.read"
  | "pnc.reconciliation.read"
  | "operations.lottery.read"
  | "operations.ebt.read"
  | "operations.pnc.read"
  | "operations.transactions.safe_drops.read"
  | "operations.transactions.payouts.read"
  | "operations.transactions.pnc.read"
  | "operations.pos.read"
  | "operations.vendors.read"
  | "workforce.hours.read"
  | "workforce.hours.requests.read"
  | "payroll.pay.read"
  | "operations.fuel.read"
  | "operations.payout.revisions.read"
  | "operations.safe_drop.revisions.read"
  | "workforce.time_log.read"
  | "workforce.employee_location.read"
  | "workforce.unscheduled.read"
  | "workforce.weekly_comparison.read"
  | "payroll.pay.read"
  | "payroll.pay.team.read"
  | "payroll.pay.person.read"
  | "payroll.pay.settings.read"
  | "payroll.pay.advances.read"
  | "payroll.advance.read"
  | "payroll.repayment.read"
  | "ingestion.pos_report.read"
  | "ingestion.pnc.read";

export type EnrollmentOperation =
  | "enrollment.invitation.list"
  | "enrollment.invitation.create"
  | "enrollment.invitation.rotate"
  | "enrollment.invitation.revoke"
  | "enrollment.status"
  | "enrollment.otp"
  | "enrollment.redeem";

interface FixedWindowEntry {
  count: number;
  readonly resetAt: number;
}

export interface BusinessRateLimitStore {
  readonly entries: Map<string, FixedWindowEntry>;
}

export interface BusinessRateLimitResult {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

const globalRateLimit = globalThis as typeof globalThis & {
  bmBusinessMutationRateLimit?: BusinessRateLimitStore;
};

export function createBusinessRateLimitStore(): BusinessRateLimitStore {
  return { entries: new Map() };
}

function defaultStore(): BusinessRateLimitStore {
  globalRateLimit.bmBusinessMutationRateLimit ??= createBusinessRateLimitStore();
  return globalRateLimit.bmBusinessMutationRateLimit;
}

function pruneAndBound(store: BusinessRateLimitStore, now: number): void {
  for (const [key, entry] of store.entries) {
    if (entry.resetAt <= now) store.entries.delete(key);
  }
  while (store.entries.size >= MAXIMUM_RATE_LIMIT_ENTRIES) {
    const oldest = store.entries.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    store.entries.delete(oldest);
  }
}

export function consumeBusinessMutationRateLimit(input: {
  readonly actorUserId: string;
  readonly tenantId: string;
  readonly operation: BusinessMutationOperation;
  readonly now?: number;
  readonly store?: BusinessRateLimitStore;
}): BusinessRateLimitResult {
  return consumeFixedWindow({
    keyParts: [input.actorUserId, input.tenantId, input.operation],
    limit: limitFor(input.operation, BUSINESS_MUTATION_LIMIT),
    windowMilliseconds: BUSINESS_MUTATION_WINDOW_MILLISECONDS,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.store === undefined ? {} : { store: input.store })
  });
}

export function consumeBusinessReadRateLimit(input: {
  readonly actorUserId: string;
  readonly tenantId: string;
  readonly sessionId: string;
  readonly supportGrantId: string | null;
  readonly locationId: string;
  readonly operation: BusinessReadOperation;
  readonly now?: number;
  readonly store?: BusinessRateLimitStore;
}): BusinessRateLimitResult {
  return consumeFixedWindow({
    keyParts: [
      input.actorUserId,
      input.tenantId,
      input.sessionId,
      input.supportGrantId,
      input.locationId,
      input.operation
    ],
    limit: limitFor(input.operation, BUSINESS_READ_LIMIT),
    windowMilliseconds: BUSINESS_READ_WINDOW_MILLISECONDS,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.store === undefined ? {} : { store: input.store })
  });
}

export function consumeEnrollmentRateLimit(input: {
  readonly operation: EnrollmentOperation;
  readonly actorUserId?: string;
  readonly tenantId?: string;
  readonly sessionId?: string;
  readonly networkKey?: string;
  readonly now?: number;
  readonly store?: BusinessRateLimitStore;
}): BusinessRateLimitResult {
  const principal = input.actorUserId === undefined
    ? ["network", input.networkKey ?? "shared"]
    : ["actor", input.actorUserId, input.tenantId ?? "none", input.sessionId ?? "none"];
  return consumeFixedWindow({
    keyParts: [...principal, input.operation],
    limit: ENROLLMENT_OPERATION_LIMIT,
    windowMilliseconds: ENROLLMENT_OPERATION_WINDOW_MILLISECONDS,
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.store === undefined ? {} : { store: input.store })
  });
}

function consumeFixedWindow(input: {
  readonly keyParts: readonly unknown[];
  readonly limit: number;
  readonly windowMilliseconds: number;
  readonly now?: number;
  readonly store?: BusinessRateLimitStore;
}): BusinessRateLimitResult {
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now) || now < 0) throw new TypeError("Rate-limit time is invalid.");
  const store = input.store ?? defaultStore();
  const key = JSON.stringify(input.keyParts);
  const windowStart = Math.floor(now / input.windowMilliseconds) * input.windowMilliseconds;
  const resetAt = windowStart + input.windowMilliseconds;
  const current = store.entries.get(key);
  if (current === undefined || current.resetAt <= now) {
    pruneAndBound(store, now);
    store.entries.set(key, { count: 1, resetAt });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (current.count >= input.limit) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000))
    };
  }
  current.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}
