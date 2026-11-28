import { afterEach, describe, expect, it } from "vitest";
import {
  EXPORT_CONCURRENCY, EXPORT_MAX_ROWS, EXPORT_PER_MINUTE, ExportRefused, checkRows, exportBudgetStatus, exportRefusedResponse, resetExportBudget, withExportBudget
} from "../../apps/web/lib/export-budget";

// Audit PERF-EXPORT-01: downloads are prepared inside a budget so long exports cannot crowd out station pages and saves.
afterEach(() => resetExportBudget());

function gate() {
  let open = () => {};
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe("export budget", () => {
  it("prepares at most a few files at once and one per person", async () => {
    const hold = gate();
    const running = Array.from({ length: EXPORT_CONCURRENCY }, (_, index) => withExportBudget(`person-${index}`, undefined, () => hold.wait.then(() => index)));
    await expect(withExportBudget("person-0", undefined, async () => 1)).rejects.toMatchObject({ kind: "person_busy" });
    await expect(withExportBudget("someone-else", undefined, async () => 1)).rejects.toMatchObject({ kind: "busy" });
    expect(exportBudgetStatus().running).toBe(EXPORT_CONCURRENCY);
    hold.open();
    expect(await Promise.all(running)).toEqual(Array.from({ length: EXPORT_CONCURRENCY }, (_, index) => index));
    expect(exportBudgetStatus().running).toBe(0);
    expect(await withExportBudget("someone-else", undefined, async () => "done")).toBe("done");
    expect(exportBudgetStatus().refused).toMatchObject({ busy: 1, person_busy: 1 });
  });

  it("limits downloads per person per minute and frees the slot when preparation fails", async () => {
    const now = 1_000_000;
    for (let index = 0; index < EXPORT_PER_MINUTE; index += 1) await withExportBudget("p", undefined, async () => index, now);
    await expect(withExportBudget("p", undefined, async () => 0, now + 1_000)).rejects.toMatchObject({ kind: "rate" });
    expect(await withExportBudget("p", undefined, async () => "next minute", now + 61_000)).toBe("next minute");
    await expect(withExportBudget("q", undefined, async () => { throw new Error("database"); })).rejects.toThrow("database");
    expect(exportBudgetStatus().running).toBe(0);
  });

  it("stops a cancelled download and refuses a file that is too large, with clear replies", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(withExportBudget("p", controller.signal, async () => 1)).rejects.toMatchObject({ kind: "cancelled" });
    expect(() => checkRows(EXPORT_MAX_ROWS)).not.toThrow();
    expect(() => checkRows(EXPORT_MAX_ROWS + 1)).toThrow(ExportRefused);
    const big = exportRefusedResponse(new ExportRefused("too_large"));
    expect(big?.status).toBe(413);
    const busy = exportRefusedResponse(new ExportRefused("busy"));
    expect(busy?.status).toBe(429);
    expect(busy?.headers.get("retry-after")).toBe("5");
    expect(await busy?.json()).toMatchObject({ message: "Other downloads are being prepared. Try again in a few seconds." });
    expect(exportRefusedResponse(new Error("other"))).toBeNull();
  });
});
