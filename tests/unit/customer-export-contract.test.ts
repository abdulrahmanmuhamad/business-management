import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as DatabaseModule from "@bm/database";
import { ExportRefused, exportRefusedResponse } from "../../apps/web/lib/export-budget";
import { checkRecording } from "../../scripts/check-recorded-replies.mjs";

const customer = vi.hoisted(()=>({session:vi.fn(),request:vi.fn(),list:vi.fn(),read:vi.fn(),authorize:vi.fn(),pool:{}}));
vi.mock("../../apps/web/lib/auth",()=>({auth:{api:{getSession:customer.session}}}));
vi.mock("../../apps/web/lib/server-context",()=>({policyPool:()=>customer.pool}));
vi.mock("@bm/database",async importOriginal=>({
  ...await importOriginal<typeof DatabaseModule>(),
  requestCustomerExport:customer.request,listCustomerExports:customer.list,readCustomerExport:customer.read,authorizeCustomerExportDownload:customer.authorize
}));
import { customerExportDownloadGET, customerExportGET, customerExportsGET, customerExportsPOST } from "../../apps/web/lib/customer-export-routes";

const location = "5121fdeb-03c2-446b-b667-86bfe157e819";
const downloads = ["/accountant/download", "/accountant/package", "/months/copy",
  `/locations/${location}/fuel-ledger/export`, `/locations/${location}/pos/report/export`,
  `/reports/${location}/download`];
