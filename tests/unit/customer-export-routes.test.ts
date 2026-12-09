import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { customerExportArtifactPath, digestCustomerExportArtifact } from "@bm/integrations";
import { checkRecording } from "../../scripts/check-recorded-replies.mjs";

const mocks = vi.hoisted(() => ({ getSession:vi.fn(),authorize:vi.fn(),inspect:vi.fn(),read:vi.fn(),list:vi.fn(),request:vi.fn(),
  transfer:vi.fn(),renew:vi.fn(),release:vi.fn(),charge:vi.fn(),pool:{} }));
vi.mock("../../apps/web/lib/auth",()=>({auth:{api:{getSession:mocks.getSession}}}));
vi.mock("../../apps/web/lib/server-context",()=>({policyPool:()=>mocks.pool}));
vi.mock("@bm/database",()=>({
  authorizeCustomerExportDownload:mocks.authorize,readCustomerExport:mocks.read,
  inspectCustomerExportArtifact:mocks.inspect,
  listCustomerExports:mocks.list,requestCustomerExport:mocks.request,
  admitCustomerExportTransfer:mocks.transfer,admitCustomerExport:mocks.charge,
  renewCustomerExportLease:mocks.renew,releaseCustomerExportLease:mocks.release,
  databaseErrorCode:(error:unknown)=>error!==null&&typeof error==="object"&&"code"in error?error.code:"UNKNOWN"
}));
import { customerExportDownloadGET, customerExportGET, customerExportsGET, customerExportsPOST } from "../../apps/web/lib/customer-export-routes";

const tenant=randomUUID(),actor=randomUUID(),sid=randomUUID(),id=randomUUID(),token=randomUUID();
const payload=gzipSync(randomBytes(400_000)),sha=createHash("sha256").update(payload).digest("hex");
const receipt={id,request_key:randomUUID(),state:"ready"as const,format_version:1 as const,attempts:1,created_at:new Date().toISOString(),
  updated_at:new Date().toISOString(),completed_at:new Date().toISOString(),error_code:null,byte_size:String(payload.byteLength),sha256:sha,
  download_path:`/api/v1/customer/exports/${id}/download?tenant_id=${tenant}`};
let root:string,artifact:string,signedIn=true;
const origin=process.env.BETTER_AUTH_URL,privateRoot=process.env.PRIVATE_OBJECT_STORAGE_ROOT;
const request=(path:string,init:RequestInit={})=>new Request(`http://localhost:3000${path}`,{...init,headers:{origin:"http://localhost:3000","sec-fetch-site":"same-origin",...init.headers}});
beforeAll(async()=>{
  root=await mkdtemp(join(tmpdir(),"bm-export-http-"));
  artifact=customerExportArtifactPath(root,{tenantId:tenant,exportId:id,token});await mkdir(dirname(artifact),{recursive:true});await writeFile(artifact,payload);
});
beforeEach(()=>{
  vi.clearAllMocks();signedIn=true;process.env.BETTER_AUTH_URL="http://localhost:3000";process.env.PRIVATE_OBJECT_STORAGE_ROOT=root;
  mocks.getSession.mockImplementation(async()=>signedIn?{user:{id:actor},session:{id:sid,selectedTenantId:tenant,selectedSupportGrantId:null,expiresAt:new Date(Date.now()+60_000)}}:null);
  mocks.authorize.mockResolvedValue({...receipt,tenant_id:tenant,artifact_token:token});
  mocks.inspect.mockResolvedValue({...receipt,tenant_id:tenant,artifact_token:token});
  mocks.read.mockImplementation(async()=>{if(!signedIn)throw Object.assign(new Error("Session ended"),{code:"BM404"});return receipt;});
  mocks.request.mockResolvedValue({...receipt,state:"queued",completed_at:null,byte_size:null,sha256:null,download_path:null});
  mocks.list.mockResolvedValue({items:[receipt]});
  mocks.transfer.mockResolvedValue({allowed:true,lease_id:randomUUID(),lease_token:randomUUID(),tenant_id:tenant,warning:false});
  mocks.renew.mockResolvedValue(true);mocks.release.mockResolvedValue(true);
});
afterAll(async()=>{
  if(origin===undefined)delete process.env.BETTER_AUTH_URL;else process.env.BETTER_AUTH_URL=origin;
  if(privateRoot===undefined)delete process.env.PRIVATE_OBJECT_STORAGE_ROOT;else process.env.PRIVATE_OBJECT_STORAGE_ROOT=privateRoot;
  await rm(root,{recursive:true,force:true});
});

