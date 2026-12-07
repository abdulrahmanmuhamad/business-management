import { describe, expect, it } from "vitest";
import { parsePayoutCorrection, parsePayoutCreate, parseSafeDropCorrection, parseSafeDropCreate, payoutFieldProblems, safeDropFieldProblems } from "@bm/domain";
import { operationsFieldsError } from "../../apps/web/lib/operations-api";

// FX-02: a refused body says which of the person's own fields caused it. Acceptance stays with the strict parsers.
const now = Date.parse("2026-12-06T18:00:00Z");
const safeDrop = { occurred_at: "2026-12-06T12:00:00Z", shift_assignment_id: null, category: "Reg Safe", amount: { currency: "USD", minor_units: "12550" }, notes: "", evidence_ids: [] };
const payout = { occurred_at: "2026-12-06T12:00:00Z", shift_assignment_id: null, method: "Cash", purpose: "Vendor", amount: { currency: "USD", minor_units: "4000" }, invoice_number: "INV-1", other_name: "Corner Supply", notes: "" };

describe("Safe Drop field problems", () => {
  it("a valid body has none, and the parser accepts it", () => {
    expect(safeDropFieldProblems(safeDrop, now)).toEqual({});
    expect(parseSafeDropCreate(safeDrop)).not.toBeNull();
  });
  it.each([
    ["amount", { ...safeDrop, amount: { currency: "USD", minor_units: "0" } }, "Enter an amount greater than 0."],
    ["amount", { ...safeDrop, amount: { currency: "USD", minor_units: "12.50" } }, "Enter the amount in dollars and cents, for example 125.50."],
    ["amount", { ...safeDrop, amount: { currency: "USD", minor_units: "99999999999999999999" } }, "This amount is too large. Check the number."],
    ["occurred_at", { ...safeDrop, occurred_at: "not a time" }, "Enter a valid date and time."],
    ["category", { ...safeDrop, category: "Back office" }, "Choose where the money went."],
    ["notes", { ...safeDrop, notes: "x".repeat(4001) }, "Keep the notes to 4000 characters or fewer."],
    ["evidence_ids", { ...safeDrop, evidence_ids: ["a", "a"] }, "Attach the photo again."],
    ["pnc_machine_id", { ...safeDrop, pnc_machine_id: "7b0f3d7a-55a1-4c4e-9a3c-2d1f0f2b8c11" }, "A PNC machine applies only to the PNC safe."]
  ])("names %s, and the parser refuses the same body", (field, body, message) => {
    expect(safeDropFieldProblems(body, now)).toEqual({ [field]: message });
    expect(parseSafeDropCreate(body)).toBeNull();
  });
  it("a future time is named", () => {
    const future = { ...safeDrop, occurred_at: new Date(Date.now() + 86_400_000).toISOString() };
    expect(safeDropFieldProblems(future)).toEqual({ occurred_at: "The time cannot be in the future." });
    expect(parseSafeDropCreate(future)).toBeNull();
  });
  it("a correction that leaves a field out is not told to fill it", () => {
    const correction = { expected_version: 1, notes: "x".repeat(4001) };
    expect(safeDropFieldProblems(correction, now)).toEqual({ notes: "Keep the notes to 4000 characters or fewer." });
    expect(parseSafeDropCorrection(correction)).toBeNull();
  });
  it("a body no field explains (unknown keys, not an object) gets the general answer", () => {
    expect(safeDropFieldProblems({ ...safeDrop, surprise: 1 }, now)).toEqual({});
    expect(safeDropFieldProblems(null, now)).toEqual({});
    expect(safeDropFieldProblems([1], now)).toEqual({});
  });
});

describe("Payout field problems", () => {
  it("a valid body has none, and the parser accepts it", () => {
    expect(payoutFieldProblems(payout, now)).toEqual({});
    expect(parsePayoutCreate(payout)).not.toBeNull();
  });
  it.each([
    ["vendor_id", { ...payout, other_name: undefined }, "Choose a vendor or enter another payee's name."],
    ["vendor_id", { ...payout, vendor_id: "7b0f3d7a-55a1-4c4e-9a3c-2d1f0f2b8c11" }, "Choose a vendor or enter a name, not both."],
    ["invoice_number", { ...payout, invoice_number: undefined }, "Enter the invoice number."],
    ["check_number", { ...payout, check_number: "1001" }, "A check number applies only to a check payout."],
    ["method", { ...payout, method: "Card" }, "Choose Cash or Check."],
    ["purpose", { ...payout, purpose: "Gift" }, "Choose what the payout is for."],
    ["pay_subject_id", { ...payout, purpose: "Payroll", invoice_number: undefined, other_name: undefined }, "Choose who was paid."]
  ])("names %s, and the parser refuses the same body", (field, body, message) => {
    expect(payoutFieldProblems(body, now)).toEqual({ [field]: message });
    expect(parsePayoutCreate(body)).toBeNull();
  });
  it("never mentions people, amounts paid or permissions", () => {
    const all = Object.values(payoutFieldProblems({ purpose: "Payroll", method: "x", amount: { currency: "USD", minor_units: "0" } }, now)).join(" ");
    expect(all).not.toMatch(/permission|allowed|access|salary|wage|\$/iu);
  });
  it("a correction is not told to fill fields it leaves out", () => {
    const correction = { expected_version: 2, check_number: "x".repeat(81) };
    expect(Object.keys(payoutFieldProblems(correction, now))).toEqual(["check_number"]);
    expect(parsePayoutCorrection(correction)).toBeNull();
  });
});

describe("the refusal reply", () => {
  it("keeps code and status, adds fields, and words one field as its own message", async () => {
    const one = operationsFieldsError("INVALID_FIELDS", 422, "Payout fields are not valid.", { amount: "Enter an amount greater than 0." });
    expect(one.status).toBe(422);
    expect(await one.json()).toMatchObject({ code: "INVALID_FIELDS", message: "Enter an amount greater than 0.", fields: { amount: "Enter an amount greater than 0." } });
    const two = await operationsFieldsError("INVALID_REQUEST", 400, "Safe Drop input is invalid.", { amount: "a", notes: "b" }).json() as Record<string, unknown>;
    expect(two).toMatchObject({ code: "INVALID_REQUEST", message: "Check the highlighted fields.", fields: { amount: "a", notes: "b" } });
    const none = await operationsFieldsError("INVALID_REQUEST", 400, "Safe Drop input is invalid.", {}).json() as Record<string, unknown>;
    expect(none).toEqual({ code: "INVALID_REQUEST", request_id: expect.any(String), message: "Safe Drop input is invalid." });
  });
});
