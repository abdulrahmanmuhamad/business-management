import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, createSupportActor, inspectionPool, runtimePool } from './bm013-http-helpers';

// OP-04 / UX-07: a person reports a problem with a failed attempt's reference; the platform operator sees the report,
// finds the attempt by its reference with advice, and sees honest service states. Owners cannot read platform data.
test('a reported problem resolves to its attempt for the operator; the owner cannot read platform data', async ({ browser }) => {
  test.setTimeout(120_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Report problem');
  try {
    const ownerContext = await actorContext(browser, target.owner, 'UTC'), owner = await ownerContext.newPage();
    await owner.goto('/administration?location=all&view=locations');
    // A failed read on this page leaves a reference to attach.
    await owner.route('**/api/v1/setup-readiness?**', (route) => route.fulfill({ status: 503, contentType: 'application/json', headers: { 'x-bm-request-id': '5f0c2a9e-1b2c-4d3e-8f40-1234567890ab' }, body: JSON.stringify({ code: 'UNAVAILABLE', message: 'Setup status is unavailable right now.' }) }));
    await owner.evaluate(() => { window.dispatchEvent(new Event('focus')); });
    await owner.getByRole('button', { name: /Account menu for/u }).click();
    await owner.getByRole('button', { name: 'Report a problem' }).filter({ visible: true }).click();
    const dialog = owner.getByRole('dialog', { name: 'Report a problem' });
    await dialog.getByLabel(/What happened/u).fill('Setup status would not load');
    await expect(dialog.getByText(/Include the reference of the last problem/u)).toBeVisible();
    await dialog.getByRole('button', { name: 'Send report' }).click();
    await expect(dialog.getByRole('status')).toContainText('Sent. Your report reference is');
    const row = (await inspect.query<{ route: string; request_ids: string[]; description: string; tenant_id: string }>('SELECT route, request_ids, description, tenant_id FROM bm.problem_reports WHERE tenant_id=$1', [target.tenantId])).rows[0];
    expect(row).toMatchObject({ route: '/administration', description: 'Setup status would not load', request_ids: ['5f0c2a9e-1b2c-4d3e-8f40-1234567890ab'] });
    // The owner cannot read platform technical data.
    expect(await owner.evaluate(async () => (await fetch('/api/v1/platform/problem-reports')).status)).toBe(404);
    await ownerContext.close();

    const operator = await createSupportActor(pool, inspect, target, { label: 'Synthetic operator' });
    const operatorContext = await actorContext(browser, operator), page = await operatorContext.newPage();
    await page.goto('/platform');
    await expect(page.getByRole('heading', { name: /Service state:/u })).toBeVisible();
    await expect(page.getByRole('row').filter({ hasText: 'Sign-in and notice email' })).toContainText(/Not configured|Healthy|Unknown/u);
    await expect(page.getByRole('row').filter({ hasText: 'Latest accepted backup' })).toContainText('Unknown');
    await expect(page.getByRole('region', { name: 'Reported problems' })).toContainText('Setup status would not load');
    // A real attempt's reference resolves to its redacted trace with advice.
    const traced = (await inspect.query<{ request_id: string }>("SELECT request_id FROM bm.request_traces WHERE route = '/api/v1/me/problem-reports' ORDER BY recorded_at DESC LIMIT 1")).rows[0]?.request_id ?? '';
    await page.getByLabel(/Full attempt reference/u).fill(traced);
    await page.getByRole('button', { name: 'Find' }).click();
    await expect(page.getByText('Suggested next step:')).toBeVisible();
    await expect(page.getByRole('cell', { name: /POST \/api\/v1\/me\/problem-reports/u })).toBeVisible();
    await operatorContext.close();
  } finally { await Promise.all([pool.end(), inspect.end()]); }
});
