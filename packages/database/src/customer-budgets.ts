import { withApplicationTransaction, type DatabasePool, type TenantClient } from "./pool.js";

export type CustomerBudgetResource = "ocr" | "storage_bytes" | "exports" | "api_requests";
export type CustomerResourceScope = "business" | "accountant";
export type CustomerBudgetReservation = {
  readonly allowed: false; readonly resource: CustomerBudgetResource; readonly state: "refused";
  readonly reason: "quota" | "busy"; readonly retry_after_seconds: number | null; readonly warning: true;
} | {
  readonly allowed: true; readonly reservation_id: string; readonly lease_token: string; readonly resource: CustomerBudgetResource;
  readonly units: string; readonly state: "reserved" | "committed"; readonly expires_at: string; readonly warning: boolean;
};
export interface CustomerBudgetRequest {
  readonly sessionId: string; readonly resource: CustomerBudgetResource; readonly units: string;
  readonly idempotencyKey: string; readonly locationId?: string; readonly leaseSeconds?: number;
  /** Set only by an accountant route after its canonical accountant guard. */
  readonly scope?: CustomerResourceScope;
}

async function result<T>(client: TenantClient, sql: string, args: readonly unknown[]): Promise<T> {
  const reply = await client.query<{ result: T }>(sql, [...args]);
  const value = reply.rows[0]?.result;
  if (value === undefined) throw new Error("Customer resource operation did not return a result.");
  return value;
}
function reserve(client: TenantClient, input: CustomerBudgetRequest): Promise<CustomerBudgetReservation> {
  if (!/^[1-9][0-9]{0,18}$/u.test(input.units) || BigInt(input.units)>9223372036854775807n) throw new TypeError("Budget units must be positive exact integer text.");
  return result(client, "SELECT bm.customer_budget_reserve($1::uuid,$2::text,$3::numeric,$4::text,$5::uuid,$6::integer,$7::boolean) AS result",
    [input.sessionId,input.resource,input.units,input.idempotencyKey,input.locationId??null,input.leaseSeconds??120,input.scope==="accountant"]);
}

/** A budget decision is not an operation permission; call the canonical action guard first. */
export function reserveCustomerBudget(pool: DatabasePool, input: CustomerBudgetRequest): Promise<CustomerBudgetReservation> {
  return withApplicationTransaction(pool, client => reserve(client,input));
}
export function finishCustomerBudget(pool: DatabasePool, input: {
  readonly sessionId: string; readonly reservationId: string; readonly leaseToken: string; readonly outcome: "commit" | "release";
  readonly scope?: CustomerResourceScope;
}): Promise<{ readonly state: "committed" | "released"; readonly reservation_id: string }> {
  return withApplicationTransaction(pool, client => result(client,
    "SELECT bm.customer_budget_finish($1::uuid,$2::uuid,$3::uuid,$4::text,$5::boolean) AS result", [input.sessionId,input.reservationId,input.leaseToken,input.outcome,input.scope==="accountant"]));
}

/**
 * Charge the authorized accepted request once, atomically. Use the original
 * durable work identity for OCR/export acceptance so retries cannot double-charge.
 * For API attempts use consumeCustomerApiBudget instead. Async workers receive
 * no generic budget mutation capability.
 */
export function consumeCustomerBudget(pool: DatabasePool,input: CustomerBudgetRequest): Promise<CustomerBudgetReservation> {
  return withApplicationTransaction(pool,async client => {
    const reservation=await reserve(client,input);
    if (!reservation.allowed || reservation.state==="committed") return reservation;
    await result(client,"SELECT bm.customer_budget_finish($1::uuid,$2::uuid,$3::uuid,'commit',$4::boolean) AS result",
      [input.sessionId,reservation.reservation_id,reservation.lease_token,input.scope==="accountant"]);
    return { ...reservation,state:"committed" };
  });
}

export type CustomerApiBudget = {readonly allowed:true;readonly resource:"api_requests";readonly warning:boolean}
  | {readonly allowed:false;readonly resource:"api_requests";readonly reason:"quota";readonly retry_after_seconds:number;readonly warning:true};
/** Every call counts once; a caller-supplied key can never replay free API work. */
export function consumeCustomerApiBudget(pool:DatabasePool,input:{readonly sessionId:string;readonly locationId?:string;readonly scope?:CustomerResourceScope}):Promise<CustomerApiBudget>{
  return withApplicationTransaction(pool,client=>result(client,"SELECT bm.customer_api_budget_consume($1::uuid,$2::uuid,$3::boolean) AS result",[input.sessionId,input.locationId??null,input.scope==="accountant"]));
}

