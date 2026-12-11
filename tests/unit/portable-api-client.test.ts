import { readFileSync } from "node:fs";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { ApiClientError, BusinessApiClient, CommandNotSentError, clientOperations, createFetchTransport,
  originalSafeDrop, prepareSafeDrop, sendPreparedSafeDrop, type PortableRequest } from "../../packages/api-client/src/index";

const tenant="11111111-1111-4111-8111-111111111111", location="22222222-2222-4222-8222-222222222222";
const intent="33333333-3333-4333-8333-333333333333", evidence="44444444-4444-4444-8444-444444444444";
const body=()=>({occurred_at:"2026-01-01T12:00:00Z",shift_assignment_id:null,category:"Reg Safe",amount:{currency:"USD",minor_units:"9007199254740993"},pnc_machine_id:null,notes:"Original note",evidence_ids:[evidence]});
const command=()=>originalSafeDrop({tenantId:tenant,locationId:location,key:"original-key",body:body()});
const json=(value:unknown,status=200)=>Response.json(value,{status});
const identity=(value:unknown)=>value;
const preparedReply=()=>json({id:intent,state:"prepared",created_at:"2026-01-01T12:00:00Z"},201);

describe("portable client contracts and original-command recovery",()=>{
  it("uses only served contract methods and paths",()=>{
    const api=JSON.parse(readFileSync("docs/m0/contracts/openapi.json","utf8"));
    for(const operation of Object.values(clientOperations)){
      expect(api.paths[operation.path]?.[operation.method.toLowerCase()]?.responses[operation.success]).toBeDefined();
      expect(api.paths[operation.path][operation.method.toLowerCase()]["x-bm-implemented"]).not.toBe(false);
    }
  });
  it("shares canonical validation and captures exact money, evidence and scope before newer typing",async()=>{
    const input=body(),saved=originalSafeDrop({tenantId:tenant,locationId:location,key:"original-key",body:input});
    input.amount.minor_units="77";input.notes="Newer typing";input.evidence_ids.length=0;
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{calls.push(request);return json({id:intent,state:"prepared",created_at:"2026-01-01T12:00:00Z"},201);});
    const prepared=await prepareSafeDrop(client,saved);
    expect(Object.isFrozen(prepared.command)).toBe(true);
    expect(JSON.parse(calls[0]?.body??"null")).toMatchObject({location_id:location,idempotency_key:"original-key",body:{amount:{minor_units:"9007199254740993"},notes:"Original note",evidence_ids:[evidence]}});
    expect(()=>originalSafeDrop({tenantId:tenant,locationId:location,key:"original-key",body:{...body(),amount:{currency:"USD",minor_units:12}}})).toThrow(TypeError);
  });
  it("never sends a financial command without an acknowledged original intent",async()=>{
    const transport=vi.fn(async()=>{throw new Error("Synthetic private transport detail");}),client=new BusinessApiClient(transport);
    await expect(prepareSafeDrop(client,command())).rejects.toMatchObject({commandSent:false,outcome:"not_a_save"});
    expect(transport).toHaveBeenCalledTimes(1);expect(transport.mock.calls[0]).toBeDefined();
    const noRecord=new BusinessApiClient(async()=>json({id:intent,recorded:false},201));
    await expect(prepareSafeDrop(noRecord,command())).rejects.toBeInstanceOf(CommandNotSentError);
  });
  it("requires the actual active preparation receipt and its contract status",async()=>{
    const created_at="2026-01-01T12:00:00Z";
    const bad=[{id:intent},{id:intent,state:"prepared"},{id:intent,state:"prepared",created_at:"invalid"},
      ...["confirmed","refused","dismissed","unknown"].map(state=>({id:intent,state,created_at}))];
    for(const value of bad){
      const calls:PortableRequest[]=[];
      const client=new BusinessApiClient(async request=>{calls.push(request);return json(value,201);});
      await expect(prepareSafeDrop(client,command())).rejects.toMatchObject({commandSent:false});
      expect(calls).toHaveLength(1);expect(calls[0]?.path).toBe("/api/v1/me/submission-intents");
    }
    const wrongStatus=new BusinessApiClient(async()=>json({id:intent,state:"prepared",created_at},200));
    await expect(prepareSafeDrop(wrongStatus,command())).rejects.toBeInstanceOf(CommandNotSentError);
    const wrongMedia=new BusinessApiClient(async()=>new Response(JSON.stringify({id:intent,state:"prepared",created_at}),{status:201,headers:{"content-type":"text/plain"}}));
    await expect(prepareSafeDrop(wrongMedia,command())).rejects.toBeInstanceOf(CommandNotSentError);
  });
  it("refuses unacknowledged, copied or different-client objects without sending",async()=>{
    const transport=vi.fn(async()=>preparedReply());
    const client=new BusinessApiClient(transport);
    await expect(sendPreparedSafeDrop(client,{intentId:intent,command:command()},identity)).rejects.toMatchObject({commandSent:false,code:"INTENT_NOT_PREPARED"});
    expect(transport).not.toHaveBeenCalled();
    const prepared=await prepareSafeDrop(client,command());
    await expect(sendPreparedSafeDrop(client,{...prepared},identity)).rejects.toMatchObject({commandSent:false,code:"INTENT_NOT_PREPARED"});
    const otherTransport=vi.fn(async()=>json({id:evidence},201));
    await expect(sendPreparedSafeDrop(new BusinessApiClient(otherTransport),prepared,identity)).rejects.toMatchObject({commandSent:false,code:"INTENT_NOT_PREPARED"});
    expect(otherTransport).not.toHaveBeenCalled();expect(transport).toHaveBeenCalledTimes(1);
  });
  it("recovers a lost answer using the same prepared location, complete body and key",async()=>{
    const calls:PortableRequest[]=[];let lost=true;
    const client=new BusinessApiClient(async request=>{
      calls.push(request);if(request.path.endsWith("safe-drops")){if(lost){lost=false;throw new Error("Lost acknowledgement");}return json({id:evidence},201);}
      return json({id:intent,state:request.method==="POST"?"prepared":"confirmed",created_at:"2026-01-01T12:00:00Z"},request.method==="POST"?201:200);
    });
    const prepared=await prepareSafeDrop(client,command());
    await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({outcome:"unknown",status:0});
    expect(calls).toHaveLength(2);
    expect(await sendPreparedSafeDrop(client,prepared,identity)).toEqual({value:{id:evidence},recoveryReceipt:"recorded"});
    const sends=calls.filter(x=>x.path.endsWith("safe-drops"));
    expect(sends).toHaveLength(2);expect(sends[0]?.body).toBe(sends[1]?.body);expect(sends[0]?.headers).toEqual(sends[1]?.headers);
    expect(sends[1]?.path).toBe(`/api/v1/locations/${location}/safe-drops`);
    expect(calls.filter(x=>x.path==="/api/v1/me/submission-intents")).toHaveLength(1);
  });
  it("preserves original uncertainty when a later retry is rate-limited or loses current access",async()=>{
    for(const status of [429,401,403]){
      const calls:PortableRequest[]=[];let attempt=0;
      const client=new BusinessApiClient(async request=>{
        calls.push(request);if(request.path==="/api/v1/me/submission-intents")return preparedReply();
        if(request.method==="PATCH")return json({id:intent,state:"confirmed"});
        attempt++;if(attempt===1)throw new Error("Lost answer");
        return attempt===2?json({code:"CURRENT_ATTEMPT_REFUSED"},status):json({id:evidence},201);
      });
      const prepared=await prepareSafeDrop(client,command());
      await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({outcome:"unknown",status:0});
      await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({outcome:"unknown",status});
      expect(calls.filter(x=>x.method==="PATCH")).toHaveLength(0);
      expect(await sendPreparedSafeDrop(client,prepared,identity)).toMatchObject({value:{id:evidence},recoveryReceipt:"recorded"});
      const sends=calls.filter(x=>x.path.endsWith("safe-drops"));expect(sends).toHaveLength(3);
      expect(new Set(sends.map(x=>x.body)).size).toBe(1);expect(new Set(sends.map(x=>x.headers["idempotency-key"])).size).toBe(1);
      expect(JSON.parse(calls.at(-1)?.body??"null")).toEqual({outcome:"confirmed",status:201});
    }
  });
  it("does not reinterpret an acknowledged original command after the device clock changes",async()=>{
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{calls.push(request);if(request.path==="/api/v1/me/submission-intents")return preparedReply();return json({id:request.method==="PATCH"?intent:evidence,state:"confirmed"},request.method==="PATCH"?200:201);});
    const prepared=await prepareSafeDrop(client,command()),original=prepared.command.bodyJson;
    const clock=vi.spyOn(Date,"now").mockReturnValue(Date.parse("2025-01-01T00:00:00Z"));
    try {expect(await sendPreparedSafeDrop(client,prepared,identity)).toMatchObject({recoveryReceipt:"recorded"});}
    finally {clock.mockRestore();}
    expect(calls[1]?.body).toBe(original);expect(calls[1]?.headers["idempotency-key"]).toBe("original-key");
  });
  it("keeps 5xx and unverifiable successful answers unresolved",async()=>{
    for(const response of [()=>json({code:"UNAVAILABLE"},503),()=>json({invalid:"shape"},201)]){
      const calls:PortableRequest[]=[];
      const client=new BusinessApiClient(async request=>{calls.push(request);return request.path==="/api/v1/me/submission-intents"?preparedReply():response();});
      const prepared=await prepareSafeDrop(client,command());
      await expect(sendPreparedSafeDrop(client,prepared,()=>{throw new Error("Wrong contract");})).rejects.toMatchObject({outcome:"unknown"});
      expect(calls).toHaveLength(2);
    }
  });
  it("keeps an asynchronously rejected decoder unconfirmed and replays the exact original command",async()=>{
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{
      calls.push(request);
      if(request.path==="/api/v1/me/submission-intents")return preparedReply();
      return request.method==="PATCH"?json({id:intent,state:"confirmed"}):json({id:evidence},201);
    });
    const prepared=await prepareSafeDrop(client,command());
    const attempt=sendPreparedSafeDrop(client,prepared,async()=>{await Promise.resolve();throw new Error("synthetic-private-decoder-detail");});
    await expect(attempt).rejects.toMatchObject({name:"ApiClientError",outcome:"unknown",code:"UNVERIFIED_REPLY"});
    await expect(attempt).rejects.not.toThrow("synthetic-private-decoder-detail");
    expect(calls).toHaveLength(2);
    expect(calls.some(call=>call.method==="PATCH")).toBe(false);
    const recovered=await sendPreparedSafeDrop(client,prepared,async value=>{
      await Promise.resolve();
      if(value===null||typeof value!=="object"||!("id" in value)||typeof value.id!=="string")throw new Error("Invalid receipt");
      return {id:value.id};
    });
    expectTypeOf(recovered.value).toEqualTypeOf<{id:string}>();
    expect(recovered).toEqual({value:{id:evidence},recoveryReceipt:"recorded"});
    const sends=calls.filter(call=>call.path.endsWith("safe-drops"));
    expect(sends).toHaveLength(2);
    expect(sends[1]).toEqual(sends[0]);
  });
  it("records a definitive refusal without replacing the original command",async()=>{
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{calls.push(request);if(request.path==="/api/v1/me/submission-intents")return preparedReply();return request.method==="PATCH"?json({id:intent,state:"refused"}):json({code:"STATE_CONFLICT"},409);});
    const prepared=await prepareSafeDrop(client,command());
    await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({outcome:"refused",status:409});
    expect(JSON.parse(calls[2]?.body??"null")).toEqual({outcome:"refused",status:409});
    expect(calls[1]?.headers["idempotency-key"]).toBe("original-key");
    await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({commandSent:false,code:"COMMAND_FINISHED"});
    expect(calls).toHaveLength(3);
  });
  it("prevents overlapping sends and another send after an acknowledged command with pending reconciliation",async()=>{
    let finish:(response:Response)=>void=()=>{};
    const held=new Promise<Response>(resolve=>{finish=resolve;});
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{calls.push(request);if(request.path==="/api/v1/me/submission-intents")return preparedReply();return request.method==="PATCH"?json({code:"UNAVAILABLE"},503):held;});
    const prepared=await prepareSafeDrop(client,command());
    const first=sendPreparedSafeDrop(client,prepared,identity);
    await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({commandSent:false,code:"COMMAND_IN_PROGRESS"});
    expect(calls).toHaveLength(2);finish(json({id:evidence},201));
    expect(await first).toEqual({value:{id:evidence},recoveryReceipt:"pending"});
    await expect(sendPreparedSafeDrop(client,prepared,identity)).rejects.toMatchObject({commandSent:false,code:"COMMAND_FINISHED"});
    expect(calls).toHaveLength(3);
  });
  it("returns an acknowledged save while explicitly retaining pending receipt reconciliation",async()=>{
    const client=new BusinessApiClient(async request=>request.path==="/api/v1/me/submission-intents"?preparedReply():request.method==="PATCH"?json({code:"UNAVAILABLE"},503):json({id:evidence},201));
    const prepared=await prepareSafeDrop(client,command());
    expect(await sendPreparedSafeDrop(client,prepared,identity)).toEqual({value:{id:evidence},recoveryReceipt:"pending"});
  });
  it("preserves only the original explicit large-amount confirmation",async()=>{
    const calls:PortableRequest[]=[];
    const client=new BusinessApiClient(async request=>{calls.push(request);return json({id:intent,state:request.method==="PATCH"?"confirmed":"prepared",created_at:"2026-01-01T12:00:00Z"},request.method==="POST"?201:200);});
    const original=originalSafeDrop({tenantId:tenant,locationId:location,key:"original-key",body:body(),confirmLarge:true});
    const prepared=await prepareSafeDrop(client,original);await sendPreparedSafeDrop(client,prepared,identity);
    expect(JSON.parse(calls[0]?.body??"null").confirm_large).toBe(true);
    expect(calls[1]?.headers["x-bm-confirm-large-amount"]).toBe("yes");
    expect(calls[0]?.headers).not.toHaveProperty("x-bm-confirm-large-amount");
  });
  it("sends browser requests with ordinary CSRF behavior and no fabricated mobile authority",async()=>{
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(json({locations:[]}));
    const client=new BusinessApiClient(createFetchTransport({baseUrl:"https://app.example.invalid",fetch:fetcher}));
    await client.call("locations",{},identity);
    const [url,options]=fetcher.mock.calls[0]??[];
    expect(url).toBe("https://app.example.invalid/api/v1/me/locations");
    expect(options).toMatchObject({credentials:"same-origin",redirect:"error",cache:"no-store"});
    expect(options?.headers).toEqual({accept:"application/json"});
  });
  it("rejects insecure or cross-origin destinations and unknown path parameters before sending",async()=>{
    const fetcher=vi.fn<typeof fetch>().mockResolvedValue(json({}));
    for(const baseUrl of ["http://app.example.invalid","https://user:secret@app.example.invalid","https://app.example.invalid/path"])
      expect(()=>createFetchTransport({baseUrl,fetch:fetcher})).toThrow(TypeError);
    const transport=createFetchTransport({baseUrl:"https://app.example.invalid",fetch:fetcher});
    for(const path of ["https://other.example.invalid/api/v1/me/locations","//other.example.invalid/api/v1/me/locations","/api/v1/../../outside"])
      expect(()=>transport({method:"GET",path,headers:{}})).toThrow(TypeError);
    await expect(new BusinessApiClient(transport).call("safeDrop",{parameters:{locationId:location,recordId:"../other"}},identity)).rejects.toBeInstanceOf(TypeError);
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("does not retain raw provider errors or sensitive request values in failures",async()=>{
    const client=new BusinessApiClient(async()=>{throw new Error("synthetic-secret-provider-detail");});
    try {await client.call("locations",{},identity);throw new Error("Expected failure");}
    catch(error){expect(error).toBeInstanceOf(ApiClientError);expect(String(error)).not.toContain("synthetic-secret");expect(JSON.stringify(error)).not.toContain("synthetic-secret");}
  });
});
