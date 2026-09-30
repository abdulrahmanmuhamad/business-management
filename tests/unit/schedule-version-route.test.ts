import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ authenticated: true }));
const database = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock("@bm/database", () => ({ getScheduleDraftIntent: database.get }));
vi.mock("../../apps/web/lib/api-security.js", () => ({
  requireSameOriginRead: () => true,
  uuidString: (value: string) => /^[0-9a-f-]{36}$/u.test(value) ? value : null
}));
vi.mock("../../apps/web/lib/server-context.js", () => ({
  authenticatedContext: async () => state.authenticated ? {
    session: { session: { id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } },
    policy: { tenantId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }
  } : null,
  policyPool: () => ({ mocked: true })
}));
vi.mock("../../apps/web/lib/scheduling-api.js", () => ({
  scheduleDatabaseError: () => Response.json({ code: "UNAVAILABLE" }, { status: 503 }),
  scheduleError: (code: string, status: number, message: string) => Response.json({ code, message }, { status }),
  schedulingSession: () => ({ sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" })
}));

import { GET } from "../../apps/web/app/api/v1/locations/[locationId]/schedules/[scheduleId]/route.js";

const locationId = "11111111-1111-4111-8111-111111111111";
const otherLocationId = "22222222-2222-4222-8222-222222222222";
const scheduleId = "33333333-3333-4333-8333-333333333333";

function requestLocation(requestedLocationId = locationId) {
  return GET(new Request(`http://localhost:3100/api/v1/locations/${requestedLocationId}/schedules/${scheduleId}`), {
    params: Promise.resolve({ locationId: requestedLocationId, scheduleId })
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.authenticated = true;
  database.get.mockResolvedValue({
    scheduleVersionId: scheduleId, locationId, version: 2, state: "published",
    fromDate: "2026-10-01", throughDate: "2026-10-07", timezone: "America/New_York",
    assignmentIntents: [{
      assignmentIntentId: "44444444-4444-4444-8444-444444444444",
      subjectMembershipId: "55555555-5555-4555-8555-555555555555",
      locationShiftTemplateId: "66666666-6666-4666-8666-666666666666",
      weekdays: [1, 3, 5],
      template: {
        name: "Opening", localStartTime: "08:00", localEndTime: "16:00", endDayOffset: 0,
        graceBeforeSeconds: 1800, graceAfterSeconds: 3600, version: 1
      }
    }]
  });
});

describe("schedule-version GET route", () => {
  it("returns the authorized recurrence projection needed for safe replacement", async () => {
    const response = await requestLocation();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      id: scheduleId, version: 2, state: "published", timezone: "America/New_York",
      patterns: [{ subject_membership_id: "55555555-5555-4555-8555-555555555555", weekdays: [1, 3, 5] }]
    });
  });

  it("fails closed for unauthenticated and cross-location reads", async () => {
    state.authenticated = false;
    expect((await requestLocation()).status).toBe(401);
    state.authenticated = true;
    expect((await requestLocation(otherLocationId)).status).toBe(404);
  });
});
