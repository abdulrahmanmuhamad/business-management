import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import {
  addTenantMembership,
  assignLocation,
  createDatabasePool,
  createTenantFoundation,
  provisionIdentity,
  provisionTenantPrimaryOwner
} from "../../packages/database/dist/index.js";

const foreignLocationId = "00000000-0000-4000-8000-000000000813";

async function signInWithOtp(page: Page, request: APIRequestContext, email: string): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel("Email address").fill(email);
  await page.getByRole("button", { name: "Send one-time code" }).click();
  await expect(page.getByText("A one-time code was sent")).toBeVisible();
  const captured = await request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, {
    headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` }
  });
  expect(captured.status()).toBe(200);
  const payload = await captured.json() as { otp: string };
  await page.getByLabel("One-time code").fill(payload.otp);
  await page.getByRole("button", { name: "Verify and sign in" }).click();
  await expect(page).not.toHaveURL(/\/sign-in$/u);
}

function isoWeekday(date: string): number {
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
  return weekday === 0 ? 7 : weekday;
}

function shiftIsoDate(date: string, days: number): string {
  const shifted = new Date(`${date}T00:00:00Z`);
  shifted.setUTCDate(shifted.getUTCDate() + days);
  return shifted.toISOString().slice(0, 10);
}

function mutationHeaders(key: string) {
  return {
    origin: "http://localhost:3100",
    "content-type": "application/json",
    "idempotency-key": key
  };
}

test("owner completes the five-route BM-009 schedule API journey with non-disclosing isolation", async ({
  page,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
  const targetTenantId = randomUUID();
  const legalEntityId = randomUUID();
  const locationId = randomUUID();
  const ownerEmail = `e2e-schedule-owner-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  let subjectMembershipId: string;
  try {
    await createTenantFoundation(pool, {
      tenantId: targetTenantId,
      tenantName: "Synthetic scheduling browser tenant",
      legalEntityId,
      legalEntityName: "Synthetic scheduling browser entity",
      locationId,
      locationName: "Synthetic scheduling browser location",
      locationType: "gas_station",
      timezone: "America/New_York",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
    const ownerId = await provisionIdentity(pool, {
      email: ownerEmail,
      name: "Synthetic schedule owner",
      emailVerified: true
    });
    await provisionTenantPrimaryOwner(pool, targetTenantId, ownerId);
    const subjectUserId = await provisionIdentity(pool, {
      email: `e2e-schedule-${randomUUID()}@example.invalid`,
      name: "Synthetic schedule employee",
      emailVerified: true
    });
    subjectMembershipId = await addTenantMembership(pool, {
      tenantId: targetTenantId, actorUserId: ownerId, subjectUserId,
      role: "employee", idempotencyKey: randomUUID()
    });
    await assignLocation(pool, {
      tenantId: targetTenantId, actorUserId: ownerId, membershipId: subjectMembershipId,
      locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
  } finally {
    await pool.end();
  }

  await signInWithOtp(page, request, ownerEmail);
  const date = new Date().toISOString().slice(0, 10);
  const nextDate = shiftIsoDate(date, 1);
  const scheduleWeekdays = [isoWeekday(date), isoWeekday(nextDate)].toSorted((left, right) => left - right);
  const templateResponse = await page.request.post(`/api/v1/locations/${locationId}/shift-templates`, {
    headers: mutationHeaders(`e2e-template-${randomUUID()}`),
    data: {
      name: "Synthetic browser opening",
      local_start: "06:00",
      local_end: "14:00",
      end_day_offset: 0,
      grace_before_minutes: 17,
      grace_after_minutes: 43
    }
  });
  expect(templateResponse.status()).toBe(200);
  const template = await templateResponse.json() as { id: string; version: number; status: string };
  expect(template).toMatchObject({ version: 1, status: "accepted" });

  const draftResponse = await page.request.post(`/api/v1/locations/${locationId}/schedules`, {
    headers: mutationHeaders(`e2e-draft-${randomUUID()}`),
    data: {
      from_date: date,
      through_date: nextDate,
      timezone: "America/New_York",
      assignments: [{
        subject_membership_id: subjectMembershipId,
        shift_template_id: template.id,
        weekdays: scheduleWeekdays
      }]
    }
  });
  expect(draftResponse.status()).toBe(200);
  const draft = await draftResponse.json() as { id: string; version: number; state: string; assignments: unknown[] };
  expect(draft).toMatchObject({ version: 1, state: "draft", assignments: [] });

  const injection = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/publish`,
    {
      headers: mutationHeaders(`e2e-publish-injection-${randomUUID()}`),
      data: { expected_version: 1, responsibilities: ["operations"] }
    }
  );
  expect(injection.status()).toBe(400);
  expect(await injection.json()).toMatchObject({ code: "INVALID_REQUEST" });

  const publishResponse = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/publish`,
    { headers: mutationHeaders(`e2e-publish-${randomUUID()}`), data: { expected_version: 1 } }
  );
  expect(publishResponse.status()).toBe(200);
  const published = await publishResponse.json() as {
    id: string;
    version: number;
    state: string;
    assignments: { id: string; responsibilities: string[]; grace_before_minutes: number; grace_after_minutes: number }[];
  };
  expect(published).toMatchObject({ id: draft.id, version: 2, state: "published" });
  expect(published.assignments).toHaveLength(2);
  expect(published.assignments[0]).toMatchObject({
    responsibilities: [], grace_before_minutes: 17, grace_after_minutes: 43
  });

  const firstPageBeforeOverride = await page.request.get(
    `/api/v1/locations/${locationId}/assignments?limit=1`
  );
  expect(firstPageBeforeOverride.status()).toBe(200);
  const beforeOverridePage = await firstPageBeforeOverride.json() as {
    items: { id: string }[];
    next_cursor: string | null;
    snapshot: { schedule_id: string; version: number; from_date: string; through_date: string };
  };
  expect(beforeOverridePage.items).toHaveLength(1);
  expect(beforeOverridePage.next_cursor).not.toBeNull();
  expect(beforeOverridePage.snapshot).toMatchObject({
    schedule_id: draft.id, version: 2, from_date: date, through_date: nextDate
  });
  const scheduleRead = await page.request.get(`/api/v1/locations/${locationId}/schedules/${draft.id}`, {
    headers: { origin: "http://localhost:3100" }
  });
  expect(scheduleRead.status()).toBe(200);
  expect(await scheduleRead.json()).toMatchObject({
    id: draft.id, state: "published", patterns: [{
      subject_membership_id: subjectMembershipId,
      shift_template_id: template.id,
      weekdays: scheduleWeekdays
    }]
  });
  expect((await page.request.get(
    `/api/v1/locations/${foreignLocationId}/schedules/${draft.id}`,
    { headers: { origin: "http://localhost:3100" } }
  )).status()).toBe(404);
  const cursor = beforeOverridePage.next_cursor ?? "";
  const tamperedCursor = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
  const tampered = await page.request.get(
    `/api/v1/locations/${locationId}/assignments?limit=1&cursor=${encodeURIComponent(tamperedCursor)}`
  );
  expect(tampered.status()).toBe(400);
  expect(await tampered.json()).toMatchObject({ code: "INVALID_REQUEST" });

  const malformedStart = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    {
      headers: mutationHeaders(`e2e-override-malformed-start-${randomUUID()}`),
      data: {
        expected_version: published.version,
        assignment_id: published.assignments[0]?.id,
        starts_at: "not-a-date",
        ends_at: `${date}T20:00:00Z`,
        subject_membership_id: subjectMembershipId
      }
    }
  );
  expect(malformedStart.status()).toBe(400);
  const malformedEnd = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    {
      headers: mutationHeaders(`e2e-override-malformed-end-${randomUUID()}`),
      data: {
        expected_version: published.version,
        assignment_id: published.assignments[0]?.id,
        starts_at: `${date}T12:00:00Z`,
        ends_at: "2026-99-99T99:99:99Z",
        subject_membership_id: subjectMembershipId
      }
    }
  );
  expect(malformedEnd.status()).toBe(400);
  const semanticTime = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    {
      headers: mutationHeaders(`e2e-override-semantic-${randomUUID()}`),
      data: {
        expected_version: published.version,
        assignment_id: published.assignments[0]?.id,
        starts_at: `${date}T20:00:00Z`,
        ends_at: `${date}T12:00:00Z`,
        subject_membership_id: subjectMembershipId
      }
    }
  );
  expect(semanticTime.status()).toBe(422);

  const overrideKey = `e2e-override-${randomUUID()}`;
  const overrideBody = {
    expected_version: published.version,
    assignment_id: published.assignments[0]?.id,
    starts_at: `${date}T12:00:00Z`,
    ends_at: `${date}T20:00:00Z`,
    subject_membership_id: subjectMembershipId,
    notes: "Synthetic browser single-date change"
  };
  const overrideResponse = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    {
      headers: mutationHeaders(overrideKey),
      data: overrideBody
    }
  );
  expect(overrideResponse.status()).toBe(200);
  const overridden = await overrideResponse.json() as {
    version: number;
    assignments: { id: string; responsibilities: string[]; grace_before_minutes: number; grace_after_minutes: number }[];
  };
  expect(overridden.version).toBe(3);
  expect(overridden.assignments).toHaveLength(2);
  expect(overridden.assignments.every((assignment) => assignment.responsibilities.length === 0 &&
    assignment.grace_before_minutes === 17 && assignment.grace_after_minutes === 43)).toBe(true);
  expect(overridden.assignments.some((assignment) => assignment.id === published.assignments[0]?.id)).toBe(false);

  const replay = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    { headers: mutationHeaders(overrideKey), data: overrideBody }
  );
  expect(replay.status()).toBe(200);
  expect(await replay.json()).toEqual(overridden);
  const changedPayload = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    { headers: mutationHeaders(overrideKey), data: { ...overrideBody, ends_at: `${date}T21:00:00Z` } }
  );
  expect(changedPayload.status()).toBe(409);
  const newKeyStale = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    { headers: mutationHeaders(`e2e-override-stale-${randomUUID()}`), data: overrideBody }
  );
  expect(newKeyStale.status()).toBe(409);

  const changedSnapshot = await page.request.get(
    `/api/v1/locations/${locationId}/assignments?limit=1&cursor=${encodeURIComponent(cursor)}`
  );
  expect(changedSnapshot.status()).toBe(409);
  expect(await changedSnapshot.json()).toMatchObject({ code: "STATE_CONFLICT" });

  const assignmentsResponse = await page.request.get(`/api/v1/locations/${locationId}/assignments?limit=1`);
  expect(assignmentsResponse.status()).toBe(200);
  const assignmentsPage = await assignmentsResponse.json() as {
    items: { id: string; responsibilities: string[] }[];
    next_cursor: string | null;
  };
  expect(assignmentsPage.items).toHaveLength(1);
  expect(assignmentsPage.items[0]?.responsibilities).toEqual([]);
  expect(assignmentsPage.next_cursor).not.toBeNull();
  const assignmentsSecondResponse = await page.request.get(
    `/api/v1/locations/${locationId}/assignments?limit=2&cursor=${encodeURIComponent(assignmentsPage.next_cursor ?? "")}`
  );
  expect(assignmentsSecondResponse.status()).toBe(200);
  const assignmentsSecondPage = await assignmentsSecondResponse.json() as {
    items: { id: string }[];
    next_cursor: string | null;
  };
  expect(assignmentsSecondPage.items).toHaveLength(1);
  expect(assignmentsSecondPage.items[0]?.id).not.toBe(assignmentsPage.items[0]?.id);
  expect(assignmentsSecondPage.next_cursor).toBeNull();

  const crossLocation = await page.request.get(
    `/api/v1/locations/${foreignLocationId}/assignments?limit=1&cursor=${encodeURIComponent(assignmentsPage.next_cursor ?? "")}`
  );
  expect(crossLocation.status()).toBe(400);

  const foreign = await page.request.get(`/api/v1/locations/${foreignLocationId}/assignments?limit=1`);
  expect(foreign.status()).toBe(404);
  const foreignBody = JSON.stringify(await foreign.json());
  expect(foreignBody).not.toContain(foreignLocationId);
  expect(foreignBody).not.toContain(targetTenantId);

  await page.goto(`/schedule?location=${locationId}`);
  await expect(page.getByRole("heading", { name: "Schedules And Access Windows" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Temporary Coverage", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Change This Shift" }).first()).toBeVisible();
  await page.getByRole("button", { name: "Change This Shift" }).first().click();
  await expect(page.getByRole("heading", { name: "Change This Shift" })).toBeVisible();
  const shiftChange = page.getByRole("region", { name: "Change one published shift" });
  await expect(shiftChange.getByLabel(/Local start/u)).toHaveValue(/T/u);
  await shiftChange.getByLabel("Explanatory note").fill("Synthetic UI review without submission");
  await page.getByRole("button", { name: "Review Shift Change" }).click();
  await expect(page.getByRole("heading", { name: "Confirm One-Shift Change" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Shift change confirmation" })
    .getByText("Synthetic UI review without submission", { exact: false })).toBeVisible();
});

