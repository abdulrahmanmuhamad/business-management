import { createReadStream } from "node:fs";
import {
  authorizeCustomerExportDownload, databaseErrorCode, listCustomerExports,
  readCustomerExport, requestCustomerExport
} from "@bm/database";
import { customerExportArtifactPath, digestCustomerExportArtifact } from "@bm/integrations";
import { auth } from "./auth";
import { idempotencyKey, requireSameOrigin, requireSameOriginRead, strictObjectBody, uuidString } from "./api-security";
import { consumeBusinessMutationRateLimit, consumeBusinessReadRateLimit } from "./business-rate-limit";
import { isScheduleJsonRequest, readScheduleJson } from "./scheduling-api";
import { policyPool } from "./server-context";
import { isSessionValidAt } from "./session-validity";
import { customerExportAvailability } from "./customer-export-availability";
import { withCustomerExportTransfer } from "./customer-export-budget";
import { checkCancelled, type ExportRefused } from "./export-budget";

const headers = { "cache-control": "no-store, private, max-age=0", pragma: "no-cache", "x-content-type-options": "nosniff" };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
interface CustomerExportHttpError {
  readonly code: "FORBIDDEN" | "UNAUTHENTICATED" | "NOT_FOUND" | "RATE_LIMITED" | "UNAVAILABLE" | "STATE_CONFLICT" | "INVALID_FIELDS" | "UNSUPPORTED_MEDIA_TYPE";
  readonly message: string;
}
const refuse = (code: CustomerExportHttpError["code"], status: number, message: string) => reply({ code, message } as CustomerExportHttpError, status);
async function authenticatedContext(request: Request, write: boolean) {
  if (!(write ? requireSameOrigin(request) : requireSameOriginRead(request))) return refuse("FORBIDDEN", 403, "Not allowed.");
  try {
    const current = await auth.api.getSession({ headers: request.headers });
    if (current === null || !isSessionValidAt(new Date(current.session.expiresAt), new Date())) return refuse("UNAUTHENTICATED", 401, "Sign in again.");
    if (typeof current.session.selectedTenantId !== "string" || typeof current.session.selectedSupportGrantId === "string") return refuse("NOT_FOUND", 404, "Customer export is unavailable.");
    const scope = { actorUserId: current.user.id, tenantId: current.session.selectedTenantId };
    const allowed = write ? consumeBusinessMutationRateLimit({ ...scope, operation: "reports.request" })
      : consumeBusinessReadRateLimit({ ...scope, sessionId: current.session.id, supportGrantId: null, locationId: "customer-export", operation: "reports.read" });
    if (!allowed.allowed) return refuse("RATE_LIMITED", 429, "Too many export requests. Try again shortly.");
    return {id:current.session.id,actorId:current.user.id};
  } catch { return refuse("UNAVAILABLE", 503, "Sign-in status is unavailable."); }
}
function transferRefused(error:ExportRefused):Response {
  if(error.kind==="cancelled")return refuse("UNAVAILABLE",499,"The archive request was cancelled.");
  if(error.kind==="access_denied")return refuse("NOT_FOUND",404,"Customer export is unavailable to you.");
  if(error.kind==="lease_lost")return refuse("STATE_CONFLICT",409,"The archive transfer slot or your access changed. Check the original receipt.");
  if(error.kind==="unavailable")return refuse("UNAVAILABLE",503,"Archive verification is temporarily unavailable.");
  const response=refuse("RATE_LIMITED",429,"Another archive or report is being prepared or transferred. Your original receipt is kept.");
  response.headers.set("retry-after",String(Math.max(1,error.retryAfterSeconds??5)));
  return response;
}
function failure(error: unknown): Response {
  const code = databaseErrorCode(error);
  if (code === "BM404" || code === "42501") return refuse("NOT_FOUND", 404, "Customer export is unavailable to you.");
  if (code === "BM429") return refuse("RATE_LIMITED", 429, "Export capacity is busy. Your existing export remains available.");
  if (code === "BM409") return refuse("STATE_CONFLICT", 409, "The export changed. Check its current status.");
  if (["BM422", "22003", "22P02", "23514"].includes(code)) return refuse("INVALID_FIELDS", 422, "Use the supported customer export format.");
  return refuse("UNAVAILABLE", 503, "Customer export is unavailable right now.");
}

