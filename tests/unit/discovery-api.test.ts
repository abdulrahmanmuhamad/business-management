import { describe,expect,it } from "vitest";
import { discoveryCursor,readLocationDiscovery } from "../../apps/web/lib/discovery-api.js";

process.env.BETTER_AUTH_SECRET="discovery-test-secret-with-at-least-thirty-two-bytes";
const session="11111111-1111-4111-8111-111111111111",location="22222222-2222-4222-8222-222222222222",after="33333333-3333-4333-8333-333333333333";
describe("discovery cursors",()=>{
  it("binds continuations to session, location, kind, query and limit",()=>{
    const cursor=discoveryCursor(session,location,"person","alex",25,after);
    expect(cursor).not.toBeNull();
    if(cursor===null)throw new Error("Expected a continuation cursor.");
    expect(readLocationDiscovery(new Request(`http://localhost/api/v1/locations/${location}/discovery?kind=person&q=alex&limit=25&cursor=${cursor}`),session,location)?.afterId).toBe(after);
    expect(readLocationDiscovery(new Request(`http://localhost/api/v1/locations/${location}/discovery?kind=person&q=other&limit=25&cursor=${cursor}`),session,location)).toBeNull();
    expect(readLocationDiscovery(new Request(`http://localhost/api/v1/locations/${location}/discovery?kind=person&q=alex&limit=25&cursor=${cursor.slice(0,-1)}x`),session,location)).toBeNull();
  });
});
