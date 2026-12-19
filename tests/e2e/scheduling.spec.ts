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

test("READ_ONLY support renders no schedule mutations while scoped FULL support can mutate until revocation", async ({
  browser,
  request
}) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  const migrationUrl = process.env.TEST_MIGRATION_DATABASE_URL;
  if (databaseUrl === undefined || migrationUrl === undefined) throw new Error("Test database URLs are required.");
  const runtime = createDatabasePool(databaseUrl);
  const inspector = createDatabasePool(migrationUrl);
  const tenantId = randomUUID(), legalEntityId = randomUUID(), locationId = randomUUID();
  const ownerId = randomUUID();
  const emails = {
    readOnly: `e2e-schedule-read-only-${randomUUID()}@example.invalid`,
    full: `e2e-schedule-full-${randomUUID()}@example.invalid`
  };
  const grants = { readOnly: randomUUID(), full: randomUUID() };
  let subjectMembershipId: string;
  try {
    await createTenantFoundation(runtime, {
      tenantId, tenantName: "Synthetic support schedule tenant", legalEntityId,
      legalEntityName: "Synthetic support schedule entity", locationId,
      locationName: "Synthetic support schedule location", locationType: "gas_station",
      timezone: "America/New_York", currency: "USD", currencyPrecision: 2,
      pncWindowCutoff: "22:00:00", businessDayCutoff: "04:00:00"
    });
    await provisionIdentity(runtime, {
      id: ownerId, email: `support-schedule-owner-${randomUUID()}@example.invalid`,
      name: "Support schedule owner", emailVerified: true
    });
    const ownerMembershipId = await provisionTenantPrimaryOwner(runtime, tenantId, ownerId);
    const subjectUserId = await provisionIdentity(runtime, {
      email: `support-schedule-subject-${randomUUID()}@example.invalid`,
      name: "Support schedule subject", emailVerified: true
    });
    subjectMembershipId = await addTenantMembership(runtime, {
      tenantId, actorUserId: ownerId, subjectUserId, role: "employee", idempotencyKey: randomUUID()
    });
    await assignLocation(runtime, {
      tenantId, actorUserId: ownerId, membershipId: subjectMembershipId,
      locationId, role: "employee", activeFrom: "2020-01-01", idempotencyKey: randomUUID()
    });
    for (const [kind, email] of Object.entries(emails) as ["readOnly" | "full", string][]) {
      const publicActions = kind === "readOnly" ? ["view"] : ["view", "create", "edit", "cancel", "approve"];
      const publicFields = kind === "readOnly"
        ? ["schedule", "name", "location_type", "timezone", "currency"]
        : ["schedule", "operations.*", "name", "location_type", "timezone", "currency"];
      const recordTypes = ["scheduling", "locations"];
      const administratorId = await provisionIdentity(runtime, {
        email, name: `Synthetic ${kind} schedule support`, emailVerified: true
      });
      await inspector.query("INSERT INTO bm_auth.platform_administrators(user_id) VALUES($1)", [administratorId]);
      await inspector.query(
        `INSERT INTO bm.support_grants
           (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
            starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
            record_types,public_actions,public_fields,scope_contract_version)
         VALUES($1,$2,$3,$4,ARRAY[$5]::uuid[],bm.support_internal_features($9::text[]),
           bm.support_internal_actions($7::text[]),bm.support_internal_fields($8::text[]),
           statement_timestamp()-interval '1 minute',statement_timestamp()+interval '1 hour',
           'approved',$3,$6,statement_timestamp(),$9::text[],
           $7::text[],$8::text[],1)`,
        [tenantId, grants[kind], administratorId, kind === "readOnly" ? "READ_ONLY" : "FULL",
          locationId, ownerMembershipId, publicActions, publicFields, recordTypes]
      );
    }
  } finally {
    await runtime.end();
  }

  const readOnlyContext = await browser.newContext();
  const fullContext = await browser.newContext();
  const noNamesContext = await browser.newContext();
  try {
    const readOnlyPage = await readOnlyContext.newPage();
    await signInWithOtp(readOnlyPage, request, emails.readOnly);
    expect((await readOnlyPage.request.post("/api/v1/session/support-grant", {
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      data: { grantId: grants.readOnly }
    })).status()).toBe(200);
    await readOnlyPage.goto(`/schedule?location=${locationId}`);
    await expect(readOnlyPage.getByRole("heading", { name: "Schedule", exact: true })).toBeVisible();
    await expect(readOnlyPage.getByRole("heading", { name: "Shift Template" })).toHaveCount(0);
    await expect(readOnlyPage.getByRole("heading", { name: "Schedule Draft" })).toHaveCount(0);
    await expect(readOnlyPage.getByRole("heading", { name: "Temporary Coverage", exact: true })).toHaveCount(0);
    const readHeaders = { origin: "http://localhost:3100" };
    const readOnlyPeople = await readOnlyPage.request.get(`/api/v1/locations/${locationId}/discovery?kind=schedule_person&limit=25`, { headers: readHeaders });
    expect(readOnlyPeople.status()).toBe(200);
    expect((await readOnlyPeople.json()).items).toEqual(expect.arrayContaining([
      expect.objectContaining({ membership_id: subjectMembershipId })
    ]));
    expect((await readOnlyPage.request.get(`/api/v1/locations/${locationId}/shift-templates?limit=100`, { headers: readHeaders })).status()).toBe(200);
    for (const collection of ["shift-templates?limit=100", "discovery?kind=schedule_person&limit=25"]) {
      expect((await readOnlyPage.request.get(`/api/v1/locations/${foreignLocationId}/${collection}`,
        { headers: readHeaders })).status()).toBe(404);
    }
    const noNamesGrantId = randomUUID();
    await inspector.query(
      `INSERT INTO bm.support_grants
         (tenant_id,id,administrator_user_id,mode,locations,features,actions,fields,
          starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
          record_types,public_actions,public_fields,scope_contract_version)
       SELECT tenant_id,$3,administrator_user_id,mode,locations,features,actions,
         bm.support_internal_fields(array_remove(public_fields,'name')),
         starts_at,ends_at,status,requested_by_user_id,approved_by_membership_id,approved_at,
         record_types,public_actions,array_remove(public_fields,'name'),scope_contract_version
       FROM bm.support_grants WHERE tenant_id=$1 AND id=$2`, [tenantId, grants.readOnly, noNamesGrantId]
    );
    const noNamesPage = await noNamesContext.newPage();
    await signInWithOtp(noNamesPage, request, emails.readOnly);
    expect((await noNamesPage.request.post("/api/v1/session/support-grant", {
      headers: { ...readHeaders, "content-type": "application/json" }, data: { grantId: noNamesGrantId }
    })).status()).toBe(200);
    expect((await noNamesPage.request.get(`/api/v1/locations/${locationId}/discovery?kind=schedule_person&limit=25`,
      { headers: readHeaders })).status()).toBe(404);
    const date = new Date().toISOString().slice(0, 10);
    const deniedDraft = await readOnlyPage.request.post(`/api/v1/locations/${locationId}/schedules`, {
      headers: mutationHeaders(`read-only-draft-${randomUUID()}`),
      data: {
        from_date: date, through_date: date, timezone: "America/New_York",
        assignments: [{ subject_membership_id: subjectMembershipId,
          shift_template_id: randomUUID(), weekdays: [isoWeekday(date)] }]
      }
    });
    expect(deniedDraft.status()).toBe(404);
    const deniedCoverage = await readOnlyPage.request.post(`/api/v1/locations/${locationId}/coverage-grants`, {
      headers: mutationHeaders(`read-only-coverage-${randomUUID()}`),
      data: {
        subject_membership_id: subjectMembershipId,
        starts_at: `${date}T12:00:00Z`, ends_at: `${date}T13:00:00Z`,
        actions: ["view"], fields: ["operations.*"], notes: "Must be denied"
      }
    });
    expect(deniedCoverage.status()).toBe(403);

    const fullPage = await fullContext.newPage();
    await signInWithOtp(fullPage, request, emails.full);
    expect((await fullPage.request.post("/api/v1/session/support-grant", {
      headers: { origin: "http://localhost:3100", "content-type": "application/json" },
      data: { grantId: grants.full }
    })).status()).toBe(200);
    const fullReads = Promise.all([
      fullPage.waitForResponse(response => response.url().includes(`/api/v1/locations/${locationId}/shift-templates?`)),
      fullPage.waitForResponse(response => response.url().includes(`/api/v1/locations/${locationId}/discovery?kind=schedule_person`))
    ]);
    await fullPage.goto(`/schedule?location=${locationId}&builder=legacy`);
    for (const response of await fullReads) {
      expect(response.status(), response.url()).toBe(200);
    }
    await expect(fullPage.getByRole("heading", { name: "Shift Template" })).toBeVisible();
    await expect(fullPage.getByRole("heading", { name: "Schedule Draft" })).toBeVisible();
    await expect(fullPage.getByRole("heading", { name: "Temporary Coverage", exact: true })).toBeVisible();
    const createdTemplate = await fullPage.request.post(`/api/v1/locations/${locationId}/shift-templates`, {
      headers: mutationHeaders(`full-template-${randomUUID()}`),
      data: { name: "FULL support shift", local_start: "06:00", local_end: "14:00",
        end_day_offset: 0, grace_before_minutes: 30, grace_after_minutes: 60 }
    });
    expect(createdTemplate.status()).toBe(200);

    await inspector.query(
      `UPDATE bm.support_grants SET status='revoked',revoked_at=statement_timestamp(),
         revoked_by_user_id=$1,revoked_actor_kind='owner',version=version+1
       WHERE tenant_id=$2 AND id=$3`,
      [ownerId, tenantId, grants.full]
    );
    const deniedAfterRevocation = await fullPage.request.post(`/api/v1/locations/${locationId}/shift-templates`, {
      headers: mutationHeaders(`revoked-template-${randomUUID()}`),
      data: { name: "Revoked support shift", local_start: "06:00", local_end: "14:00",
        end_day_offset: 0, grace_before_minutes: 30, grace_after_minutes: 60 }
    });
    expect(deniedAfterRevocation.status()).toBe(401);
    expect((await fullPage.request.get(`/api/v1/locations/${locationId}/shift-templates?limit=100`, { headers: readHeaders })).status()).toBe(401);
    expect((await fullPage.request.get(`/api/v1/locations/${locationId}/discovery?kind=schedule_person&limit=25`, { headers: readHeaders })).status()).toBe(401);
    await fullPage.reload();
    await expect(fullPage).toHaveURL(/\/sign-in$/u);
  } finally {
    await Promise.all([readOnlyContext.close(), fullContext.close(), noNamesContext.close()]);
    await inspector.end();
  }
});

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

  const reviewedDraftResponse = await page.request.post(`/api/v1/locations/${locationId}/schedules`, {
    headers: mutationHeaders(`e2e-reviewed-draft-a-${randomUUID()}`),
    data: {
      from_date: date, through_date: nextDate, timezone: "America/New_York",
      assignments: [{ subject_membership_id: subjectMembershipId,
        shift_template_id: template.id, weekdays: scheduleWeekdays }]
    }
  });
  expect(reviewedDraftResponse.status()).toBe(200);
  const reviewedDraft = await reviewedDraftResponse.json() as { id: string; version: number };
  const reviewResponse = await page.request.get(
    `/api/v1/locations/${locationId}/schedules/${reviewedDraft.id}/replacement-impact`
  );
  expect(reviewResponse.status()).toBe(200);
  const reviewEvidence = await reviewResponse.json() as {
    reviewReceiptId: string; reviewExpiresAt: string; impacts: unknown[];
  };
  expect(reviewEvidence.reviewReceiptId).toMatch(/^[0-9a-f-]{36}$/u);
  expect(reviewEvidence.impacts).not.toHaveLength(0);
  const malformedReceipt = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${reviewedDraft.id}/publish`, {
      headers: mutationHeaders(`e2e-publish-malformed-receipt-${randomUUID()}`),
      data: { expected_version: reviewedDraft.version, review_receipt_id: "not-a-uuid" }
    }
  );
  expect(malformedReceipt.status()).toBe(400);
  const legacyAcknowledgment = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${reviewedDraft.id}/publish`, {
      headers: mutationHeaders(`e2e-publish-legacy-ack-${randomUUID()}`),
      data: {
        expected_version: reviewedDraft.version,
        reviewed_published_schedule_version: overridden.version,
        acknowledged_override_ids: []
      }
    }
  );
  expect(legacyAcknowledgment.status()).toBe(409);
  const otherDraftResponse = await page.request.post(`/api/v1/locations/${locationId}/schedules`, {
    headers: mutationHeaders(`e2e-reviewed-draft-b-${randomUUID()}`),
    data: {
      from_date: date, through_date: nextDate, timezone: "America/New_York",
      assignments: [{ subject_membership_id: subjectMembershipId,
        shift_template_id: template.id, weekdays: scheduleWeekdays.slice(0, 1) }]
    }
  });
  expect(otherDraftResponse.status()).toBe(200);
  const otherDraft = await otherDraftResponse.json() as { id: string; version: number };
  const crossDraftPublish = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${otherDraft.id}/publish`, {
      headers: mutationHeaders(`e2e-publish-cross-draft-${randomUUID()}`),
      data: { expected_version: otherDraft.version, review_receipt_id: reviewEvidence.reviewReceiptId }
    }
  );
  expect(crossDraftPublish.status()).toBe(409);
  const unchangedAfterDenials = await page.request.get(`/api/v1/locations/${locationId}/assignments?limit=100`);
  expect(unchangedAfterDenials.status()).toBe(200);
  expect(await unchangedAfterDenials.json()).toMatchObject({
    snapshot: { schedule_id: draft.id, version: overridden.version }
  });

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

  await page.goto(`/schedule?location=${locationId}&builder=legacy`);
  await expect(page.getByRole("heading", { name: "Schedule", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Change a shift", exact: true })).toBeVisible();
  // Owner, 18 Dec 2026: temporary coverage ("extra help") is on the Coverage tab.
  const sections = page.getByRole("navigation", { name: "Schedule sections" });
  await sections.getByRole("link", { name: "Coverage" }).click();
  await expect(page.getByRole("heading", { name: "Add extra help", exact: true })).toBeVisible();
  await sections.getByRole("link", { name: "Calendar" }).click();
  const conflictBaselineResponse = await page.request.get(`/api/v1/locations/${locationId}/assignments?limit=100`);
  expect(conflictBaselineResponse.status()).toBe(200);
  const conflictBaseline = await conflictBaselineResponse.json() as {
    items: { id: string; subject_membership_id: string; starts_at: string; ends_at: string; local_date: string }[];
    snapshot: { schedule_id: string; version: number };
  };
  const conflictTarget = conflictBaseline.items[0];
  if (conflictTarget === undefined) throw new Error("Conflict target missing.");
  await page.getByRole("button", { name: "Change a shift", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Change one shift", level: 1 })).toBeVisible();
  const shiftChange = page.getByRole("region", { name: "Change one published shift" });
  await shiftChange.getByLabel("Published assignment").selectOption(conflictTarget.id);
  await shiftChange.getByLabel("Explanatory note").fill("Synthetic UI conflict proposal retained");
  await page.getByRole("button", { name: "Review shift change" }).click();
  await expect(page.getByRole("heading", { name: "Confirm One-Shift Change" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Shift change confirmation" })
    .getByText("Synthetic UI conflict proposal retained", { exact: false })).toBeVisible();
  const concurrent = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${conflictBaseline.snapshot.schedule_id}/overrides`,
    {
      headers: mutationHeaders(`e2e-ui-conflict-${randomUUID()}`),
      data: {
        expected_version: conflictBaseline.snapshot.version,
        assignment_id: conflictTarget.id,
        starts_at: conflictTarget.starts_at,
        ends_at: conflictTarget.ends_at,
        subject_membership_id: conflictTarget.subject_membership_id,
        notes: "Concurrent authenticated replacement"
      }
    }
  );
  expect(concurrent.status()).toBe(200);
  await page.getByRole("button", { name: "Confirm shift change" }).click();
  await expect(page.getByText("The schedule changed concurrently.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Refresh current schedule" }).click();
  const recovered = page.getByRole("region", { name: "Change one published shift" });
  await recovered.getByLabel("Published assignment").selectOption({ index: 1 });
  await expect(recovered.getByLabel("Explanatory note")).toHaveValue("Synthetic UI conflict proposal retained");
  await recovered.getByRole("button", { name: "Review shift change" }).click();
  await expect(page.getByRole("heading", { name: "Confirm One-Shift Change" })).toBeVisible();
  await recovered.getByRole("button", { name: "Confirm shift change" }).click();
  await expect(page.getByText("This shift was changed by someone else, so the schedule was reloaded.")).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Review Replacement" }).click();
  await expect(page.getByRole("heading", { name: "Final Replacement Confirmation" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm And Create Draft" }).click();
  const overrideImpact = page.getByRole("region", { name: "Dated override impact review" });
  await expect(overrideImpact.getByRole("heading", { name: "Dated Override Impact" })).toBeVisible();
  await expect(overrideImpact.getByText("override superseded", { exact: false })).toBeVisible();
  await expect(overrideImpact.getByText("Override history is retained.").first()).toBeVisible();
  const publishReplacement = page.getByRole("button", { name: "Publish Current Draft" });
  await expect(publishReplacement).toBeDisabled();
  const weekdayNames = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
  const reviewedWeekday = weekdayNames[(scheduleWeekdays[0] ?? 1) - 1];
  if (reviewedWeekday === undefined) throw new Error("Reviewed weekday fixture missing.");
  await page.getByLabel(reviewedWeekday, { exact: true }).first().uncheck();
  await expect(overrideImpact).toHaveCount(0);
  await expect(publishReplacement).toBeDisabled();
  await page.getByRole("button", { name: "Review Replacement" }).click();
  await expect(page.getByRole("heading", { name: "Final Replacement Confirmation" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm And Create Draft" }).click();
  await expect(overrideImpact.getByRole("heading", { name: "Dated Override Impact" })).toBeVisible();
  const reviewedFormFromDate = await page.getByLabel("From date").inputValue();
  const reviewedFormThroughDate = await page.getByLabel("Through date").inputValue();
  const afterReviewBaselineResponse = await page.request.get(
    `/api/v1/locations/${locationId}/assignments?limit=100`
  );
  expect(afterReviewBaselineResponse.status()).toBe(200);
  const afterReviewBaseline = await afterReviewBaselineResponse.json() as {
    items: { id: string; subject_membership_id: string; starts_at: string; ends_at: string }[];
    snapshot: { schedule_id: string; version: number };
  };
  const afterReviewTarget = afterReviewBaseline.items[0];
  if (afterReviewTarget === undefined) throw new Error("Post-review override target missing.");
  const afterReviewOverride = await page.request.post(
    `/api/v1/locations/${locationId}/schedules/${afterReviewBaseline.snapshot.schedule_id}/overrides`, {
      headers: mutationHeaders(`e2e-post-review-override-${randomUUID()}`),
      data: {
        expected_version: afterReviewBaseline.snapshot.version,
        assignment_id: afterReviewTarget.id,
        starts_at: afterReviewTarget.starts_at,
        ends_at: afterReviewTarget.ends_at,
        subject_membership_id: afterReviewTarget.subject_membership_id,
        notes: "Concurrent change after publication review"
      }
    }
  );
  expect(afterReviewOverride.status()).toBe(200);
  await overrideImpact.getByLabel("I acknowledge the dated override results shown above.").check();
  await expect(publishReplacement).toBeEnabled();
  await publishReplacement.click();
  await expect(page.getByText("The published schedule changed after this draft was created.", { exact: false }))
    .toBeVisible();
  await expect(overrideImpact).toHaveCount(0);
  await expect(publishReplacement).toBeDisabled();
  await expect(page.getByLabel("From date")).toHaveValue(reviewedFormFromDate);
  await expect(page.getByLabel("Through date")).toHaveValue(reviewedFormThroughDate);
  await expect(page.getByLabel(reviewedWeekday, { exact: true }).first()).not.toBeChecked();
  await page.getByRole("button", { name: "Review Replacement" }).click();
  await expect(page.getByRole("heading", { name: "Final Replacement Confirmation" })).toBeVisible();
  await page.getByRole("button", { name: "Confirm And Create Draft" }).click();
  await expect(overrideImpact.getByRole("heading", { name: "Dated Override Impact" })).toBeVisible();
  await overrideImpact.getByLabel("I acknowledge the dated override results shown above.").check();
  await expect(publishReplacement).toBeEnabled();
  await publishReplacement.click();
  await expect(page.getByText("Schedule published. Assignment list refreshed.")).toBeVisible();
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