export interface CustomerUsage {
  readonly tenant_id: string; readonly coverage: "instrumented_resource_requests";
  readonly items: readonly { readonly resource: CustomerBudgetResource; readonly limit_units: string|null; readonly policy_version: number;
    readonly window_seconds: number|null; readonly used_units: string; readonly reserved_units: string; readonly measurement_started_at: string|null; readonly bucket_end: string|null }[];
}
export function readCustomerUsage(pool: DatabasePool,sessionId: string): Promise<CustomerUsage> {
  return withApplicationTransaction(pool,client=>result(client,"SELECT bm.customer_usage_read($1::uuid) AS result",[sessionId]));
}
export function configureCustomerBudget(pool: DatabasePool,input: {
  readonly sessionId:string; readonly tenantId:string; readonly resource:CustomerBudgetResource; readonly limitUnits:string|null;
  readonly windowSeconds:number|null; readonly expectedVersion:number; readonly idempotencyKey:string; readonly reason:string;
}): Promise<{readonly version:number;readonly resource:CustomerBudgetResource;readonly limit_units:string|null;readonly window_seconds:number|null}> {
  if (input.limitUnits!==null&&(!/^(0|[1-9][0-9]{0,18})$/u.test(input.limitUnits)||BigInt(input.limitUnits)>9223372036854775807n)) throw new TypeError("Budget limit must be exact nonnegative integer text.");
  return withApplicationTransaction(pool,client=>result(client,
    "SELECT bm.customer_budget_configure($1::uuid,$2::uuid,$3::text,$4::numeric,$5::integer,$6::integer,$7::text,$8::text) AS result",
    [input.sessionId,input.tenantId,input.resource,input.limitUnits,input.windowSeconds,input.expectedVersion,input.idempotencyKey,input.reason]));
}

export type CustomerExportLease = {readonly allowed:false;readonly reason:"person_busy"|"tenant_busy"|"busy";readonly retry_after_seconds:number}
  | {readonly allowed:true;readonly lease_id:string;readonly lease_token:string;readonly expires_at:string;readonly tenant_id:string};
export type ExpectedCustomerExportScope =
  | { readonly scope?: "business"; readonly expectedTenantId: string }
  | { readonly scope: "accountant"; readonly expectedAccountantAccessId: string };
type ExportLeaseRequest = { readonly sessionId: string; readonly idempotencyKey: string; readonly leaseSeconds?: number; readonly scope?: CustomerResourceScope };
async function acquireExportLease(client: TenantClient, input: ExportLeaseRequest): Promise<CustomerExportLease> {
  const lease=await result<CustomerExportLease>(client,"SELECT bm.customer_export_lease_acquire($1::uuid,$2::text,$3::integer,$4::boolean) AS result",
    [input.sessionId,input.idempotencyKey,input.leaseSeconds??120,input.scope==="accountant"]);
  if(!lease.allowed)return lease;
  // The canonical command sets this transaction's actual customer context,
  // including accountant B when the membership selection is A. Its locks
  // protect the exact acting session until this metadata read commits.
  const identity=await client.query<{tenant_id:string|null}>("SELECT current_setting('app.tenant_id',true) AS tenant_id");
  const row=identity.rows[0],uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
  if(!row||!row.tenant_id||!uuid.test(row.tenant_id))throw new Error("Export admission customer is unavailable.");
  return{...lease,tenant_id:row.tenant_id};
}
export function acquireCustomerExportLease(pool: DatabasePool, input: ExportLeaseRequest): Promise<CustomerExportLease> {
  return withApplicationTransaction(pool, client => acquireExportLease(client,input));
}
export type CustomerExportAdmission = Exclude<CustomerExportLease,{readonly allowed:true}>
  | { readonly allowed:false; readonly reason:"quota"; readonly retry_after_seconds:number|null }
  | (Extract<CustomerExportLease,{readonly allowed:true}> & { readonly warning:boolean });

/**
 * Resolve, bind, acquire and charge inside one transaction. The canonical lease
 * command holds the acting session and customer/access rows through commit, so
 * switching the selected business cannot move a charge to a different customer.
 * Expected identifiers come only from the route's original canonical read.
 */