/** GET /customer/exports. Only the current protected owner, including canceled customers with preserved export rights. */
export async function customerExportsGET(request: Request) {
  const current = await authenticatedContext(request, false); if (current instanceof Response) return current;
  const sid=current.id;
  const params = new URL(request.url).searchParams, tenant = uuidString(params.get("tenant_id"));
  if (tenant === null || [...params.keys()].some(key => key !== "tenant_id")) return refuse("INVALID_FIELDS", 422, "Choose your business.");
  try {
    const pool=policyPool(),result=await listCustomerExports(pool,sid,tenant);
    return reply({items:await Promise.all(result.items.map(item=>customerExportAvailability(pool,sid,tenant,item,false)))});
  } catch (error) { return failure(error); }
}
/** POST /customer/exports. Idempotently request a complete asynchronous customer data and evidence archive. */
export async function customerExportsPOST(request: Request) {
  const current = await authenticatedContext(request, true); if (current instanceof Response) return current;
  const sid=current.id;
  if (!isScheduleJsonRequest(request)) return refuse("UNSUPPORTED_MEDIA_TYPE", 415, "Use a JSON request.");
  const key = idempotencyKey(request), body = strictObjectBody(await readScheduleJson(request, 8192).catch(() => null), ["tenant_id", "format_version"]);
  const tenant = uuidString(body?.tenant_id);
  if (key === null || body?.format_version !== 1 || tenant === null) return refuse("INVALID_FIELDS", 422, "Use your business, format_version 1 and a request key.");
  try {
    const pool=policyPool(),record=await requestCustomerExport(pool,{ sessionId:sid,tenantId:tenant,idempotencyKey:key,formatVersion:1 });
    return reply(await customerExportAvailability(pool,sid,tenant,record,false),202);
  }
  catch (error) { return failure(error); }
}
/** GET /customer/exports/{exportId}. Current receipt with truthful queued/preparing/ready/failed state. */
export async function customerExportGET(request: Request, exportId: string) {
  const current = await authenticatedContext(request, false); if (current instanceof Response) return current;
  const sid=current.id;
  if (uuidString(exportId) === null) return refuse("NOT_FOUND", 404, "Customer export is unavailable.");
  const tenant = uuidString(new URL(request.url).searchParams.get("tenant_id"));
  if (tenant === null) return refuse("INVALID_FIELDS", 422, "Choose your business.");
  try {
    const pool=policyPool(),record=await readCustomerExport(pool,sid,tenant,exportId);
    if(record.state!=="ready")return reply(await customerExportAvailability(pool,sid,tenant,record,false));
    const revalidate=async()=>{
      const latest=await readCustomerExport(pool,sid,tenant,record.id);
      return latest.state==="ready"&&latest.sha256===record.sha256&&latest.byte_size===record.byte_size;
    };
    return await withCustomerExportTransfer(pool,{sessionId:sid,actorId:current.actorId,expectedTenantId:tenant,revalidate},request.signal,async signal=>{
      try {return reply(await customerExportAvailability(pool,sid,tenant,record,true,signal));}
      catch(error){checkCancelled(signal);throw error;}
    },error=>transferRefused(error));
  } catch (error) { return failure(error); }
}
/** GET /customer/exports/{exportId}/download. Authenticated private archive; authorization is rechecked during preparation and every bounded download chunk. */
export async function customerExportDownloadGET(request: Request, exportId: string) {
  const current = await authenticatedContext(request, false); if (current instanceof Response) return current;
  const sid=current.id;
  if (uuidString(exportId) === null) return refuse("NOT_FOUND", 404, "Customer export is unavailable.");
  const tenant = uuidString(new URL(request.url).searchParams.get("tenant_id"));
  if (tenant === null) return refuse("INVALID_FIELDS", 422, "Choose your business.");
  try {
    const record = await authorizeCustomerExportDownload(policyPool(), sid, tenant, exportId);
    const root = process.env.PRIVATE_OBJECT_STORAGE_ROOT;
    if (root === undefined) throw new Error("Private customer export storage is unconfigured.");
    const path = customerExportArtifactPath(root, { tenantId: record.tenant_id, exportId: record.id, token: record.artifact_token });
    const authorize = async () => {
      const latest = await readCustomerExport(policyPool(), sid, tenant, record.id);
      if (latest.state !== "ready" || latest.sha256 !== record.sha256 || latest.byte_size !== record.byte_size) throw new Error("Customer export access changed.");
    };
    return await withCustomerExportTransfer(policyPool(),{sessionId:sid,actorId:current.actorId,expectedTenantId:tenant,
      revalidate:async()=>{await authorize();return true;}
    },request.signal,async signal=>{
    try {
    let checkedAt = 0;
    const integrity = await digestCustomerExportArtifact(path, async () => {
      if (Date.now()-checkedAt<1000) return;
      await authorize(); checkedAt = Date.now();
    },signal,BigInt(record.byte_size??"0"));
    await authorize();
    if (record.byte_size !== integrity.byteSize.toString() || record.sha256 !== integrity.sha256) throw new Error("Customer export artifact integrity failed.");
    const iterator = createReadStream(path, { highWaterMark: 262144,signal })[Symbol.asyncIterator]();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          await authorize();
          const next = await iterator.next();
          await authorize();
          if (next.done) controller.close(); else controller.enqueue(next.value as Buffer);
        } catch (error) { await iterator.return?.(); controller.error(error); }
      },
      async cancel() { await iterator.return?.(); }
    },{highWaterMark:0});
    return new Response(body, { status: 200, headers: { ...headers,
      "content-type": "application/gzip", "content-length": integrity.byteSize.toString(),
      "content-disposition": `attachment; filename="customer-export-${record.id}.tar.gz"`,
      "x-checksum-sha256": integrity.sha256, "content-security-policy": "default-src 'none'; sandbox"
    } });
    }catch(error){checkCancelled(signal);throw error;}
    },error=>transferRefused(error));
  } catch (error) { return failure(error); }
}
