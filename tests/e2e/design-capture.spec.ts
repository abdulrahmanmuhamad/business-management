import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from '@playwright/test';
import { applyLocationOperationsPreset, createPermanentVendor, createSafeDrop, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createTenantActor, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';

// Design comparison captures. Runs only with DESIGN_CAPTURE set to an output folder: screenshots of the
// main pages for each role at phone / tablet / desktop width in light and dark themes.
const output = process.env.DESIGN_CAPTURE;
test.skip(!output, 'Design captures run only on request.');
const only = (process.env.DESIGN_CAPTURE_ONLY ?? '').split(',').filter(Boolean);
const sizes = [['phone', 390, 844], ['tablet', 820, 1180], ['desktop', 1440, 900]] as const;

async function shiftNow(pool: ReturnType<typeof runtimePool>, target: HttpTenant, actor: HttpActor, locationId: string) {
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Capture shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 3600_000).toISOString(), end = new Date(now + 3 * 3600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [{ employeeLocationId: actor.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', 'pos_report', 'pnc_report'], overlapApproved: false }],
    idempotencyKey: randomUUID() } as never);
}

test('Design captures: main pages by role, size and theme', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Harbor'), location = target.locations[0];
  const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 1), 'Jordan');
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 1), 'Sam');
  for (const [actor, kind] of [[manager, 'manager'], [employee, 'employee']] as const) {
    await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: actor.membershipId ?? '', kind,
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() });
  }
  await shiftNow(pool, target, employee, location);
  await createPermanentVendor(pool, { sessionId: target.owner.sessionId, pathLocationId: location, name: 'Coastal Supply', locationIds: [location], idempotencyKey: randomUUID() });
  for (const [category, minorUnits] of [['Reg Safe', '12345'], ['Liquid Cash', '8000']] as const) {
    await createSafeDrop(pool, { sessionId: employee.sessionId, locationId: location, category, occurredAt: new Date().toISOString(), pncMachineId: null,
      amount: { currency: 'USD', minorUnits }, idempotencyKey: randomUUID() });
  }
  const q = `?location=${location}`;
  const shared = [['home', `/${q}`], ['operations', `/operations${q}`], ['pnc', `/operations${q}&module=pnc`], ['fuel', `/operations${q}&module=fuel`], ['pos', `/pos${q}`],
    ['schedule', `/schedule${q}`], ['hours', `/workforce${q}`], ['pay', `/pay${q}`], ['notifications', '/notifications'], ['security', '/account/security']] as const;
  const management = [...shared, ['lottery', `/operations${q}&module=lottery`], ['reports', `/reports${q}`], ['settings', `/settings${q}`], ['workspace', `/workspace${q}`],
    ['people', `/administration${q}&view=people`], ['locations', `/administration${q}&view=locations`], ['setup', `/administration${q}&view=modules`],
    ['entities', `/administration${q}&view=entities`], ['support', `/administration${q}&view=support`],
    ['pattern', `/administration${q}&view=modules&screen=pattern`], ['vendors', `/operations${q}&module=cash&section=vendors`]] as const;
  const plans = [['employee', employee, [...shared, ['entries', '/my-entries'] as const]], ['manager', manager, management], ['owner', target.owner, management]] as const;
  mkdirSync(resolve(output ?? '.'), { recursive: true });
  try {
    for (const [role, actor, pages] of plans) {
      if (only.length > 0 && !only.includes(role)) continue;
      for (const theme of ['light', 'dark'] as const) {
        const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
        await context.addInitScript((value) => { try { localStorage.setItem('bm.theme', value); } catch { /* storage unavailable */ } }, theme);
        for (const [name, path] of pages) {
          if (only.length > 0 && only.some(item => item.startsWith('page:')) && !only.includes(`page:${name}`)) continue;
          for (const [size, width, height] of sizes) {
            await page.setViewportSize({ width, height });
            await page.goto(path).catch(() => null); await page.waitForLoadState('networkidle').catch(() => undefined);
            const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
            if (sideways > 1) console.log(`OVERFLOW ${role} ${name} ${size} ${theme} +${sideways}px`);
            await page.screenshot({ path: resolve(output ?? '.', `${name}-${role}-${size}-${theme}.png`), fullPage: true });
          }
        }
        await context.close();
      }
    }
    if (only.length === 0 || only.includes('signin')) {
      const context = await browser.newContext(), page = await context.newPage();
      for (const [size, width, height] of sizes) {
        await page.setViewportSize({ width, height }); await page.goto('/sign-in');
        await page.screenshot({ path: resolve(output ?? '.', `sign-in-${size}-light.png`), fullPage: true });
      }
      await context.close();
    }
  } finally { await pool.end(); }
});
