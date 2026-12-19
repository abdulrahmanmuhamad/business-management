import { describe, expect, it } from "vitest";
import { composeMessage, errorFamily, guidanceFor, retryAfterSeconds, saveOutcome, shortReference } from "../../apps/web/app/api-errors";
import { ApiRequestError, ApiTransportError } from "../../apps/web/app/module-client-utils";

const reference = "5f0c2a9e-1b2c-4d3e-8f40-1234567890ab";

// FX-02 / UX-07: every failure family gets a safe next step; an uncertain save is never treated as refused.
describe("API error guidance", () => {
  it("classifies each failure family", () => {
    expect(errorFamily({ status: 0 })).toBe("transport");
    expect(errorFamily({ status: 422, code: "INVALID_FIELDS" })).toBe("invalid");
    expect(errorFamily({ status: 409, code: "STATE_CONFLICT" })).toBe("conflict");
    expect(errorFamily({ status: 409, code: "MONTH_CLOSED" })).toBe("closed_period");
    expect(errorFamily({ status: 401 })).toBe("signed_out");
    expect(errorFamily({ status: 403 })).toBe("forbidden");
    expect(errorFamily({ status: 404 })).toBe("forbidden");
    expect(errorFamily({ status: 429 })).toBe("rate_limited");
    expect(errorFamily({ status: 503 })).toBe("server");
  });
  it("keeps a possibly committed save apart from a definitive refusal", () => {
    expect(saveOutcome({ status: 0, method: "POST" })).toBe("unknown");
    expect(saveOutcome({ status: 502, method: "POST" })).toBe("unknown");
    expect(saveOutcome({ status: 409, method: "POST" })).toBe("refused");
    expect(saveOutcome({ status: 422, method: "PATCH" })).toBe("refused");
    expect(saveOutcome({ status: 0, method: "GET" })).toBe("not_a_save");
  });
  it("tells a lost save to retry the same entry, not to enter it again", () => {
    expect(guidanceFor({ status: 0, method: "POST" }).nextStep).toMatch(/may already be saved.*will not be saved twice/u);
  });
  it("offers sign-in for an ended sign-in, and respects Retry-After", () => {
    expect(guidanceFor({ status: 401 }).action).toEqual({ label: "Sign in", href: "/sign-in" });
    expect(guidanceFor({ status: 429, retryAfterSeconds: 30 })).toMatchObject({ retryAfterSeconds: 30, nextStep: "Too many requests at once. Try again in 30 seconds." });
    expect(retryAfterSeconds("5")).toBe(5);
    expect(retryAfterSeconds(new Date(10_000).toUTCString(), 0)).toBe(10);
    expect(retryAfterSeconds(null)).toBeUndefined();
  });
  it("keeps a conflict's proposal and says so", () => {
    expect(guidanceFor({ status: 409, code: "STATE_CONFLICT" }).nextStep).toMatch(/Your entry is still here/u);
  });
  it("leaves field and permission messages exactly as the server wrote them; adds the step and reference where support needs them", () => {
    expect(composeMessage("Amount is required.", { status: 422, code: "INVALID_FIELDS", method: "POST" }, reference)).toBe("Amount is required.");
    expect(composeMessage("This is not available to you.", { status: 403, method: "GET" }, reference)).toBe("This is not available to you.");
    expect(composeMessage("Pay is unavailable right now.", { status: 503, method: "POST" }, reference))
      .toBe("Pay is unavailable right now. The server could not confirm this save. Try again: the app sends the same entry again, so it will not be saved twice. Reference 5F0C2A9E.");
    expect(shortReference(reference)).toBe("5F0C2A9E");
  });
  it("keeps messages a person can act on plain: no reference on a conflict or a closed month (owner, 18 Dec 2026)", () => {
    const overlap = "Some of these hours are already recorded for that day, so they can't be added twice. Only the hours that aren't recorded yet can be sent or approved.";
    expect(composeMessage(overlap, { status: 409, code: "STATE_CONFLICT", method: "POST" }, reference)).toBe(overlap);
    expect(composeMessage("This month is closed.", { status: 409, code: "MONTH_CLOSED", method: "POST" }, reference)).not.toMatch(/Reference/u);
  });
  it("never puts technical detail into the message: only the server message, a fixed step and the reference", () => {
    const text = composeMessage("Request failed with 500.", { status: 500, method: "GET" }, reference);
    expect(text).not.toMatch(/select|insert|stack|at \w+ \(|postgres|sql/iu);
  });
});

describe("ApiRequestError stays compatible", () => {
  it("still works with the old two-argument constructor", () => {
    const error = new ApiRequestError("Nope", 409);
    expect(error).toBeInstanceOf(Error);
    expect([error.message, error.status, error.code, error.requestId]).toEqual(["Nope", 409, undefined, undefined]);
    expect(error.family).toBe("conflict");
  });
  it("keeps a lost answer a TypeError, so callers that treat ApiRequestError status < 500 as a refusal still see it as uncertain", () => {
    const lost = new ApiTransportError("Failed to fetch. No answer.", { requestId: reference, method: "PATCH", idempotencyKey: "k-1" });
    expect(lost).toBeInstanceOf(TypeError);
    expect(lost).not.toBeInstanceOf(ApiRequestError);
    expect([lost.status, lost.outcome, lost.family, lost.requestId, lost.details.idempotencyKey]).toEqual([0, "unknown", "transport", reference, "k-1"]);
  });
  it("carries the attempt reference, code and save outcome when given", () => {
    const error = new ApiRequestError("No answer from the server.", 0, { requestId: reference, method: "POST", idempotencyKey: "cash-1" });
    expect(error.outcome).toBe("unknown");
    expect(error.details.idempotencyKey).toBe("cash-1");
  });
});
