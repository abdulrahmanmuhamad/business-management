import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, runtimePool } from './bm013-http-helpers';
import { saveBankAccount, saveCashStart } from '../../packages/database/dist/index.js';

// Owner, 16 Nov 2026: bank accounts in Location settings, transfers with the Owner and banks, and who owes whom.
test('Bank accounts, a bank-to-bank transfer and the owed matrix', async ({ browser }, info) => {
  const pool = runtimePool(), target = await createHttpTenant(pool, 'Banks');
  const [a = '', b = ''] = target.locations, sessionId = target.owner.sessionId, start = new Date(Date.now() - 5 * 86_400_000).toISOString().slice(0, 10);
  await saveCashStart(pool, { sessionId, locationId: a, startDate: start, ones: 50_000, weekend: 0, expectedVersion: 0, reason: null });
  await saveCashStart(pool, { sessionId, locationId: b, startDate: start, ones: 20_000, weekend: 0, expectedVersion: 0, reason: null });
  await saveBankAccount(pool, { sessionId, locationId: b, accountId: null, name: 'Bank of America', accountType: 'other', number: '88107702', active: null });
  const context = await actorContext(browser, target.owner, 'UTC'), page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });

  await page.goto(`/settings?location=${a}`);
  const card = page.locator('#bank-accounts');
  await expect(card.getByRole('heading', { name: 'Bank accounts' })).toBeVisible();
  await card.getByLabel('Bank name').fill('Chase');
  await card.getByLabel('Account number').fill('0000-1234-4821');
  await card.getByRole('button', { name: 'Save bank account' }).click();
  await expect(card.getByText('Checking · ••••4821')).toBeVisible();
  await card.getByRole('button', { name: 'Show number' }).click();
  await expect(card.getByText('000012344821')).toBeVisible();
  await card.scrollIntoViewIfNeeded();
  await page.screenshot({ path: info.outputPath('bank-accounts.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

  await page.goto('/transfers');
  await page.getByRole('button', { name: '+ New transfer' }).click();
  const sheet = page.getByRole('dialog');
  await sheet.getByRole('radiogroup', { name: 'From kind of money' }).getByText('Bank account').click();
  await sheet.getByRole('radiogroup', { name: 'To kind of money' }).getByText('Bank account').click();
  const pick = async (select: ReturnType<typeof sheet.locator>, text: string) => select.selectOption(await select.locator('option', { hasText: text }).first().getAttribute('value') ?? '');
  await pick(sheet.locator('select').first(), 'Chase');
  await pick(sheet.locator('select').nth(1), 'Bank of America');
  await sheet.getByLabel('Amount').fill('500');
  await expect(sheet.getByText('Banks location B will owe Banks location A')).toBeVisible();
  await page.screenshot({ path: info.outputPath('transfer-bank.png') });
  await sheet.getByRole('button', { name: /^Transfer/ }).click();
  await expect(page.getByText('Transfer saved.')).toBeVisible();

  await page.getByRole('button', { name: 'Who owes whom' }).click();
  await expect(page.getByRole('button', { name: 'Banks location B owes Banks location A $500.00' }).first()).toBeVisible();
  await page.screenshot({ path: info.outputPath('owed.png') });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  await context.close();
});
