import {
  acquireCustomerExportLease, consumeCustomerBudget, releaseCustomerExportLease, renewCustomerExportLease,
  type CustomerResourceScope, type DatabasePool
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { checkCancelled, ExportRefused, exportRefusedResponse } from "./export-budget";

interface ExportScope {
  readonly sessionId: string; readonly scope?: CustomerResourceScope;
  /** From authenticated server context; never a request body, query or header. */
  readonly actorId: string;
  /** Recheck this exact export's fields/locations/view, not just membership. */
  readonly revalidate: () => Promise<boolean>;
}
function admissionRefused(error: ExportRefused): Response {
  const response = exportRefusedResponse(error);
  if (response === null) throw new Error("Export admission refusal was not recognized.");
  return response;
}

/**
 * The database owns admission across replicas. The existing per-process renderer
 * cap remains a second, local memory bound. A lease is held until the response's
 * last byte, cancellation or failure, including streamed evidence packages.
 * Call only after the route's canonical action checks; allowance grants no access.
 */
export async function withCustomerExportBudget(
  pool: DatabasePool, input: ExportScope, signal: AbortSignal, prepare: (signal: AbortSignal, localPersonKey: string) => Promise<Response>
): Promise<Response> {
  const key = `export-${randomUUID()}`;
  const resourceScope = { sessionId: input.sessionId, ...(input.scope === undefined ? {} : { scope: input.scope }) };
  const permitted = () => input.revalidate().catch(() => false);
  if (!(await permitted())) return admissionRefused(new ExportRefused("access_denied"));
  let lease;
  try { lease = await acquireCustomerExportLease(pool, { ...resourceScope, idempotencyKey: key }); }
  catch { return admissionRefused(new ExportRefused("unavailable")); }
  if (!lease.allowed) return admissionRefused(new ExportRefused(lease.reason, lease.retry_after_seconds));
  const authority = { ...resourceScope, leaseId: lease.lease_id, leaseToken: lease.lease_token };
  const controller = new AbortController();
  const combined = AbortSignal.any([signal, controller.signal]);
  let cancelBody: (() => Promise<void>) | undefined;
  let stopped = false;
  let lost = false;
  let renewing: Promise<void> = Promise.resolve();
  const renew = (): Promise<void> => {
    renewing = renewing.then(async () => {
      if (stopped || lost || combined.aborted) return;
      try { if (await permitted() && await renewCustomerExportLease(pool, authority)) return; } catch { /* fail closed */ }
      lost = true; controller.abort();
    });
    return renewing;
  };
  const timer = setInterval(() => { void renew(); }, 30_000);
  timer.unref();
  const cleanup = async () => {
    if (stopped) return;
    stopped = true; clearInterval(timer); clearTimeout(deadline); signal.removeEventListener("abort", abort);
    await renewing;
    // Revocation can prevent release. The bounded server lease still expires;
    // never add a generic worker or unauthenticated cleanup bypass.
    await releaseCustomerExportLease(pool, authority).catch(() => false);
  };
  const abort = () => { controller.abort(); if (cancelBody !== undefined) void cancelBody(); };
  // A disconnected or stalled consumer must not renew a slot indefinitely.
  // This is a preparation/transfer ceiling, not an advertised capacity claim.
  const deadline = setTimeout(abort, 15 * 60_000);
  deadline.unref();
  signal.addEventListener("abort", abort, { once: true });
  const check = () => {
    if (lost) throw new ExportRefused("lease_lost");
    checkCancelled(combined);
  };
  try {
    check();
    // Every accepted preparation consumes once under its server-generated work
    // identity. No caller retry key can make fresh work free.
    const budget = await consumeCustomerBudget(pool, {
      ...resourceScope, resource: "exports", units: "1", idempotencyKey: key
    });
    if (!budget.allowed) throw new ExportRefused(budget.reason === "quota" ? "quota" : "busy", budget.retry_after_seconds);
    const response = await prepare(combined, `${lease.tenant_id}:${input.actorId}`);
    if (!response.ok || response.body === null) { await cleanup(); return response; }
    await renew(); check();
    const reader = response.body.getReader();
    let closed = false;
    const finish = async (cancel: boolean) => {
      if (closed) return;
      closed = true;
      if (cancel) await reader.cancel().catch(() => undefined);
      await cleanup();
    };
    cancelBody = () => finish(true);
    const body = new ReadableStream<Uint8Array>({
      async pull(out) {
        try {
          check();
          const next = await reader.read();
          check();
          if (!(await permitted())) { lost = true; throw new ExportRefused("lease_lost"); }
          check();
          if (next.done) {
            await renew(); check(); await finish(false); out.close();
          } else out.enqueue(next.value);
        } catch (error) { await finish(true); out.error(error); }
      },
      async cancel() { await finish(true); }
    }, { highWaterMark: 0 });
    const wrapped = new Response(body, response);
    if (budget.warning) wrapped.headers.set("x-bm-usage-warning", "exports");
    return wrapped;
  } catch (error) {
    await cleanup();
    const refused = exportRefusedResponse(error);
    if (refused !== null) return refused;
    throw error;
  }
}
