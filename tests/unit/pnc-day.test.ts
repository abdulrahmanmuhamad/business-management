import { describe, expect, it } from "vitest";
import { parseSafeDropCorrection } from "@bm/domain";
import { calendarCells, centsText, clockLabel, pncDayEffect, pncDayOf, shiftDay, signedCents } from "../../apps/web/lib/pnc-day";

// Owner, 19 Dec 2026: which day's PNC report?
describe("PNC day in the browser", () => {
  it("names the PNC day by the date it ends on, on the location's clock", () => {
    expect(pncDayOf("2026-12-18T21:20:00Z", "America/New_York", "22:00")).toBe("2026-12-18"); // 4:20 PM
    expect(pncDayOf("2026-12-19T02:59:00Z", "America/New_York", "22:00")).toBe("2026-12-18"); // 9:59 PM
    expect(pncDayOf("2026-12-19T03:00:00Z", "America/New_York", "22:00")).toBe("2026-12-19"); // 10:00 PM
    expect(pncDayOf("2026-12-31T23:30:00Z", "UTC", "22:00")).toBe("2027-01-01");
  });
  it("lays out a month Sunday first and moves over month ends", () => {
    const december = calendarCells("2026-12");
    expect(december.slice(0, 3)).toEqual([null, null, "2026-12-01"]); expect(december).toHaveLength(33);
    expect(shiftDay("2026-12-31", 1)).toBe("2027-01-01");
    expect([centsText(-50_000), signedCents(50_000), signedCents(0), clockLabel("22:00"), clockLabel("21:30")]).toEqual(["−$500.00", "+$500.00", "$0.00", "10 PM", "9:30 PM"]);
  });
  it("says what the choice does to that day", () => {
    const day = (drops_cents: number, receipt: number | null) => ({ date: "2026-12-18", drops_cents, receipt: receipt === null ? null : { total_cents: receipt } });
    expect(pncDayEffect(day(214_000, 264_000), 50_000, "2026-12-19")).toMatchObject({ dropsAfter: 264_000, differenceNow: 50_000, differenceAfter: 0, tone: "match" });
    expect(pncDayEffect(day(198_000, 198_000), 50_000, "2026-12-19")).toMatchObject({ differenceAfter: -50_000, tone: "warn" });
    expect(pncDayEffect(day(31_000, null), 50_000, "2026-12-18")).toMatchObject({ differenceAfter: null, tone: "wait" });
    expect(pncDayEffect(day(50_000, 50_000), 50_000, "2026-12-19", true)).toMatchObject({ dropsAfter: 50_000, differenceAfter: 0 });
  });
});

describe("a correction's PNC day", () => {
  const body = { expected_version: 1, occurred_at: "2026-01-01T12:00:00Z", category: "PNC Safe", amount: { currency: "USD", minor_units: "100" }, pnc_machine_id: null };
  it("is accepted only as a real date and only with PNC Safe", () => {
    expect(parseSafeDropCorrection({ ...body, pnc_day: "2026-01-02" })).toMatchObject({ pncDay: "2026-01-02" });
    expect(parseSafeDropCorrection(body)).not.toHaveProperty("pncDay");
    expect(parseSafeDropCorrection({ ...body, pnc_day: "2026-02-30" })).toBeNull();
    expect(parseSafeDropCorrection({ ...body, category: "Reg Safe", pnc_day: "2026-01-02" })).toBeNull();
  });
});
