import { describe, expect, it } from "vitest";
import { isNotFutureInstant, parsePayoutCorrection } from "@bm/domain";
import { confirmLargeAmount, today } from "../../apps/web/app/module-client-utils";

describe("Phase 1 correctness", () => {
  it("uses the location calendar date, not UTC", () => {
    const instant = new Date("2026-11-03T02:30:00Z"); // 9:30 PM on Nov 2 in New York
    expect(today("America/New_York", instant)).toBe("2026-11-02");
    expect(today("Asia/Tokyo", instant)).toBe("2026-11-03");
  });

  it("refuses occurrence times more than 15 minutes in the future", () => {
    const now = Date.parse("2026-11-02T12:00:00Z");
    expect(isNotFutureInstant("2026-11-02T12:14:00Z", now)).toBe(true);
    expect(isNotFutureInstant("2026-11-02T12:16:00Z", now)).toBe(false);
  });

  it("only lets managers and owners confirm amounts above $2,000", async () => {
    expect(await confirmLargeAmount("200000", false)).toEqual({ ok: true });
    expect(await confirmLargeAmount("200001", false)).toMatchObject({ ok: false });
    const asked: string[] = [];
    expect(await confirmLargeAmount("200001", true, undefined, async (message) => { asked.push(message); return true; })).toEqual({ ok: true });
    expect(asked).toHaveLength(1);
    expect(await confirmLargeAmount("200001", true, undefined, async () => false)).toMatchObject({ ok: false });
    expect(await confirmLargeAmount("200001", true)).toMatchObject({ ok: false });
  });
});

describe("Phase 1b PNC original type", () => {
  const declaration = (media_type: string, purpose: string) => ({
    filename: "pnc.jpg", media_type, byte_size: 1000, sha256: "a".repeat(64), purpose
  });
  it("accepts only JPEG for PNC reports, but keeps other purposes unchanged", async () => {
    const { parseEvidenceIntake } = await import("@bm/domain");
    expect(parseEvidenceIntake(declaration("image/jpeg", "pnc_report")).mediaType).toBe("image/jpeg");
    expect(() => parseEvidenceIntake(declaration("image/png", "pnc_report"))).toThrow(/JPEG/u);
    expect(() => parseEvidenceIntake(declaration("application/pdf", "pnc_report"))).toThrow(/JPEG/u);
    expect(parseEvidenceIntake(declaration("image/png", "entry_attachment")).mediaType).toBe("image/png");
  });

  it("refuses a Payout correction stamped in the future", () => {
    const body = (occurred_at: string) => ({
      occurred_at, method: "Check", purpose: "Vendor", amount: { currency: "USD", minor_units: "5000" },
      vendor_id: "11111111-1111-4111-8111-111111111111", invoice_number: "INV-1", expected_version: 1
    });
    expect(parsePayoutCorrection(body(new Date(Date.now() + 3600000).toISOString()))).toBeNull();
    expect(parsePayoutCorrection(body(new Date(Date.now() - 3600000).toISOString()))).not.toBeNull();
  });
});