test("scheduling mutations enforce the 30-per-minute service-instance ceiling before parsing", async ({
  page,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  if (databaseUrl === undefined) throw new Error("TEST_DATABASE_URL is required.");
  const migrationDatabaseUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (migrationDatabaseUrl === undefined) throw new Error("TEST_MIGRATION_DATABASE_URL is required.");
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const ownerEmail = `e2e-schedule-rate-${randomUUID()}@example.invalid`;
  const pool = createDatabasePool(databaseUrl);
  try {
    await createTenantFoundation(pool, {
      tenantId,
      tenantName: "Synthetic scheduling rate-limit tenant",
      legalEntityId,
      legalEntityName: "Synthetic scheduling rate-limit entity",
      locationId,
      locationName: "Synthetic scheduling rate-limit location",
      locationType: "gas_station",
      timezone: "America/New_York",
      currency: "USD",
      currencyPrecision: 2,
      pncWindowCutoff: "22:00:00",
      businessDayCutoff: "04:00:00"
    });
    const ownerId = await provisionIdentity(pool, {
      email: ownerEmail,
      name: "Synthetic schedule rate-limit owner",
      emailVerified: true
    });
    await provisionTenantPrimaryOwner(pool, tenantId, ownerId);
    await signInWithOtp(page, request, ownerEmail);
    const seconds = new Date().getSeconds();
    if (seconds > 45) await page.waitForTimeout((61 - seconds) * 1000);
    const date = new Date().toISOString().slice(0, 10);
    const rejectedKeys = [randomUUID(), randomUUID(), randomUUID(), randomUUID()]
      .map((id) => `e2e-rate-limit-${id}`);
    const scheduleId = randomUUID();
    const cases = [
      {
        label: "template",
        url: `/api/v1/locations/${locationId}/shift-templates`,
        key: rejectedKeys[0] ?? "",
        data: {
          name: "Must not be created",
          local_start: "06:00",
          local_end: "14:00",
          end_day_offset: 0,
          grace_before_minutes: 30,
          grace_after_minutes: 60
        }
      },
      {
        label: "draft",
        url: `/api/v1/locations/${locationId}/schedules`,
        key: rejectedKeys[1] ?? "",
        data: {
          from_date: date,
          through_date: date,
          timezone: "America/New_York",
          assignments: [{
            subject_membership_id: randomUUID(),
            shift_template_id: randomUUID(),
            weekdays: [isoWeekday(date)]
          }]
        }
      },
      {
        label: "publish",
        url: `/api/v1/locations/${locationId}/schedules/${scheduleId}/publish`,
        key: rejectedKeys[2] ?? "",
        data: { expected_version: 1 }
      },
      {
        label: "override",
        url: `/api/v1/locations/${locationId}/schedules/${scheduleId}/overrides`,
        key: rejectedKeys[3] ?? "",
        data: {
          expected_version: 1,
          assignment_id: randomUUID(),
          starts_at: `${date}T12:00:00Z`,
          ends_at: `${date}T20:00:00Z`,
          subject_membership_id: randomUUID()
        }
      }
    ];
    for (const target of cases) {
      for (let attempt = 1; attempt <= 30; attempt += 1) {
        const response = await page.request.post(target.url, {
          headers: { origin: "http://localhost:3100", "content-type": "application/json" },
          data: {}
        });
        expect(response.status(), `${target.label} attempt ${attempt}`).toBe(400);
      }
      const rejected = await page.request.post(target.url, {
        headers: mutationHeaders(target.key),
        data: target.data
      });
      expect(rejected.status(), target.label).toBe(429);
      expect(Number(rejected.headers()["retry-after"]), target.label).toBeGreaterThan(0);
      expect(await rejected.json()).toMatchObject({ code: "RATE_LIMITED" });
    }
    const inspector = createDatabasePool(migrationDatabaseUrl);
    try {
      const residue = await inspector.query<{
        templates: number;
        drafts: number;
        schedules: number;
        overrides: number;
        reservations: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM bm.location_shift_templates
             WHERE tenant_id = $1 AND location_id = $2) AS templates,
           (SELECT count(*)::int FROM bm.schedule_draft_intents
             WHERE tenant_id = $1 AND location_id = $2) AS drafts,
           (SELECT count(*)::int FROM bm.schedule_versions
             WHERE tenant_id = $1 AND location_id = $2) AS schedules,
           (SELECT count(*)::int FROM bm.schedule_overrides
             WHERE tenant_id = $1 AND location_id = $2) AS overrides,
           (SELECT count(*)::int FROM bm.idempotency_records
             WHERE tenant_id = $1 AND idempotency_key = ANY($3::text[])) AS reservations`,
        [tenantId, locationId, rejectedKeys]
      );
      expect(residue.rows[0]).toEqual({
        templates: 0,
        drafts: 0,
        schedules: 0,
        overrides: 0,
        reservations: 0
      });
    } finally {
      await inspector.end();
    }
  } finally {
    await pool.end();
  }
});
