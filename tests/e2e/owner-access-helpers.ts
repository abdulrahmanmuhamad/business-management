import { expect, type Page } from '@playwright/test';

/** People & access (22 Dec 2026): press a person to see what they can use. */
export async function openPersonAccess(page: Page, name: string) {
  const back = page.getByRole('button', { name: 'Back to people' });
  if (await back.isVisible()) await back.click();
  await page.getByRole('region', { name: 'People' }).getByRole('button').filter({ hasText: name }).click();
  const access = page.getByRole('region', { name: 'Access', exact: true });
  await expect(access.getByRole('heading', { level: 2 })).toContainText(name);
  return access;
}
/** The role, store and exact-record forms of one person, with the exact records open. */
export async function openRoleAndStores(page: Page, name: string) {
  await (await openPersonAccess(page, name)).getByRole('button', { name: 'Role & stores' }).click();
  const panel = page.getByRole('dialog', { name: 'Role & stores' });
  const records = panel.locator('details.access-advanced');
  if (!await records.evaluate(element => (element as HTMLDetailsElement).open)) await records.locator('summary').first().click();
  return panel;
}

// Exercise the approved person-centered UI with the same server mutations and
// persisted-state assertions as the earlier flat administration forms.
export async function openOwnerPerson(page: Page, locationId: string, name: string) {
  await page.goto(`/administration?location=${locationId}&view=people`);
  await page.getByLabel('Find a person or a store', { exact: true }).fill(name);
  const panel = await openRoleAndStores(page, name);
  await expect(panel).toContainText(name);
  return panel;
}

export async function saveOwnerReview(page: Page, review: string) {
  const panel = page.getByRole('dialog', { name: 'Role & stores' });
  await panel.getByRole('button', { name: review, exact: true }).click();
  await expect(panel.getByRole('region', { name: 'Review changes' })).toBeVisible();
  await panel.getByRole('button', { name: 'Save reviewed change', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Save reviewed change', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: review, exact: true })).toBeEnabled();
}
