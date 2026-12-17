import { describe, expect, it } from "vitest";
import { readDayWorkTimes, readWorkTimes } from "../../apps/web/lib/work-times-form";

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

describe("day-based extra time form", () => {
  const day = { work_date: "2026-12-14", start_time: "19:00", end_time: "07:00", break_start_time: "", break_end_time: "" };
  it("rolls an overnight finish to the next day", () => {
    expect(readDayWorkTimes(day, "America/New_York")).toMatchObject({ ok: true, startsAt: "2026-12-15T00:00:00.000Z", endsAt: "2026-12-15T12:00:00.000Z", endsNextDay: true });
  });
  it("keeps a same-day interval on that day", () => {
    expect(readDayWorkTimes({ ...day, start_time: "15:00", end_time: "17:30" }, "UTC")).toMatchObject({ ok: true, startsAt: "2026-12-14T15:00:00.000Z", endsAt: "2026-12-14T17:30:00.000Z", endsNextDay: false });
  });
  it("places an after-midnight break on the next day", () => {
    const result = readDayWorkTimes({ ...day, break_start_time: "01:00", break_end_time: "01:30" }, "UTC");
    expect(result).toMatchObject({ ok: true, breaks: [{ starts_at: "2026-12-15T01:00:00.000Z", ends_at: "2026-12-15T01:30:00.000Z" }] });
  });
  it("names each missing field in plain words", () => {
    expect(readDayWorkTimes({ ...day, work_date: "", start_time: "" }, "UTC")).toMatchObject({ ok: false, errors: { work_date: expect.stringContaining("day"), start_time: expect.stringContaining("started") } });
    expect(readDayWorkTimes({ ...day, end_time: "19:00" }, "UTC")).toMatchObject({ ok: false, errors: { end_time: expect.stringContaining("different") } });
    expect(readDayWorkTimes({ ...day, break_start_time: "22:00" }, "UTC")).toMatchObject({ ok: false, errors: { break_end_time: expect.stringContaining("break end") } });
  });
  it("rejects a break outside the time worked", () => {
    expect(readDayWorkTimes({ ...day, start_time: "15:00", end_time: "17:00", break_start_time: "18:00", break_end_time: "18:30" }, "UTC")).toMatchObject({ ok: false, errors: { break_start_time: expect.stringContaining("inside") } });
  });
});
