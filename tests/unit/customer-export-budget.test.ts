import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabasePool } from "../../packages/database/src/pool.js";
const db = vi.hoisted(() => ({ acquire: vi.fn(), consume: vi.fn(), renew: vi.fn(), release: vi.fn() }));
vi.mock("@bm/database", () => ({ acquireCustomerExportLease: db.acquire, consumeCustomerBudget: db.consume,
  renewCustomerExportLease: db.renew, releaseCustomerExportLease: db.release }));
import { withCustomerExportBudget } from "../../apps/web/lib/customer-export-budget";
const pool = {} as DatabasePool;
const resourceScope = { sessionId: "session-A", scope: "accountant" as const };
const input = { ...resourceScope, actorId: "actor-A", revalidate: async () => true };
const signal = () => new AbortController().signal;
const bytes = (s: string) => new TextEncoder().encode(s);
beforeEach(() => {
  db.acquire.mockReset().mockResolvedValue({ allowed: true, lease_id: "lease-A", lease_token: "fence-A", tenant_id: "tenant-A" });
  db.consume.mockReset().mockResolvedValue({ allowed: true, state: "committed", warning: false });
  db.renew.mockReset().mockResolvedValue(true); db.release.mockReset().mockResolvedValue(true);
});
afterEach(() => vi.useRealTimers());

