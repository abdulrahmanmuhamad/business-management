import { expect, type Page } from '@playwright/test';

// Exercise the approved person-centered UI with the same server mutations and
// persisted-state assertions as the earlier flat administration forms.
export async function openOwnerPerson(page: Page, locationId: string, name: string) {
  await page.goto(`/administration?location=${locationId}&view=people`);
  await page.getByLabel('Search people', { exact: true }).fill(name);
  await page.getByRole('row').filter({ hasText: name }).getByRole('button', { name: 'Manage access', exact: true }).click();
  const panel = page.getByRole('dialog', { name: 'Manage access' });
  await expect(panel).toContainText(name);
  return panel;
}

export async function saveOwnerReview(page: Page, review: string) {
  const panel = page.getByRole('dialog', { name: 'Manage access' });
  await panel.getByRole('button', { name: review, exact: true }).click();
  await expect(panel.getByRole('region', { name: 'Review changes' })).toBeVisible();
  await panel.getByRole('button', { name: 'Save reviewed change', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'Save reviewed change', exact: true })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: review, exact: true })).toBeEnabled();
}