describe("ordinary customer export HTTP behavior",()=>{
  it("records the supported asynchronous request with its original key and expected business",async()=>{
    const key=randomUUID();
    const response=await customerExportsPOST(request("/api/v1/customer/exports",{method:"POST",headers:{"content-type":"application/json","idempotency-key":key},body:JSON.stringify({tenant_id:tenant,format_version:1})}));
    expect(response.status).toBe(202);expect(await response.json()).toMatchObject({id,state:"queued",download_path:null});
    expect(mocks.request).toHaveBeenCalledWith(mocks.pool,{sessionId:sid,tenantId:tenant,idempotencyKey:key,formatVersion:1});
  });
  it("streams the actual private artifact with its verified digest and current owner checks",async()=>{
    const response=await customerExportDownloadGET(request(receipt.download_path),id);
    expect(response.status).toBe(200);expect(response.headers.get("content-type")).toBe("application/gzip");
    expect(response.headers.get("cache-control")).toContain("no-store");expect(response.headers.get("x-checksum-sha256")).toBe(sha);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(payload);
    expect(mocks.authorize).toHaveBeenCalledWith(mocks.pool,sid,tenant,id);
    expect(mocks.read.mock.calls.length).toBeGreaterThan(2);
    expect(mocks.transfer).toHaveBeenCalledTimes(1);expect(mocks.charge).not.toHaveBeenCalled();
    expect(mocks.release).toHaveBeenCalledTimes(1);
  });
  it("lists prepared receipts until their archive is explicitly checksum-verified",async()=>{
    const listed=await customerExportsGET(request(`/api/v1/customer/exports?tenant_id=${tenant}`));
    expect(await listed.json()).toMatchObject({items:[{id,state:"prepared",download_path:null}]});
    const checked=await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id);
    expect(await checked.json()).toMatchObject({id,state:"ready",download_path:receipt.download_path});
  });
  it("ends a normal download when the signed-in session ends",async()=>{
    const response=await customerExportDownloadGET(request(receipt.download_path),id),reader=response.body?.getReader();
    if(reader===undefined)throw new Error("Expected an archive stream");
    expect((await reader.read()).value?.byteLength).toBeGreaterThan(0);
    signedIn=false;
    await expect(reader.read()).rejects.toThrow("Session ended");
  });
  it("asks for sign-in after ordinary logout without opening an artifact or recording a new request",async()=>{
    signedIn=false;
    expect((await customerExportDownloadGET(request(receipt.download_path),id)).status).toBe(401);
    expect((await customerExportsPOST(request("/api/v1/customer/exports",{method:"POST"}))).status).toBe(401);
    expect(mocks.authorize).not.toHaveBeenCalled();expect(mocks.request).not.toHaveBeenCalled();
  });
  it("leaves the original receipt intact when another heavy export holds the shared slot",async()=>{
    mocks.transfer.mockResolvedValue({allowed:false,reason:"tenant_busy",retry_after_seconds:5});
    const response=await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id);
    expect(response.status).toBe(429);expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toMatchObject({code:"RATE_LIMITED"});
    expect(mocks.inspect).not.toHaveBeenCalled();expect(mocks.request).not.toHaveBeenCalled();expect(mocks.charge).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({id,state:"ready",sha256:sha});
  });
  it("cancels archive checksum reading at the next bounded step",async()=>{
    const controller=new AbortController();let entered=()=>{},resume=()=>{};
    const checking=new Promise<void>(resolve=>{entered=resolve;});const held=new Promise<void>(resolve=>{resume=resolve;});
    const authorize=vi.fn(async()=>{entered();await held;});
    const reading=digestCustomerExportArtifact(artifact,authorize,controller.signal);
    const rejected=expect(reading).rejects.toMatchObject({name:"AbortError"});
    await checking;controller.abort();resume();await rejected;
    expect(authorize).toHaveBeenCalledTimes(1);
  });
  it("releases a completed archive slot when the normal client cancels its transfer",async()=>{
    const controller=new AbortController();
    let released=()=>{};const cleanup=new Promise<void>(resolve=>{released=resolve;});
    mocks.release.mockImplementation(async()=>{released();return true;});
    const response=await customerExportDownloadGET(request(receipt.download_path,{signal:controller.signal}),id);
    const reader=response.body?.getReader();if(reader===undefined)throw new Error("Expected an archive transfer.");
    expect((await reader.read()).value?.byteLength).toBeGreaterThan(0);
    controller.abort();await reader.cancel();await cleanup;
    expect(mocks.release).toHaveBeenCalledTimes(1);expect(mocks.charge).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({id,state:"ready",sha256:sha});
  });
  it("acknowledges an already cancelled verification before obtaining a slot or opening a file",async()=>{
    const controller=new AbortController();controller.abort();
    const detail=`/api/v1/customer/exports/${id}?tenant_id=${tenant}`;
    const records=[];
    for(const [url,handler]of [[detail,customerExportGET],[receipt.download_path,customerExportDownloadGET]]as const){
      const response=await handler(request(url,{signal:controller.signal}),id);
      expect(response.status).toBe(499);const body:unknown=await response.json();expect(body).toMatchObject({code:"UNAVAILABLE"});
      records.push({method:"GET",url,status:response.status,contentType:response.headers.get("content-type")??"",reply:body});
    }
    const recording=join(root,"cancelled-replies.jsonl");await writeFile(recording,records.map(row=>JSON.stringify(row)).join("\n"));
    const checked=await checkRecording(recording);expect([...checked.problems]).toEqual([]);expect(checked.checked.validated).toBe(2);
    expect(mocks.transfer).not.toHaveBeenCalled();expect(mocks.inspect).not.toHaveBeenCalled();expect(mocks.charge).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({id,state:"ready",sha256:sha});
  });
  it("keeps the original receipt unavailable during file loss and verifies the exact restored archive",async()=>{
    const retained=join(root,"retained-original.tar.gz");await rename(artifact,retained);
    try {
      const missing=await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id);
      expect(await missing.json()).toMatchObject({id,state:"unavailable",sha256:sha,download_path:null,error_code:"ARTIFACT_UNAVAILABLE"});
      expect((await customerExportDownloadGET(request(receipt.download_path),id)).status).toBe(503);
    } finally {await rename(retained,artifact);}
    const restored=await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id);
    expect(await restored.json()).toMatchObject({id,state:"ready",sha256:sha,download_path:receipt.download_path});
    expect(mocks.request).not.toHaveBeenCalled();
  });
  it("reports a same-size damaged archive as unavailable until its original bytes are restored",async()=>{
    const damaged=Buffer.from(payload);damaged[damaged.length-1]=(damaged[damaged.length-1]??0)^1;await writeFile(artifact,damaged);
    try {
      const response=await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id);
      expect(await response.json()).toMatchObject({id,state:"unavailable",sha256:sha,download_path:null});
      expect((await customerExportDownloadGET(request(receipt.download_path),id)).status).toBe(503);
    } finally {await writeFile(artifact,payload);}
    expect(await (await customerExportGET(request(`/api/v1/customer/exports/${id}?tenant_id=${tenant}`),id)).json()).toMatchObject({state:"ready",sha256:sha});
    expect(mocks.request).not.toHaveBeenCalled();
  });
});
