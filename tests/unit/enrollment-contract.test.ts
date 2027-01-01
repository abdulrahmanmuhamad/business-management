import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { enrollmentHeaders, enrollmentMutationError, enrollmentRateLimit } from "../../apps/web/lib/enrollment-http";

type JsonObject = Record<string, unknown>;
interface JsonMedia {
  readonly schema: unknown;
  readonly example?: unknown;
  readonly examples?: Record<string, { readonly value: unknown }>;
}
interface JsonResponse {
  readonly $ref?: string;
  readonly headers?: Record<string, { readonly schema?: { readonly const?: string } }>;
  readonly content?: { readonly "application/json"?: JsonMedia };
}
interface JsonOperation {
  readonly requestBody?: { readonly content?: { readonly "application/json"?: JsonMedia } };
  readonly responses: Record<string, JsonResponse>;
}
interface OpenApiDocument {
  readonly paths: Record<string, Record<string, JsonOperation>>;
  readonly components: { readonly responses: Record<string, JsonResponse> };
}
const rawContract: unknown = JSON.parse(readFileSync("docs/m0/contracts/openapi.json", "utf8"));
const contract = rawContract as OpenApiDocument;
const generated = readFileSync("packages/contracts/src/generated/openapi.json");
const canonical = readFileSync("docs/m0/contracts/openapi.json");
const operations = [
  ["/enrollment-invitations", "get", ["200", "401", "403", "429"]],
  ["/enrollment-invitations", "post", ["201", "400", "401", "403", "409", "429"]],
  ["/enrollment-invitations/{invitationId}/rotate", "post", ["200", "400", "401", "403", "409", "429"]],
  ["/enrollment-invitations/{invitationId}/revoke", "post", ["200", "400", "401", "403", "409", "429"]],
  ["/enrollment/status", "post", ["200", "429"]],
  ["/enrollment/otp", "post", ["200", "429"]],
  ["/enrollment/redeem", "post", ["200", "400", "401", "403", "409", "429"]]
] as const;

function pointer(ref: string): unknown {
  let current: unknown = rawContract;
  for (const encodedKey of ref.slice(2).split("/")) {
    const key = encodedKey.replaceAll("~1", "/").replaceAll("~0", "~");
    if (current === null || typeof current !== "object" || Array.isArray(current)) throw new TypeError(`Invalid contract pointer ${ref}`);
    current = (current as JsonObject)[key];
  }
  return current;
}

function dereference(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(dereference);
  if (value === null || typeof value !== "object") return value;
  const object = value as JsonObject;
  if (typeof object.$ref === "string" && object.$ref.startsWith("#/")) return dereference(pointer(object.$ref));
  return Object.fromEntries(Object.entries(object).map(([key, child]) => [key, dereference(child)]));
}

function validate(schema: unknown, value: unknown): boolean {
  const resolved = dereference(schema) as JsonObject;
  if (Array.isArray(resolved.oneOf)) return resolved.oneOf.filter((branch) => validate(branch, value)).length === 1;
  if ("const" in resolved && value !== resolved.const) return false;
  if (Array.isArray(resolved.enum) && !resolved.enum.includes(value)) return false;
  if (resolved.type === "object") {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
    const record = value as JsonObject;
    if (Array.isArray(resolved.required) && resolved.required.some((key) => typeof key === "string" && !(key in record))) return false;
    const properties = resolved.properties as JsonObject | undefined;
    if (resolved.additionalProperties === false && Object.keys(record).some((key) => properties === undefined || !(key in properties))) return false;
    return Object.entries(record).every(([key, child]) => properties?.[key] === undefined || validate(properties[key], child));
  }
  if (resolved.type === "array") return Array.isArray(value) && value.every((item) => validate(resolved.items, item));
  if (resolved.type === "string") {
    if (typeof value !== "string") return false;
    if (typeof resolved.minLength === "number" && value.length < resolved.minLength) return false;
    if (typeof resolved.maxLength === "number" && value.length > resolved.maxLength) return false;
    if (typeof resolved.pattern === "string" && !(new RegExp(resolved.pattern, "u")).test(value)) return false;
    if (resolved.format === "uuid" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)) return false;
    if (resolved.format === "email" && !/^[^@\s]+@[^@\s]+$/u.test(value)) return false;
    if (resolved.format === "date-time" && Number.isNaN(Date.parse(value))) return false;
  }
  if (resolved.type === "integer") {
    if (!Number.isInteger(value)) return false;
    if (typeof resolved.minimum === "number" && (value as number) < resolved.minimum) return false;
    if (typeof resolved.maximum === "number" && (value as number) > resolved.maximum) return false;
  }
  if (resolved.type === "boolean" && typeof value !== "boolean") return false;
  return true;
}

function resolvedResponse(response: JsonResponse): JsonResponse {
  return typeof response.$ref === "string" ? pointer(response.$ref) as JsonResponse : response;
}

function expectPrivate(response: Response): void {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("pragma")).toBe("no-cache");
}

