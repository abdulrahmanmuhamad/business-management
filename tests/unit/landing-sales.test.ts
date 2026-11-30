import { describe, expect, it, vi } from "vitest";
import type { SalesHistoryRow } from "@bm/database";
import { buckets, daySources } from "../../apps/web/lib/landing-sales";

// Post-#240 audit CP11 and CP12: the Years view adds up the months as the Months view shows them, and reads all the
// uploaded history it shows.
const month = (date: string, inside: number | null): SalesHistoryRow => ({ date, period: "month", inside_cents: inside, gas_cents: null,
  gal_regular: null, gal_mid: null, gal_premium: null, gal_diesel: null } as unknown as SalesHistoryRow);
const fuelDay = (date: string, gallons: number) => ({ business_date: date, product: "regular", sold: gallons, sold_override: null });

describe("sales years agree with their months", () => {
  it("a month with 100 daily gallons and an uploaded $5,000 of inside sales counts both in its month and in its year", () => {
    const source = daySources({ days: [fuelDay("2025-03-10", 100)] } as never, [month("2025-03-01", 500_000)]);
    const march = buckets(source, "month", "2025-12-31", 2025).find((b) => b.key === "2025-03");
    const year = buckets(source, "year", "2025-12-31", 2025).find((b) => b.key === "2025");
    expect(march).toMatchObject({ inside_cents: 500_000, gallons: { regular: 100 } });
    expect(year).toMatchObject({ inside_cents: 500_000, gallons: { regular: 100 }, uploaded: true });
  });
  it("keeps unknown apart from zero: a year with no dollars at all has none", () => {
    const source = daySources({ days: [fuelDay("2024-06-01", 40)] } as never, []);
    expect(buckets(source, "year", "2024-12-31", 2024)[0]).toMatchObject({ inside_cents: null, gas_cents: null, gallons: { regular: 40, total: 40 } });
  });
});

describe("the Years view reads all accepted history", () => {
  it("reads uploaded history from 2000 in windows the database accepts, so a January 2010 upload shows", async () => {
    vi.resetModules();
    const calls: { from: string; through: string }[] = [];
    vi.doMock("@bm/database", async (original) => ({ ...(await original<object>()),
      readSalesHistory: async (_pool: unknown, input: { from: string; through: string }) => {
        calls.push({ from: input.from, through: input.through });
        return { rows: input.from <= "2010-01-01" && input.through >= "2010-01-01" ? [month("2010-01-01", 12_345)] : [] };
      } }));
    const { historyRows } = await import("../../apps/web/lib/landing-sales");
    const rows = await historyRows({} as never, "session", "location", "2000-01-01", "2026-11-30");
    expect(rows.map((row) => row.date)).toEqual(["2010-01-01"]);
    expect(calls[0]?.from).toBe("2000-01-01");
    expect(calls.at(-1)?.through).toBe("2026-11-30");
    for (const call of calls) expect((Date.parse(call.through) - Date.parse(call.from)) / 86_400_000).toBeLessThanOrEqual(4000);
    expect(calls.length).toBe(3);
    vi.doUnmock("@bm/database");
  });
});
