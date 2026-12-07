import { describe, expect, it } from "vitest";
import { fieldMessage, fieldProblems } from "../../apps/web/lib/field-checks";
import { parseAdvanceCancellation, parseAdvanceCreate, parseManagerAdvanceCreate, parseRepaymentCreate, parseRepaymentReversal, payrollFieldProblems } from "../../apps/web/lib/payroll-api";

// FX-02 (7 Dec 2026): Pay and payroll refusals name the sender's own fields.
describe("field checks", () => {
  it("names each failing field and gives one message or a pointer", () => {
    const problems = fieldProblems({ a: "1", b: "x" }, { a: [(v) => v === "1", "A is wrong."], b: [(v) => v === "1", "B is wrong."] });
    expect(problems).toEqual({ b: "B is wrong." });
    expect(fieldMessage(problems)).toBe("B is wrong.");
    expect(fieldMessage({ a: "A", b: "B" })).toBe("Check the highlighted fields.");
  });
});

describe("payroll field problems", () => {
  it("advance requests name the amount, the date and the notes", () => {
    expect(payrollFieldProblems(parseAdvanceCreate, { requested_amount: { currency: "USD", minor_units: "0" }, requested_date: "2026-02-30", notes: "x".repeat(4001), employee_location_id: "x" }))
      .toEqual({ requested_amount: "Enter an amount above $0.00.", requested_date: "Enter a valid date.", notes: "Use 4,000 characters or fewer." });
    expect(payrollFieldProblems(parseManagerAdvanceCreate, { amount: { currency: "USD", minor_units: "abc" } })).toEqual({ amount: "Enter an amount above $0.00." });
  });
  it("repayments name the amount and the time; reversals and cancellations their text", () => {
    expect(payrollFieldProblems(parseRepaymentCreate, { amount: { currency: "USD", minor_units: "500" }, actual_repayment_at: "yesterday" }))
      .toEqual({ actual_repayment_at: "Enter a valid date and time." });
    expect(payrollFieldProblems(parseRepaymentReversal, { reason: " " })).toEqual({ reason: "Give a reason (up to 4,000 characters)." });
    expect(payrollFieldProblems(parseAdvanceCancellation, { expected_version: 1, notes: "ok" })).toEqual({});
  });
  it("a body that is not an object names nothing", () => {
    expect(payrollFieldProblems(parseAdvanceCreate, null)).toEqual({});
    expect(payrollFieldProblems(parseAdvanceCreate, [])).toEqual({});
  });
});
