import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext } from "@playwright/test";
import {
  createScheduleVersion, publishScheduleVersion, createTimeLog, submitUnscheduledWork,
  revokePermission, getWeeklyWorkforceComparison, reviewUnscheduledWork, correctTimeLog,
  createTemporaryCoverageGrantForSubject, applyScheduleOverride
} from "../../packages/database/dist/index.js";
import {
  actorContext, createHttpTenant, createTenantActor, createSupportActor,
  grantPermission, inspectionPool, runtimePool, mutationHeaders
} from "./bm013-http-helpers.js";
import { encodeWeeklyWorkforceCursor, parseWeeklyWorkforceCursor } from "../../apps/web/lib/workforce-api.js";

const origin = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
const safe = (value: unknown) => expect(JSON.stringify(value)).not.toMatch(/"(?:notes|reason|hourly_rate|pay_subject_id|original_author_id|storage_key|support_grant_id|head_fence|next_key)":/u);

for (const width of [1280, 390]) test(`R1 opened weekly detail survives delayed authenticated hydration at ${width}`, async ({ browser }) => {
  const f = await fixture(`r1-hydration-${width}`);
  const context = await actorContext(browser, f.manager, "Pacific/Honolulu");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 844 });
    // Hold request ordering, then continue the real browser request unchanged.
    // Authentication, origin checks and PostgreSQL reads remain exercised.
    await page.route("**/api/v1/me/employee-locations?limit=100", async route => {
      await gate;
      await route.continue();
    });
    await page.goto(`/workforce?location=${f.locationId}&workforce_week=2026-10-05&workforce_status=recorded`);
    const weekly = page.getByTestId("weekly-workforce");
    await expect(weekly.getByRole("listitem")).toHaveCount(1);
    await weekly.getByRole("button", { name: "Open time log", exact: true }).click();
    const heading = page.getByRole("heading", { name: "Time Log", exact: true });
    await expect(heading).toBeVisible();
    const hydration = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/me/employee-locations");
    release();
    expect((await hydration).status()).toBe(200);
    await expect(page.getByText("Loading workforce records...", { exact: true })).toHaveCount(0);
    await expect(heading).toBeVisible();
    await expect(page.locator("section.record-detail")).toContainText(`private-notes-r1-hydration-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    release();
    const cleanup = await Promise.allSettled([context.close(), f.pool.end(), f.inspector.end()]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), "R1 hydration cleanup failed.");
  }
});

for (const width of [1280, 390]) test(`R1 opened Operations detail survives delayed authenticated refresh at ${width}`, async ({ browser }) => {
  const f = await fixture(`r1-operations-refresh-${width}`);
  const context = await actorContext(browser, f.target.owner);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const create = async (minorUnits: string) => {
      const response = await context.request.post(`/api/v1/locations/${f.locationId}/safe-drops`, {
        headers: mutationHeaders(randomUUID()),
        data: { occurred_at: new Date().toISOString(), shift_assignment_id: null, category: "Reg Safe",
          amount: { currency: "USD", minor_units: minorUnits }, pnc_machine_id: null, notes: `private-refresh-${width}` }
      });
      expect(response.status(), await response.text()).toBe(201);
    };
    await create("322");
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`/operations?location=${f.locationId}`);
    const panel = page.locator("section.record-panel").filter({ has: page.getByRole("heading", { name: "Safe Drops", exact: true }) });
    const row = panel.getByRole("button").filter({ hasText: "USD 3.22" });
    await expect(row).toBeVisible();
    await create("444");
    await page.route(`**/api/v1/locations/${f.locationId}/safe-drops?*`, async route => {
      await gate;
      await route.continue();
    });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(page.getByText("Loading operations records...", { exact: true })).toBeVisible();
    await row.click();
    const heading = page.getByRole("heading", { name: "Safe Drop", exact: true });
    await expect(heading).toBeVisible();
    await expect(page.locator(".revision-item")).toHaveCount(1);
    release();
    // The new row proves the refreshed list has rendered, without a timed wait.
    await expect(panel.getByRole("button").filter({ hasText: "USD 4.44" })).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(page.locator("section.record-detail")).toContainText(`private-refresh-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    release();
    const cleanup = await Promise.allSettled([context.close(), f.pool.end(), f.inspector.end()]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), "R1 Operations refresh cleanup failed.");
  }
});

