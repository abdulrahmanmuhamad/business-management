import { expect, type Locator, type Page } from "@playwright/test";

/** The panels of Daily transactions (owner, 19 Dec 2026): recording and opening entries. */
export async function openSafeDrop(page: Page): Promise<Locator> {
  const form = page.getByRole("dialog", { name: "New safe drop", exact: true });
  if (await form.count() === 0) await page.getByRole("button", { name: "Safe drop", exact: true }).click();
  await expect(form).toBeVisible();
  return form;
}
export async function openPayout(page: Page): Promise<Locator> {
  const form = page.getByRole("dialog", { name: "New payout", exact: true });
  if (await form.count() === 0) await page.getByRole("button", { name: "Payout", exact: true }).click();
  await expect(form).toBeVisible();
  return form;
}
/** Picks one of the buttons of a question ("PNC Safe", "Cash"). */
export const choose = (scope: Locator, name: string) => scope.getByRole("radio", { name, exact: true }).check();
export const closePanel = (panel: Locator) => panel.getByRole("button", { name: "Close", exact: true }).click();

/** The list of the day's entries, as a table or a phone list. */
export const entries = (page: Page): Locator => page.locator(".tx-table tbody tr, .tx-list li");
export const card = (page: Page, name: string): Locator => page.getByRole("region", { name, exact: true });
export async function openEntry(page: Page, text: string | RegExp): Promise<Locator> {
  await entries(page).filter({ hasText: text }).first().getByRole("button").first().click();
  const panel = page.getByRole("dialog");
  await expect(panel.getByRole("heading", { name: "History" })).toBeVisible();
  return panel;
}