describe("customer export admission and complete transfer", () => {
  it("does not emit a chunk if cancellation arrives during its exact-authority recheck", async () => {
    let hold = false, entered = () => {}, release = () => {};
    const checking = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const controller = new AbortController();
    const response = await withCustomerExportBudget(pool, { ...input, revalidate: async () => {
      if (hold) { entered(); await gate; } return true;
    } }, controller.signal, async () => new Response("must not leave"));
    hold = true; const reading = response.text(); const rejection = expect(reading).rejects.toMatchObject({ kind: "cancelled" });
    await checking; controller.abort(); release(); await rejection;
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("does not charge denied export authority and rechecks before the first transferred byte", async () => {
    let allowed = false;
    const scoped = { ...input, revalidate: async () => allowed };
    const prepare = vi.fn(async () => new Response("private export bytes"));
    expect((await withCustomerExportBudget(pool, scoped, signal(), prepare)).status).toBe(404);
    expect(prepare).not.toHaveBeenCalled(); expect(db.consume).not.toHaveBeenCalled(); expect(db.acquire).not.toHaveBeenCalled();
    allowed = true;
    const response = await withCustomerExportBudget(pool, scoped, signal(), prepare);
    allowed = false;
    await expect(response.text()).rejects.toMatchObject({ kind: "lease_lost" });
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("refuses shared admission before work and preserves the accountant authority mode", async () => {
    db.acquire.mockResolvedValue({ allowed: false, reason: "tenant_busy", retry_after_seconds: 5 });
    const prepare = vi.fn(); const response = await withCustomerExportBudget(pool, input, signal(), prepare);
    expect(response.status).toBe(429); expect(response.headers.get("retry-after")).toBe("5");
    expect(prepare).not.toHaveBeenCalled(); expect(db.consume).not.toHaveBeenCalled();
    expect(db.acquire.mock.calls[0]?.[1]).toMatchObject(resourceScope);
  });
  it("holds the shared lease through the last streamed byte, then releases the exact fence", async () => {
    let push: ReadableStreamDefaultController<Uint8Array> | undefined;
    const response = await withCustomerExportBudget(pool, input, signal(), async () => new Response(new ReadableStream({ start(c) { push = c; } })));
    expect(db.release).not.toHaveBeenCalled();
    const reader = response.body?.getReader(); if (!reader || !push) throw new Error("No stream");
    push.enqueue(bytes("first")); expect((await reader.read()).value).toEqual(bytes("first"));
    expect(db.release).not.toHaveBeenCalled(); push.close(); expect((await reader.read()).done).toBe(true);
    expect(db.release).toHaveBeenCalledExactlyOnceWith(pool, { ...resourceScope, leaseId: "lease-A", leaseToken: "fence-A" });
    expect(db.renew).toHaveBeenCalledTimes(2);
  });
  it("does not publish prepared content after the shared lease expires or authority is revoked", async () => {
    db.renew.mockResolvedValue(false);
    const response = await withCustomerExportBudget(pool, input, signal(), async () => new Response("private content"));
    expect(response.status).toBe(409); expect(await response.text()).not.toContain("private content");
    expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("stops a stream if periodic renewal loses its fence, without sending its next chunk", async () => {
    vi.useFakeTimers(); let push: ReadableStreamDefaultController<Uint8Array> | undefined;
    const response = await withCustomerExportBudget(pool, input, signal(), async () => new Response(new ReadableStream({ start(c) { push = c; } })));
    const reader = response.body?.getReader(); if (!reader || !push) throw new Error("No stream");
    push.enqueue(bytes("allowed")); expect((await reader.read()).value).toEqual(bytes("allowed"));
    db.renew.mockResolvedValue(false); await vi.advanceTimersByTimeAsync(30_000);
    push.enqueue(bytes("revoked")); await expect(reader.read()).rejects.toMatchObject({ kind: "lease_lost" });
    expect(db.release).toHaveBeenCalledTimes(1); expect(vi.getTimerCount()).toBe(0);
  });
  it("cancels the underlying stream and releases admission when the consumer cancels", async () => {
    const cancel = vi.fn();
    const response = await withCustomerExportBudget(pool, input, signal(), async () => new Response(new ReadableStream({ cancel })));
    await response.body?.cancel(); expect(cancel).toHaveBeenCalledTimes(1); expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("retains a preparing slot until canceled preparation exits, then frees it", async () => {
    let complete: ((r: Response) => void) | undefined;
    const controller = new AbortController();
    const pending = withCustomerExportBudget(pool, input, controller.signal, () => new Promise<Response>(resolve => { complete = resolve; }));
    await vi.waitFor(() => expect(complete).toBeDefined()); controller.abort();
    expect(db.release).not.toHaveBeenCalled(); complete?.(new Response("discard"));
    expect((await pending).status).toBe(499); expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("refuses a customer quota before preparation, frees admission and reports a useful warning", async () => {
    db.consume.mockResolvedValue({ allowed: false, reason: "quota" }); const prepare = vi.fn();
    const response = await withCustomerExportBudget(pool, input, signal(), prepare);
    expect(response.status).toBe(429); expect(await response.text()).toContain("download allowance");
    expect(prepare).not.toHaveBeenCalled(); expect(db.release).toHaveBeenCalledTimes(1);
  });
  it("charges fresh preparations with separate server identities and signals approaching allowance", async () => {
    db.consume.mockResolvedValue({ allowed: true, state: "committed", warning: true });
    for (let n = 0; n < 2; n++) {
      const response = await withCustomerExportBudget(pool, input, signal(), async () => new Response("ok"));
      expect(response.headers.get("x-bm-usage-warning")).toBe("exports"); await response.text();
    }
    const keys = db.consume.mock.calls.map(call => call[1].idempotencyKey);
    expect(new Set(keys).size).toBe(2); expect(db.release).toHaveBeenCalledTimes(2);
  });
  it("fails closed when shared admission is unavailable and releases on preparation failure", async () => {
    db.acquire.mockRejectedValueOnce(new Error("database unavailable")); const prepare = vi.fn();
    expect((await withCustomerExportBudget(pool, input, signal(), prepare)).status).toBe(503);
    expect(prepare).not.toHaveBeenCalled();
    await expect(withCustomerExportBudget(pool, input, signal(), async () => { throw new Error("render failure"); })).rejects.toThrow("render failure");
    expect(db.release).toHaveBeenCalledTimes(1);
  });
});
