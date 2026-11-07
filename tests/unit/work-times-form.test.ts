import { describe, expect, it } from "vitest";
import { readWorkTimes } from "../../apps/web/lib/work-times-form";

const base = { starts_at: "2026-11-07T09:00", ends_at: "2026-11-07T17:00", break_starts_at: "", break_ends_at: "" };

describe("work times form", () => {
  it("accepts a valid interval with and without a break", () => {
    expect(readWorkTimes(base, "America/New_York")).toMatchObject({ ok: true, startsAt: "2026-11-07T14:00:00.000Z", breaks: [] });
    const withBreak = readWorkTimes({ ...base, break_starts_at: "2026-11-07T12:00", break_ends_at: "2026-11-07T12:30" }, "America/New_York");
    expect(withBreak).toMatchObject({ ok: true });
    if (withBreak.ok) expect(withBreak.breaks).toHaveLength(1);
  });
  it("names the field that is wrong", () => {
    expect(readWorkTimes({ ...base, starts_at: "" }, "UTC")).toEqual({ ok: false, errors: { starts_at: "Enter a date and time." } });
    expect(readWorkTimes({ ...base, ends_at: "2026-11-07T08:00" }, "UTC")).toEqual({ ok: false, errors: { ends_at: "The end must be after the start." } });
  });
  it("checks the break against the time worked", () => {
    expect(readWorkTimes({ ...base, break_starts_at: "2026-11-07T12:00" }, "UTC")).toMatchObject({ ok: false, errors: { break_ends_at: expect.stringContaining("break start") } });
    expect(readWorkTimes({ ...base, break_starts_at: "2026-11-07T12:30", break_ends_at: "2026-11-07T12:00" }, "UTC")).toMatchObject({ ok: false, errors: { break_ends_at: expect.stringContaining("after its start") } });
    expect(readWorkTimes({ ...base, break_starts_at: "2026-11-07T08:00", break_ends_at: "2026-11-07T08:30" }, "UTC")).toMatchObject({ ok: false, errors: { break_starts_at: expect.stringContaining("inside") } });
  });
  it("rejects times that do not exist or happen twice", () => {
    expect(readWorkTimes({ ...base, starts_at: "2026-03-08T02:30", ends_at: "2026-03-08T09:00" }, "America/New_York")).toMatchObject({ ok: false, errors: { starts_at: expect.stringContaining("does not exist") } });
    expect(readWorkTimes({ ...base, starts_at: "2026-11-01T01:30", ends_at: "2026-11-01T09:00" }, "America/New_York")).toMatchObject({ ok: false, errors: { starts_at: expect.stringContaining("twice") } });
  });
});