export function admitCustomerExport(pool: DatabasePool, input: ExportLeaseRequest & ExpectedCustomerExportScope): Promise<CustomerExportAdmission> {
  return withApplicationTransaction(pool, async client => {
    const lease = await acquireExportLease(client,input);
    if (!lease.allowed) return lease;
    let sameScope: boolean;
    if (input.scope === "accountant") {
      const me = await result<{accountant:boolean;access_id?:string}>(client,
        "SELECT bm.accountant_me($1::uuid) AS result",[input.sessionId]);
      sameScope = me.accountant && me.access_id === input.expectedAccountantAccessId;
    } else sameScope = lease.tenant_id === input.expectedTenantId;
    if (!sameScope) throw Object.assign(new Error("Export customer changed. Request the download again."),{code:"BM404"});
    const reservation = await reserve(client,{sessionId:input.sessionId,scope:input.scope ?? "business",resource:"exports",units:"1",idempotencyKey:input.idempotencyKey});
    const sameCustomer = async () => {
      const current = await client.query<{tenant_id:string|null}>("SELECT current_setting('app.tenant_id',true) AS tenant_id");
      if (current.rows[0]?.tenant_id !== lease.tenant_id) throw Object.assign(new Error("Export customer changed. Request the download again."),{code:"BM404"});
    };
    // A concurrent ordinary membership addition can change which accountant
    // access is canonical without changing the locked session/access row.
    await sameCustomer();
    if (!reservation.allowed) {
      const released = await result<boolean>(client,"SELECT bm.customer_export_lease_release($1::uuid,$2::uuid,$3::uuid,$4::boolean) AS result",
        [input.sessionId,lease.lease_id,lease.lease_token,input.scope === "accountant"]);
      if (!released) throw Object.assign(new Error("Export admission scope changed."),{code:"BM404"});
      return {allowed:false,reason:reservation.reason,retry_after_seconds:reservation.retry_after_seconds ?? 5};
    }
    if (reservation.state !== "committed") await result(client,
      "SELECT bm.customer_budget_finish($1::uuid,$2::uuid,$3::uuid,'commit',$4::boolean) AS result",
      [input.sessionId,reservation.reservation_id,reservation.lease_token,input.scope === "accountant"]);
    // Check the actual fenced row, not only metadata from current_setting:
    // canonical context is re-evaluated by each command, including after waits.
    const validLease = await result<boolean>(client,
      "SELECT bm.customer_export_lease_renew($1::uuid,$2::uuid,$3::uuid,$4::integer,$5::boolean) AS result",
      [input.sessionId,lease.lease_id,lease.lease_token,input.leaseSeconds??120,input.scope === "accountant"]);
    if (!validLease) throw Object.assign(new Error("Export admission scope changed."),{code:"BM404"});
    await sameCustomer();
    return {...lease,warning:reservation.warning};
  });
}
/** Already captured complete-customer archives consumed their export unit at
 * request acceptance. Verification/download needs a current fenced slot, never
 * a second unit or an accountant scope selected by a different route.
 */
export function admitCustomerExportTransfer(pool: DatabasePool, input: {
  readonly sessionId:string; readonly expectedTenantId:string; readonly idempotencyKey:string; readonly leaseSeconds?:number
}):Promise<CustomerExportAdmission> {
  return withApplicationTransaction(pool,async client=>{
    const lease=await acquireExportLease(client,input);
    if(!lease.allowed)return lease;
    if(lease.tenant_id!==input.expectedTenantId)throw Object.assign(new Error("Export customer changed."),{code:"BM404"});
    const valid=await result<boolean>(client,
      "SELECT bm.customer_export_lease_renew($1::uuid,$2::uuid,$3::uuid,$4::integer,false) AS result",
      [input.sessionId,lease.lease_id,lease.lease_token,input.leaseSeconds??120]);
    const actual=await client.query<{tenant_id:string|null}>("SELECT current_setting('app.tenant_id',true) AS tenant_id");
    if(!valid||actual.rows[0]?.tenant_id!==input.expectedTenantId)throw Object.assign(new Error("Export transfer scope changed."),{code:"BM404"});
    return {...lease,warning:false};
  });
}
export function releaseCustomerExportLease(pool:DatabasePool,input:{readonly sessionId:string;readonly leaseId:string;readonly leaseToken:string;readonly scope?:CustomerResourceScope}):Promise<boolean>{
  return withApplicationTransaction(pool,client=>result(client,"SELECT bm.customer_export_lease_release($1::uuid,$2::uuid,$3::uuid,$4::boolean) AS result",
    [input.sessionId,input.leaseId,input.leaseToken,input.scope==="accountant"]));
}
export function renewCustomerExportLease(pool:DatabasePool,input:{readonly sessionId:string;readonly leaseId:string;readonly leaseToken:string;readonly leaseSeconds?:number;readonly scope?:CustomerResourceScope}):Promise<boolean>{
  return withApplicationTransaction(pool,client=>result(client,"SELECT bm.customer_export_lease_renew($1::uuid,$2::uuid,$3::uuid,$4::integer,$5::boolean) AS result",
    [input.sessionId,input.leaseId,input.leaseToken,input.leaseSeconds??120,input.scope==="accountant"]));
}
