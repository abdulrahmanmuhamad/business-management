import { afterEach, describe, expect, it } from "vitest";
import {
  businessDateForLocationLocal,
  formatInstantForLocationInput,
  locationLocalDateTimeToInstant
} from "../../apps/web/lib/location-local-time";

const originalTimezone = process.env.TZ;

afterEach(() => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
});

describe("authoritative location-local Operations timestamps", () => {
  it.each(["UTC", "America/Los_Angeles", "America/New_York"])(
    "ignores the browser/process timezone %s",
    (browserTimezone) => {
      process.env.TZ = browserTimezone;
      expect(locationLocalDateTimeToInstant("2026-09-30T05:00", "America/New_York"))
        .toEqual({ ok: true, instant: "2026-09-30T09:00:00.000Z", localDate: "2026-09-30" });
    }
  );

  it("uses the non-midnight cutoff without changing manual list-date selection", () => {
    expect(businessDateForLocationLocal("2026-09-30T03:59", "04:00:00")).toBe("2026-09-29");
    expect(businessDateForLocationLocal("2026-09-30T04:00", "04:00:00")).toBe("2026-09-30");
    expect(businessDateForLocationLocal("2026-09-30T05:00", "04:00:00")).toBe("2026-09-30");
  });

  it("supports overnight local times and formats stored instants back in the location timezone", () => {
    expect(locationLocalDateTimeToInstant("2026-10-01T01:30", "America/New_York"))
      .toMatchObject({ ok: true, instant: "2026-10-01T05:30:00.000Z" });
    expect(formatInstantForLocationInput("2026-10-01T05:30:00.000Z", "America/New_York"))
      .toBe("2026-10-01T01:30");
    expect(formatInstantForLocationInput("2026-10-01T05:30:00.000Z", "America/Los_Angeles"))
      .toBe("2026-09-30T22:30");
  });

  it("rejects nonexistent, ambiguous, malformed, invalid-zone, and out-of-bound values", () => {
    expect(locationLocalDateTimeToInstant("2026-03-08T02:30", "America/New_York"))
      .toEqual({ ok: false, reason: "nonexistent" });
    expect(locationLocalDateTimeToInstant("2026-11-01T01:30", "America/New_York"))
      .toEqual({ ok: false, reason: "ambiguous" });
    expect(locationLocalDateTimeToInstant("2026-02-30T12:00", "America/New_York"))
      .toEqual({ ok: false, reason: "malformed" });
    expect(locationLocalDateTimeToInstant("2026-09-30 05:00", "America/New_York"))
      .toEqual({ ok: false, reason: "malformed" });
    expect(locationLocalDateTimeToInstant("1899-12-31T23:59", "America/New_York"))
      .toEqual({ ok: false, reason: "malformed" });
    expect(locationLocalDateTimeToInstant("2026-09-30T05:00", "Not/A_Zone"))
      .toEqual({ ok: false, reason: "timezone" });
  });
});
