import { beforeEach, describe, expect, it, vi } from "vitest";
const service = vi.hoisted(() => ({ context: vi.fn(), admission: vi.fn(), pool: vi.fn() }));
vi.mock("../../apps/web/lib/server-context", () => ({ authenticatedContext: service.context, policyPool: service.pool }));
vi.mock("../../apps/web/lib/customer-export-budget", () => ({ withCustomerExportBudget: service.admission }));
import { GET as download } from "../../apps/web/app/api/v1/accountant/download/route";
import { GET as packageDownload } from "../../apps/web/app/api/v1/accountant/package/route";
import { GET as monthCopy } from "../../apps/web/app/api/v1/months/copy/route";

const routes = [["accountant/download",download],["accountant/package",packageDownload],["months/copy",monthCopy]] as const;
beforeEach(() => { vi.clearAllMocks(); service.context.mockResolvedValue(null); process.env.BETTER_AUTH_URL = "http://localhost:3000"; });
describe("browser export origin before quota side effects", () => {
  it.each(routes)("rejects headerless/mobile and cross-site %s before authentication, lease or charging", async (path,handler) => {
    const cases:Record<string,string>[] = [{"x-mobile":"true","x-user-id":"forged-actor"}, {origin:"https://elsewhere.example","sec-fetch-site":"cross-site"}];
    for (const headers of cases) {
      const response = await handler(new Request(`http://localhost:3000/api/v1/${path}`,{headers}));
      expect(response.status).toBe(403);
    }
    expect(service.context).not.toHaveBeenCalled(); expect(service.admission).not.toHaveBeenCalled(); expect(service.pool).not.toHaveBeenCalled();
  });
  it.each(routes)("preserves the real browser same-origin Fetch Metadata path for %s", async (path,handler) => {
    const response = await handler(new Request(`http://localhost:3000/api/v1/${path}`,{headers:{"sec-fetch-site":"same-origin"}}));
    expect(response.status).toBe(401); expect(service.context).toHaveBeenCalledTimes(1);
    expect(service.admission).not.toHaveBeenCalled(); expect(service.pool).not.toHaveBeenCalled();
  });
});
