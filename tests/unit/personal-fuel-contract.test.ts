import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import Ajv2020 from "../../packages/contracts/node_modules/ajv/dist/2020.js";
import addFormats from "../../packages/contracts/node_modules/ajv-formats/dist/index.js";
import { encodePersonalFuelCursor as encodeBoundedCursor, parsePersonalFuelCursor as parseBoundedCursor } from "../../apps/web/lib/personal-fuel-cursor";
const ajv=new Ajv2020({strict:true,strictRequired:false,strictTypes:false});addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync("docs/m0/contracts/schemas.json","utf8")),"https://business-management.local/schemas.json");
const validate=ajv.compile({$ref:"https://business-management.local/schemas.json#/$defs/PersonalFuelContribution"});
const uuid="11111111-1111-4111-8111-111111111111",instant="2026-10-13T12:00:00Z";
const entry={id:uuid,kind:"delivery",business_date:"2026-10-13",location:{id:uuid,name:"Synthetic former station"},grade_id:uuid,tank_id:uuid,
  gallons:"9007199254740993.000001",status:"active",version:1,author_id:uuid,actor_id:uuid,source:"manual",created_at:instant,occurred_at:instant,
  recorded_at:instant,editable_until:instant,capabilities:{can_view_history:true,can_correct:false,can_cancel:false}};
describe("BM-020 R1 personal Fuel contracts and cursor boundary",()=>{
  it("accepts exact strings and rejects private fields and open nested objects",()=>{
    expect(validate(entry)).toBe(true);
    for(const value of [{...entry,notes:"private"},{...entry,worksheet_id:uuid},{...entry,gallons:1},
      {...entry,location:{...entry.location,address:"private"}},{...entry,capabilities:{...entry.capabilities,support_scope:"private"}}])expect(validate(value)).toBe(false);
  });
  it("binds actor, tenant, session/filter, collection and record and rejects tampering",()=>{
    const secret="synthetic-r1-cursor-secret-0000000000000000";
    const scope={actorUserId:uuid,tenantId:uuid,locationId:"me",supportGrantId:null,collection:"personal.fuel.contributions",filter:JSON.stringify([uuid,null,"25"])};
    const state={lastId:uuid,snapshot:JSON.stringify({at:instant,f:"a".repeat(64),v:null,h:null})};
    const token=encodeBoundedCursor(secret,scope,state);expect(parseBoundedCursor(token,secret,scope)).toEqual(state);
    expect(Buffer.from(token.split(".")[2]??"","base64url").toString("utf8")).not.toContain("a".repeat(64));
    expect(encodeBoundedCursor(secret,scope,state)).not.toBe(token);
    for(const changed of [{...scope,actorUserId:"22222222-2222-4222-8222-222222222222"},{...scope,tenantId:"22222222-2222-4222-8222-222222222222"},
      {...scope,filter:JSON.stringify([uuid,uuid,"25"])},{...scope,filter:JSON.stringify([uuid,null,"26"])},
      {...scope,collection:"personal.fuel.revisions"}])expect(parseBoundedCursor(token,secret,changed)).toBeNull();
    expect(parseBoundedCursor(token+"x",secret,scope)).toBeNull();
  });
});