describe("controlled enrollment OpenAPI contract", () => {
  it.each(operations)("documents exactly the runtime statuses and private headers for %s %s", (path, method, statuses) => {
    const operation = contract.paths[path][method];
    expect(Object.keys(operation.responses).sort()).toEqual([...statuses].sort());
    for (const response of Object.values(operation.responses)) {
      const headers = resolvedResponse(response).headers;
      expect(headers?.["Cache-Control"]?.schema?.const).toBe("private, no-store");
      expect(headers?.Pragma?.schema?.const).toBe("no-cache");
    }
  });

  it("uses an exact redeem discriminated union", () => {
    const schema = contract.paths["/enrollment/redeem"].post.responses["200"].content["application/json"].schema;
    expect(validate(schema, { state: "redeemed", membership_id: "22222222-2222-4222-8222-222222222222" })).toBe(true);
    expect(validate(schema, { state: "unavailable" })).toBe(true);
    expect(validate(schema, { state: "redeemed" })).toBe(false);
    expect(validate(schema, { state: "unavailable", membership_id: "22222222-2222-4222-8222-222222222222" })).toBe(false);
  });

  it("validates every canonical enrollment request and response example", () => {
    let exampleCount = 0;
    for (const [path, method] of operations) {
      const operation = contract.paths[path][method];
      const requestMedia = operation.requestBody?.content?.["application/json"];
      if (requestMedia?.example !== undefined) {
        expect(validate(requestMedia.schema, requestMedia.example), `${method} ${path} request`).toBe(true);
        exampleCount += 1;
      }
      for (const [status, responseOrRef] of Object.entries(operation.responses)) {
        const media = resolvedResponse(responseOrRef).content?.["application/json"];
        if (media?.example !== undefined) {
          expect(validate(media.schema, media.example), `${method} ${path} ${status}`).toBe(true);
          exampleCount += 1;
        }
        for (const [name, example] of Object.entries(media?.examples ?? {})) {
          expect(validate(media.schema, example.value), `${method} ${path} ${status} ${name}`).toBe(true);
          exampleCount += 1;
        }
      }
    }
    expect(exampleCount).toBeGreaterThanOrEqual(13);
  });

  // It replays every contract change since the start, so it needs more than the default 5 seconds.
  it("keeps canonical and generated OpenAPI byte-identical", { timeout: 30_000 }, () => {
    expect(generated.equals(canonical)).toBe(true);
    expect(canonical.includes(Buffer.from("\r\n"))).toBe(false);
    expect(createHash("sha256").update(canonical).digest("hex"))
      .toBe("906129f6573d439bbad4054d224eefd292a50c5e635b2fba042c97877088e864");
    // SV-01 adds only seven explicitly authorized customer operations and their
    // two new Code* schemas. Every pre-existing contract byte/semantic guard
    // below still applies to the unchanged baseline after this exact delta.
    const sv01Parent=execFileSync('git',['show','45f0a6a1b3a14b73965274089209ab51178b90cc:docs/m0/contracts/openapi.json'],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(sv01Parent).digest('hex')).toBe('6538aa40020ffb848c17e0f529c7c67f5ac40261809f4d967ffc7e3cc93da785');
    // SV-05 changes only these six existing GET operations. Pin both complete
    // old and reviewed new operation semantics before restoring the baseline
    // for the older historical guards; no arbitrary response/schema is stripped.
    const exportRevisions:Record<string,readonly[string,string]>={
      '/reports/{reportId}/download':['699625b39426030048c24864fc8229b410df7ffe1e3b877c2a4f340525e26fd1','9ca919340fb60f145757cfaefeb3c3eab058a39d06decb599407f0be4ad7b244'],
      '/accountant/download':['a18180b1676689c337577bdf107d32b07bd38c63bc1fd1b81ff5acbb364a1b48','0c731a821206747578c6b633289c1f54a2efaea61fbde373e5579c3a6d52c0c7'],
      '/accountant/package':['a62206fa93492cd0b10c1f5b327375ed502b270cb1209d4e14f8b4af536ef096','933103284769e6c41ac30210135ba373c6bcc8e29b87a572a9b433cbab781f0b'],
      '/locations/{locationId}/fuel-ledger/export':['cbd8ae073e2833a41e8fe4e434f7f605d2125ca77f43ea94bd1d40b79c01b6ed','c7e9158028466af5406209d7472feea4afc22ab0c8cbe4564f8322cf431aa6ae'],
      '/locations/{locationId}/pos/report/export':['9a1898064af412412dc1aa3765ff61e37c6aeeca841547b8afb4f206eb8882d3','f898ee9bf06ceb2482ddc872d11943e5a6f13a963c04293f75d4c0f245bb6cfa'],
      '/months/copy':['4c759ecc6b8148d73ba1fb0c2fbdc8b9167bbbd26ecf3219df7227ca434a63f3','b90e6ef6c643cb658a0cf782567cdc3d62ceea280a58fb427cb1de08d0263dbd']
    };
    const exportParent=JSON.parse(sv01Parent.toString('utf8')) as {paths:Record<string,Record<string,unknown>>};
    function operationHash(value:unknown):string{
      const encoded=JSON.stringify(value);if(encoded===undefined)throw new Error('Missing reviewed export operation');
      return createHash('sha256').update(encoded).digest('hex');
    }
    function restoreExportBaseline(current:{paths:Record<string,Record<string,unknown>>}):void{
      for(const[path,[before,after]]of Object.entries(exportRevisions)){
        const item=current.paths[path];if(item===undefined)throw new Error('Missing reviewed export path');
        expect(operationHash(exportParent.paths[path]?.get),path).toBe(before);
        expect(operationHash(item.get),path).toBe(after);
        item.get=structuredClone(exportParent.paths[path]?.get);
      }
    }
    type CommercialDocument={paths:Record<string,Record<string,unknown>>;components:{schemas:Record<string,unknown>};info?:unknown};
    // Migration 258 adds only the independent nullable cancellation note to
    // four inline responses and the shared existing UnscheduledWork definition.
    const workforceDeltaBytes=readFileSync('docs/m0/contracts/workforce-contract-delta.json');
    expect(createHash('sha256').update(workforceDeltaBytes).digest('hex')).toBe('cef9099d6289a05544ddff0725031ccbec85cca716b41fcb74b818fa9b4b31ba');
    const workforceDelta=JSON.parse(workforceDeltaBytes.toString('utf8')) as {
      parent_blob:string;parent_file_sha256:string;operations:Record<string,{before:string;after:string}>;
      definitions:{parent_blob:string;before:string;after:string};
    };
    const workforceParentBytes=execFileSync('git',['show',workforceDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(workforceParentBytes).digest('hex')).toBe('34929a5abaf5ab14de0075ef6ad30d3c0eeaac64205a8fa7e62b8a1fb1124989');
    expect(workforceDelta.parent_file_sha256).toBe('34929a5abaf5ab14de0075ef6ad30d3c0eeaac64205a8fa7e62b8a1fb1124989');
    const workforceParent=JSON.parse(workforceParentBytes.toString('utf8')) as CommercialDocument;
    function restoreWorkforceBaseline(current:CommercialDocument):void{
      expect(Object.keys(workforceDelta.operations).sort()).toEqual(["get /me/unscheduled-work","get /me/unscheduled-work/{exceptionId}","post /me/unscheduled-work/{exceptionId}/corrections","post /unscheduled-work/{exceptionId}/corrections"]);
      for(const[key,patch]of Object.entries(workforceDelta.operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        const before=workforceParent.paths[path]?.[method],item=current.paths[path];
        if(item===undefined)throw new Error('Missing reviewed workforce response');
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);
        const restored=structuredClone(item[method]);let additions=0;
        const removeNote=(node:unknown):void=>{
          if(Array.isArray(node)){node.forEach(removeNote);return;}
          if(node===null||typeof node!=='object')return;
          const object=node as JsonObject,properties=object.properties as JsonObject|undefined;
          if(properties!==undefined&&Object.hasOwn(properties,'cancellation_notes')){
            expect(properties.cancellation_notes).toEqual({type:['string','null']});
            const required=object.required as string[];expect(required.filter(name=>name==='cancellation_notes')).toHaveLength(1);
            Reflect.deleteProperty(properties,'cancellation_notes');object.required=required.filter(name=>name!=='cancellation_notes');additions++;
          }
          Object.values(object).forEach(removeNote);
        };
        removeNote(restored);expect(additions,key).toBe(1);expect(restored,key).toEqual(before);
        item[method]=structuredClone(before);
      }
      expect(current).toEqual(workforceParent);
    }
    {
      const newestDefinitions=readFileSync('docs/m0/contracts/schemas.json');
      expect(newestDefinitions.equals(readFileSync('packages/contracts/src/generated/schemas.json'))).toBe(true);
      // Categories for payouts and safe drops (1 Jan 2027, migration 293): beside each fixed list of categories, one a store added.
      const categoryDefinitions=(JSON.parse(readFileSync('docs/m0/contracts/cash-categories-contract-delta.json','utf8')) as {definitions:{parent_blob:string;before:string;after:string}}).definitions;
      expect(createHash('sha256').update(newestDefinitions).digest('hex')).toBe(categoryDefinitions.after);
      const currentDefinitions=execFileSync('git',['show',categoryDefinitions.parent_blob],{maxBuffer:64*1024*1024});
      expect(createHash('sha256').update(currentDefinitions).digest('hex')).toBe(categoryDefinitions.before);
      {
        let added=0;
        const withoutAdded=(node:unknown):unknown=>{
          if(Array.isArray(node))return node.map(withoutAdded);
          if(node===null||typeof node!=='object')return node;
          const{anyOf,...rest}=node as JsonObject&{anyOf?:JsonObject[]};
          if(anyOf?.length===2&&anyOf[1]?.pattern==='^cat:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'){added++;return{...rest,...anyOf[0]};}
          return Object.fromEntries(Object.entries(node).map(([key,value])=>[key,withoutAdded(value)]));
        };
        const reviewed=JSON.parse(newestDefinitions.toString('utf8')) as {$defs:Record<string,{properties:JsonObject}>};
        for(const name of ['ReportDropTotals','ReportPayoutTotals']){
          expect(reviewed.$defs[name]?.properties.categories).toMatchObject({type:'object',additionalProperties:{$ref:'#/$defs/ReportAggregateMoney'}});
          Reflect.deleteProperty(reviewed.$defs[name]?.properties??{},'categories');
        }
        expect(withoutAdded(reviewed)).toEqual(JSON.parse(currentDefinitions.toString('utf8')));expect(added).toBe(11);
      }
      // Choose the PNC day (owner, 19 Dec 2026; migration 274) layers on that: the day on a safe drop and its correction.
      const pncDayDefinitions=(JSON.parse(readFileSync('docs/m0/contracts/pnc-day-contract-delta.json','utf8')) as {definitions:{parent_blob:string;before:string;after:string;changed:string[]}}).definitions;
      expect(createHash('sha256').update(currentDefinitions).digest('hex')).toBe(pncDayDefinitions.after);
      const definitionsBytes=execFileSync('git',['show',pncDayDefinitions.parent_blob],{maxBuffer:64*1024*1024});
      expect(createHash('sha256').update(definitionsBytes).digest('hex')).toBe(pncDayDefinitions.before);
      {
        type Fields={$defs:Record<string,{properties:JsonObject;allOf:{then?:{properties:JsonObject}}[]}>};
        const now=JSON.parse(currentDefinitions.toString('utf8')) as Fields;
        expect(pncDayDefinitions.changed).toEqual(['SafeDrop','SafeDropCorrection']);
        Reflect.deleteProperty(now.$defs.SafeDrop.properties,'pnc_day');Reflect.deleteProperty(now.$defs.SafeDrop.properties,'pnc_day_chosen');
        Reflect.deleteProperty(now.$defs.SafeDropCorrection.properties,'pnc_day');
        expect(now.$defs.SafeDropCorrection.allOf[1]?.then?.properties.pnc_day).toEqual({type:'null'});
        Reflect.deleteProperty(now.$defs.SafeDropCorrection.allOf[1]?.then?.properties ?? {},'pnc_day');
        expect(now).toEqual(JSON.parse(definitionsBytes.toString('utf8')));
      }
      expect(createHash('sha256').update(definitionsBytes).digest('hex')).toBe(workforceDelta.definitions.after);
      const oldDefinitions=execFileSync('git',['show',workforceDelta.definitions.parent_blob],{maxBuffer:64*1024*1024});
      expect(createHash('sha256').update(oldDefinitions).digest('hex')).toBe(workforceDelta.definitions.before);
      type Definitions={$defs:Record<string,{properties:JsonObject;required:string[]}>};
      const after=JSON.parse(definitionsBytes.toString('utf8')) as Definitions,before=JSON.parse(oldDefinitions.toString('utf8')) as Definitions;
      const field=after.$defs.UnscheduledWork;expect(field.properties.cancellation_notes).toEqual({type:['string','null'],maxLength:4000});
      expect(field.required.filter(name=>name==='cancellation_notes')).toHaveLength(1);
      Reflect.deleteProperty(field.properties,'cancellation_notes');field.required=field.required.filter(name=>name!=='cancellation_notes');
      expect(after).toEqual(before);
    }
    // Tank gauge (owner, 12 Dec 2026; migration 265) adds exactly eleven operations and eight response schemas, adds the
    // tank_gauge kind to the pairing reply, and one notification kind to the two notification DTOs.
    const tankDeltaBytes=readFileSync('docs/m0/contracts/tank-gauge-contract-delta.json');
    expect(createHash('sha256').update(tankDeltaBytes).digest('hex')).toBe('93a5cf6e3613f13f57b9d981c538a4af9602dfb440409e7e7f6a677994d569b8');
    const tankDelta=JSON.parse(tankDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;tank_operations:Record<string,string>;
      tank_schemas:Record<string,string>;changed_operations:Record<string,{before:string;after:string}>;notification_schemas:Record<string,{before:string;after:string}>};
    const tankParentBytes=execFileSync('git',['show',tankDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(tankParentBytes).digest('hex')).toBe('5b29be81a26cfa6741e2bbfc7883c525dff8b5d1a474488e85c4be984ba5ffb2');
    expect(tankDelta.parent_file_sha256).toBe('5b29be81a26cfa6741e2bbfc7883c525dff8b5d1a474488e85c4be984ba5ffb2');
    const tankParent=JSON.parse(tankParentBytes.toString('utf8')) as CommercialDocument;
    // Tank gauge fill and compliance (owner, 13 Dec 2026; migration 266) layers on that: two operations, four schemas, and
    // these six changed schemas (setup guide and model notes, the fill switch and filled cells, one notification kind).
    const fillDeltaBytes=readFileSync('docs/m0/contracts/tank-fill-compliance-contract-delta.json');
    expect(createHash('sha256').update(fillDeltaBytes).digest('hex')).toBe('72b5bbf0d0646c712b50b55de51ea4a57c225cdecae8401ccdae21f00345a67d');
    const fillDelta=JSON.parse(fillDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const fillParentBytes=execFileSync('git',['show',fillDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(fillParentBytes).digest('hex')).toBe('7d619961dd8fd5a03e028e3bb0aba09de50628754d7c2c7ffbb66c7097d71d2e');
    expect(fillDelta.parent_file_sha256).toBe('7d619961dd8fd5a03e028e3bb0aba09de50628754d7c2c7ffbb66c7097d71d2e');
    const fillParent=JSON.parse(fillParentBytes.toString('utf8')) as CommercialDocument;
    // Hours › Requests (owner, 18 Dec 2026; migration 273) layers on split shifts: one read with two schemas.
    const requestsDeltaBytes=readFileSync('docs/m0/contracts/hours-requests-contract-delta.json');
    expect(createHash('sha256').update(requestsDeltaBytes).digest('hex')).toBe('666b996c4e2dd5c104ba08ad5586cb18b07decee879570f3a1972185a8e71e61');
    const requestsDelta=JSON.parse(requestsDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const requestsParentBytes=execFileSync('git',['show',requestsDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(requestsParentBytes).digest('hex')).toBe('b50a487ad96cc2878bbfc08fc728a2d354ca6981bff2cc454ab96bc93cfcad78');
    expect(requestsDelta.parent_file_sha256).toBe('b50a487ad96cc2878bbfc08fc728a2d354ca6981bff2cc454ab96bc93cfcad78');
    const requestsParent=JSON.parse(requestsParentBytes.toString('utf8')) as CommercialDocument;
    // Choose the PNC day (owner, 19 Dec 2026; migration 274) layers on Hours requests: correcting a saved receipt's total,
    // two schemas, the PNC day and month answers, and the closed-month refusal on the PNC operations.
    const pncDayDeltaBytes=readFileSync('docs/m0/contracts/pnc-day-contract-delta.json');
    expect(createHash('sha256').update(pncDayDeltaBytes).digest('hex')).toBe('db86983ccc52fa30175e1f436e868107131b6920048d0a872b967e0b4ec4fd6b');
    const pncDayDelta=JSON.parse(pncDayDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const pncDayParentBytes=execFileSync('git',['show',pncDayDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(pncDayParentBytes).digest('hex')).toBe('8485d82101d859c3d6d5c49e8e476676ab6520d82a858b2dc2f02b51a27f4c71');
    expect(pncDayDelta.parent_file_sha256).toBe('8485d82101d859c3d6d5c49e8e476676ab6520d82a858b2dc2f02b51a27f4c71');
    const pncDayParent=JSON.parse(pncDayParentBytes.toString('utf8')) as CommercialDocument;
    // Daily transactions (owner, 19 Dec 2026; migration 275) layers on the PNC day: one read with three schemas, nothing changed.
    const dayDeltaBytes=readFileSync('docs/m0/contracts/transactions-day-contract-delta.json');
    expect(createHash('sha256').update(dayDeltaBytes).digest('hex')).toBe('af831bce646b3d91c5f3b9305a364426fdcde65798aa1b5239620e67c006d15d');
    const dayDelta=JSON.parse(dayDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,unknown>;new_schemas:Record<string,string>;changed_schemas:Record<string,unknown>};
    const dayParentBytes=execFileSync('git',['show',dayDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(dayParentBytes).digest('hex')).toBe('8b746d9a3b09a6c6af672248932a9e446637b9936fb2753b070d2b31c0f77c8b');
    expect(dayDelta.parent_file_sha256).toBe('8b746d9a3b09a6c6af672248932a9e446637b9936fb2753b070d2b31c0f77c8b');
    const dayParent=JSON.parse(dayParentBytes.toString('utf8')) as CommercialDocument;
    // "Didn't use PNC" (owner, 20 Dec 2026; migration 276) layers on that: two operations, and a receipt that says it was
    // marked not used and then has no photo.
    const unusedDeltaBytes=readFileSync('docs/m0/contracts/pnc-not-used-contract-delta.json');
    expect(createHash('sha256').update(unusedDeltaBytes).digest('hex')).toBe('59e9ac4efc1cc6cbdd083e43c9b90715090659873badc7653336a23fe0263249');
    const unusedDelta=JSON.parse(unusedDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,unknown>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const unusedParentBytes=execFileSync('git',['show',unusedDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(unusedParentBytes).digest('hex')).toBe('9a91f1a942cc08dafa268f1e53d41dd236d648db4837b1e823e4a851114ca562');
    expect(unusedDelta.parent_file_sha256).toBe('9a91f1a942cc08dafa268f1e53d41dd236d648db4837b1e823e4a851114ca562');
    const unusedParent=JSON.parse(unusedParentBytes.toString('utf8')) as CommercialDocument;
    function restorePncNotUsedBaseline(current:CommercialDocument):void{
      expect(Object.keys(unusedDelta.new_operations)).toEqual(["post /locations/{locationId}/pnc-days/{date}/not-used","post /locations/{locationId}/pnc-receipts/{receiptId}/undo-not-used"]);
      for(const[key,hash]of Object.entries(unusedDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(unusedParent.paths[path],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing PNC not used operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(current.paths,path);
      }
      expect(unusedDelta.changed_operations).toEqual({});expect(unusedDelta.new_schemas).toEqual({});
      expect(Object.keys(unusedDelta.changed_schemas).sort()).toEqual(["CodePncDay","CodePncReceipt","CodePncReceiptDetail","CodeTransactionsDayPnc"]);
      for(const[name,patch]of Object.entries(unusedDelta.changed_schemas)){
        expect(operationHash(unusedParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(unusedParent.components.schemas[name]);
      }
      expect(current).toEqual(unusedParent);
    }
    // Review H1 (21 Dec 2026, migration 279) layers on the H4 contract (below): ten operations' 403 replies may now say PASSKEY_REQUIRED
    // (money and access changes need a recent passkey sign-in). Nothing else in them changed.
    const passkeyDeltaBytes=readFileSync('docs/m0/contracts/passkey-step-up-contract-delta.json');
    expect(createHash('sha256').update(passkeyDeltaBytes).digest('hex')).toBe('40f85355ed6632898ad6a5d76005d17c21a3f5a43acf9edd89e79276a5db7af4');
    const passkeyDelta=JSON.parse(passkeyDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_operations:Record<string,{before:string;after:string}>};
    const passkeyParentBytes=execFileSync('git',['show',passkeyDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(passkeyParentBytes).digest('hex')).toBe('caff97f5b5239ea791bb77d117f0dee725706c853073a68e1ee6b611bf89a964');
    expect(passkeyDelta.parent_file_sha256).toBe('caff97f5b5239ea791bb77d117f0dee725706c853073a68e1ee6b611bf89a964');
    const passkeyParent=JSON.parse(passkeyParentBytes.toString('utf8')) as CommercialDocument;
    function withoutPasskeyRefusal(node:unknown):unknown{
      if(Array.isArray(node))return node.map(withoutPasskeyRefusal);
      if(node===null||typeof node!=='object')return node;
      const object:Record<string,unknown>={};
      for(const[key,value]of Object.entries(node as Record<string,unknown>)){
        if(key==='code'&&value!==null&&typeof value==='object'&&Object.keys(value).length===2&&(value as Record<string,unknown>).const==='PASSKEY_REQUIRED'&&(value as Record<string,unknown>).type==='string')continue;
        object[key]=withoutPasskeyRefusal(value);
      }
      if(Array.isArray(object.enum)){
        const kept=(object.enum as unknown[]).filter(value=>value!=='PASSKEY_REQUIRED'&&value!=='passkey_required');
        if(kept.length===1&&(object.enum as unknown[]).length>1){Reflect.deleteProperty(object,'enum');object.const=kept[0];}else object.enum=kept;
      }
      return object;
    }
    // People & access (22 Dec 2026, migration 281) adds one read and one save on top of everything below. Nothing else changed.
    const accessDeltaBytes=readFileSync('docs/m0/contracts/person-access-contract-delta.json');
    expect(createHash('sha256').update(accessDeltaBytes).digest('hex')).toBe('df6b655b95ca4a30781bc1511bdf540019ef2d69614c188882de59bacb0e9c14');
    const accessDelta=JSON.parse(accessDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:object;new_schemas:Record<string,string>;changed_schemas:object};
    const accessParentBytes=execFileSync('git',['show',accessDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(accessParentBytes).digest('hex')).toBe('1101c46476029a482fb2438d199140c42123b8b01921034ebe5f6c550106ddb9');
    expect(accessDelta.parent_file_sha256).toBe('1101c46476029a482fb2438d199140c42123b8b01921034ebe5f6c550106ddb9');
    const accessParent=JSON.parse(accessParentBytes.toString('utf8')) as CommercialDocument;
    // Clock changes need approval (23 Dec 2026, migration 282): the clock history read, discarding with a reason, and when
    // Clock in was pressed on the clock and on a request. Nothing else changed.
    const clockDeltaBytes=readFileSync('docs/m0/contracts/clock-approval-contract-delta.json');
    expect(createHash('sha256').update(clockDeltaBytes).digest('hex')).toBe('38134fe82a6ec8403931fad287731a34954f369c6ad7a60dfcd77e2d1beea385');
    const clockDelta=JSON.parse(clockDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:object;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const clockParentBytes=execFileSync('git',['show',clockDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(clockParentBytes).digest('hex')).toBe('a9a4d84c29ea4b5c2749da1f145b41495daa484648a7679f111b1328415ba64b');
    expect(clockDelta.parent_file_sha256).toBe('a9a4d84c29ea4b5c2749da1f145b41495daa484648a7679f111b1328415ba64b');
    const clockParent=JSON.parse(clockParentBytes.toString('utf8')) as CommercialDocument;
    // Partners for some stores (24 Dec 2026, migration 283): read and set a partner's stores, the stores in a partner
    // invitation, "Another store" on a transfer and the mark on the membership. Nothing else changed.
    const partnerDeltaBytes=readFileSync('docs/m0/contracts/partner-stores-contract-delta.json');
    expect(createHash('sha256').update(partnerDeltaBytes).digest('hex')).toBe('11d1a3faac0a965baf244e4809c47aa998067dc485315d888aa5d9d5e8152312');
    const partnerDelta=JSON.parse(partnerDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const partnerParentBytes=execFileSync('git',['show',partnerDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(partnerParentBytes).digest('hex')).toBe('0a1ba24e540c5323923c8d61555a324b2e32e157e85aa8d1ef48d583ddb6a1f9');
    expect(partnerDelta.parent_file_sha256).toBe('0a1ba24e540c5323923c8d61555a324b2e32e157e85aa8d1ef48d583ddb6a1f9');
    const partnerParent=JSON.parse(partnerParentBytes.toString('utf8')) as CommercialDocument;
    // Messages (25 Dec 2026, migration 284) layers on that: the /messages operations with their schemas, and three notification
    // kinds on the two notification DTOs. Nothing else changed.
    const messagesDeltaBytes=readFileSync('docs/m0/contracts/messages-contract-delta.json');
    expect(createHash('sha256').update(messagesDeltaBytes).digest('hex')).toBe('e02f5dc003ead95f9d05dc1d34012c7d9f60f2ddef22c8bb9cdca1cd3bf41181');
    const messagesDelta=JSON.parse(messagesDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:object;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const messagesParentBytes=execFileSync('git',['show',messagesDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(messagesParentBytes).digest('hex')).toBe('c2eb80f716d9331544e4c934d8180b3450918add30c5e62b346dc3505dec28d5');
    expect(messagesDelta.parent_file_sha256).toBe('c2eb80f716d9331544e4c934d8180b3450918add30c5e62b346dc3505dec28d5');
    const messagesParent=JSON.parse(messagesParentBytes.toString('utf8')) as CommercialDocument;
    // Replies and private edits (25 Dec 2026, migration 286) layer on that: one new operation, what a team message answers,
    // and the version of a private message. Nothing else changed.
    const repliesDeltaBytes=readFileSync('docs/m0/contracts/message-replies-contract-delta.json');
    expect(createHash('sha256').update(repliesDeltaBytes).digest('hex')).toBe('0ce44d5b1abd080ab020536bf3dec1691e83e7902f34dda81961708309f8a72c');
    const repliesDelta=JSON.parse(repliesDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const repliesParentBytes=execFileSync('git',['show',repliesDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(repliesParentBytes).digest('hex')).toBe('418fae140af9b5c421e9f6e4ccefd2b93d4ba43af8326599021630fd828301dc');
    expect(repliesDelta.parent_file_sha256).toBe('418fae140af9b5c421e9f6e4ccefd2b93d4ba43af8326599021630fd828301dc');
    const repliesParent=JSON.parse(repliesParentBytes.toString('utf8')) as CommercialDocument;
    function restoreRepliesBaseline(current:CommercialDocument):void{
      expect(Object.keys(repliesDelta.new_operations)).toEqual(["patch /messages/private/{chatId}"]);
      const chat=current.paths['/messages/private/{chatId}'],team=current.paths['/messages/team'],before=repliesParent.paths['/messages/team']?.post;
      if(chat===undefined||team===undefined||before===undefined)throw new Error('Missing messages operation');
      expect(repliesParent.paths['/messages/private/{chatId}']?.patch).toBeUndefined();
      expect(operationHash(chat.patch)).toBe(repliesDelta.new_operations["patch /messages/private/{chatId}"]);Reflect.deleteProperty(chat,'patch');
      expect(Object.keys(repliesDelta.changed_operations)).toEqual(["post /messages/team"]);
      expect(operationHash(before)).toBe(repliesDelta.changed_operations["post /messages/team"]?.before);expect(operationHash(team.post)).toBe(repliesDelta.changed_operations["post /messages/team"]?.after);
      type Body={requestBody:{content:{'application/json':{schema:{properties:Record<string,unknown>;required:string[]}}}}};
      const fields=(operation:unknown)=>(operation as Body).requestBody.content['application/json'].schema;
      expect(Object.keys(fields(team.post).properties).filter(key=>!(key in fields(before).properties))).toEqual(['reply_to']);expect(fields(team.post).required).toEqual(fields(before).required);
      team.post=structuredClone(before);
      expect(Object.keys(repliesDelta.new_schemas)).toEqual(["CodeMsgOriginal"]);
      for(const[name,hash]of Object.entries(repliesDelta.new_schemas)){
        expect(repliesParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      const added:Record<string,string[]>={CodeMsgPrivateMessage:['edited_at','version'],CodeMsgTeamMessage:['reply_to']};
      expect(Object.keys(repliesDelta.changed_schemas).sort()).toEqual(Object.keys(added));
      for(const[name,patch]of Object.entries(repliesDelta.changed_schemas)){
        expect(operationHash(repliesParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const old=repliesParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in old.properties)).sort(),name).toEqual(added[name]);
        current.components.schemas[name]=structuredClone(repliesParent.components.schemas[name]);
      }
      expect(current).toEqual(repliesParent);
    }
    // Guests in Messages (26 Dec 2026, migration 287) layer on that: who is a guest, and a quote a guest may not see.
    const guestsDeltaBytes=readFileSync('docs/m0/contracts/message-guests-contract-delta.json');
    expect(createHash('sha256').update(guestsDeltaBytes).digest('hex')).toBe('b5fddbaed494b2ec98ddb00bb2dd98398406a5f7562806f39d7dff4338858d30');
    const guestsDelta=JSON.parse(guestsDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_schemas:Record<string,{before:string;after:string}>};
    const guestsParentBytes=execFileSync('git',['show',guestsDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(guestsParentBytes).digest('hex')).toBe('ddbdcf11ddea11df7dcc78a8297d00d4653f6ee754d9f5ae155903c7c521abea');
    expect(guestsDelta.parent_file_sha256).toBe('ddbdcf11ddea11df7dcc78a8297d00d4653f6ee754d9f5ae155903c7c521abea');
    const guestsParent=JSON.parse(guestsParentBytes.toString('utf8')) as CommercialDocument;
    function restoreGuestsBaseline(current:CommercialDocument):void{
      expect(Object.keys(guestsDelta.changed_schemas).sort()).toEqual(['CodeMsgPerson','CodeMsgPersonRow','CodeMsgTeamMessage']);
      for(const[name,patch]of Object.entries(guestsDelta.changed_schemas)){
        expect(operationHash(guestsParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(guestsParent.components.schemas[name]);
      }
      expect(current).toEqual(guestsParent);
    }
    // The small photo in a team reply (27 Dec 2026, migration 288) layers on that: a quote names the original's photo.
    const replyPhotoDeltaBytes=readFileSync('docs/m0/contracts/message-reply-photo-contract-delta.json');
    expect(createHash('sha256').update(replyPhotoDeltaBytes).digest('hex')).toBe('c58c3a45a9d8408647d117af0b124662b97b2e381c250c3df26c213687e01f08');
    const replyPhotoDelta=JSON.parse(replyPhotoDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_schemas:Record<string,{before:string;after:string}>};
    const replyPhotoParentBytes=execFileSync('git',['show',replyPhotoDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(replyPhotoParentBytes).digest('hex')).toBe('86dea5e58b59436aceb528235a372827986611769c03b0db77046d42dad59824');
    expect(replyPhotoDelta.parent_file_sha256).toBe('86dea5e58b59436aceb528235a372827986611769c03b0db77046d42dad59824');
    const replyPhotoParent=JSON.parse(replyPhotoParentBytes.toString('utf8')) as CommercialDocument;
    function restoreReplyPhotoBaseline(current:CommercialDocument):void{
      expect(Object.keys(replyPhotoDelta.changed_schemas)).toEqual(['CodeMsgOriginal']);
      for(const[name,patch]of Object.entries(replyPhotoDelta.changed_schemas)){
        expect(operationHash(replyPhotoParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(replyPhotoParent.components.schemas[name]);
      }
      expect(current).toEqual(replyPhotoParent);
    }
    // Pinned messages in a chat (27 Dec 2026, migration 289) layer on that: one operation, and each page of a chat names its pins.
    const pinsDeltaBytes=readFileSync('docs/m0/contracts/message-pins-contract-delta.json');
    expect(createHash('sha256').update(pinsDeltaBytes).digest('hex')).toBe('d32eefd30cf8d66b1d48141782184af34c1783723ff669dc8613fd75b3d146a3');
    const pinsDelta=JSON.parse(pinsDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const pinsParentBytes=execFileSync('git',['show',pinsDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(pinsParentBytes).digest('hex')).toBe('bfd0b963d3cb5e97ca350bba56c4886ab1f399b926f5d587f51b47a4d8094b7c');
    expect(pinsDelta.parent_file_sha256).toBe('bfd0b963d3cb5e97ca350bba56c4886ab1f399b926f5d587f51b47a4d8094b7c');
    const pinsParent=JSON.parse(pinsParentBytes.toString('utf8')) as CommercialDocument;
    function restorePinsBaseline(current:CommercialDocument):void{
      expect(Object.keys(pinsDelta.new_operations)).toEqual(["patch /messages/items/{id}"]);
      const item=current.paths['/messages/items/{id}'];if(item===undefined)throw new Error('Missing messages operation');
      expect(operationHash(item.patch)).toBe(pinsDelta.new_operations['patch /messages/items/{id}']);Reflect.deleteProperty(item,'patch');
      expect(Object.keys(pinsDelta.new_schemas).sort()).toEqual(["CodeMsgPinnedPost", "CodeMsgPrivatePin", "CodeMsgTeamPin"]);
      for(const[name,hash]of Object.entries(pinsDelta.new_schemas)){
        expect(pinsParent.components.schemas[name],name).toBeUndefined();expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(pinsDelta.changed_schemas).sort()).toEqual(["CodeMsgPrivatePage", "CodeMsgTeamPage"]);
      for(const[name,patch]of Object.entries(pinsDelta.changed_schemas)){
        expect(operationHash(pinsParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(pinsParent.components.schemas[name]);
      }
      expect(current).toEqual(pinsParent);
    }
    // Unread messages by store (31 Dec 2026, migration 292) layer on that: one reply has two more fields.
    const unreadDeltaBytes=readFileSync('docs/m0/contracts/messages-unread-by-store-contract-delta.json');
    expect(createHash('sha256').update(unreadDeltaBytes).digest('hex')).toBe('326caa89f4d28e60c00f885cf6b40d311757358b55be6b0221aa1544494b166f');
    const unreadDelta=JSON.parse(unreadDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>};
    const unreadParentBytes=execFileSync('git',['show',unreadDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(unreadParentBytes).digest('hex')).toBe('0320acf79f50f36a4d61f64d815d06dce1e6eda1d616bd012e900d7bf273023e');
    expect(unreadDelta.parent_file_sha256).toBe('0320acf79f50f36a4d61f64d815d06dce1e6eda1d616bd012e900d7bf273023e');
    const unreadParent=JSON.parse(unreadParentBytes.toString('utf8')) as CommercialDocument;
    function restoreUnreadByStoreBaseline(current:CommercialDocument):void{
      expect(Object.keys(unreadDelta.changed_operations)).toEqual(['get /messages/unread']);expect(Object.keys(unreadDelta.new_schemas)).toEqual(['CodeMsgUnread']);
      const patch=unreadDelta.changed_operations['get /messages/unread'],item=current.paths['/messages/unread'],before=unreadParent.paths['/messages/unread']?.get;
      if(patch===undefined||item===undefined||before===undefined)throw new Error('Missing unread operation.');
      expect(operationHash(before)).toBe(patch.before);expect(operationHash(item.get)).toBe(patch.after);
      item.get=structuredClone(before);
      expect(unreadParent.components.schemas.CodeMsgUnread).toBeUndefined();expect(operationHash(current.components.schemas.CodeMsgUnread)).toBe(unreadDelta.new_schemas.CodeMsgUnread);
      Reflect.deleteProperty(current.components.schemas,'CodeMsgUnread');
      expect(current).toEqual(unreadParent);
    }
    // Virtual employees and automatic clock in and out (31 Dec 2026, migration 291) layer on that.
    const virtualDeltaBytes=readFileSync('docs/m0/contracts/virtual-employees-contract-delta.json');
    expect(createHash('sha256').update(virtualDeltaBytes).digest('hex')).toBe('c210054280c1a9dc92bd54f6b2f682eacec9d79fe729f86105aef786059e5be9');
    type Change={before:string;after:string};
    const virtualDelta=JSON.parse(virtualDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:Record<string,Change>;new_schemas:Record<string,string>;changed_schemas:Record<string,Change>};
    const virtualParentBytes=execFileSync('git',['show',virtualDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(virtualParentBytes).digest('hex')).toBe('90dfdf7540f7629fc892e59e29b2b826dc07b54cf761f0be70eb8d74e6b34cec');
    expect(virtualDelta.parent_file_sha256).toBe('90dfdf7540f7629fc892e59e29b2b826dc07b54cf761f0be70eb8d74e6b34cec');
    const virtualParent=JSON.parse(virtualParentBytes.toString('utf8')) as CommercialDocument;
    function restoreVirtualEmployeesBaseline(current:CommercialDocument):void{
      const at=(key:string):[string,string]=>{const cut=key.indexOf(' ');return[key.slice(0,cut),key.slice(cut+1)];};
      expect(Object.keys(virtualDelta.new_operations)).toHaveLength(15);
      for(const[key,hash]of Object.entries(virtualDelta.new_operations)){
        const[method,path]=at(key),item=current.paths[path];if(item===undefined)throw new Error('Missing '+key);
        expect(virtualParent.paths[path]?.[method],key).toBeUndefined();expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(virtualDelta.changed_operations).sort()).toEqual(["post /locations/{locationId}/pnc-receipts","post /locations/{locationId}/pos/docs"]);
      for(const[key,patch]of Object.entries(virtualDelta.changed_operations)){
        const[method,path]=at(key),item=current.paths[path],before=virtualParent.paths[path]?.[method];if(item===undefined||before===undefined)throw new Error('Missing '+key);
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);item[method]=structuredClone(before);
      }
      for(const[name,hash]of Object.entries(virtualDelta.new_schemas)){
        expect(virtualParent.components.schemas[name],name).toBeUndefined();expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(virtualDelta.changed_schemas).sort()).toEqual(["CodeHoursDay","CodeHoursPerson","CodeLandingLocation","CodePayRow","CodeTransactionsDayEntry"]);
      for(const[name,patch]of Object.entries(virtualDelta.changed_schemas)){
        expect(operationHash(virtualParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(virtualParent.components.schemas[name]);
      }
      expect(current).toEqual(virtualParent);
    }
    // Categories for payouts and safe drops (1 Jan 2027, migration 293) layer on that: see also the shared definitions above.
    const categoriesDeltaBytes=readFileSync('docs/m0/contracts/cash-categories-contract-delta.json');
    expect(createHash('sha256').update(categoriesDeltaBytes).digest('hex')).toBe('884b61738ff0e24e3a601dae32a69b060a414aad4a93e7be43af435f4fd658d5');
    const categoriesDelta=JSON.parse(categoriesDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;changed_operations:Record<string,Change>;new_schemas:Record<string,string>;changed_schemas:Record<string,Change>};
    const categoriesParentBytes=execFileSync('git',['show',categoriesDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(categoriesParentBytes).digest('hex')).toBe('6764958728f8028bc990123856eb53ed049ccaba28ebf9e707cbb82747d76abe');
    expect(categoriesDelta.parent_file_sha256).toBe('6764958728f8028bc990123856eb53ed049ccaba28ebf9e707cbb82747d76abe');
    const categoriesParent=JSON.parse(categoriesParentBytes.toString('utf8')) as CommercialDocument;
    function restoreCategoriesBaseline(current:CommercialDocument):void{
      const at=(key:string):[string,string]=>{const cut=key.indexOf(' ');return[key.slice(0,cut),key.slice(cut+1)];};
      expect(Object.keys(categoriesDelta.new_operations)).toHaveLength(8);
      for(const[key,hash]of Object.entries(categoriesDelta.new_operations)){
        const[method,path]=at(key),item=current.paths[path];if(item===undefined)throw new Error('Missing '+key);
        expect(categoriesParent.paths[path]?.[method],key).toBeUndefined();expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(categoriesDelta.changed_operations).sort()).toEqual(["get /locations/{locationId}/cash-settings","put /locations/{locationId}/cash-settings"]);
      for(const[key,patch]of Object.entries(categoriesDelta.changed_operations)){
        const[method,path]=at(key),item=current.paths[path],before=categoriesParent.paths[path]?.[method];if(item===undefined||before===undefined)throw new Error('Missing '+key);
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);item[method]=structuredClone(before);
      }
      for(const[name,hash]of Object.entries(categoriesDelta.new_schemas)){
        expect(categoriesParent.components.schemas[name],name).toBeUndefined();expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(categoriesDelta.changed_schemas).sort()).toEqual(["CodeCashSettings","CodeTransactionsDayEntry"]);
      for(const[name,patch]of Object.entries(categoriesDelta.changed_schemas)){
        expect(operationHash(categoriesParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        current.components.schemas[name]=structuredClone(categoriesParent.components.schemas[name]);
      }
      expect(current).toEqual(categoriesParent);
    }
    // Drafts that can never be published (30 Dec 2026, migration 290) layer on that: the publish reply says how many were dropped.
    const stuckDeltaBytes=readFileSync('docs/m0/contracts/stuck-drafts-contract-delta.json');
    expect(createHash('sha256').update(stuckDeltaBytes).digest('hex')).toBe('246cfa4a2808bf0f9718824ec3ec9b4117f4ef67585dcacd4931e3f8f23a6013');
    const stuckDelta=JSON.parse(stuckDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_operations:Record<string,{before:string;after:string}>};
    const stuckParentBytes=execFileSync('git',['show',stuckDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(stuckParentBytes).digest('hex')).toBe('e7cf45c2b106e697f2360a56ab0a1cc1f6371bfbfb7e369ca7797f02981f05a2');
    expect(stuckDelta.parent_file_sha256).toBe('e7cf45c2b106e697f2360a56ab0a1cc1f6371bfbfb7e369ca7797f02981f05a2');
    const stuckParent=JSON.parse(stuckParentBytes.toString('utf8')) as CommercialDocument;
    function restoreStuckDraftsBaseline(current:CommercialDocument):void{
      const path='/locations/{locationId}/calendar-publish';
      expect(Object.keys(stuckDelta.changed_operations)).toEqual([`post ${path}`]);
      const patch=stuckDelta.changed_operations[`post ${path}`],before=stuckParent.paths[path]?.post,item=current.paths[path];
      if(patch===undefined||before===undefined||item===undefined)throw new Error('Missing calendar publish operation');
      expect(operationHash(before)).toBe(patch.before);expect(operationHash(item.post)).toBe(patch.after);
      item.post=structuredClone(before);
      expect(current).toEqual(stuckParent);
    }
    function restoreMessagesBaseline(current:CommercialDocument):void{
      expect(Object.keys(messagesDelta.new_operations)).toHaveLength(24);
      for(const[key,hash]of Object.entries(messagesDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(path).toMatch(/^\/messages\//u);expect(messagesParent.paths[path],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing messages operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(messagesDelta.changed_operations).toEqual({});
      for(const[name,hash]of Object.entries(messagesDelta.new_schemas)){
        expect(name).toMatch(/^CodeMsg/u);expect(messagesParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(messagesDelta.changed_schemas).sort()).toEqual(["CodeNotificationDetail","CodePersonalNotification"]);
      for(const[name,patch]of Object.entries(messagesDelta.changed_schemas)){
        expect(operationHash(messagesParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Kinds={properties:{kind:{enum:string[]}}};
        const before=messagesParent.components.schemas[name] as Kinds,after=structuredClone(current.components.schemas[name]) as Kinds;
        expect(after.properties.kind.enum.filter(kind=>!before.properties.kind.enum.includes(kind)).sort(),name).toEqual(["announcement","message","message_key"]);
        after.properties.kind.enum=[...before.properties.kind.enum];expect(after,name).toEqual(before);
        current.components.schemas[name]=structuredClone(messagesParent.components.schemas[name]);
      }
      expect(current).toEqual(messagesParent);
    }
    function restorePartnerStoresBaseline(current:CommercialDocument):void{
      expect(Object.keys(partnerDelta.new_operations)).toEqual(["get /partner-stores","put /partner-stores"]);
      expect(partnerParent.paths['/partner-stores']).toBeUndefined();
      for(const[key,hash]of Object.entries(partnerDelta.new_operations))expect(operationHash(current.paths['/partner-stores']?.[key.slice(0,3)]),key).toBe(hash);
      expect(Object.keys(current.paths['/partner-stores']??{}).sort()).toEqual(['get','put']);Reflect.deleteProperty(current.paths,'/partner-stores');
      expect(Object.keys(partnerDelta.changed_operations)).toEqual(["post /enrollment-invitations"]);
      const invite=partnerDelta.changed_operations["post /enrollment-invitations"],path=current.paths['/enrollment-invitations'],old=partnerParent.paths['/enrollment-invitations']?.post;
      if(invite===undefined||path===undefined||old===undefined)throw new Error('Missing invitation operation');
      expect(operationHash(old)).toBe(invite.before);expect(operationHash(path.post)).toBe(invite.after);path.post=structuredClone(old);
      expect(Object.keys(partnerDelta.new_schemas)).toEqual(["CodePartnerStores"]);
      expect(partnerParent.components.schemas.CodePartnerStores).toBeUndefined();
      expect(operationHash(current.components.schemas.CodePartnerStores)).toBe(partnerDelta.new_schemas.CodePartnerStores);Reflect.deleteProperty(current.components.schemas,'CodePartnerStores');
      const added:Record<string,string>={CodeCashMovement:'other_store',CodeTenantMembershipSummary:'storePartner',UserEnrollmentInvitation:'some_stores'};
      expect(Object.keys(partnerDelta.changed_schemas).sort()).toEqual(Object.keys(added));
      for(const[name,patch]of Object.entries(partnerDelta.changed_schemas)){
        expect(operationHash(partnerParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const before=partnerParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in before.properties)),name).toEqual([added[name]]);
        current.components.schemas[name]=structuredClone(partnerParent.components.schemas[name]);
      }
      expect(current).toEqual(partnerParent);
    }
    function restoreClockApprovalBaseline(current:CommercialDocument):void{
      expect(Object.keys(clockDelta.new_operations)).toEqual(["get /hours/clock-history","post /me/clock/{clockId}/discard"]);
      for(const[key,hash]of Object.entries(clockDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(clockParent.paths[path],key).toBeUndefined();
        expect(Object.keys(current.paths[path]??{}),key).toEqual([method]);
        expect(operationHash(current.paths[path]?.[method]),key).toBe(hash);Reflect.deleteProperty(current.paths,path);
      }
      expect(clockDelta.changed_operations).toEqual({});
      expect(Object.keys(clockDelta.new_schemas).sort()).toEqual(["CodeClockHistory","CodeClockHistoryItem"]);
      for(const[name,hash]of Object.entries(clockDelta.new_schemas)){
        expect(clockParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(clockDelta.changed_schemas).sort()).toEqual(["CodeHoursRequestItem","CodeWorkClock"]);
      for(const[name,patch]of Object.entries(clockDelta.changed_schemas)){
        expect(operationHash(clockParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const before=clockParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in before.properties)),name).toEqual(["pressed_at"]);
        current.components.schemas[name]=structuredClone(clockParent.components.schemas[name]);
      }
      expect(current).toEqual(clockParent);
    }
    function restorePersonAccessBaseline(current:CommercialDocument):void{
      expect(Object.keys(accessDelta.new_operations)).toEqual(["get /person-access","put /person-access"]);
      expect(accessParent.paths['/person-access']).toBeUndefined();
      for(const[key,hash]of Object.entries(accessDelta.new_operations))expect(operationHash(current.paths['/person-access']?.[key.slice(0,3)]),key).toBe(hash);
      expect(Object.keys(current.paths['/person-access']??{}).sort()).toEqual(['get','put']);Reflect.deleteProperty(current.paths,'/person-access');
      expect(accessDelta.changed_operations).toEqual({});expect(accessDelta.changed_schemas).toEqual({});
      expect(Object.keys(accessDelta.new_schemas).sort()).toEqual(["CodePersonAccess","CodePersonAccessArea"]);
      for(const[name,hash]of Object.entries(accessDelta.new_schemas)){
        expect(accessParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(current).toEqual(accessParent);
    }
    function restorePasskeyStepUpBaseline(current:CommercialDocument):void{
      expect(Object.keys(passkeyDelta.changed_operations)).toHaveLength(10);
      for(const[key,patch]of Object.entries(passkeyDelta.changed_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(path).toMatch(/^\/(?:accountants|locations\/\{locationId\}\/rates|me\/unscheduled-work|unscheduled-work)(?:\/|$)/u);
        const item=current.paths[path],before=passkeyParent.paths[path]?.[method];if(item===undefined||before===undefined)throw new Error('Missing passkey step-up operation');
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);
        expect(JSON.stringify(item[method]),key).toMatch(/PASSKEY_REQUIRED/u);
        expect(withoutPasskeyRefusal(item[method]),key).toEqual(before);item[method]=structuredClone(before);
      }
      expect(current).toEqual(passkeyParent);
    }
    // Review H4 (21 Dec 2026) layers on that: five photo and file downloads take If-None-Match and may answer 304,
    // and the three document file downloads list the 206 they already sent for a part of a file. Nothing else changed.
    const photoDeltaBytes=readFileSync('docs/m0/contracts/photo-download-contract-delta.json');
    expect(createHash('sha256').update(photoDeltaBytes).digest('hex')).toBe('b9ce57dd1942dd2e075676bc07d7b21940823388cbf0afaf16a4392077ffc037');
    const photoDelta=JSON.parse(photoDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;changed_operations:Record<string,{before:string;after:string}>};
    const photoParentBytes=execFileSync('git',['show',photoDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(photoParentBytes).digest('hex')).toBe('b3bf1851abeeae0e55a72587f0f57ae282b60dcb8ef795722dcc6b9c539f47ed');
    expect(photoDelta.parent_file_sha256).toBe('b3bf1851abeeae0e55a72587f0f57ae282b60dcb8ef795722dcc6b9c539f47ed');
    const photoParent=JSON.parse(photoParentBytes.toString('utf8')) as CommercialDocument;
    function restorePhotoDownloadBaseline(current:CommercialDocument):void{
      expect(Object.keys(photoDelta.changed_operations).sort()).toEqual(["get /accountant/photos/{evidenceId}","get /documents/items/{itemId}/content","get /documents/operations/{evidenceId}/content","get /evidence/{evidenceId}/download","get /locations/{locationId}/licenses/{licenseId}/documents/{documentId}/content"]);
      for(const[key,patch]of Object.entries(photoDelta.changed_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        const item=current.paths[path],before=photoParent.paths[path]?.[method];if(item===undefined||before===undefined)throw new Error('Missing photo download operation');
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);
        const now=structuredClone(item[method]) as {parameters:{name:string}[];responses:Record<string,unknown>};
        expect(now.parameters.filter(parameter=>parameter.name==='if-none-match'),key).toHaveLength(1);
        now.parameters=now.parameters.filter(parameter=>parameter.name!=='if-none-match');
        expect(now.responses['304'],key).toEqual({description:'Not modified: the copy the device kept is still current'});Reflect.deleteProperty(now.responses,'304');
        if(path.endsWith('/content')){expect(Object.keys(now.responses['206'] as object),key).toEqual(['description','content']);Reflect.deleteProperty(now.responses,'206');}
        expect(now,key).toEqual(before);item[method]=structuredClone(before);
      }
      expect(current).toEqual(photoParent);
    }
    function restoreTransactionsDayBaseline(current:CommercialDocument):void{
      expect(Object.keys(dayDelta.new_operations)).toEqual(["get /locations/{locationId}/transactions-day"]);
      for(const[key,hash]of Object.entries(dayDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(dayParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing transactions day operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(current.paths,path);
      }
      expect(dayDelta.changed_operations).toEqual({});expect(dayDelta.changed_schemas).toEqual({});
      expect(Object.keys(dayDelta.new_schemas).sort()).toEqual(["CodeTransactionsDay","CodeTransactionsDayEntry","CodeTransactionsDayPnc"]);
      for(const[name,hash]of Object.entries(dayDelta.new_schemas)){
        expect(dayParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(current).toEqual(dayParent);
    }
    function restorePncDayBaseline(current:CommercialDocument):void{
      expect(Object.keys(pncDayDelta.new_operations)).toEqual(["put /locations/{locationId}/pnc-receipts/{receiptId}/total"]);
      for(const[key,hash]of Object.entries(pncDayDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(pncDayParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing PNC day operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
      }
      for(const[key,patch]of Object.entries(pncDayDelta.changed_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(path).toMatch(/^\/locations\/\{locationId\}\/pnc-(?:days|receipts|setup)(?:\/|$)/u);
        const item=current.paths[path],before=pncDayParent.paths[path]?.[method];if(item===undefined||before===undefined)throw new Error('Missing PNC day operation');
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);
        // Only the 409 answer changed: a closed month.
        const now=structuredClone(item[method]) as {responses:Record<string,unknown>},old=before as {responses:Record<string,unknown>};
        now.responses['409']=structuredClone(old.responses['409']);expect(now,key).toEqual(old);
        item[method]=structuredClone(before);
      }
      expect(Object.keys(pncDayDelta.new_schemas).sort()).toEqual(["CodePncDropChange","CodePncLikelyCause"]);
      for(const[name,hash]of Object.entries(pncDayDelta.new_schemas)){
        expect(pncDayParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(pncDayDelta.changed_schemas).sort()).toEqual(["CodePncDayDetail","CodePncMonth"]);
      for(const[name,patch]of Object.entries(pncDayDelta.changed_schemas)){
        expect(operationHash(pncDayParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const before=pncDayParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in before.properties)).sort()).toEqual(name==='CodePncMonth'?["closed"]:["likely","total_changes"]);
        current.components.schemas[name]=structuredClone(pncDayParent.components.schemas[name]);
      }
      expect(current).toEqual(pncDayParent);
    }
    function restoreHoursRequestsBaseline(current:CommercialDocument):void{
      expect(Object.keys(requestsDelta.new_operations).sort()).toEqual(["get /hours/requests"]);
      for(const[key,hash]of Object.entries(requestsDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(requestsParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing requests operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(requestsDelta.changed_operations).toEqual({});
      expect(Object.keys(requestsDelta.new_schemas).sort()).toEqual(["CodeHoursRequestItem","CodeHoursRequests"]);
      for(const[name,hash]of Object.entries(requestsDelta.new_schemas)){
        expect(requestsParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(requestsDelta.changed_schemas).toEqual({});
      expect(current).toEqual(requestsParent);
    }
    // Split a shift (owner, 18 Dec 2026; migration 271) layers on pay for dates: two operations (split and undo), four
    // schemas, and a calendar spot's published shift answering its split.
    const splitDeltaBytes=readFileSync('docs/m0/contracts/shift-split-contract-delta.json');
    expect(createHash('sha256').update(splitDeltaBytes).digest('hex')).toBe('2445a9ab030045de7f76deac63af243c05dd61f21740c731a501ec353a91a77c');
    const splitDelta=JSON.parse(splitDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const splitParentBytes=execFileSync('git',['show',splitDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(splitParentBytes).digest('hex')).toBe('a87c91e5908cadd8c5676c70fd77acae9f85feda8faafa1011247e83609d4af4');
    expect(splitDelta.parent_file_sha256).toBe('a87c91e5908cadd8c5676c70fd77acae9f85feda8faafa1011247e83609d4af4');
    const splitParent=JSON.parse(splitParentBytes.toString('utf8')) as CommercialDocument;
    function restoreSplitBaseline(current:CommercialDocument):void{
      expect(Object.keys(splitDelta.new_operations).sort()).toEqual(["post /locations/{locationId}/shift-split","post /locations/{locationId}/shift-split-undo"]);
      for(const[key,hash]of Object.entries(splitDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(splitParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing split operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(splitDelta.changed_operations).toEqual({});
      expect(Object.keys(splitDelta.new_schemas).sort()).toEqual(["CodeShiftSplit","CodeShiftSplitPart","CodeSplitShiftResult","CodeUndoShiftSplitResult"]);
      for(const[name,hash]of Object.entries(splitDelta.new_schemas)){
        expect(splitParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(splitDelta.changed_schemas).sort()).toEqual(["CodeCalendarSpotPublished","CodeCalendarUnmanagedAssignment"]);
      const added:Record<string,string[]>={CodeCalendarSpotPublished:["split","version"],CodeCalendarUnmanagedAssignment:["version"]};
      for(const[name,patch]of Object.entries(splitDelta.changed_schemas)){
        expect(operationHash(splitParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const before=splitParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in before.properties)).sort()).toEqual(added[name]);
        current.components.schemas[name]=structuredClone(splitParent.components.schemas[name]);
      }
      expect(current).toEqual(splitParent);
    }
    // Pay for chosen dates (owner, 15 Dec 2026; migration 267) layers on that: two operations (quote and pay), three
    // schemas, and the person's pay answering the schedule in force and a waiting schedule change.
    const payDatesDeltaBytes=readFileSync('docs/m0/contracts/pay-for-dates-contract-delta.json');
    expect(createHash('sha256').update(payDatesDeltaBytes).digest('hex')).toBe('aa6feec5c274a931c2db68a3333dc2ffa267f167fa607ad4991de8c005ca1644');
    const payDatesDelta=JSON.parse(payDatesDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;new_operations:Record<string,string>;
      changed_operations:Record<string,{before:string;after:string}>;new_schemas:Record<string,string>;changed_schemas:Record<string,{before:string;after:string}>};
    const payDatesParentBytes=execFileSync('git',['show',payDatesDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(payDatesParentBytes).digest('hex')).toBe('2ca40088d33de109f935985c625b62f0e3fe7fbe41c30a2b95f713a6aa9b05fd');
    expect(payDatesDelta.parent_file_sha256).toBe('2ca40088d33de109f935985c625b62f0e3fe7fbe41c30a2b95f713a6aa9b05fd');
    const payDatesParent=JSON.parse(payDatesParentBytes.toString('utf8')) as CommercialDocument;
    function restorePayDatesBaseline(current:CommercialDocument):void{
      expect(Object.keys(payDatesDelta.new_operations).sort()).toEqual(["get /pay/range","post /pay/range"]);
      for(const[key,hash]of Object.entries(payDatesDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(payDatesParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing pay for dates operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(payDatesDelta.changed_operations).toEqual({});
      expect(Object.keys(payDatesDelta.new_schemas).sort()).toEqual(["CodePayRangePart","CodePayRangeQuote","CodePayRangeReceipt"]);
      for(const[name,hash]of Object.entries(payDatesDelta.new_schemas)){
        expect(payDatesParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(payDatesDelta.changed_schemas).sort()).toEqual(["CodePayPerson"]);
      for(const[name,patch]of Object.entries(payDatesDelta.changed_schemas)){
        expect(operationHash(payDatesParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        type Props={properties:Record<string,unknown>};
        const before=payDatesParent.components.schemas[name] as Props,after=current.components.schemas[name] as Props;
        expect(Object.keys(after.properties).filter(key=>!(key in before.properties)).sort()).toEqual(["schedule_change","schedule_now"]);
        current.components.schemas[name]=structuredClone(payDatesParent.components.schemas[name]);
      }
      expect(current).toEqual(payDatesParent);
    }
    function restoreTankFillBaseline(current:CommercialDocument):void{
      expect(Object.keys(fillDelta.new_operations).sort()).toEqual(["get /locations/{locationId}/tank-compliance","put /locations/{locationId}/tank-gauge/{connectionId}/fill"]);
      for(const[key,hash]of Object.entries(fillDelta.new_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(fillParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing tank fill operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(fillDelta.changed_operations).toEqual({});
      expect(Object.keys(fillDelta.new_schemas).sort()).toEqual(["CodeGuideSection","CodeTankComplianceMonth","CodeTankCompliancePage","CodeTankLeakTest"]);
      for(const[name,hash]of Object.entries(fillDelta.new_schemas)){
        expect(fillParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(fillDelta.changed_schemas).sort()).toEqual(["CodeMethodDef","CodeModelDef","CodeNotificationDetail","CodePersonalNotification",
        "CodeTankGaugeConnection","CodeTankGaugeLive"]);
      for(const[name,patch]of Object.entries(fillDelta.changed_schemas)){
        expect(operationHash(fillParent.components.schemas[name]),name).toBe(patch.before);expect(operationHash(current.components.schemas[name]),name).toBe(patch.after);
        if(name.startsWith('CodeNotification')||name==='CodePersonalNotification'){
          type NotificationSchema={properties:{kind:{enum:string[]}}};
          const before=fillParent.components.schemas[name] as NotificationSchema,after=current.components.schemas[name] as NotificationSchema;
          expect(after.properties.kind.enum).toEqual([...before.properties.kind.enum,'tank_compliance'].sort());
        }
        current.components.schemas[name]=structuredClone(fillParent.components.schemas[name]);
      }
      expect(current).toEqual(fillParent);
    }
    function restoreTankBaseline(current:CommercialDocument):void{
      expect(Object.keys(tankDelta.tank_operations).sort()).toEqual(["get /connector/tank/config","get /locations/{locationId}/tank-gauge","get /locations/{locationId}/tank-levels",
        "post /connector/tank/heartbeat","post /connector/tank/readings","post /locations/{locationId}/tank-gauge",
        "post /locations/{locationId}/tank-gauge/{connectionId}/devices/{deviceId}/remove","post /locations/{locationId}/tank-gauge/{connectionId}/pairing-code",
        "post /locations/{locationId}/tank-gauge/{connectionId}/read-now","put /locations/{locationId}/tank-gauge/{connectionId}","put /locations/{locationId}/tank-gauge/{connectionId}/tanks"]);
      for(const[key,hash]of Object.entries(tankDelta.tank_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(tankParent.paths[path]?.[method],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing tank gauge operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(tankDelta.changed_operations)).toEqual(["post /connector/pair"]);
      for(const[key,patch]of Object.entries(tankDelta.changed_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        const item=current.paths[path];if(item===undefined)throw new Error('Missing pairing operation');
        expect(operationHash(tankParent.paths[path]?.[method]),key).toBe(patch.before);expect(operationHash(item[method]),key).toBe(patch.after);
        item[method]=structuredClone(tankParent.paths[path]?.[method]);
      }
      expect(Object.keys(tankDelta.tank_schemas).sort()).toEqual(["CodeGaugeDef","CodeMethodDef","CodeModelDef","CodeTankGaugeConnection","CodeTankGaugeDevice",
        "CodeTankGaugeLive","CodeTankGaugeStoreResult","CodeTankGaugeTank"]);
      for(const[name,hash]of Object.entries(tankDelta.tank_schemas)){
        expect(tankParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(tankDelta.notification_schemas).sort()).toEqual(['CodeNotificationDetail','CodePersonalNotification']);
      for(const[name,patch]of Object.entries(tankDelta.notification_schemas)){
        type NotificationSchema={properties:{kind:{enum:string[]}}};
        const before=tankParent.components.schemas[name] as NotificationSchema,after=current.components.schemas[name] as NotificationSchema;
        expect(operationHash(before),name).toBe(patch.before);expect(operationHash(after),name).toBe(patch.after);
        expect(before.properties.kind.enum).not.toContain('tank_gauge_alarm');
        expect(after.properties.kind.enum).toEqual([...before.properties.kind.enum,'tank_gauge_alarm'].sort());
        const restored=structuredClone(after);restored.properties.kind.enum=structuredClone(before.properties.kind.enum);
        expect(restored,name).toEqual(before);current.components.schemas[name]=structuredClone(before);
      }
      expect(current).toEqual(tankParent);
    }
    // LIC-08 adds only eight explicit operations and one response schema.
    // Pin the complete delta and preserve every earlier contract guard.
    const smsDeltaBytes=readFileSync('docs/m0/contracts/license-sms-contract-delta.json');
    expect(createHash('sha256').update(smsDeltaBytes).digest('hex')).toBe('34137a7284651d714948336809abb5a12b7cca44b7c502dc7e5db4859b13a94e');
    const smsDelta=JSON.parse(smsDeltaBytes.toString('utf8')) as {parent_blob:string;parent_file_sha256:string;sms_operations:Record<string,string>;sms_schemas:Record<string,string>};
    const smsParentBytes=execFileSync('git',['show',smsDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(smsParentBytes).digest('hex')).toBe('829d8f16ee61f1f12f6f21b533baf21432faa11197a8a579755b1d6348c1b2bb');
    expect(smsDelta.parent_file_sha256).toBe('829d8f16ee61f1f12f6f21b533baf21432faa11197a8a579755b1d6348c1b2bb');
    const smsParent=JSON.parse(smsParentBytes.toString('utf8')) as CommercialDocument;
    function restoreSmsBaseline(current:CommercialDocument):void{
      restoreCategoriesBaseline(current);
      restoreUnreadByStoreBaseline(current);
      restoreVirtualEmployeesBaseline(current);
      restoreStuckDraftsBaseline(current);
      restorePinsBaseline(current);
      restoreReplyPhotoBaseline(current);
      restoreGuestsBaseline(current);
      restoreRepliesBaseline(current);
      restoreMessagesBaseline(current);
      restorePartnerStoresBaseline(current);
      restoreClockApprovalBaseline(current);
      restorePersonAccessBaseline(current);
      restorePasskeyStepUpBaseline(current);
      restorePhotoDownloadBaseline(current);
      restorePncNotUsedBaseline(current);
      restoreTransactionsDayBaseline(current);
      restorePncDayBaseline(current);
      restoreHoursRequestsBaseline(current);
      restoreSplitBaseline(current);
      restorePayDatesBaseline(current);
      restoreTankFillBaseline(current);
      restoreTankBaseline(current);
      expect(Object.keys(smsDelta.sms_operations).sort()).toEqual(["get /locations/{locationId}/licenses/{licenseId}/sms", "get /me/license-sms", "patch /me/license-sms", "post /me/license-sms/confirm", "post /me/license-sms/request", "post /webhooks/telnyx", "post /webhooks/telnyx/verification", "put /locations/{locationId}/licenses/{licenseId}/sms"]);
      for(const[key,hash]of Object.entries(smsDelta.sms_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(smsParent.paths[path],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing SMS operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(smsDelta.sms_schemas).sort()).toEqual(["CodeLicenseSmsSettings"]);
      for(const[name,hash]of Object.entries(smsDelta.sms_schemas)){
        expect(smsParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(current).toEqual(smsParent);
    }
    // LIC-01 is exactly five operations/five schemas plus one notification
    // kind in two DTOs, layered on the already-reviewed workforce contract.
    const licenseDeltaBytes=readFileSync('docs/m0/contracts/license-contract-delta.json');
    expect(createHash('sha256').update(licenseDeltaBytes).digest('hex')).toBe('199075d7c467d09343e8545033a5951cdd46692c7e7b5938da6004771363c628');
    const licenseDelta=JSON.parse(licenseDeltaBytes.toString('utf8')) as {
      parent_blob:string;parent_file_sha256:string;license_operations:Record<string,string>;license_schemas:Record<string,string>;
      notification_schemas:Record<string,{before:string;after:string}>;
    };
    const licenseParentBytes=execFileSync('git',['show',licenseDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(licenseParentBytes).digest('hex')).toBe('bebff89572b98e209655e7a0728306aa5c60ed30b6acb3db1f663c840d1c2b7e');
    expect(licenseDelta.parent_file_sha256).toBe('bebff89572b98e209655e7a0728306aa5c60ed30b6acb3db1f663c840d1c2b7e');
    const licenseParent=JSON.parse(licenseParentBytes.toString('utf8')) as CommercialDocument;
    function restoreLicenseBaseline(current:CommercialDocument):void{
      restoreSmsBaseline(current);
      expect(Object.keys(licenseDelta.license_operations).sort()).toEqual(["get /locations/{locationId}/licenses","get /locations/{locationId}/licenses/{licenseId}","get /locations/{locationId}/licenses/{licenseId}/documents/{documentId}/content","patch /locations/{locationId}/licenses/{licenseId}","post /locations/{locationId}/licenses"]);
      for(const[key,hash]of Object.entries(licenseDelta.license_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(licenseParent.paths[path],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing reviewed license operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(licenseDelta.license_schemas).sort()).toEqual(["CodeLicenseFields","CodeLicenseList","CodeLicenseRecipient","CodeLicenseRecord","CodeLicenseReminder"]);
      for(const[name,hash]of Object.entries(licenseDelta.license_schemas)){
        expect(licenseParent.components.schemas[name],name).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(Object.keys(licenseDelta.notification_schemas).sort()).toEqual(['CodeNotificationDetail','CodePersonalNotification']);
      for(const[name,patch]of Object.entries(licenseDelta.notification_schemas)){
        type NotificationSchema={properties:{kind:{enum:string[]}}};
        const before=licenseParent.components.schemas[name] as NotificationSchema,after=current.components.schemas[name] as NotificationSchema;
        expect(operationHash(before),name).toBe(patch.before);expect(operationHash(after),name).toBe(patch.after);
        expect(before.properties.kind.enum).not.toContain('license_expiry');
        expect(after.properties.kind.enum).toEqual([...before.properties.kind.enum,'license_expiry'].sort());
        const restored=structuredClone(after);restored.properties.kind.enum=structuredClone(before.properties.kind.enum);
        expect(restored,name).toEqual(before);current.components.schemas[name]=structuredClone(before);
      }
      expect(current).toEqual(licenseParent);
    }
    // SV-03 adds four exact operations/two public schemas. The query-reader fix
    // adds only actual previously omitted query parameters to 41 existing
    // operations. Pin the whole delta and prove its structure before restoring
    // the exact prior bytes/semantics for every older historical guard below.
    const commercialDeltaBytes=readFileSync('docs/m0/contracts/customer-export-contract-delta.json');
    expect(createHash('sha256').update(commercialDeltaBytes).digest('hex')).toBe('077d8e66a8525c451b9c8f74abda48103316727bcda85a7dc988483361dc65a5');
    const commercialDelta=JSON.parse(commercialDeltaBytes.toString('utf8')) as {
      parent_blob:string;parent_file_sha256:string;
      query_alias_operations:Record<string,{before:string;after:string;added_query_parameters:string[]}>;
      customer_export_operations:Record<string,string>;customer_export_schemas:Record<string,string>;
      info:{before:string;after:string};
    };
    const commercialParentBytes=execFileSync('git',['show',commercialDelta.parent_blob],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(commercialParentBytes).digest('hex')).toBe('675612894af726be533efaa62abee219a3ae3f0e73f6c9e0e0e5349ea4345752');
    expect(commercialDelta.parent_file_sha256).toBe('675612894af726be533efaa62abee219a3ae3f0e73f6c9e0e0e5349ea4345752');
    const commercialParent=JSON.parse(commercialParentBytes.toString('utf8')) as CommercialDocument;
    function restoreCommercialBaseline(current:CommercialDocument):void{
      expect(Object.keys(commercialDelta.query_alias_operations)).toHaveLength(41);
      for(const[key,patch]of Object.entries(commercialDelta.query_alias_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        const before=commercialParent.paths[path]?.[method] as JsonObject;
        const item=current.paths[path];if(item===undefined)throw new Error('Missing reviewed query alias path');
        const after=item[method] as JsonObject;
        expect(operationHash(before),key).toBe(patch.before);expect(operationHash(after),key).toBe(patch.after);
        const a=structuredClone(before),b=structuredClone(after);Reflect.deleteProperty(a,'parameters');Reflect.deleteProperty(b,'parameters');
        expect(b,key+' non-parameter semantics').toEqual(a);
        const oldParameters=(before.parameters??[]) as {in:string;name:string}[];
        const newParameters=(after.parameters??[]) as {in:string;name:string}[];
        expect(oldParameters.filter(p=>p.in==='query'),key).toEqual([]);
        expect(newParameters.filter(p=>p.in!=='query'),key).toEqual(oldParameters);
        expect(newParameters.filter(p=>p.in==='query').map(p=>p.name),key).toEqual(patch.added_query_parameters);
        item[method]=structuredClone(before);
      }
      expect(Object.keys(commercialDelta.customer_export_operations).sort()).toEqual([
        'get /customer/exports','get /customer/exports/{exportId}','get /customer/exports/{exportId}/download','post /customer/exports'
      ]);
      for(const[key,hash]of Object.entries(commercialDelta.customer_export_operations)){
        const split=key.indexOf(' '),method=key.slice(0,split),path=key.slice(split+1);
        expect(commercialParent.paths[path],key).toBeUndefined();
        const item=current.paths[path];if(item===undefined)throw new Error('Missing reviewed customer export operation');
        expect(operationHash(item[method]),key).toBe(hash);Reflect.deleteProperty(item,method);
        if(Object.keys(item).length===0)Reflect.deleteProperty(current.paths,path);
      }
      expect(Object.keys(commercialDelta.customer_export_schemas).sort()).toEqual(['CodeCustomerExportHttpError','CodeCustomerExportReceipt']);
      for(const[name,hash]of Object.entries(commercialDelta.customer_export_schemas)){
        expect(commercialParent.components.schemas[name]).toBeUndefined();
        expect(operationHash(current.components.schemas[name]),name).toBe(hash);Reflect.deleteProperty(current.components.schemas,name);
      }
      expect(operationHash(commercialParent.info)).toBe(commercialDelta.info.before);
      expect(operationHash(current.info)).toBe(commercialDelta.info.after);current.info=structuredClone(commercialParent.info);
      expect(current).toEqual(commercialParent);
    }
    const sv01Paths:Record<string,string[]>={
      '/customer/lifecycle':['get'],
      '/platform/customer-setups':['post'],
      '/platform/customer-setups/{setupId}':['get'],
      '/platform/customer-setups/{setupId}/provision':['post'],
      '/platform/customers/{tenantId}/lifecycle':['post'],
      '/me/customer-setups':['get'],
      '/me/customer-setups/{setupId}/accept':['post']
    };
    const sv01Schemas=['CodeCustomerLifecycle','CodeCustomerSetup'];
    {
      type Document={paths:Record<string,Record<string,unknown>>;components:{schemas:Record<string,unknown>}};
      const current=JSON.parse(canonical.toString('utf8')) as Document;
      const parent=JSON.parse(sv01Parent.toString('utf8')) as Document;
      restoreLicenseBaseline(current);
      restoreWorkforceBaseline(current);
      restoreCommercialBaseline(current);
      restoreExportBaseline(current);
      expect(Object.keys(current.paths).filter(path=>!(path in parent.paths)).sort()).toEqual(Object.keys(sv01Paths).sort());
      expect(Object.keys(current.components.schemas).filter(name=>!(name in parent.components.schemas)).sort()).toEqual(sv01Schemas);
      for(const[path,methods]of Object.entries(sv01Paths)){
        expect(Object.keys(current.paths[path]??{}).sort()).toEqual(methods);
        Reflect.deleteProperty(current.paths,path);
      }
      for(const name of sv01Schemas)Reflect.deleteProperty(current.components.schemas,name);
      expect(current).toEqual(parent);
    }
    // Owner, 6 Dec 2026: live register connection (Settings → Register connection, POS → Live sales, /connector/*).
    // FX-04 (5 Dec 2026): the session switch also answers 503 when the database is unavailable.
    // Plan W12 (29 Nov 2026) is the only change since 950c85f: the 207 inventory-level entries are written from the route
    // code (x-bm-contract-level: code) with their Code* schemas, and the design entries that the recorded browser
    // traffic showed out of date are adopted the same way (x-bm-adopted-from-design). Nothing else changes.
    const w12Parent=execFileSync('git',['show','950c85f630cef7c715567c014ee3c83c17abb721:docs/m0/contracts/openapi.json'],{maxBuffer:64*1024*1024});
    expect(createHash('sha256').update(w12Parent).digest('hex')).toBe('7af5a2a84761b081989b75cc25be81a667184c8b18bd71390d1e55786e075243');
    {
      type Operation={'x-bm-contract-level'?:string;'x-bm-adopted-from-design'?:boolean;operationId?:string};
      const current=JSON.parse(canonical.toString('utf8')) as {paths:Record<string,Record<string,Operation>>;components:{schemas:Record<string,unknown>}};
      restoreLicenseBaseline(current);
      restoreWorkforceBaseline(current);
      restoreCommercialBaseline(current);
      restoreExportBaseline(current);
      for(const path of Object.keys(sv01Paths))Reflect.deleteProperty(current.paths,path);
      for(const name of sv01Schemas)Reflect.deleteProperty(current.components.schemas,name);
      const parent=JSON.parse(w12Parent.toString('utf8')) as typeof current;
      const changed=new Set<string>();
      for (const [path,item] of Object.entries(current.paths)) for (const [method,operation] of Object.entries(item)) {
        if (operation['x-bm-contract-level']!=='code') continue;
        const before=parent.paths[path]?.[method];
        // Routes added after W12 are written from their code from the start (post-#240 audit CP25: the copy retry).
        // FX-07 (5 Dec 2026): the author's online drafts and prepared submission intents.
        if (before===undefined && ['post /months/copy-retry','get /me/form-drafts','put /me/form-drafts','delete /me/form-drafts','get /me/submission-intents',
          'post /me/submission-intents','patch /me/submission-intents/{intentId}',
          // FX-08: setup readiness for a bounded list of locations.
          'get /setup-readiness',
          // OP-04: technical service state, attempt lookup and problem reports.
          'get /platform/status','get /platform/request-traces','get /platform/problem-reports','post /me/problem-reports',
          // Owner, 6 Dec 2026: live register connection.
          'get /locations/{locationId}/register-connections','post /locations/{locationId}/register-connections',
          'put /locations/{locationId}/register-connections/{connectionId}','post /locations/{locationId}/register-connections/{connectionId}/pairing-code',
          'post /locations/{locationId}/register-connections/{connectionId}/devices/{deviceId}/remove','get /locations/{locationId}/register-sales',
          'post /connector/pair','get /connector/config','post /connector/heartbeat','post /connector/documents',
          // FX-11: the open-month pre-close checklist.
          'get /months/checklist'].includes(`${method} ${path}`)) { changed.add(`${method} ${path}`); continue; }
        expect(before, `${method} ${path}`).toBeDefined();
        expect(before?.['x-bm-contract-level']==='inventory' || operation['x-bm-adopted-from-design']===true, `${method} ${path}`).toBe(true);
        expect(operation.operationId).toBe(before?.operationId);
        changed.add(`${method} ${path}`);
      }
      const inventory=Object.entries(parent.paths).flatMap(([path,item])=>Object.entries(item).filter(([,o])=>o['x-bm-contract-level']==='inventory').map(([method])=>`${method} ${path}`));
      expect(inventory.filter((key)=>!changed.has(key))).toEqual([]);
      for (const doc of [current,parent]) {
        for (const [path,item] of Object.entries(doc.paths)) { for (const method of Object.keys(item)) if (changed.has(`${method} ${path}`)) Reflect.deleteProperty(item,method); if (Object.keys(item).length===0) Reflect.deleteProperty(doc.paths,path); }
      }
      for (const name of Object.keys(current.components.schemas)) if (name.startsWith('Code')) Reflect.deleteProperty(current.components.schemas,name);
      // The invitation list item gains what the app has returned since migrations 157 and 206.
      const invitation=current.components.schemas.UserEnrollmentInvitation as {properties:Record<string,{enum?:string[]}>};
      expect(invitation.properties.intended_role.enum).toEqual(['employee','manager','partner','accountant']);
      expect(invitation.properties.state.enum).toEqual(['pending','redeemed','expired','revoked','invalid']);
      for (const name of ['invited_by','invited_by_role','location']) { expect((invitation.properties[name] as {type?:unknown}).type).toEqual(['string','null']); Reflect.deleteProperty(invitation.properties,name); }
      // Enrollment status answers any malformed body as unavailable; the contract lists it so the recorded-traffic check
      // does not read that 200 as an accepted request. The operation itself is unchanged.
      expect(Object.keys((current as unknown as Record<string,Record<string,string>>)['x-bm-same-answer-for-any-body'])).toEqual(['POST /enrollment/status']);
      Reflect.deleteProperty(current,'x-bm-same-answer-for-any-body');
      invitation.properties.intended_role.enum=['employee','manager','partner'];
      invitation.properties.state.enum=['pending','redeemed','expired','revoked'];
      expect(current).toEqual(parent);
    }
    // Audit ARCH-01 (28 Nov 2026) is the only change since c1de460: every served route is listed (inventory-level
    // entries), designed-only operations are flagged x-bm-implemented: false, and routes outside /api/v1 are classified.
    const archParent=execFileSync('git',['show','c1de46048217ba9fe941d8793cc0565906903a9e:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(archParent).digest('hex')).toBe('eb9825a106d99528dfaff1ff612086f3d4e936532bf3bcc869ca269a242f1313');
    const withoutInventory=JSON.parse(w12Parent.toString('utf8'));
    const archNote=' Audit ARCH-01 (28 Nov 2026):';
    withoutInventory.info.description=withoutInventory.info.description.slice(0,withoutInventory.info.description.indexOf(archNote));
    Reflect.deleteProperty(withoutInventory,'x-bm-outside-contract');
    for (const [path,item] of Object.entries(withoutInventory.paths as Record<string,Record<string,{'x-bm-contract-level'?:string;'x-bm-implemented'?:boolean;description?:string}>>)) {
      for (const [method,operation] of Object.entries(item)) {
        if (operation['x-bm-contract-level']==='inventory') { Reflect.deleteProperty(item,method); continue; }
        if (operation['x-bm-implemented']===false) {
          Reflect.deleteProperty(operation,'x-bm-implemented');
          operation.description=(operation.description??'').replace(/\n\nNot served by the current app[^]*$/u,'');
          if (operation.description==='') Reflect.deleteProperty(operation,'description');
        }
      }
      if (Object.keys(item).length===0) Reflect.deleteProperty(withoutInventory.paths,path);
    }
    expect(withoutInventory).toEqual(JSON.parse(archParent.toString('utf8')));
    // Invitation email (owner, 18 Nov 2026) is the only change since 9931868: one optional field on the created-invitation response, and the \"open invitation\" conflict code with its message.
    const emailParent=execFileSync('git',['show','9931868a15572c90a86f5728da9cd2b5587323f8:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(emailParent).digest('hex')).toBe('265fff24a287bac5f464f6e2356ba5dfbf2bc30ed1e49b5c7ba9eab83f84edde');
    const withoutEmail=JSON.parse(archParent.toString('utf8'));
    expect(withoutEmail.components.schemas.UserEnrollmentInvitationCreated.properties.email_sent).toEqual({type:'boolean',description:'True when the link was also emailed to the invited person.'});
    Reflect.deleteProperty(withoutEmail.components.schemas.UserEnrollmentInvitationCreated.properties,'email_sent');
    const conflict=withoutEmail.components.responses.EnrollmentConflict.content['application/json'].schema;
    expect(conflict.properties.error.enum).toEqual(['state_conflict','idempotency_conflict','open_invitation_exists']);
    conflict.properties.error.enum=['state_conflict','idempotency_conflict'];
    Reflect.deleteProperty(conflict.properties,'message');
    expect(withoutEmail).toEqual(JSON.parse(emailParent.toString('utf8')));
    // Team pay (migration 127) is the only change since d825fbb: one read path and its two schemas.
    const teamPayParent=execFileSync('git',['show','d825fbbf397e2265df6910d2f3f8fcf873001167:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(teamPayParent).digest('hex')).toBe('cfc2a045316ff52a6815780945a246fe0e32f55f62028b4d3651b41d6a28adf1');
    const withoutTeamPay=JSON.parse(emailParent.toString('utf8'));
    expect(withoutTeamPay.paths['/locations/{locationId}/team-pay'].get.responses['200'].content['application/json'].schema).toEqual({$ref:'#/components/schemas/TeamPayPage'});
    Reflect.deleteProperty(withoutTeamPay.paths,'/locations/{locationId}/team-pay');
    Reflect.deleteProperty(withoutTeamPay.components.schemas,'TeamPay');
    Reflect.deleteProperty(withoutTeamPay.components.schemas,'TeamPayPage');
    expect(withoutTeamPay).toEqual(JSON.parse(teamPayParent.toString('utf8')));
    const periodParent=execFileSync('git',['show','267d9d8b6598e7e11987d0d4b8143a543878d52e:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(periodParent).digest('hex')).toBe('fc143d23c6142e5bac93f90044e127e5f7845661c95ba763e2b8c39d9dd7cb76');
    const withoutPeriod=JSON.parse(teamPayParent.toString('utf8'));
    expect(withoutPeriod.paths['/locations/{locationId}/dashboard-period'].get.responses['200'].content['application/json'].schema).toEqual({$ref:'#/components/schemas/LocationDashboardPeriod'});
    Reflect.deleteProperty(withoutPeriod.paths,'/locations/{locationId}/dashboard-period');
    Reflect.deleteProperty(withoutPeriod.components.schemas,'LocationDashboardPeriod');
    expect(withoutPeriod).toEqual(JSON.parse(periodParent.toString('utf8')));
    const bm027BParent=execFileSync('git',['show','aa52b48c896c5626ab0d106db93fb19d20558948:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm027BParent).digest('hex')).toBe('74187e691820e770f3c4e306cef7111728facc0131386e2d2cff9788ac268006');
    const presentationDelta=JSON.parse(JSON.stringify(withoutPeriod)),beforePresentation=JSON.parse(bm027BParent.toString('utf8'));
    Reflect.deleteProperty(presentationDelta.paths['/reports'],'get');
    Reflect.deleteProperty(presentationDelta.paths,'/reports/{reportId}/history');
    presentationDelta.paths['/reports/{reportId}/download']=beforePresentation.paths['/reports/{reportId}/download'];
    expect(presentationDelta).toEqual(beforePresentation);
    const bm027Parent=execFileSync('git',['show','41ca8957731c8c424db39cdb85f256b15bc9dcd8:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm027Parent).digest('hex')).toBe('e352ce7f5773c4414cafdc124511a32bd9fe05ca5235adda2561fcab4aa4d9d0');
    const reportingDelta=JSON.parse(JSON.stringify(withoutPeriod)),beforeReporting=JSON.parse(bm027Parent.toString('utf8'));
    for(const path of Object.keys(reportingDelta.paths).filter(path=>path.startsWith('/reports'))){
      if(path in beforeReporting.paths)reportingDelta.paths[path]=beforeReporting.paths[path];else Reflect.deleteProperty(reportingDelta.paths,path);
    }
    for(const name of Object.keys(reportingDelta.components.schemas).filter(name=>name.startsWith('Report'))){
      if(name in beforeReporting.components.schemas)reportingDelta.components.schemas[name]=beforeReporting.components.schemas[name];else Reflect.deleteProperty(reportingDelta.components.schemas,name);
    }
    expect(reportingDelta).toEqual(beforeReporting);
    const bm026Parent=execFileSync('git',['show','560e1aaeb5d4fb5fd643c22ae186fbd5126a4907:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm026Parent).digest('hex')).toBe('f49a6a1996fec62cf51fd81cb02282816f84d577400d906e9b245e9d5a33b961');
    const notificationDelta=JSON.parse(bm027Parent.toString('utf8')),beforeNotifications=JSON.parse(bm026Parent.toString('utf8'));
    for(const path of ['/me/notifications','/me/notification-preferences','/me/notifications/{notificationId}','/me/push-subscriptions']){
      if(path in beforeNotifications.paths)notificationDelta.paths[path]=beforeNotifications.paths[path];
      else Reflect.deleteProperty(notificationDelta.paths,path);
    }
    for(const name of ['NotificationPreferencesState','NotificationRead','NotificationDetail','NotificationVoidSummary','PushSubscriptionCreate','PushSubscriptionRemove','PushSubscriptionState'])Reflect.deleteProperty(notificationDelta.components.schemas,name);
    expect(notificationDelta).toEqual(beforeNotifications);
    const bm025Parent = execFileSync('git', ['show', 'c961cd2441f3dd7966911ff70683917b616020b8:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm025Parent).digest('hex')).toBe('fdbaa91478e50831a9a347a2fe367412ad8c1bdbacdafb1df4d4d5d63b10cc59');
    const dashboardDelta = JSON.parse(bm026Parent.toString('utf8'));
    const beforeDashboard = JSON.parse(bm025Parent.toString('utf8'));
    for (const path of ['/locations/{locationId}/dashboard','/dashboards/managed','/platform/health','/locations/{locationId}/settings']) {
      dashboardDelta.paths[path] = beforeDashboard.paths[path];
    }
    for (const name of ['DashboardPos','DashboardPnc','DashboardFuelItem','DashboardFuel','DashboardEbt','DashboardLottery','LocationDashboard','ManagedDashboard','LocationSettings','LocationSettingsCommand','TechnicalDashboard','PncSignedAggregateMoney','PncNonnegativeAggregateMoney']) {
      if (name in beforeDashboard.components.schemas) dashboardDelta.components.schemas[name] = beforeDashboard.components.schemas[name];
      else Reflect.deleteProperty(dashboardDelta.components.schemas,name);
    }
    expect(dashboardDelta).toEqual(beforeDashboard);
    const bm024Parent = execFileSync('git', ['show', '62fa8e37703db95b9032f5fefee9216d75047149:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm024Parent).digest('hex')).toBe('af72e1280d914675f25fdcba36f9fe55bd78d06d48fcee561ce08cab397a6203');
    const unchangedReadback = JSON.parse(bm025Parent.toString('utf8'));
    const beforeReadback = JSON.parse(bm024Parent.toString('utf8'));
    expect(unchangedReadback.components.schemas.SavedPosSales).toEqual({ $ref: 'schemas.json#/$defs/SavedPosSales' });
    Reflect.deleteProperty(unchangedReadback.components.schemas, 'SavedPosSales');
    const reportPath = '/locations/{locationId}/pos-reports/{reportId}';
    unchangedReadback.paths[reportPath].get.description = beforeReadback.paths[reportPath].get.description;
    expect(unchangedReadback).toEqual(beforeReadback);
    const bm018Base=execFileSync('git',['show','c213c20c7fe2d4ee4f33b6d02a2867d4ec150560:docs/m0/contracts/openapi.json']);
    expect(createHash('sha256').update(bm018Base).digest('hex')).toBe('67e1399c24f8c1e6c42ea38031bf2a2cffd98064c03dff5b771cc489cce75755');
    const bm019Base=JSON.parse(bm024Parent.toString('utf8'));
    for(const path of ['/locations/{locationId}/pnc-windows','/locations/{locationId}/pnc-windows/{windowId}/comparison','/locations/{locationId}/pnc-windows/{windowId}/reconciliation-history','/locations/{locationId}/pnc-reconciliations/{reconciliationId}/inputs','/locations/{locationId}/pnc-reconciliation-operations/{operationId}'])Reflect.deleteProperty(bm019Base.paths,path);
    for(const name of ['PncWindowPage','PncComparisonOverview','PncReconciliationPage','PncReconciliationInputs','PncReconciliationOperation'])Reflect.deleteProperty(bm019Base.components.schemas,name);
    expect(bm019Base).toEqual(JSON.parse(bm018Base.toString('utf8')));
    const pncBase=execFileSync("git",["show","b67f7e95537a2baeae6f327e7e44cad876c596f2:docs/m0/contracts/openapi.json"]);
    expect(createHash("sha256").update(pncBase).digest("hex")).toBe("1fb9f3fb16a0ae91c8e6321a5eb876bb12ee9e455ad8be3c21710883d9684857");
    const unchanged=JSON.parse(bm018Base.toString("utf8"));
    delete unchanged.paths['/locations/{locationId}/pnc-settings'];
    delete unchanged.components.schemas.PncSiteSettings;
    delete unchanged.components.schemas.PncSiteSettingsCommand;
    expect(unchanged).toEqual(JSON.parse(pncBase.toString("utf8")));
    const approved = execFileSync("git", ["show", "91b27672dc290e2141f63e24521ecc1dbf96b1e2:docs/m0/contracts/openapi.json"]);
    expect(createHash("sha256").update(approved).digest("hex"))
      .toBe("9a58d4d21c12997af23e2d81c1c74fb78489316f16adbe9351123472df09943b");
    const historical = JSON.parse(approved.toString("utf8")) as OpenApiDocument;
    for (const [path, method] of operations) {
      const now = structuredClone(contract.paths[path]?.[method]) as { requestBody?: { content: Record<string, { schema: { properties: Record<string, unknown> } }> } } | undefined;
      // Added on 24 Dec 2026 (partners for some stores): the optional stores of a partner invitation.
      if (path === "/enrollment-invitations" && method === "post") Reflect.deleteProperty(now?.requestBody?.content["application/json"]?.schema.properties ?? {}, "location_ids");
      expect(now).toEqual(historical.paths[path]?.[method]);
    }
  });

  it("actual shared success, rate-limit and bounded-error responses carry private headers", () => {
    const request = new Request("http://localhost/enrollment/otp");
    const current = {
      session: { session: { id: "33333333-3333-4333-8333-333333333333" } },
      policy: { userId: "44444444-4444-4444-8444-444444444444", tenantId: "55555555-5555-4555-8555-555555555555" }
    };
    let rateLimited: Response | null = null;
    for (let attempt = 0; attempt <= 30; attempt += 1) {
      rateLimited = enrollmentRateLimit(request, "enrollment.otp", current);
    }
    expect(rateLimited?.status).toBe(429);
    const responses = [
      Response.json({ success: true }, { headers: enrollmentHeaders }),
      rateLimited as Response,
      enrollmentMutationError({ code: "BM422" }),
      enrollmentMutationError({ code: "BM409", constraint: "user_enrollment_idempotency_conflict" }),
      enrollmentMutationError({ code: "BM409", constraint: "user_enrollment_state_conflict" }),
      enrollmentMutationError(new Error("bounded internal failure"))
    ];
    for (const response of responses) expectPrivate(response);
  });
});