for (const width of [1280, 390]) test(`R1 verified POS evidence survives delayed authenticated assignment hydration at ${width}`, async ({ browser }) => {
  const f = await fixture(`r1-pos-hydration-${width}`);
  const context = await actorContext(browser, f.target.owner);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const page = await context.newPage();
    await page.setViewportSize({ width, height: 844 });
    await page.route(`**/api/v1/locations/${f.locationId}/assignments?limit=100`, async route => {
      await gate;
      await route.continue();
    });
    await page.goto(`/pos?location=${f.locationId}`);
    const upload = page.locator("form").filter({ has: page.getByRole("heading", { name: "Evidence Upload", exact: true }) });
    await upload.getByLabel("POS report file").setInputFiles({
      name: "hydration-regression.csv", mimeType: "text/csv", buffer: Buffer.from("category,amount\ngross,100.00\n")
    });
    await upload.getByRole("button", { name: "Upload Evidence", exact: true }).click();
    await expect(page.getByText("Evidence content uploaded and queued for verification.", { exact: false })).toBeVisible();
    await expect.poll(async () => {
      await upload.getByRole("button", { name: "Refresh Evidence Status", exact: true }).click();
      return page.locator("p.module-message[role=status]").textContent();
    }).toContain("Evidence status is clean.");
    release();
    await expect(page.getByLabel("Responsible assignment").locator("option")).toHaveCount(29);
    await expect(upload.getByRole("button", { name: "Refresh Evidence Status", exact: true })).toBeEnabled();
    const report = page.locator("form").filter({ has: page.getByRole("heading", { name: "Submit POS Report", exact: true }) });
    await report.getByLabel("Override note").fill("Synthetic authenticated hydration regression");
    const receipt = page.waitForResponse(response => response.request().method() === "POST"
      && new URL(response.url()).pathname === `/api/v1/locations/${f.locationId}/pos-reports`);
    await report.getByRole("button", { name: "Submit Receipt", exact: true }).click();
    expect((await receipt).status()).toBe(201);
    await expect(page.getByRole("heading", { name: "Current POS Report", exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    release();
    const cleanup = await Promise.allSettled([context.close(), f.pool.end(), f.inspector.end()]);
    const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length > 0) throw new AggregateError(failures.map(result => result.reason), "R1 POS hydration cleanup failed.");
  }
});

async function fixture(label: string) {
  const pool = runtimePool(), inspector = inspectionPool();
  const target = await createHttpTenant(pool, label), locationId = target.locations[0];
  const employee = await createTenantActor(pool, target, "employee", [locationId], `${label}-employee`);
  const coworker = await createTenantActor(pool, target, "employee", [locationId], `${label}-coworker`);
  const manager = await createTenantActor(pool, target, "manager", [locationId], `${label}-manager`);
  await grantPermission(pool, target, manager, locationId, "operations", ["view"], ["operations.*"]);
  const scheduleGrant = await grantPermission(pool, target, manager, locationId, "schedules", ["view"], ["schedule"]);
  const employeeLocationId = employee.employeeLocationIds[0];
  if (!employeeLocationId) throw new Error("R1 employee relationship missing");
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label, idempotencyKey: randomUUID() });
  const assignments = [];
  for (let day = 5; day <= 11; day += 1) {
    const date = `2026-10-${day.toString().padStart(2, "0")}`;
    for (const hour of [0, 4, 8, 12]) {
      const start = `${date}T${hour.toString().padStart(2, "0")}:00:00`, end = `${date}T${(hour + 4).toString().padStart(2, "0")}:00:00`;
      assignments.push({ employeeLocationId, localDate: date, localStartAt: start, localEndAt: end, resolvedStartAt: `${start}Z`, resolvedEndAt: `${end}Z`, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false });
    }
  }
  const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version, assignments, idempotencyKey: randomUUID() });
  const log = await createTimeLog(pool, { sessionId: target.owner.sessionId, locationId, employeeLocationId, shiftAssignmentId: published.assignmentIds[0] ?? "", startsAt: "2026-10-05T00:15:00Z", endsAt: "2026-10-05T03:45:00Z", breaks: [], notes: `private-notes-${label}`, idempotencyKey: randomUUID() });
  const request = await submitUnscheduledWork(pool, { sessionId: employee.sessionId, employeeLocationId, startsAt: "2026-10-08T18:00:00Z", endsAt: "2026-10-08T19:00:00Z", breaks: [], reason: `private-reason-${label}`, idempotencyKey: randomUUID() });
  return { pool, inspector, target, locationId, employee, coworker, manager, scheduleGrant, employeeLocationId, published, log, request };
}

