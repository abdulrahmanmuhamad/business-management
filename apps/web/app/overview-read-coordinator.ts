import { BUSINESS_READ_LIMIT, BUSINESS_READ_WINDOW_MILLISECONDS } from '../lib/business-rate-limit';
import { ApiRequestError } from './module-client-utils';

type Budget = { start: number; resetAt: number; count: number; retryAt?: number; responseWindow?: boolean };
type Ticket = { start: number; first: boolean };

/** Keep the existing three-request bound without a slowest-in-batch barrier. */
export async function readOverviewPeriods<T>(
  locations: readonly string[],
  read: (location: string) => Promise<T>,
  isCurrent: () => boolean,
  progress: (completed: number) => void
): Promise<readonly T[] | undefined> {
  let next = 0, failed = false;
  const results: { index: number; value: T }[] = [];
  await Promise.all(Array.from({ length: Math.min(3, locations.length) }, async () => {
    while (!failed && isCurrent()) {
      const index = next++, location = locations[index];
      if (location === undefined) return;
      try {
        const value = await read(location);
        if (failed || !isCurrent()) return;
        results.push({ index, value });
        progress(results.length);
      } catch (error) { failed = true; throw error; }
    }
  }));
  if (!isCurrent()) return undefined;
  return results.sort((a,b) => a.index - b.index).map(result => result.value);
}

export type OverviewBudgetStorage = Pick<Storage, 'getItem' | 'setItem'>;
const fallback = new Map<string, string>();
export function overviewBudgetStorage(): OverviewBudgetStorage {
  try { return window.sessionStorage; } catch { return { getItem: key => fallback.get(key) ?? null, setItem: (key, value) => { fallback.set(key, value); } }; }
}

export function retryAfterTime(value: string | null, now: number): number | null {
  if (value === null || value.trim() === '') return null;
  if (/^\d+$/u.test(value.trim())) { const seconds = Number(value); return Number.isSafeInteger(seconds) && Number.isSafeInteger(now + seconds * 1000) ? now + seconds * 1000 : null; }
  if (/^[+-]?\d/u.test(value.trim())) return null;
  const time = Date.parse(value); return Number.isFinite(time) ? Math.max(now, time) : null;
}

export class OverviewRateLimitError extends ApiRequestError {
  constructor(readonly retryAt: number | null) { super('Read limit reached.', 429); }
}

function waitUntil(time: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(new DOMException('Overview context changed.', 'AbortError')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, Math.max(0, time - Date.now()));
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
}

/** Only request counts/deadlines persist, never dashboard data or credentials.
 * Scope is an opaque server-derived actor/tenant/session digest. */
export class OverviewReadCoordinator {
  constructor(private readonly scope: string, private readonly storage: OverviewBudgetStorage) {}
  private key(locationId: string) { return `bm.overview.read-window:${this.scope}:${locationId}`; }
  private read(locationId: string): Budget | null {
    const key = this.key(locationId);
    try {
      let raw: string | null | undefined;
      try { raw = this.storage.getItem(key) ?? fallback.get(key); } catch { raw = fallback.get(key); }
      if (!raw) return null;
      const value = JSON.parse(raw) as Budget;
      return Number.isFinite(value.start) && Number.isFinite(value.resetAt) && value.resetAt >= value.start && Number.isInteger(value.count) && value.count >= 0 && value.count <= BUSINESS_READ_LIMIT && (value.retryAt === undefined || Number.isFinite(value.retryAt)) ? value : null;
    } catch { return null; }
  }
  private write(locationId: string, budget: Budget) {
    const key = this.key(locationId), value = JSON.stringify(budget);
    // A disabled/full storage implementation still coordinates this document.
    fallback.set(key, value); try { this.storage.setItem(key, value); } catch { /* A real429 still has explicit manual recovery. */ }
  }
  async acquire(locationId: string, signal: AbortSignal, onWait: () => void): Promise<Ticket> {
    for (;;) {
      if (signal.aborted) throw new DOMException('Overview context changed.', 'AbortError');
      const now = Date.now(), current = this.read(locationId);
      const until = Math.max(current && current.count >= BUSINESS_READ_LIMIT ? current.resetAt : 0, current?.retryAt ?? 0);
      if (until > now) { onWait(); await waitUntil(until, signal); continue; }
      const budget = current && current.resetAt > now ? { ...current, count: current.count + 1 } : { start: now, resetAt: now + BUSINESS_READ_WINDOW_MILLISECONDS, count: 1 };
      this.write(locationId, budget); return { start: budget.start, first: budget.count === 1 };
    }
  }
  private received(locationId: string, ticket: Ticket, limited: boolean, retryAt?: number | null) {
    const current = this.read(locationId); if (!current || current.start !== ticket.start) return;
    // A headerless429 does not establish the server's successful read window.
    // Manual recovery may begin just before the old local deadline. Anchor its
    // first admitted response conservatively, or a premature local reset can
    // allow more than30 reads in the still-active server window.
    const anchor = ticket.first || (!limited && !current.responseWindow);
    this.write(locationId, { ...current, responseWindow: !limited, resetAt: anchor ? Math.max(current.resetAt, Date.now() + BUSINESS_READ_WINDOW_MILLISECONDS) : current.resetAt, ...(retryAt !== null && retryAt !== undefined ? { retryAt } : {}) });
  }
  async period<T>(locationId:string,fromDate:string,throughDate:string,signal:AbortSignal,onWait:()=>void):Promise<T> {
    return this.readRequest<T>(locationId,`/api/v1/locations/${locationId}/dashboard-period?${new URLSearchParams({from_date:fromDate,through_date:throughDate})}`,signal,onWait);
  }
  async dashboard<T>(locationId: string, date: string, signal: AbortSignal, onWait: () => void): Promise<T> {
    return this.readRequest<T>(locationId,`/api/v1/locations/${locationId}/dashboard?business_date=${date}`,signal,onWait);
  }
  private async readRequest<T>(locationId:string,url:string,signal:AbortSignal,onWait:()=>void):Promise<T> {
    const ticket = await this.acquire(locationId, signal, onWait);
    if (signal.aborted) throw new DOMException('Overview context changed.', 'AbortError');
    const response = await fetch(url, { cache: 'no-store', signal });
    const retryAt = response.status === 429 ? retryAfterTime(response.headers.get('Retry-After'), Date.now()) : null;
    this.received(locationId, ticket, response.status === 429, retryAt);
    if (response.status === 429) throw new OverviewRateLimitError(retryAt);
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiRequestError(typeof payload.message === 'string' ? payload.message : `Request failed with ${response.status}.`, response.status);
    return payload as T;
  }
}
