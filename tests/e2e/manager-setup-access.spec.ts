import { expect, test, type Page } from '@playwright/test';
import { actorContext, createHttpTenant, createTenantActor, runtimePool } from './bm013-http-helpers';

// Owner, 18 Nov 2026: the manager gets the owner's Operational setup, PNC safe and cash start; every setup box
// says who changed it last; managers invite people once the owner turns Invite people on; no "Owners only" for managers.
async function promote(page: Page, location: string, name: string) {
  await page.goto(`/administration?location=${location}&view=people`);
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Manage access' }).click();
  const panel = page.getByRole('dialog', { name: 'Manage access' });
  await panel.getByLabel('Business role').selectOption('manager');
  await panel.getByRole('button', { name: 'Review membership change' }).click();
  await panel.getByRole('button', { name: 'Save reviewed change' }).click();
  await expect(panel.getByText(/· manager · active/u)).toBeVisible();
  return panel;
}

test('A manager has the owner\'s setup pages, change notes show both ways, and inviting follows the owner\'s switch', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Setup [full managers]'), location = target.locations[0];
  const person = await createTenantActor(pool, target, 'employee', [location], 'Mohamed');
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  const managerContext = await actorContext(browser, person), manager = await managerContext.newPage();
  try {
    await promote(owner, location, 'Mohamed');
    const failures: string[] = [];
    manager.on('response', (response) => {
      const path = new URL(response.url()).pathname;
      if (path.startsWith('/api/') && response.status() >= 400) failures.push(`${response.status()} ${path}`);
    });

    // Operational setup: the owner's page, editable, with "Last changed by".
    await manager.goto(`/administration?location=${location}`);
    await expect(manager.getByRole('heading', { name: 'Operational setup', level: 1 })).toBeVisible();
    await expect(manager.getByRole('heading', { name: 'Access And Support Administration' })).toHaveCount(0);
    const rules = manager.locator('form').filter({ has: manager.getByRole('button', { name: 'Save entry rules' }) });
    await rules.getByLabel('Shift grace before and after (minutes)').fill('45');
    await rules.getByRole('button', { name: 'Save entry rules' }).click();
    await expect(rules.getByRole('status')).toContainText(/Entry rules saved/u);
    await expect(rules.getByTestId('last-change-entry_rules')).toContainText('Last changed by Mohamed employee (manager)');
    await expect(manager.getByRole('heading', { name: 'Available modules' })).toBeVisible();
    await expect(manager.getByText('Owners and managers share this page')).toBeVisible();
    await manager.screenshot({ path: info.outputPath('manager-operational-setup.png'), fullPage: true });

    // The owner sees the manager's change, highlighted.
    await owner.goto(`/administration?location=${location}`);
    const note = owner.getByTestId('last-change-entry_rules');
    await expect(note).toContainText('Last changed by Mohamed employee (manager)');
    await expect(note).toHaveClass(/setup-last-change--other/u);

    // PNC safe: the manager edits it.
    await manager.getByText('PNC safe: Site Name, serial and cashier names', { exact: true }).click();
    const pnc = manager.locator('#pnc-setup');
    await pnc.getByLabel('Site Name').fill('KPTR5');
    await pnc.getByRole('button', { name: 'Save PNC setup' }).click();
    await expect(pnc.getByTestId('last-change-pnc_setup')).toContainText('Mohamed employee (manager)');

    // Cash reconciliation: the manager sets the starting balance.
    await manager.goto(`/cash?location=${location}`);
    await expect(manager.getByRole('heading', { name: 'Set the starting balance' })).toBeVisible();
    await manager.getByRole('button', { name: 'Start tracking' }).click();
    await expect(manager.getByText('Tracking started.')).toBeVisible();

    // Documents: no "Owners only" choice for a manager.
    await manager.goto(`/documents?location=${location}`);
    await manager.getByRole('button', { name: '+ Upload' }).click();
    const upload = manager.getByRole('dialog', { name: 'Upload' });
    await expect(upload.getByRole('radio')).toHaveCount(2);
    await expect(upload.getByText('Owners only')).toHaveCount(0);
    await upload.getByRole('button', { name: 'Cancel' }).click();

    // Inviting: off until the owner turns it on.
    await manager.goto(`/administration?location=${location}&view=people`);
    await expect(manager.getByRole('heading', { name: 'People & access' })).toBeVisible();
    await expect(manager.getByText(/^Invitations —/u)).toHaveCount(0);
    await owner.goto(`/administration?location=${location}&view=people`);
    await owner.getByRole('row').filter({ hasText: 'Mohamed' }).getByRole('button', { name: 'Manage access' }).click();
    const access = owner.getByRole('dialog', { name: 'Manage access' }).getByRole('region', { name: 'Manager access' });
    await access.getByRole('switch', { name: 'Invite people' }).click();
    await expect(access.getByText('Invite people is on for this manager')).toBeVisible();
    await manager.reload();
    await manager.getByText(/^Invitations —/u).click();
    await manager.getByLabel('Exact recipient email').fill(`invited-${Date.now()}@example.test`);
    await manager.getByRole('button', { name: 'Continue' }).click();
    await expect(manager.locator('#invitations').getByRole('combobox', { name: /^Location/u })).toBeVisible();
    await manager.getByRole('button', { name: 'Continue' }).click();
    await manager.getByRole('button', { name: 'Create Invitation' }).click();
    await expect(manager.getByText('Invitation created and emailed. The private link is also shown here once, as a backup.')).toBeVisible();
    await manager.screenshot({ path: info.outputPath('manager-invite.png'), fullPage: true });

    // The owner's invitation list says who invited the person.
    await owner.goto(`/administration?location=${location}&view=people`);
    await owner.getByText(/^Invitations —/u).click();
    await expect(owner.getByText('Invited by Mohamed employee (manager)')).toBeVisible();
    expect(failures).toEqual([]);
  } finally {
    await Promise.all([ownerContext.close(), managerContext.close()]);
    await pool.end();
  }
});
