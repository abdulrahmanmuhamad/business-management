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
      through_date: date,
      timezone: "America/New_York",
      assignments: [{
        subject_membership_id: subjectMembershipId,
        shift_template_id: template.id,
        weekdays: [isoWeekday(date)]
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
  expect(published.assignments).toHaveLength(1);
  expect(published.assignments[0]).toMatchObject({
    responsibilities: [], grace_before_minutes: 17, grace_after_minutes: 43
  });

  const overrideResponse = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${draft.id}/overrides`,
    {
      headers: mutationHeaders(`e2e-override-${randomUUID()}`),
      data: {
        expected_version: published.version,
        assignment_id: published.assignments[0]?.id,
        starts_at: `${date}T12:00:00Z`,
        ends_at: `${date}T20:00:00Z`,
        subject_membership_id: subjectMembershipId,
        notes: "Synthetic browser single-date change"
      }
    }
  );
  expect(overrideResponse.status()).toBe(200);
  const overridden = await overrideResponse.json() as {
    version: number;
    assignments: { id: string; responsibilities: string[]; grace_before_minutes: number; grace_after_minutes: number }[];
  };
  expect(overridden.version).toBe(3);
  expect(overridden.assignments).toHaveLength(1);
  expect(overridden.assignments[0]).toMatchObject({
    responsibilities: [], grace_before_minutes: 17, grace_after_minutes: 43
  });
  expect(overridden.assignments[0]?.id).not.toBe(published.assignments[0]?.id);

  const assignmentsResponse = await page.request.get(`/api/v1/locations/${locationId}/assignments?limit=1`);
  expect(assignmentsResponse.status()).toBe(200);
  expect(await assignmentsResponse.json()).toMatchObject({
    items: [{ id: overridden.assignments[0]?.id, responsibilities: [] }],
    next_cursor: null
  });

  const foreign = await page.request.get(`/api/v1/locations/${foreignLocationId}/assignments?limit=1`);
  expect(foreign.status()).toBe(404);
  const foreignBody = JSON.stringify(await foreign.json());
  expect(foreignBody).not.toContain(foreignLocationId);
  expect(foreignBody).not.toContain(targetTenantId);
});
