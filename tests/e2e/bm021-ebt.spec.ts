import { required } from "../support/required-value";
import { screenshotEvidencePath } from "../support/test-evidence";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { submitPosReport, recordEvidencedSales, createScheduleVersion, publishScheduleVersion, revokeShiftAssignment } from "../../packages/database/dist/index.js";
import { seedEbtPos } from "../support/ebt-pos-fixture";
import { actorContext, createHttpTenant, createTenantActor, createSupportActor, grantPermission, inspectionPool, mutationHeaders, runtimePool } from "./bm013-http-helpers.js";
const headers = { origin: "http://localhost:3100", "sec-fetch-site": "same-origin" };
const writes = () => ({ ...mutationHeaders(randomUUID()), "sec-fetch-site": "same-origin" });
for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }])
    test(`BM-021 EBT coverage and private history ${viewport.width}x${viewport.height}`, async ({ browser }, testInfo) => {
        const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, "Synthetic BM021");
        const loc = target.locations[0], root = `/api/v1/locations/${loc}/ebt`;
        const employees = await Promise.all([0, 1].map(i => createTenantActor(pool, target, "employee", [loc], `EBT S${i + 1}`)));
        const contexts = await Promise.all([target.owner, ...employees].map(a => actorContext(browser, a)));
        const [owner, s1, s2] = contexts;
        if (!owner || !s1 || !s2)
            throw Error("contexts missing");
        try {
            const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(Math.max(now - 3600000, Date.parse(new Date(now).toISOString().slice(0, 10) + "T00:00:00Z"))), end = new Date(now + 3600000), date = new Date(now).toISOString().slice(0, 10);
            const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId: loc, label: "Synthetic EBT", idempotencyKey: randomUUID() });
            const published = await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
                assignments: employees.map(actor => ({ employeeLocationId: required(actor.employeeLocationIds[0]), localDate: start.toISOString().slice(0, 10), localStartAt: start.toISOString().slice(0, 19), localEndAt: end.toISOString().slice(0, 19),
                    resolvedStartAt: start.toISOString(), resolvedEndAt: end.toISOString(), startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ["operations"], overlapApproved: false })), idempotencyKey: randomUUID() });
            const page = await owner.newPage();
            await page.setViewportSize(viewport);
            await page.goto(`/operations?module=ebt&location=${loc}`);
            await expect(page.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
            await expect(page.getByRole("heading", { name: "EBT", exact: true })).toHaveCount(0);
            const body = { business_date: date, shift_assignment_id: published.assignmentIds[0], amount: { currency: "USD", minor_units: "0" } };
            expect((await s1.request.post(`${root}/contributions`, { headers: writes(), data: body })).status()).toBe(404);
            expect((await owner.request.post(`${root}/settings`, { headers: writes(), data: { enabled: true, expected_version: 0 } })).status()).toBe(200);
            await seedEbtPos({ submitPosReport, recordEvidencedSales }, pool, inspect, { tenant: target.tenantId, location: loc, ownerId: target.owner.userId, sessionId: target.owner.sessionId, date });
            const pos = async () => JSON.stringify((await inspect.query("SELECT to_jsonb(s) AS value FROM bm.evidenced_sales s WHERE tenant_id=$1", [target.tenantId])).rows);
            const posBefore = await pos();
            expect(JSON.parse(posBefore)).toHaveLength(1);
            await page.goto(`/operations?module=ebt&location=${target.locations[1]}`);
            await expect(page.getByRole("heading",{ name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
            await expect(page.getByRole("heading",{name:"EBT",exact:true})).toHaveCount(0);
            expect((await owner.request.get(`/api/v1/locations/${target.locations[1]}/ebt?business_date=${date}`,{headers})).status()).toBe(404);
            await page.goto(`/operations?module=ebt&location=${loc}`);
            await expect(page.getByRole("heading", { name: "EBT", exact: true })).toBeVisible();
            await expect(page.getByText("2 shifts missing", { exact: true })).toBeVisible();
            const day = await (await owner.request.get(`${root}?business_date=${date}`, { headers })).json() as {
                shifts: {
                    shift_assignment_id: string;
                }[];
            };
            const firstIndex = day.shifts.findIndex(s => s.shift_assignment_id === published.assignmentIds[0]) + 1, secondIndex = day.shifts.findIndex(s => s.shift_assignment_id === published.assignmentIds[1]) + 1;
            const a = await s1.newPage();
            await a.setViewportSize(viewport);
            await a.goto(`/operations?module=ebt&location=${loc}`);
            await expect(a.getByText("Read-only shift", { exact: true })).toBeVisible();
            await a.getByLabel(`EBT amount for Shift ${firstIndex}`, { exact: true }).fill("0.00");
            await a.getByRole("button", { name: `Save EBT for Shift ${firstIndex}`, exact: true }).click();
            await expect(a.getByText("EBT contribution saved.", { exact: true })).toBeVisible();
            await page.reload();
            await expect(page.getByText("EBT subtotal: USD 0.00", { exact: true })).toBeVisible();
            await expect(page.getByText("1 shifts missing", { exact: true })).toBeVisible();
            expect(await pos()).toBe(posBefore);
            expect((await s1.request.post(`${root}/contributions`, { headers: writes(), data: { ...body, shift_assignment_id: published.assignmentIds[1] } })).status()).toBe(404);
            const b = await s2.newPage();
            await b.setViewportSize(viewport);
            await b.goto(`/operations?module=ebt&location=${loc}`);
            await b.getByLabel(`EBT amount for Shift ${secondIndex}`, { exact: true }).fill("100.00");
            await b.getByRole("button", { name: `Save EBT for Shift ${secondIndex}`, exact: true }).click();
            await expect(b.getByText("EBT contribution saved.", { exact: true })).toBeVisible();
            await page.reload();
            await expect(page.getByText("EBT subtotal: USD 100.00", { exact: true })).toBeVisible();
            await expect(page.getByText("All shifts received", { exact: true })).toBeVisible();
            expect(await pos()).toBe(posBefore);
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
            await page.screenshot({ path: screenshotEvidencePath(testInfo, `owner-${viewport.width}.png`), fullPage: true });
            await page.getByRole('button', { name: `View EBT history for Shift ${secondIndex}`, exact: true }).click();
            await page.getByLabel('Correct EBT amount', { exact: true }).fill('200.00');
            await page.getByLabel('Correction reason', { exact: true }).fill('Synthetic conflict retained values');
            const currentS2 = await (await s2.request.get('/api/v1/me/ebt/contributions', { headers })).json() as {
                items: {
                    id: string;
                    version: number;
                }[];
            };
            expect((await owner.request.post(`${root}/contributions/${required(currentS2.items[0]).id}/corrections`, { headers: writes(), data: { expected_version: 1, amount: { currency: 'USD', minor_units: '10000' }, reason: 'Synthetic competing edit' } })).status()).toBe(200);
            await page.getByRole('button', { name: 'Save EBT correction', exact: true }).click();
            await expect(page.getByText('This contribution changed. Your values are retained; review the current version before saving again.', { exact: true })).toBeVisible();
            await expect(page.getByLabel('Correct EBT amount', { exact: true })).toHaveValue('200.00');
            await expect(page.getByLabel('Correction reason', { exact: true })).toHaveValue('Synthetic conflict retained values');
            await page.getByRole('button', { name: 'Save EBT correction', exact: true }).click();
            await expect(page.getByText('EBT contribution saved.', { exact: true })).toBeVisible();
            expect(await pos()).toBe(posBefore);
            const personal = await (await s1.request.get('/api/v1/me/ebt/contributions', { headers })).json() as {
                items: {
                    id: string;
                    version: number;
                }[];
            };
            const id = required(personal.items[0]).id;
            const read = await s1.request.get(`${root}/contributions/${id}`, { headers });
            expect(read.status()).toBe(200);
            for (const unknown of ['actor_id', 'author_id', 'tenant_id'])
                expect((await s1.request.post(`${root}/contributions`, { headers: writes(), data: { ...body, [unknown]: randomUUID() } })).status()).toBe(400);
            const reader = await createTenantActor(pool, target, "employee", [loc, target.locations[1]], "EBT assignment only");
            const readerContext = await actorContext(browser, reader);
            try {
                expect((await readerContext.request.get(`${root}/settings`, { headers })).status()).toBe(200);
                expect(await (await readerContext.request.get(`${root}/settings`, { headers })).json()).toMatchObject({ enabled: true });
                const coverage = await readerContext.request.get(`${root}?business_date=${date}`, { headers });
                expect(coverage.status()).toBe(200);
                expect(JSON.stringify(await coverage.json())).not.toMatch(/payroll|permission|support_grant|outbox|audit|notes|reason/u);
                const readerPage = await readerContext.newPage();
                await readerPage.setViewportSize(viewport);
                await readerPage.goto(`/operations?module=ebt&location=${target.locations[1]}`);
                await expect(readerPage.getByRole("heading", { name: /^(Daily Operations|Transactions)$/u })).toBeVisible();
                await expect(readerPage.getByRole("heading", { name: "EBT", exact: true })).toHaveCount(0);
                expect(await (await readerContext.request.get(`/api/v1/locations/${target.locations[1]}/ebt/settings`, { headers })).json()).toMatchObject({ enabled: false });
                expect((await readerContext.request.get(`${root}/settings?actor_id=${target.owner.userId}`, { headers })).status()).toBe(400);
                await readerPage.goto(`/operations?module=ebt&location=${loc}`);
                await expect(readerPage.getByRole("heading", { name: "EBT", exact: true })).toBeVisible();
                await expect(readerPage.getByRole("button", { name: /View EBT history for Shift/u })).toHaveCount(2);
                await expect(readerPage.getByText("All shifts received", { exact: true })).toBeVisible();
                await expect(readerPage.getByRole("button", { name: /Save EBT for Shift/u })).toHaveCount(0);
                for (const index of [firstIndex, secondIndex]) {
                    await readerPage.getByRole("button", { name: `View EBT history for Shift ${index}`, exact: true }).click();
                    await expect(readerPage.getByRole("heading", { name: "EBT contribution history", exact: true })).toBeVisible();
                    await expect(readerPage.getByRole("button", { name: "Save EBT correction", exact: true })).toHaveCount(0);
                    await expect(readerPage.getByRole("button", { name: "Cancel EBT contribution", exact: true })).toHaveCount(0);
                }
                expect(await readerPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
                await readerPage.screenshot({ path: screenshotEvidencePath(testInfo, `assignment-only-${viewport.width}.png`), fullPage: true });
                expect((await readerContext.request.post(`${root}/contributions`, { headers: writes(), data: body })).status()).toBe(404);
                for (const record of [required(personal.items[0]), required(currentS2.items[0])]) for (const action of ["corrections", "cancellation"]) {
                    expect((await readerContext.request.post(`${root}/contributions/${record.id}/${action}`, { headers: writes(), data: { expected_version: record.version, reason: "Forged", ...(action === "corrections" ? { amount: { currency: "USD", minor_units: "1" } } : {}) } })).status()).toBe(404);
                }
                const revisionsUrl = `${root}/contributions/${required(currentS2.items[0]).id}/revisions?limit=1`;
                const revisionPage = await (await readerContext.request.get(revisionsUrl, { headers })).json() as { next_cursor: string | null };
                expect(revisionPage.next_cursor).not.toBeNull();
                await inspect.query("UPDATE bm.employee_location_assignments SET status='inactive',version=version+1 WHERE tenant_id=$1 AND employee_membership_id=$2", [target.tenantId, reader.membershipId]);
                expect((await readerContext.request.get(`${revisionsUrl}&cursor=${encodeURIComponent(required(revisionPage.next_cursor))}`, { headers })).status()).toBe(404);
                expect((await readerContext.request.get(`${root}/settings`, { headers })).status()).toBe(404);
                expect((await readerContext.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(404);
                await readerPage.reload();
                await expect(readerPage.getByRole("heading", { name: "EBT", exact: true })).toHaveCount(0);
                await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2", [target.tenantId, reader.membershipId]);
                expect((await readerContext.request.get(`${root}/settings`, { headers })).status()).toBe(401);
                expect((await readerContext.request.get('/api/v1/me/ebt/contributions', { headers })).status()).toBe(401);
            } finally { await readerContext.close(); }
            await revokeShiftAssignment(pool, { sessionId: target.owner.sessionId, assignmentId: required(published.assignmentIds[0]), expectedAssignmentVersion: 1, expectedScheduleVersion: published.version, reason: "Synthetic live access loss", idempotencyKey: randomUUID() });
            expect((await s1.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(200);
            await a.goto('/my-entries');
            await expect(a.getByRole('heading', { name: 'My EBT contributions', exact: true })).toBeVisible();
            await a.getByRole('button', { name: 'View my EBT history', exact: true }).click();
            await expect(a.getByText(/EBT revision 1/u)).toBeVisible();
            await a.getByLabel('Correct my EBT amount', { exact: true }).fill('1.25');
            await a.getByLabel('My EBT correction reason', { exact: true }).fill('Synthetic own correction after shift loss');
            await a.getByRole('button', { name: 'Save my EBT correction', exact: true }).click();
            await expect(a.getByText('Your EBT contribution was updated.', { exact: true })).toBeVisible();
            await expect(a.getByText(/EBT revision 2/u)).toBeVisible();
            expect(await pos()).toBe(posBefore);
            const history = await (await s1.request.get(`/api/v1/me/ebt/contributions/${id}/revisions`, { headers })).json();
            expect(JSON.stringify(history)).not.toMatch(/subtotal|missing_shift_ids|notes|outbox|audit|support_grant/u);
            expect((await s2.request.get(`/api/v1/me/ebt/contributions/${id}`, { headers })).status()).toBe(404);
            const foreign = await createHttpTenant(pool, 'Synthetic EBT foreign');
            const x = await actorContext(browser, foreign.owner);
            try {
                expect((await x.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(404);
            }
            finally {
                await x.close();
            }
            for (const role of ['manager', 'partner'] as const) {
                const actor = await createTenantActor(pool, target, role, [loc], `EBT ${role}`);
                const c = await actorContext(browser, actor);
                try {
                    expect((await c.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(404);
                    await grantPermission(pool, target, actor, loc, 'operations', ['view'], ['operations.*']);
                    expect((await c.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(200);
                    expect((await c.request.post(`${root}/contributions`, { headers: writes(), data: body })).status()).toBe(404);
                }
                finally {
                    await c.close();
                }
            }
            for (const mode of [undefined, 'READ_ONLY', 'FULL'] as const) {
                const admin = await createSupportActor(pool, inspect, target, { label: `EBT support ${mode ?? 'none'}`, ...(mode ? { mode, actions: mode === 'FULL' ? ['view', 'create'] as const : ['view'] as const } : {}) });
                const c = await actorContext(browser, admin);
                try {
                    expect((await c.request.get(`${root}?business_date=${date}`, { headers })).status()).toBe(mode ? 200 : 404);
                    const result = await c.request.post(`${root}/contributions`, { headers: writes(), data: { ...body, shift_assignment_id: published.assignmentIds[1] } });
                    expect(result.status()).toBe(mode === 'FULL' ? 409 : 404);
                    expect((await c.request.get(`/api/v1/locations/${target.locations[1]}/ebt?business_date=${date}`, { headers })).status()).toBe(404);
                }
                finally {
                    await c.close();
                }
            }
            await inspect.query("UPDATE bm.tenant_memberships SET status='revoked',revoked_at=statement_timestamp(),version=version+1 WHERE tenant_id=$1 AND id=$2", [target.tenantId, required(employees[0]).membershipId]);
            expect((await s1.request.get('/api/v1/me/ebt/contributions', { headers })).status()).toBe(401);
        }
        finally {
            await Promise.all(contexts.map(c => c.close()));
            await Promise.all([pool.end(), inspect.end()]);
        }
    });
