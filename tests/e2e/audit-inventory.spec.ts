import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test, type Page } from '@playwright/test';
import { applyLocationOperationsPreset, createScheduleVersion, publishScheduleVersion } from '../../packages/database/dist/index.js';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { shellNavigation, type ShellRole } from '../../apps/web/lib/ui-shell';

// Role audit inventory (owner request 8 Nov 2026). Runs only with AUDIT_OUTPUT set: every page each role
// has, at phone / tablet / desktop width, listing the visible headings, buttons, links and fields.
const output = process.env.AUDIT_OUTPUT;
test.skip(!output, 'Audit inventory runs only on request.');
const sizes = [['phone', 390, 844], ['tablet', 820, 1180], ['desktop', 1280, 900]] as const;
const modules = ['cash', 'pos', 'fuel', 'lottery', 'pnc'] as const;

async function shiftNow(pool: ReturnType<typeof runtimePool>, target: HttpTenant, actor: HttpActor, locationId: string) {
  const draft = await createScheduleVersion(pool, { sessionId: target.owner.sessionId, locationId, label: 'Audit shift', idempotencyKey: randomUUID() });
  const now = Math.floor(Date.now() / 1000) * 1000, start = new Date(now - 3600_000).toISOString(), end = new Date(now + 3 * 3600_000).toISOString();
  await publishScheduleVersion(pool, { sessionId: target.owner.sessionId, scheduleVersionId: draft.scheduleVersionId, expectedScheduleVersion: draft.version,
    assignments: [{ employeeLocationId: actor.employeeLocationIds[0] ?? '', localDate: start.slice(0, 10), localStartAt: start.slice(0, 19), localEndAt: end.slice(0, 19),
      resolvedStartAt: start, resolvedEndAt: end, startUtcOffsetSeconds: 0, endUtcOffsetSeconds: 0, responsibilities: ['operations', 'pos_report', 'pnc_report'], overlapApproved: false }],
    idempotencyKey: randomUUID() } as never);
}

async function inventory(page: Page) {
  return page.evaluate(() => {
    const visible = (element: Element) => { const box = (element as HTMLElement).getBoundingClientRect(); const style = getComputedStyle(element);
      return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
    const text = (element: Element) => (element.getAttribute('aria-label') ?? (element as HTMLElement).innerText ?? '').replace(/\s+/gu, ' ').trim().slice(0, 90);
    const main = document.querySelector('main') ?? document.body;
    const pick = (selector: string, root: Element | Document = main) => [...new Set([...root.querySelectorAll(selector)].filter(visible).map(text).filter(Boolean))];
    const labels = [...new Set([...main.querySelectorAll('input,select,textarea')].filter(visible).map((field) => {
      const id = field.getAttribute('id'); const label = field.getAttribute('aria-label') ?? (id ? document.querySelector(`label[for="${id}"]`)?.textContent : null) ?? field.closest('label')?.textContent ?? field.getAttribute('name') ?? '';
      return label.replace(/\s+/gu, ' ').trim().slice(0, 90); }).filter(Boolean))];
    return {
      headings: pick('h1,h2,h3'), buttons: pick('button,[role="button"],[role="switch"]'), links: pick('a[href]'), fields: labels,
      navigation: pick('nav a, nav button', document), topbar: pick('header a, header button, header [role="switch"]', document),
      alerts: pick('[role="alert"]'), scrollsSideways: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1
    };
  });
}

test('Role audit inventory: every page, every role, three widths', async ({ browser }) => {
  test.setTimeout(30 * 60_000);
  const pool = runtimePool(), inspector = inspectionPool(), target = await createHttpTenant(pool, 'role-audit'), location = target.locations[0];
  const manager = await createTenantActor(pool, target, 'manager', target.locations.slice(0, 1), 'audit-manager');
  const employee = await createTenantActor(pool, target, 'employee', target.locations.slice(0, 1), 'audit-employee');
  for (const [actor, kind] of [[manager, 'manager'], [employee, 'employee']] as const) {
    await applyLocationOperationsPreset(pool, { sessionId: target.owner.sessionId, locationId: location, membershipId: actor.membershipId ?? '', kind,
      includeCancel: true, expectedAssignmentVersion: 1, idempotencyKey: randomUUID() }).catch((error: unknown) => console.log('preset', kind, String(error)));
  }
  await shiftNow(pool, target, employee, location);
  const support = await createSupportActor(pool, inspector, target, { label: 'audit-support', mode: 'READ_ONLY' });
  const actors: readonly (readonly [ShellRole, HttpActor])[] = [['primary_owner', target.owner], ['manager', manager], ['employee', employee], ['support', support]];
  const result: Record<string, Record<string, Record<string, unknown>>> = {};
  try {
    for (const [role, actor] of actors) {
      const context = await actorContext(browser, actor, 'UTC'), page = await context.newPage();
      result[role] = {};
      const paths = shellNavigation(role, location).flatMap((item) => item.href ? [[item.label, item.href] as const] : []);
      const extra = role === 'support' ? [] : [
        ...modules.map((module) => [`Operations · ${module}`, `/operations?location=${location}&module=${module}`] as const),
        ['Notifications', '/notifications'] as const, ['Account security', '/account/security'] as const,
        ...(role === 'employee' ? [] : (['locations', 'people', 'entities', 'modules', 'support'] as const).map((view) => [`Administration · ${view}`, `/administration?location=${location}&view=${view}`] as const))
      ];
      for (const [label, path] of [...paths, ...extra]) {
        result[role][label] = { path };
        for (const [size, width, height] of sizes) {
          await page.setViewportSize({ width, height });
          const response = await page.goto(path).catch(() => null); await page.waitForLoadState('networkidle').catch(() => undefined);
          (result[role][label] as Record<string, unknown>)[size] = { status: response?.status() ?? 0, url: page.url().replace(/^https?:\/\/[^/]+/u, ''), ...(await inventory(page)) };
        }
      }
      await context.close();
    }
  } finally {
    mkdirSync(resolve(output ?? '.'), { recursive: true });
    writeFileSync(resolve(output ?? '.', 'inventory.json'), JSON.stringify(result, null, 1));
    await pool.end(); await inspector.end();
  }
});