test("R1 authenticated HTTP privacy and nondisclosing authorization matrix", async ({ browser }) => {
  const f = await fixture("r1-http-matrix"), contexts: BrowserContext[] = [];
  try {
    const ordinary = await createTenantActor(f.pool, f.target, "manager", [f.locationId], "r1-ordinary");
    const partner = await createTenantActor(f.pool, f.target, "partner", [], "r1-partner");
    await grantPermission(f.pool, f.target, partner, f.locationId, "operations", ["view"], ["operations.*"]);
    await grantPermission(f.pool, f.target, partner, f.locationId, "schedules", ["view"], ["schedule"]);
    const supportScope = { recordTypes: ["operations", "scheduling"] as const, fields: ["operations.*", "schedule"] };
    const readOnly = await createSupportActor(f.pool, f.inspector, f.target, { label: "r1-read-only", mode: "READ_ONLY", ...supportScope });
    const full = await createSupportActor(f.pool, f.inspector, f.target, { label: "r1-full", mode: "FULL", ...supportScope });
    const expired = await createSupportActor(f.pool, f.inspector, f.target, { label: "r1-expired", mode: "FULL", expires: "past", ...supportScope });
    const revoked = await createSupportActor(f.pool, f.inspector, f.target, { label: "r1-revoked", mode: "FULL", status: "revoked", ...supportScope });
    const admin = await createSupportActor(f.pool, f.inspector, f.target, { label: "r1-admin" });
    const cases = [
      [f.target.owner, 200], [partner, 200], [f.manager, 200], [readOnly, 200], [full, 200],
      [ordinary, 404], [f.employee, 404], [admin, 404], [expired, 401], [revoked, 401]
    ] as const;
    const url = `/api/v1/locations/${f.locationId}/workforce-week?week=2026-10-05&limit=1`;
    for (const [actor, status] of cases) {
      const context = await actorContext(browser, actor); contexts.push(context);
      const response = await context.request.get(url, { headers: origin });
      expect(response.status()).toBe(status);
      const value = await response.json() as { items?: unknown[]; summary?: { row_count: number }; next_cursor?: string };
      if (status === 200) {
        expect(value.summary?.row_count).toBe(29); expect(value.items).toHaveLength(1); safe(value);
        const database = await getWeeklyWorkforceComparison(f.pool, { sessionId: actor.sessionId, ...("supportGrantId" in actor && actor.supportGrantId ? { supportGrantId: actor.supportGrantId } : {}), locationId: f.locationId, weekStart: "2026-10-05", subjectSelf: false, limit: 1 });
        expect(value.items).toEqual(database?.items);
      } else expect(value).toEqual({ code: status === 401 ? "UNAUTHENTICATED" : "NOT_FOUND", message: expect.any(String), request_id: expect.any(String) });
      if (actor === readOnly) {
        const denied = await context.request.post(`/api/v1/locations/${f.locationId}/time-logs`, { headers: mutationHeaders(), data: { employee_location_id: f.employeeLocationId, shift_assignment_id: f.published.assignmentIds[1], starts_at: "2026-10-05T04:00:00Z", ends_at: "2026-10-05T05:00:00Z", breaks: [], notes: "denied" } });
        expect(denied.status()).toBe(403);
      }
    }
    const managerContext = await actorContext(browser, f.manager); contexts.push(managerContext);
    const foreign = await createHttpTenant(f.pool, "r1-http-foreign");
    for (const location of [f.target.locations[1], foreign.locations[0]]) {
      const denied = await managerContext.request.get(`/api/v1/locations/${location}/workforce-week?week=2026-10-05`, { headers: origin });
      expect(denied.status()).toBe(404); expect(await denied.json()).not.toHaveProperty("next_cursor");
    }
    const employeeContext = await actorContext(browser, f.employee); contexts.push(employeeContext);
    const self = await employeeContext.request.get(`/api/v1/me/workforce-week?location_id=${f.locationId}&week=2026-10-05`, { headers: origin });
    expect(self.status()).toBe(200); safe(await self.json());
    for (const forged of [`employee_location_id=${f.coworker.employeeLocationIds[0]}`, `membership_id=${f.coworker.membershipId}`, "role=primary_owner"]) {
      const denied = await employeeContext.request.get(`/api/v1/me/workforce-week?location_id=${f.locationId}&week=2026-10-05&${forged}`, { headers: origin });
      expect(denied.status()).toBe(forged.startsWith("employee_location_id=") ? 404 : 400); expect(await denied.json()).not.toHaveProperty("items");
    }
    const first = await managerContext.request.get(url, { headers: origin }), page = await first.json() as { next_cursor: string };
    await revokePermission(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, grantId: f.scheduleGrant, expectedVersion: 1, idempotencyKey: randomUUID() });
    const later = await managerContext.request.get(`${url}&cursor=${encodeURIComponent(page.next_cursor)}`, { headers: origin });
    expect(later.status()).toBe(404); expect(await later.json()).not.toHaveProperty("summary");
  } finally { await Promise.all(contexts.map(context => context.close())); await f.pool.end(); await f.inspector.end(); }
});

