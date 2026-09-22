export const BUSINESS_MUTATION_LIMIT = 30;
export const BUSINESS_MUTATION_WINDOW_MILLISECONDS = 60_000;

const MAXIMUM_RATE_LIMIT_ENTRIES = 10_000;

export type BusinessMutationOperation =
  | "operations.payout.cancel"
  | "operations.payout.create"
  | "operations.payout.correct"
  | "operations.vendor.create"
  | "operations.safe_drop.create"
  | "schedule.template.create"
  | "schedule.draft.create"
  | "schedule.publish"
  | "schedule.override.apply"
  | "schedule.coverage.create"
  | "schedule.coverage.revoke"
  | "support.request"
  | "support.approve_or_extend"
  | "support.revoke";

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
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now) || now < 0) throw new TypeError("Rate-limit time is invalid.");
  const store = input.store ?? defaultStore();
  const key = JSON.stringify([input.actorUserId, input.tenantId, input.operation]);
  const windowStart = Math.floor(now / BUSINESS_MUTATION_WINDOW_MILLISECONDS) *
    BUSINESS_MUTATION_WINDOW_MILLISECONDS;
  const resetAt = windowStart + BUSINESS_MUTATION_WINDOW_MILLISECONDS;
  const current = store.entries.get(key);
  if (current === undefined || current.resetAt <= now) {
    pruneAndBound(store, now);
    store.entries.set(key, { count: 1, resetAt });
    return { allowed: true, retryAfterSeconds: 0 };
  }
  if (current.count >= BUSINESS_MUTATION_LIMIT) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((current.resetAt - now) / 1000))
    };
  }
  current.count += 1;
  return { allowed: true, retryAfterSeconds: 0 };
}
