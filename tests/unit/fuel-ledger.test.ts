import { describe, expect, it } from "vitest";
import { hasShortageRun, ledgerMonth, midShare, parseGallons, type LedgerInput } from "../../apps/web/lib/fuel-ledger";

// The owner's Regular sheet (Belair Crown), every day of a 30-day month: opening 1,973 on day 1.
const B = [3500, 6704, 0, 6504, 0, 6292, 0, 0, 5999, 0, 6703, 0, 6502, 0, 6996, 0, 7496, 0, 6000, 0, 6895, 0, 0, 6202, 0, 6787, 0, 6598, 0, 7004];
const C = [3095, 2969, 3461, 2364, 2180, 2524, 3307, 2531, 2277, 3193, 3289, 2995, 3178, 3167, 3318, 3032, 2997, 2920, 3275, 3564, 3637, 3332, 2694, 2865, 3053, 4144, 2986, 3496, 2935, 3103];
const E = [2370, 6118, 2654, 6817, 4619, 8438, 5090, 2566, 6292, 3089, 6531, 3512, 6879, 3692, 7403, 4341, 8886, 5916, 8747, 5128, 8475, 5116, 2409, 5745, 2695, 5353, 2371, 5466, 2535, 6462];
const date = (index: number) => `2026-11-${String(index + 1).padStart(2, "0")}`;
const empty = { water: null, opening_override: null, delivered_override: null, sold_override: null } as const;

const sheet: LedgerInput = {
  today: "2026-11-30",
  settings: { mid_mode: "none" },
  starts: [{ product: "regular", start_date: "2026-11-01", opening: 1973 }],
  days: C.map((sold, index) => ({ business_date: date(index), product: "regular" as const, sold, closing: E[index] ?? null, ...empty })),
  deliveries: B.flatMap((net, index) => net > 0 ? [{ business_date: date(index), product: "regular" as const, net }] : [])
};

describe("monthly reconciliation", () => {
  it("matches the owner's sheet: every column, J, K and L", () => {
    const month = ledgerMonth(sheet, "regular", "2026-11");
    expect(month.rows[0]).toMatchObject({ a: 1973, b: 3500, c: 3095, d: 2378, e: 2370, f: -8, g: -8, h: 0 });
    expect(month.rows[1]).toMatchObject({ a: 2370, d: 6105, f: 13, g: 5 });
    expect(month.rows[25]).toMatchObject({ a: 2695, b: 6787, c: 4144, d: 5338, e: 5353, f: 15, g: 161 });
    expect(month.rows[29]).toMatchObject({ a: 2535, b: 7004, d: 6436, e: 6462, f: 26, g: 188 });
    expect([month.j, month.k, month.l]).toEqual([91_881, 188, 1049]);
    expect(month.varianceFailed).toBe(false);
    expect(month.shortageRun).toBe(false);
  });

  it("waits for a missing closing before the next opening", () => {
    const days = sheet.days.map((day) => day.business_date === "2026-11-05" ? { ...day, closing: null } : day);
    const month = ledgerMonth({ ...sheet, days }, "regular", "2026-11");
    expect(month.rows[4]).toMatchObject({ e: null, f: null, state: "open" });
    expect(month.rows[5]).toMatchObject({ a: null, d: null, f: null });
  });

  it("owner overrides replace the calculated cell and later days follow", () => {
    const days = sheet.days.map((day) => day.business_date === "2026-11-02" ? { ...day, opening_override: 2400, water: 3 } : day);
    const month = ledgerMonth({ ...sheet, days }, "regular", "2026-11");
    expect(month.rows[1]).toMatchObject({ a: 2400, d: 6135, f: -17, h: 3 });
    expect(month.rows[1]?.overridden).toEqual(["a", "h"]);
  });

  it("splits Mid grade two thirds to Regular, one third to Premium", () => {
    expect(midShare(300)).toEqual({ regular: 200, premium: 100 });
    expect(midShare(100)).toEqual({ regular: 67, premium: 33 });
    const input: LedgerInput = {
      today: "2026-11-01", settings: { mid_mode: "split" },
      starts: [{ product: "regular", start_date: "2026-11-01", opening: 5000 }, { product: "premium", start_date: "2026-11-01", opening: 3000 }],
      days: [
        { business_date: "2026-11-01", product: "regular", sold: 1000, closing: 3800, ...empty },
        { business_date: "2026-11-01", product: "premium", sold: 400, closing: 2500, ...empty },
        { business_date: "2026-11-01", product: "mid", sold: 300, closing: null, ...empty }
      ],
      deliveries: []
    };
    expect(ledgerMonth(input, "regular", "2026-11").rows[0]).toMatchObject({ c: 1200, d: 3800, f: 0 });
    expect(ledgerMonth(input, "premium", "2026-11").rows[0]).toMatchObject({ c: 500, d: 2500, f: 0 });
  });

  it("flags 7 shortage days in a row only when they total more than 80 gal", () => {
    expect(hasShortageRun(Array.from({ length: 7 }, () => ({ f: -12 })))).toBe(true);
    expect(hasShortageRun(Array.from({ length: 7 }, () => ({ f: -11 })))).toBe(false);
    expect(hasShortageRun([...Array.from({ length: 6 }, () => ({ f: -40 })), { f: 2 }])).toBe(false);
  });

  it("reads whole gallons with commas", () => {
    expect([parseGallons("6,502"), parseGallons(""), parseGallons("1.5"), parseGallons("-3")]).toEqual([6502, null, undefined, undefined]);
  });
});
