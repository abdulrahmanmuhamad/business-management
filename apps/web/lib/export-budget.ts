/**
 * Export budget (audit PERF-EXPORT-01, plan R19). Spreadsheet, CSV and package downloads build the whole file in this
 * web process. Without a budget, a few long downloads at once could slow the station pages and saves that share it.
 *
 * - At most EXPORT_CONCURRENCY files are prepared at once in this process, and one at a time per person.
 * - At most EXPORT_PER_MINUTE downloads per person per minute.
 * - A file with more than EXPORT_MAX_ROWS rows is refused before the workbook is built ("pick a shorter period").
 * - When the person leaves or cancels, preparation stops at the next step instead of finishing for nobody.
 *
 * Refusals are 429 (busy, with Retry-After) or 413 (too large), never a 5xx, and they are counted per kind for operators.
 */
export const EXPORT_CONCURRENCY = 2;
export const EXPORT_PER_MINUTE = 10;
export const EXPORT_MAX_ROWS = 200_000;

export type ExportRefusal = "busy" | "person_busy" | "tenant_busy" | "rate" | "too_large" | "cancelled" | "quota" | "lease_lost" | "unavailable" | "access_denied";

interface ExportState {
  running: number;
  readonly people: Set<string>;
  readonly windows: Map<string, { count: number; readonly resetAt: number }>;
  readonly refused: Record<ExportRefusal, number>;
}
const store = globalThis as typeof globalThis & { bmExportBudget?: ExportState };
function state(): ExportState {
  store.bmExportBudget ??= { running: 0, people: new Set(), windows: new Map(),
    refused: { busy: 0, person_busy: 0, tenant_busy: 0, rate: 0, too_large: 0, cancelled: 0, quota: 0, lease_lost: 0, unavailable: 0, access_denied: 0 } };
  return store.bmExportBudget;
}

export class ExportRefused extends Error {
  constructor(readonly kind: ExportRefusal, readonly retryAfterSeconds?: number | null) { super(kind); }
}

/** For tests and the operator view: how many downloads are being prepared and how many were refused, by kind. */
export function exportBudgetStatus(): { readonly running: number; readonly refused: Readonly<Record<ExportRefusal, number>> } {
  const current = state();
  return { running: current.running, refused: { ...current.refused } };
}

/** Test helper: forget every running download and window. */
export function resetExportBudget(): void { delete store.bmExportBudget; }

/** Stops preparation when the request was cancelled (the person left the page or pressed Stop). */
export function checkCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new ExportRefused("cancelled");
}

/** Refuses a file that would be too large before the workbook is built. */
export function checkRows(rows: number): void {
  if (rows > EXPORT_MAX_ROWS) throw new ExportRefused("too_large");
}

/**
 * Runs one download inside the budget. `person` is the signed-in user (or session) id.
 * Throws ExportRefused; `exportRefusedResponse` turns it into the reply.
 */
export async function withExportBudget<T>(person: string, signal: AbortSignal | undefined, prepare: () => Promise<T>, now = Date.now()): Promise<T> {
  const current = state();
  const refuse = (kind: ExportRefusal): never => { current.refused[kind] += 1; throw new ExportRefused(kind); };
  const window = current.windows.get(person);
  if (window !== undefined && window.resetAt > now && window.count >= EXPORT_PER_MINUTE) refuse("rate");
  if (current.people.has(person)) refuse("person_busy");
  if (current.running >= EXPORT_CONCURRENCY) refuse("busy");
  if (window === undefined || window.resetAt <= now) current.windows.set(person, { count: 1, resetAt: now + 60_000 });
  else window.count += 1;
  if (current.windows.size > 10_000) for (const [key, value] of current.windows) if (value.resetAt <= now) current.windows.delete(key);
  current.running += 1; current.people.add(person);
  try {
    checkCancelled(signal);
    return await prepare();
  } catch (error) {
    if (error instanceof ExportRefused) current.refused[error.kind] += 1;
    throw error;
  } finally {
    current.running -= 1; current.people.delete(person);
  }
}

const messages: Record<ExportRefusal, string> = {
  access_denied: "This download is not available to you.",
  tenant_busy: "Another download for this business is still being prepared. Try again shortly.",
  quota: "This business has reached its download allowance. Contact the owner or try again after the allowance resets.",
  lease_lost: "Your download access or preparation slot changed. Start the download again.",
  unavailable: "Download admission is temporarily unavailable. Try again shortly.",
  busy: "Other downloads are being prepared. Try again in a few seconds.",
  person_busy: "Your other download is still being prepared. Wait for it, then try again.",
  rate: "Too many downloads in a minute. Try again shortly.",
  too_large: "That file is too large. Pick a shorter period or fewer locations.",
  cancelled: "The download was cancelled."
};
function exportRefusalStatus(kind: ExportRefusal): number {
  if (kind === "access_denied") return 404;
  if (kind === "too_large") return 413;
  if (kind === "cancelled") return 499;
  if (kind === "lease_lost") return 409;
  if (kind === "unavailable") return 503;
  return 429;
}

/** The reply for a refused download, or null when the error is something else. */
export function exportRefusedResponse(error: unknown): Response | null {
  if (!(error instanceof ExportRefused)) return null;
  const status = exportRefusalStatus(error.kind), message = messages[error.kind];
  const retry = error.retryAfterSeconds === undefined ? (error.kind === "rate" ? 30 : 5) : error.retryAfterSeconds;
  return Response.json({ message, error: { code: `BM${status}`, message } }, {
    status: exportRefusalStatus(error.kind), headers: { "cache-control": "no-store, private", ...(status === 429 && retry !== null ? { "retry-after": String(Math.max(1, retry)) } : {}) } });
}