test("R1 authenticated cursor expiry, bindings, traversal and real data-fence conflicts", async ({ browser }) => {
  const f = await fixture("r1-http-cursors"), context = await actorContext(browser, f.target.owner);
  try {
    const base = `/api/v1/locations/${f.locationId}/workforce-week?week=2026-10-05&limit=5`;
    const firstResponse = await context.request.get(base, { headers: origin });
    expect(firstResponse.status()).toBe(200);
    const first = await firstResponse.json() as { next_cursor: string; items: { row_id: string }[]; summary: unknown };
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret) throw new Error("Cursor secret missing");
    const scope = { mode: "management" as const, actorUserId: f.target.owner.userId, sessionId: f.target.owner.sessionId, tenantId: f.target.tenantId, supportGrantId: null, locationId: f.locationId, weekStart: "2026-10-05", employeeLocationId: null, statuses: [], limit: 5 };
    const decoded = parseWeeklyWorkforceCursor(first.next_cursor, secret, scope);
    if (!decoded) throw new Error("Authenticated unexpired cursor missing");
    const invalidSnapshot = encodeWeeklyWorkforceCursor(secret, scope, { ...decoded.state, headFence: "0".repeat(64) });
    const snapshotFailure = await context.request.get(`${base}&cursor=${encodeURIComponent(invalidSnapshot)}`, { headers: origin });
    expect(snapshotFailure.status()).toBe(409);
    expect(await snapshotFailure.json()).toEqual({ code: "STATE_CONFLICT", message: expect.any(String), request_id: expect.any(String) });
    const collectionFailure = await context.request.get(`/api/v1/locations/${f.locationId}/time-logs?limit=5&cursor=${encodeURIComponent(first.next_cursor)}`, { headers: origin });
    expect(collectionFailure.status()).toBe(400);
    expect(await collectionFailure.json()).not.toHaveProperty("items");
    const otherActor = await actorContext(browser, f.manager);
    try {
      const actorFailure = await otherActor.request.get(`${base}&cursor=${encodeURIComponent(first.next_cursor)}`, { headers: origin });
      expect(actorFailure.status()).toBe(400);
      expect(await actorFailure.json()).not.toHaveProperty("next_cursor");
    } finally { await otherActor.close(); }
    const badTokens = [encodeWeeklyWorkforceCursor(secret, scope, { ...decoded.state, asOf: new Date(Date.now() - 900_001).toISOString() })];
    for (const part of [1, 2, 3]) {
      const segments = first.next_cursor.split("."), bytes = Buffer.from(segments[part] ?? "", "base64url");
      bytes[0] = (bytes[0] ?? 0) ^ 1; segments[part] = bytes.toString("base64url"); badTokens.push(segments.join("."));
    }
    for (const token of badTokens) {
      const rejected = await context.request.get(`${base}&cursor=${encodeURIComponent(token)}`, { headers: origin });
      expect(rejected.status()).toBe(400); expect(await rejected.json()).toEqual({ code: "INVALID_REQUEST", message: expect.any(String), request_id: expect.any(String) });
    }
    for (const changed of [base.replace("limit=5", "limit=10"), base.replace("2026-10-05", "2026-10-12"), `${base}&status=recorded`, `${base}&employee_location_id=${f.employeeLocationId}`]) {
      const rejected = await context.request.get(`${changed}&cursor=${encodeURIComponent(first.next_cursor)}`, { headers: origin });
      expect(rejected.status()).toBe(400); expect(await rejected.json()).not.toHaveProperty("next_cursor");
    }
    const ids = first.items.map(item => item.row_id); let cursor: string | null = first.next_cursor;
    while (cursor) {
      const response = await context.request.get(`${base}&cursor=${encodeURIComponent(cursor)}`, { headers: origin });
      expect(response.status()).toBe(200);
      const page = await response.json() as { next_cursor: string | null; items: { row_id: string }[]; summary: unknown };
      expect(page.items.length).toBeLessThanOrEqual(5); expect(page.summary).toEqual(first.summary); ids.push(...page.items.map(item => item.row_id)); cursor = page.next_cursor;
    }
    expect(ids).toHaveLength(29); expect(new Set(ids).size).toBe(29);
    for (const mutate of [
      () => correctTimeLog(f.pool, { sessionId: f.target.owner.sessionId, locationId: f.locationId, timeLogId: f.log.id, expectedVersion: 1, startsAt: "2026-10-05T00:30:00Z", endsAt: "2026-10-05T03:45:00Z", breaks: [], notes: "private-correction", idempotencyKey: randomUUID() }),
      () => createTemporaryCoverageGrantForSubject(f.pool, { sessionId: f.target.owner.sessionId, locationId: f.locationId, subjectMembershipId: f.employee.membershipId ?? "", startsAt: "2026-10-09T18:00:00Z", endsAt: "2026-10-09T19:00:00Z", actions: ["create"], fields: ["operations.*"], reason: "private-coverage", idempotencyKey: randomUUID() }),
      () => reviewUnscheduledWork(f.pool, { sessionId: f.target.owner.sessionId, exceptionId: f.request.id, expectedVersion: f.request.version, decision: "approve", notes: "private-review", idempotencyKey: randomUUID() })
    ]) {
      const fresh = await context.request.get(base, { headers: origin }), page = await fresh.json() as { next_cursor: string };
      await mutate();
      const conflict = await context.request.get(`${base}&cursor=${encodeURIComponent(page.next_cursor)}`, { headers: origin });
      expect(conflict.status()).toBe(409); expect(await conflict.json()).toEqual({ code: "STATE_CONFLICT", message: expect.any(String), request_id: expect.any(String) });
    }
    const fresh = await context.request.get(base, { headers: origin }), old = await fresh.json() as { next_cursor: string };
    const override = await applyScheduleOverride(f.pool, {
      sessionId: f.target.owner.sessionId, targetAssignmentId: f.published.assignmentIds[0] ?? "",
      expectedTargetVersion: 1, expectedScheduleVersion: f.published.version,
      replacement: { employeeLocationId: f.employeeLocationId, localStartAt: "2026-10-05T00:00:00",
        localEndAt: "2026-10-05T03:30:00", resolvedStartAt: "2026-10-05T00:00:00Z", resolvedEndAt: "2026-10-05T03:30:00Z",
        startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false },
      reason: "private-override", idempotencyKey: randomUUID()
    });
    expect(override.resultingAssignmentId).toEqual(expect.any(String));
    const conflict = await context.request.get(`${base}&cursor=${encodeURIComponent(old.next_cursor)}`, { headers: origin });
    expect(conflict.status()).toBe(409);
    expect(await conflict.json()).not.toHaveProperty("items");
    const effective = await context.request.get(base, { headers: origin });
    expect(effective.status()).toBe(200);
    const effectiveValue = await effective.json() as { items: { statuses: string[] }[] };
    expect(effectiveValue.items.some(item => item.statuses.includes("plan_context_changed"))).toBe(true);
  } finally { await context.close(); await f.pool.end(); await f.inspector.end(); }
});

