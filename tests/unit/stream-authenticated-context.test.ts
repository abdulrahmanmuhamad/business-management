import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const current=vi.hoisted(()=>({headers:vi.fn(),session:vi.fn(),policy:vi.fn(),pool:{query:vi.fn()}}));
vi.mock("../../apps/web/node_modules/next/headers.js",()=>({headers:current.headers}));
vi.mock("../../apps/web/lib/auth",()=>({auth:{api:{getSession:current.session}}}));
vi.mock("@bm/database",()=>({createDatabasePool:()=>current.pool,resolvePolicyContext:current.policy}));
import { authenticatedContext } from "../../apps/web/lib/server-context";

const selected="54f95546-b2bd-4081-91b8-35e50dadb790";
const originalDatabaseUrl=process.env.DATABASE_URL;
function signedIn() {
  return {user:{id:"synthetic-stream-owner"},session:{id:"synthetic-stream-session",selectedTenantId:selected,selectedSupportGrantId:null,
    expiresAt:new Date(Date.now()+60_000).toISOString()}};
}
beforeEach(()=>{
  vi.clearAllMocks();process.env.DATABASE_URL="postgresql://synthetic@127.0.0.1/synthetic_test";
  current.headers.mockRejectedValue(new Error("Next request store is closed"));
  current.session.mockResolvedValue(signedIn());
  current.policy.mockResolvedValue({tenantId:selected,membership:{role:"primary_owner"}});
});
afterAll(()=>{if(originalDatabaseUrl===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=originalDatabaseUrl;});
describe("fresh authentication from a streaming route's original Request",()=>{
  it("checks the session and policy with the original credentials after request-store cleanup",async()=>{
    const request=new Request("http://localhost:3000/api/v1/reports/synthetic/download?format=csv",{headers:{cookie:"synthetic-session=fixture"}});
    expect(await authenticatedContext(request.headers)).toMatchObject({session:{session:{id:"synthetic-stream-session"}},policy:{tenantId:selected}});
    expect(current.headers).not.toHaveBeenCalled();
    expect(current.session).toHaveBeenCalledWith({headers:request.headers});
    expect(current.policy).toHaveBeenCalledWith(current.pool,"synthetic-stream-owner",{selectedTenantId:selected});
    await authenticatedContext(request.headers);
    expect(current.session).toHaveBeenCalledTimes(2);expect(current.policy).toHaveBeenCalledTimes(2);
  });
  it("ends ordinary stream access when the current session logs out",async()=>{
    const request=new Request("http://localhost:3000/api/v1/reports/synthetic/download?format=csv");
    expect(await authenticatedContext(request.headers)).not.toBeNull();
    current.session.mockResolvedValue(null);
    expect(await authenticatedContext(request.headers)).toBeNull();
    expect(current.policy).toHaveBeenCalledTimes(1);
  });
  it("returns no access when the fresh policy resolver refuses the current session",async()=>{
    const request=new Request("http://localhost:3000/api/v1/fuel/month/synthetic/export.csv");
    current.policy.mockRejectedValue(new Error("Current membership is unavailable"));
    expect(await authenticatedContext(request.headers)).toBeNull();
    expect(current.headers).not.toHaveBeenCalled();
  });
  it("preserves ordinary server-render request-header resolution when no Request is passed",async()=>{
    const renderingHeaders=new Headers({cookie:"synthetic-render=fixture"});current.headers.mockResolvedValue(renderingHeaders);
    expect(await authenticatedContext()).not.toBeNull();
    expect(current.headers).toHaveBeenCalledTimes(1);expect(current.session).toHaveBeenCalledWith({headers:renderingHeaders});
  });
});
