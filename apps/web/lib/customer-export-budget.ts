import {
  admitCustomerExport, admitCustomerExportTransfer, releaseCustomerExportLease, renewCustomerExportLease,
  type CustomerExportAdmission, type ExpectedCustomerExportScope, type DatabasePool
} from "@bm/database";
import { randomUUID } from "node:crypto";
import { checkCancelled, ExportRefused, exportRefusedResponse } from "./export-budget";

type ExportScope = ExpectedCustomerExportScope & {
  readonly sessionId: string;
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
  return withSharedCustomerExport(pool,input,signal,prepare,key=>admitCustomerExport(pool,{...input,idempotencyKey:key}),admissionRefused);
}

/** Complete-customer export receipts are already charged at acceptance. Keep
 * their verification and transfer inside the same global/customer/person slots
 * without charging another export or reducing preserved download rights.
 */
export function withCustomerExportTransfer(pool:DatabasePool,input:{
  readonly sessionId:string;readonly actorId:string;readonly expectedTenantId:string;readonly revalidate:()=>Promise<boolean>
},signal:AbortSignal,prepare:(signal:AbortSignal)=>Promise<Response>,refused:(error:ExportRefused)=>Response=admissionRefused):Promise<Response> {
  return withSharedCustomerExport(pool,input,signal,prepare,key=>admitCustomerExportTransfer(pool,{
    sessionId:input.sessionId,expectedTenantId:input.expectedTenantId,idempotencyKey:key
  }),refused);
}

async function withSharedCustomerExport(pool:DatabasePool,input:ExportScope,signal:AbortSignal,
  prepare:(signal:AbortSignal,localPersonKey:string)=>Promise<Response>,
  admit:(key:string)=>Promise<CustomerExportAdmission>,refused:(error:ExportRefused)=>Response):Promise<Response> {
  const key = `export-${randomUUID()}`;
  const resourceScope = { sessionId: input.sessionId, ...(input.scope === undefined ? {} : { scope: input.scope }) };
  const permitted = () => input.revalidate().catch(() => false);
  if (signal.aborted) return refused(new ExportRefused("cancelled"));
  if (!(await permitted())) return refused(new ExportRefused("access_denied"));
  if (signal.aborted) return refused(new ExportRefused("cancelled"));
  let lease;
  try { lease = await admit(key); }
  catch (error) { return refused(new ExportRefused((error as {code?:string}).code === "BM404" ? "access_denied" : "unavailable")); }
  if (!lease.allowed) return refused(new ExportRefused(lease.reason, lease.retry_after_seconds));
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
    // Admission binds the actual fenced slot to this original customer. New
    // renders also charge atomically; completed archive transfers do not.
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
    if (lease.warning) wrapped.headers.set("x-bm-usage-warning", "exports");
    return wrapped;
  } catch (error) {
    await cleanup();
    if(error instanceof ExportRefused)return refused(error);
    throw error;
  }
}