for (const width of [1280, 390]) test(`R1 delegated-manager and employee weekly journey at ${width} with a different browser timezone`, async ({ browser }) => {
  const f = await fixture(`r1-browser-${width}`), context = await actorContext(browser, f.manager, "Pacific/Honolulu"), employeeContext = await actorContext(browser, f.employee, "Pacific/Honolulu");
  try {
    const page = await context.newPage(); await page.setViewportSize({ width, height: 844 });
    await page.goto(`/workforce?location=${f.locationId}&workforce_week=2026-10-05`);
    const weekly = page.getByTestId("weekly-workforce");
    await expect(weekly.getByText("Complete totals for 29 filtered rows", { exact: false })).toBeVisible();
    await expect(weekly.getByRole("listitem")).toHaveCount(25);
    await expect(weekly.getByText("UTC", { exact: false }).first()).toBeVisible();
    await expect(weekly.getByText("private-notes", { exact: false })).toHaveCount(0);
    await expect(weekly.getByText("private-reason", { exact: false })).toHaveCount(0);
    const summary = await weekly.locator('dl[aria-label="Complete filtered weekly totals"]').innerText();
    await createTemporaryCoverageGrantForSubject(f.pool, {
      sessionId: f.target.owner.sessionId, locationId: f.locationId, subjectMembershipId: f.employee.membershipId ?? "",
      startsAt: "2026-10-10T18:00:00Z", endsAt: "2026-10-10T19:00:00Z", actions: ["create"], fields: ["operations.*"],
      reason: "private-browser-snapshot-change", idempotencyKey: randomUUID()
    });
    await weekly.getByRole("button", { name: "Load more rows" }).click();
    await expect(weekly.getByRole("alert")).toBeVisible();
    await expect(weekly.getByRole("listitem")).toHaveCount(0);
    await expect(weekly.getByRole("button", { name: "Load more rows" })).toHaveCount(0);
    await expect(weekly.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("");
    await expect(page).toHaveURL(/workforce_week=2026-10-05/u);
    await weekly.getByRole("button", { name: "Refresh comparison" }).click();
    await expect(weekly.getByRole("listitem")).toHaveCount(25);
    await weekly.getByRole("button", { name: "Load more rows" }).click();
    await expect(weekly.getByRole("listitem")).toHaveCount(29);
    expect(await weekly.locator('dl[aria-label="Complete filtered weekly totals"]').innerText()).toEqual(summary);
    await weekly.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page).toHaveURL(/workforce_week=2026-10-12/u);
    await weekly.getByRole("button", { name: "Previous", exact: true }).click();
    await expect(page).toHaveURL(/workforce_week=2026-10-05/u);
    await weekly.getByRole("combobox", { name: "Employee", exact: true }).selectOption(f.employeeLocationId);
    await weekly.getByRole("combobox", { name: "Status", exact: true }).selectOption("recorded");
    await expect(page).toHaveURL(/workforce_status=recorded/u);
    await page.reload();
    await expect(weekly.getByRole("combobox", { name: "Employee", exact: true })).toHaveValue(f.employeeLocationId);
    await expect(weekly.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("recorded");
    await expect(weekly.getByRole("listitem")).toHaveCount(1);
    const detail = page.waitForResponse(response => response.url().includes(`/locations/${f.locationId}/time-logs?limit=100`));
    await weekly.getByRole("button", { name: "Open time log" }).click();
    const detailResponse = await detail;
    expect(detailResponse.status()).toBe(200);
    expect(JSON.stringify(await detailResponse.json())).toContain(`private-notes-r1-browser-${width}`);
    await expect(page.getByRole("heading", { name: "Time Log", exact: true })).toBeVisible();
    const personal = await employeeContext.newPage(); await personal.setViewportSize({ width, height: 844 });
    await personal.goto(`/workforce?location=${f.locationId}&workforce_week=2026-10-05&workforce_employee=${f.coworker.employeeLocationIds[0]}`);
    const self = personal.getByTestId("weekly-workforce");
    await expect(self.getByRole("combobox", { name: "Employee", exact: true })).toHaveCount(0);
    await expect(personal).not.toHaveURL(/workforce_employee=/u);
    await expect(self.getByText("Complete totals for 29 filtered rows", { exact: false })).toBeVisible();
    await expect(self.getByText("Recorded net", { exact: true })).toBeVisible();
    await expect(self.getByRole("listitem").filter({ hasText: "no submitted log" }).first()).toBeVisible();
    expect(await personal.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await revokePermission(f.pool, { tenantId: f.target.tenantId, actorUserId: f.target.owner.userId, grantId: f.scheduleGrant, expectedVersion: 1, idempotencyKey: randomUUID() });
    await weekly.getByRole("button", { name: "Next", exact: true }).click();
    await expect(weekly.getByRole("alert")).toBeVisible();
    await expect(weekly.getByRole("combobox", { name: "Status", exact: true })).toHaveValue("recorded");
    await expect(weekly.getByRole("combobox", { name: "Employee", exact: true })).toHaveValue(f.employeeLocationId);
    await expect(page).toHaveURL(/workforce_status=recorded/u);
  } finally { await context.close(); await employeeContext.close(); await f.pool.end(); await f.inspector.end(); }
});