describe("shared export runtime refusals and complete API responses", () => {
  it("validates the actual refusal bodies/statuses for all six download families", async () => {
    const errors = ["quota", "tenant_busy", "lease_lost", "unavailable", "access_denied", "too_large", "cancelled"] as const;
    const records = [];
    for (const url of downloads) for (const kind of errors) {
      const response = exportRefusedResponse(new ExportRefused(kind, 37));
      if (response === null) throw new Error("Expected an export refusal");
      records.push({ method: "GET", url: `/api/v1${url}`, status: response.status, contentType: response.headers.get("content-type")??"", reply: await response.json() });
    }
    const root = mkdtempSync(join(tmpdir(), "bm-export-contract-")), file = join(root,"refusals.jsonl");
    try {
      writeFileSync(file,records.map(row=>JSON.stringify(row)).join("\n"));
      const checked = await checkRecording(file);
      expect([...checked.problems]).toEqual([]);
      expect(checked.checked.validated).toBe(records.length);
    } finally { rmSync(root,{recursive:true,force:true}); }
  });
  it("describes signed-in admission failures and preserves the final file producers' media types", () => {
    const contract = JSON.parse(readFileSync("docs/m0/contracts/openapi.json","utf8"));
    for (const url of downloads) {
      const path = url.replaceAll(location,url.startsWith("/reports/")?"{reportId}":"{locationId}");
      const operation = contract.paths[path].get;
      expect(operation.responses["429"]).toBeDefined(); expect(operation.responses["499"]).toBeDefined();
      expect(operation.responses["503"].content["application/json"].schema).toBeDefined();
      if (path !== "/reports/{reportId}/download") expect(operation.responses["200"].content).not.toHaveProperty("*/*");
    }
  });
  it("validates actual protected customer-export replies and the accepted fixed-format request",async()=>{
    const previous=process.env.BETTER_AUTH_URL;process.env.BETTER_AUTH_URL="http://localhost:3000";
    const tenant="2211fdeb-03c2-446b-b667-86bfe157e811",id="3311fdeb-03c2-446b-b667-86bfe157e812";
    const actor="4411fdeb-03c2-446b-b667-86bfe157e813",sid="5511fdeb-03c2-446b-b667-86bfe157e814";
    const records:{method:string;url:string;status:number;contentType:string;reply:unknown;request?:unknown}[]=[];
    const root=mkdtempSync(join(tmpdir(),"bm-customer-export-contract-")),file=join(root,"actual-replies.jsonl");
    const make=(path:string,method="GET",body?:unknown)=>new Request(`http://localhost:3000${path}`,{
      method,headers:{origin:"http://localhost:3000","sec-fetch-site":"same-origin","content-type":"application/json","idempotency-key":"synthetic-contract-key"},
      ...(body===undefined?{}:{body:JSON.stringify(body)})
    });
    const record=async(method:string,url:string,response:Response,request?:unknown)=>{
      const body:unknown=await response.json();
      records.push({method,url,status:response.status,contentType:response.headers.get("content-type")??"",reply:body,...(request===undefined?{}:{request})});
      return body;
    };
    const base="/api/v1/customer/exports",detail=`${base}/${id}?tenant_id=${tenant}`,download=`${base}/${id}/download?tenant_id=${tenant}`;
    const body={tenant_id:tenant,format_version:1};
    const endpoints=[
      {method:"GET",url:`${base}?tenant_id=${tenant}`,run:(r:Request)=>customerExportsGET(r)},
      {method:"POST",url:base,run:(r:Request)=>customerExportsPOST(r)},
      {method:"GET",url:detail,run:(r:Request)=>customerExportGET(r,id)},
      {method:"GET",url:download,run:(r:Request)=>customerExportDownloadGET(r,id)}
    ];
    try {
      customer.session.mockResolvedValue(null);
      for(const endpoint of endpoints){
        const response=await endpoint.run(make(endpoint.url,endpoint.method,endpoint.method==="POST"?body:undefined));
        expect(response.status).toBe(401);await record(endpoint.method,endpoint.url,response);
      }
      customer.session.mockResolvedValue({user:{id:actor},session:{id:sid,selectedTenantId:tenant,selectedSupportGrantId:null,expiresAt:new Date(Date.now()+60_000)}});
      const receipt={id,request_key:"synthetic-contract-key",state:"queued",format_version:1,attempts:0,
        created_at:"2026-12-09T00:00:00.000Z",updated_at:"2026-12-09T00:00:00.000Z",completed_at:null,error_code:null,byte_size:null,sha256:null,download_path:null,
        originating_session_id:"private-session-fixture",artifact_token:"private-artifact-fixture"};
      customer.request.mockResolvedValue(receipt);customer.list.mockResolvedValue({items:[receipt]});customer.read.mockResolvedValue(receipt);
      customer.authorize.mockRejectedValue(Object.assign(new Error("Not prepared"),{code:"BM409"}));
      const accepted=await customerExportsPOST(make(base,"POST",body));expect(accepted.status).toBe(202);
      const acceptedBody=await record("POST",base,accepted,body);
      expect(acceptedBody).toMatchObject({id,state:"queued",download_path:null});
      expect(JSON.stringify(acceptedBody)).not.toContain("private-session-fixture");expect(JSON.stringify(acceptedBody)).not.toContain("private-artifact-fixture");
      expect(customer.request).toHaveBeenCalledWith(customer.pool,{sessionId:sid,tenantId:tenant,idempotencyKey:"synthetic-contract-key",formatVersion:1});
      await record("GET",`${base}?tenant_id=${tenant}`,await customerExportsGET(make(`${base}?tenant_id=${tenant}`)));
      const queuedBody=await record("GET",detail,await customerExportGET(make(detail),id));
      expect(JSON.stringify(queuedBody)).not.toContain("private-session-fixture");expect(JSON.stringify(queuedBody)).not.toContain("private-artifact-fixture");
      const notPrepared=await customerExportDownloadGET(make(download),id);expect(notPrepared.status).toBe(409);await record("GET",download,notPrepared);
      const invalid=await customerExportsPOST(make(base,"POST",{...body,format_version:2}));expect(invalid.status).toBe(422);await record("POST",base,invalid);
      writeFileSync(file,records.map(row=>JSON.stringify(row)).join("\n"));
      const checked=await checkRecording(file);expect([...checked.problems]).toEqual([]);expect(checked.checked.validated).toBe(records.length);expect(checked.checked.requests).toBe(1);
      const contract=JSON.parse(readFileSync("docs/m0/contracts/openapi.json","utf8"));
      expect(contract.security).toEqual([{Session:[]}]);
      for(const path of ['/customer/exports','/customer/exports/{exportId}','/customer/exports/{exportId}/download'])for(const operation of Object.values(contract.paths[path]) as Record<string,unknown>[]){
        expect(operation.security).toBeUndefined();expect(operation['x-bm-authority']).toContain('session');
      }
    } finally {
      if(previous===undefined)delete process.env.BETTER_AUTH_URL;else process.env.BETTER_AUTH_URL=previous;
      rmSync(root,{recursive:true,force:true});
    }
  });

});
