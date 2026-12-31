import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { encryptMessage, generateAccountKey } from '../../apps/web/lib/message-crypto';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';
import { activateMyGuestAccess, createGuest, redeemEnrollmentInvitation } from '../../packages/database/dist/index.js';

// Messages (owner, 25 Dec 2026; docs/engineering/messages-design.md): announcements, team chat and private chats, as
// different people in their own browsers. Reading is recorded by itself and only the poster can learn who read.
type Pool = ReturnType<typeof runtimePool>;
interface World { readonly pool: Pool; readonly inspect: Pool; readonly target: HttpTenant; readonly location: string; readonly sara: HttpActor; readonly adam: HttpActor; readonly omar: HttpActor }

async function world(label: string): Promise<World> {
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, `Messages ${label} [full managers]`), location = target.locations[0];
  await inspect.query("UPDATE bm.locations SET name='Crown Belair' WHERE tenant_id=$1 AND id=$2", [target.tenantId, location]);
  const sara = await createTenantActor(pool, target, 'manager', [location], 'Sara'), adam = await createTenantActor(pool, target, 'employee', [location], 'Adam'), omar = await createTenantActor(pool, target, 'employee', [location], 'Omar');
  for (const [actor, name] of [[target.owner, 'Olivia Owner'], [sara, 'Sara Haddad'], [adam, 'Adam Diaz'], [omar, 'Omar Khalil']] as const) await pool.query('UPDATE bm_auth.users SET name=$2 WHERE id=$1', [actor.userId, name]);
  return { pool, inspect, target, location, sara, adam, omar };
}
const close = async (at: World, ...contexts: BrowserContext[]) => { await Promise.all(contexts.map(context => context.close())); await Promise.all([at.pool.end(), at.inspect.end()]); };
async function as(browser: Browser, actor: HttpActor, width = 390, height = 844) {
  const context = await actorContext(browser, actor), page = await context.newPage();
  await page.setViewportSize({ width, height });
  return { context, page };
}
const home = (at: World) => `/messages?location=${at.location}`;
const get = (page: Page, path: string) => page.evaluate(async url => { const reply = await fetch(url); return { status: reply.status, text: await reply.text() }; }, `/api/v1/messages${path}`);
// No sideways scroll, and nothing cut off at the side (an open chat hides its overflow, so that is checked by itself).
const fits = (page: Page) => page.evaluate(() => { const width = document.documentElement.clientWidth;
  return document.documentElement.scrollWidth <= width && [...document.querySelectorAll<HTMLElement>('.msg a, .msg button, .msg textarea, .msg input, .msg p')].every(item => { const box = item.getBoundingClientRect(); return item.offsetParent === null || box.width <= 1 || box.right <= width + 1 && box.left >= -1; }); });
const composer = (page: Page) => page.getByRole('textbox', { name: 'Message', exact: true });
async function say(page: Page, text: string) { await composer(page).fill(text); await page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(page.locator('.msg-bubble--mine').filter({ hasText: text })).toHaveCount(1); await expect(composer(page)).toHaveValue(''); }
async function post(page: Page, title: string, body: string) {
  await page.getByRole('link', { name: 'New announcement' }).click();
  await page.getByLabel('Title').fill(title); await page.getByLabel('Message', { exact: true }).fill(body);
  await page.getByRole('button', { name: 'Post', exact: true }).click();
  await expect(page.getByRole('link', { name: title })).toBeVisible();
}
/** Goes through the first use of private chat and returns the recovery code. */
async function setUp(page: Page, shared = false): Promise<string> {
  await expect(page.getByText(/Only you and the other person can read a private chat. Managers/u)).toBeVisible();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('radio', { name: shared ? /shared phone/u : /my own phone/u }).check(); await page.getByRole('button', { name: 'Continue' }).click();
  const groups = page.getByRole('list', { name: 'Your recovery code' }).locator('code');
  await expect(groups).toHaveCount(7);
  const code = await groups.allTextContents();
  await expect(page.getByText(/nobody can bring your old messages back/u)).toBeVisible();
  await page.getByRole('button', { name: 'I saved it' }).click();
  await typeBack(page, code);
  return code.join('-');
}
async function typeBack(page: Page, code: readonly string[], button = 'Finish') {
  const fields = page.getByLabel(/^Group \d$/u);
  await expect(fields).toHaveCount(2);
  // A wrong group does not finish.
  await fields.nth(0).fill('0000'); await fields.nth(1).fill('0000'); await page.getByRole('button', { name: button }).click(); await expect(page.getByText(/not match/u)).toBeVisible();
  for (const at of [0, 1]) {
    const label = await fields.nth(at).evaluate(element => element.closest('label')?.textContent ?? '');
    await fields.nth(at).fill((code[Number(/\d/u.exec(label)?.[0]) - 1] ?? '').toLowerCase());
  }
  await page.getByRole('button', { name: button }).click();
}
async function notNow(page: Page) { const later = page.getByRole('button', { name: 'Not now' }); await expect(later.or(composer(page)).or(page.getByRole('region', { name: 'Sending is stopped' })).first()).toBeVisible(); if (await later.isVisible()) await later.click(); }
async function openPrivate(page: Page, name: string) {
  await page.getByRole('button', { name: 'New private chat' }).click();
  await page.getByRole('list', { name: 'People at this store' }).getByRole('button').filter({ hasText: name }).click();
}
/** Touch targets under 44 px. */
const small = (page: Page) => page.locator('.msg').evaluate(root => [...root.querySelectorAll<HTMLElement>('a, button, summary, input:not([type=file]):not([type=radio]), textarea')].filter(item => item.offsetParent !== null)
    .map(item => ({ name: (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().slice(0, 40), box: item.getBoundingClientRect() })).filter(item => item.box.width > 0 && (item.box.height < 43.5 || item.box.width < 43.5)).map(item => `${item.name} ${Math.round(item.box.width)}x${Math.round(item.box.height)}`));
/** What the phone keeps of unsent messages: how many records, and everything in them that can be read as text. */
const draftsOnPhone = (page: Page) => page.evaluate(async () => {
  if (!(await indexedDB.databases()).some(item => item.name === 'bm-message-drafts')) return { rows: 0, readable: '' };
  const database = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open('bm-message-drafts'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(new Error('storage')); });
  const rows = await new Promise<{ id: string; data: ArrayBuffer }[]>((resolve, reject) => { const request = database.transaction('drafts').objectStore('drafts').getAll() as IDBRequest<{ id: string; data: ArrayBuffer }[]>; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(new Error('storage')); });
  database.close(); return { rows: rows.length, readable: rows.map(row => new TextDecoder().decode(row.data).replace(/[^\x20-\x7e]/gu, '')).join(' ') };
});
const chatId = (page: Page) => new URL(page.url()).searchParams.get('id') ?? '';

test('Announcements: an employee posts, reading is recorded by itself, and only the poster learns who read it', async ({ browser }) => {
  test.setTimeout(150_000);
  const at = await world('posts');
  const adam = await as(browser, at.adam), sara = await as(browser, at.sara, 1280, 900), owner = await as(browser, at.target.owner, 1280, 900);
  try {
    await adam.page.goto(home(at));
    await adam.page.getByRole('link', { name: 'New announcement' }).click();
    await expect(adam.page.getByText('Everyone at Crown Belair')).toBeVisible();
    // An employee without the access sees no Pin and no Urgent.
    await expect(adam.page.getByRole('switch', { name: /Pin|Urgent/u })).toHaveCount(0);
    await adam.page.getByRole('link', { name: 'Back to messages' }).click();
    await post(adam.page, 'Pump 4 card reader is down', 'Send customers inside to pay.');
    await adam.page.getByRole('link', { name: /Pump 4/u }).click();
    await expect(adam.page.getByRole('button', { name: 'Not read yet' })).toBeVisible();
    const id = chatId(adam.page);

    // Sara: a count in the menu, "New" in the list, and nothing to press.
    await sara.page.goto(home(at));
    const menu = sara.page.getByRole('navigation', { name: 'Primary navigation' }).getByRole('link', { name: /Messages/u });
    await expect(menu).toContainText('1');
    const card = sara.page.getByRole('link', { name: /Pump 4/u });
    await expect(card).toContainText('New');
    await expect(sara.page.getByRole('button', { name: /read/iu })).toHaveCount(0);
    await card.click();
    await expect(sara.page.getByRole('heading', { name: 'Pump 4 card reader is down' })).toBeVisible();
    await expect(card).not.toContainText('New'); await expect(menu).not.toContainText('1');
    await expect(sara.page.getByText(/Read by|Not read/u)).toHaveCount(0);

    // The poster sees who read it.
    await adam.page.reload();
    await expect(adam.page.getByRole('button', { name: 'Read by 1 of 3' })).toBeVisible(); await expect(adam.page.getByText('Only you can see this.')).toBeVisible();
    await expect(adam.page.getByRole('list', { name: 'Read by' })).toContainText('Sara Haddad'); await expect(adam.page.getByRole('list', { name: 'Not yet' })).toContainText('Omar Khalil');

    // Nobody else does: not a manager who can pin it, not the owner. Not on the screen and not in the answers.
    await owner.page.goto(`${home(at)}&view=post&id=${id}`);
    await expect(owner.page.getByRole('heading', { name: 'Pump 4 card reader is down' })).toBeVisible(); await expect(owner.page.getByRole('button', { name: 'Pin to the top' })).toBeVisible();
    for (const page of [owner.page, sara.page]) {
      expect((await get(page, `/items/${id}/readers`)).status).toBe(404);
      for (const path of [`/posts/${id}`, `/home?location=${at.location}`, `/posts?location=${at.location}`]) { const reply = await get(page, path); expect(reply.status).toBe(200); expect(reply.text).toContain('Pump 4'); expect(reply.text).not.toMatch(/receipt|read_count/u); }
      await expect(page.getByText(/Read by|Not read/u)).toHaveCount(0);
    }
    // The owner pins it; it is first, above a newer one.
    await owner.page.getByRole('button', { name: 'Pin to the top' }).click(); await expect(owner.page.getByRole('button', { name: 'Unpin' })).toBeVisible();
    await sara.page.getByRole('link', { name: 'New announcement' }).click();
    await expect(sara.page.getByRole('switch', { name: 'Pin to the top' })).toBeVisible(); await sara.page.getByRole('switch', { name: 'Urgent' }).click();
    await sara.page.getByLabel('Title').fill('Christmas Day hours'); await sara.page.getByLabel('Message', { exact: true }).fill('We open at 8 AM.'); await sara.page.getByRole('button', { name: 'Post', exact: true }).click();
    await expect(sara.page.locator('.msg-post').nth(1)).toContainText('Christmas Day hours'); await expect(sara.page.locator('.msg-post').nth(0)).toContainText('Pinned');

    // Edit and delete one's own. The owner leaves first: an open page would record the edited one again by itself.
    await owner.page.goto('about:blank');
    await adam.page.getByRole('button', { name: 'Edit' }).click(); await adam.page.getByRole('textbox', { name: 'Message' }).fill('Fixed at 5 PM.'); await adam.page.getByRole('button', { name: 'Save' }).click();
    await expect(adam.page.getByText('Fixed at 5 PM.')).toBeVisible(); await expect(adam.page.getByText(/· Edited/u)).toBeVisible();
    // The edited one is new again for everyone else, and counts only when it was on screen again.
    await expect(adam.page.getByRole('button', { name: 'Not read yet' })).toBeVisible();
    await sara.page.reload(); await expect(card).toContainText('New'); await card.click(); await expect(sara.page.getByRole('article').getByText('Fixed at 5 PM.')).toBeVisible(); await expect(card).not.toContainText('New');
    await adam.page.reload(); await expect(adam.page.getByRole('button', { name: 'Read by 1 of 3' })).toBeVisible();
    await adam.page.getByRole('button', { name: 'Edit' }).click(); await adam.page.getByRole('textbox', { name: 'Message' }).fill('Fixed at 6 PM.'); await adam.page.getByRole('button', { name: 'Save' }).click();
    // Sara has it open: the change arrives there by itself and is recorded again without a press.
    await expect(sara.page.getByRole('article').getByText('Fixed at 6 PM.')).toBeVisible({ timeout: 35_000 }); await expect.poll(async () => (JSON.parse((await get(adam.page, `/items/${id}/readers`)).text) as { read: { person: { name: string } }[] }).read.map(item => item.person.name), { timeout: 10_000 }).toEqual(['Sara Haddad']);
    await adam.page.getByRole('button', { name: 'Delete' }).click(); await adam.page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
    await expect(adam.page.getByRole('link', { name: /Christmas Day hours/u })).toBeVisible(); await expect(adam.page.getByRole('link', { name: /Pump 4/u })).toHaveCount(0); await expect(adam.page.locator('.msg-post').filter({ hasText: 'Message removed' })).toHaveCount(1);
  } finally { await close(at, adam.context, sara.context, owner.context); }
});

test('Pin announcements: off for an employee until the owner turns it on in People & access', async ({ browser }) => {
  test.setTimeout(90_000);
  const at = await world('pin'), owner = await as(browser, at.target.owner, 1280, 900), adam = await as(browser, at.adam);
  try {
    await owner.page.goto(`/administration?location=${at.location}&view=people`);
    const access = await openPersonAccess(owner.page, 'Adam Diaz'), pin = access.getByRole('switch', { name: 'Pin announcements' });
    await expect(pin).not.toBeChecked(); await expect(access.getByRole('switch', { name: 'Post announcements' })).toHaveCount(0);
    await expect(access.getByText(/Private chats stay private/u)).toBeVisible();
    await pin.click(); await expect(pin).toBeChecked(); await expect(access.getByText('Adam Diaz can pin announcements.')).toBeVisible();
    await openPersonAccess(owner.page, 'Sara Haddad'); await expect(access.getByRole('switch', { name: 'Cash & transfers' })).toBeVisible(); await expect(pin).toHaveCount(0);
    await adam.page.goto(`${home(at)}&view=new`);
    await expect(adam.page.getByRole('switch', { name: 'Pin to the top' })).toBeVisible(); await expect(adam.page.getByRole('switch', { name: 'Urgent' })).toHaveCount(0);
  } finally { await close(at, owner.context, adam.context); }
});

test('Team chat: new messages arrive, a lost answer is never sent twice, edits, photo, removal and place kept', async ({ browser }) => {
  test.setTimeout(180_000);
  const at = await world('team'), adam = await as(browser, at.adam), sara = await as(browser, at.sara, 1280, 900), omar = await as(browser, at.omar);
  try {
    await adam.page.goto(home(at)); await adam.page.getByRole('link', { name: /Crown Belair team/u }).click();
    await expect(adam.page.getByText('4 people at this store')).toBeVisible(); await say(adam.page, 'Cooler 2 was at 45 degrees');
    // On a computer the team chat is open next to the list.
    await sara.page.goto(home(at));
    await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'Cooler 2' })).toContainText('Adam Diaz');
    await say(sara.page, 'Thanks Adam');
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'Thanks Adam' })).toBeVisible({ timeout: 12_000 });
    await expect(adam.page.getByRole('log', { name: 'New messages' })).toContainText('Sara Haddad, manager: Thanks Adam');

    // The server saves it but the answer is lost: the words stay, and trying again does not double it.
    let lost = 0;
    const team = (url: URL) => url.pathname === '/api/v1/messages/team';
    await adam.page.route(team, async route => {
      if (route.request().method() === 'POST' && lost === 0) { lost += 1; await route.fetch(); await route.abort('connectionreset'); return; }
      if (route.request().method() === 'GET' && lost === 1) { await route.abort(); return; }
      await route.continue();
    });
    await composer(adam.page).fill('Ice delivery is here'); await adam.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(adam.page.getByText(/Not sent yet. Check your connection/u)).toBeVisible(); await expect(composer(adam.page)).toHaveValue('Ice delivery is here');
    lost = 2;
    await adam.page.getByRole('button', { name: 'Try again' }).click().catch(() => undefined); // it may have shown up by itself first
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'Ice delivery' })).toHaveCount(1); await expect(composer(adam.page)).toHaveValue('');
    const saved = await at.inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.msg_messages WHERE tenant_id=$1 AND body='Ice delivery is here'", [at.target.tenantId]);
    expect(saved.rows[0]?.n).toBe(1);
    await adam.page.unroute(team);

    // Edit, photo, and who read it: names for the sender only.
    await adam.page.getByRole('button', { name: /^Options for your message/u }).last().click(); await adam.page.getByRole('button', { name: 'Edit' }).click();
    const sheet = adam.page.getByRole('dialog', { name: 'Edit message' }); await sheet.getByRole('textbox', { name: 'Message' }).fill('Ice delivery is at the back door'); await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'back door' })).toContainText('Edited');
    await adam.page.getByLabel('Choose a photo').setInputFiles({ name: 'cooler.png', mimeType: 'image/png', buffer: await picture(adam.page) });
    await expect(adam.page.getByAltText('Photo to send')).toBeVisible(); await say(adam.page, 'This one');
    await adam.page.getByRole('button', { name: 'Open Photo from you' }).click(); await expect(adam.page.getByRole('dialog', { name: 'Photo from you' }).getByRole('img')).toHaveJSProperty('complete', true); await adam.page.getByRole('button', { name: 'Close' }).click();
    await expect(sara.page.getByRole('button', { name: 'Open Photo from Adam Diaz' }).locator('img')).toHaveCount(1, { timeout: 12_000 });
    await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'Cooler 2' }).getByText(/Read|Sent/u)).toHaveCount(0);
    await adam.page.reload();
    await adam.page.locator('.msg-bubble').filter({ hasText: 'Cooler 2' }).getByRole('button', { name: 'Read by 1 of 3' }).click();
    await expect(adam.page.getByRole('dialog', { name: 'Read by 1 of 3' }).getByRole('list', { name: 'Read by' })).toContainText('Sara Haddad'); await adam.page.keyboard.press('Escape');

    // Reading older messages: a new one does not move the page away, it offers to go down.
    await at.inspect.query('SELECT 1');
    for (let turn = 1; turn <= 14; turn += 1) await say(sara.page, `Line ${turn}`);
    await omar.page.goto(`${home(at)}&view=team`); await expect(omar.page.locator('.msg-bubble').filter({ hasText: 'Line 14' })).toBeAttached(); await expect(omar.page.locator('.msg-day--new')).toHaveCount(1);
    const list = omar.page.getByRole('region', { name: /Messages of/u }); await list.evaluate(element => { element.scrollTop = 0; }); await omar.page.waitForTimeout(200);
    const before = await list.evaluate(element => element.scrollTop);
    await say(sara.page, 'Newest of all');
    await expect(omar.page.getByRole('button', { name: 'New messages below' })).toBeVisible({ timeout: 12_000 }); expect(await list.evaluate(element => element.scrollTop)).toBe(before);
    await omar.page.getByRole('button', { name: 'New messages below' }).click(); await expect(omar.page.locator('.msg-bubble').filter({ hasText: 'Newest of all' })).toBeInViewport();

    // Removed: everyone sees that something was removed, not what.
    await sara.page.getByRole('button', { name: /^Options for your message/u }).last().click(); await sara.page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click(); await sara.page.getByRole('dialog', { name: 'Delete this message?' }).getByRole('button', { name: 'Delete' }).click();
    await expect(sara.page.locator('.msg-bubble').last()).toContainText('Message removed');
    await omar.page.reload(); await expect(omar.page.locator('.msg-bubble').last()).toContainText('Message removed'); await expect(omar.page.getByText('Newest of all')).toHaveCount(0);
  } finally { await close(at, adam.context, sara.context, omar.context); }
});

const bubble = (page: Page, text: string) => page.locator('.msg-bubble').filter({ has: page.locator('.msg-bubble__box > p', { hasText: text }) });
const bar = (page: Page) => page.locator('.msg-replying');
/** Coming back to the tab reads the latest page again at once, as every 30 seconds. */
const refresh = (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('online')); });
const mine = async (page: Page, text: string) => { await bubble(page, text).getByRole('button', { name: /^Options for your message/u }).click(); return page.getByRole('dialog', { name: 'Your message' }); };
async function deleteOwn(page: Page, text: string) { await (await mine(page, text)).getByRole('button', { name: 'Delete' }).click(); await page.getByRole('dialog', { name: 'Delete this message?' }).getByRole('button', { name: 'Delete' }).click(); await expect(bubble(page, text)).toHaveCount(0); }

test('Team chat replies: the bar stays until it is really sent, and the quote follows the original', async ({ browser }) => {
  test.setTimeout(180_000);
  const at = await world('replies'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), team = `${home(at)}&view=team`;
  try {
    await adam.page.goto(team); await say(adam.page, 'Cooler 2 was at 45 degrees'); await say(adam.page, 'The ice is by the back door');
    await sara.page.goto(team); const first = bubble(sara.page, 'Cooler 2');
    // One's own message has no Reply under it: it is in its sheet.
    await expect(bubble(adam.page, 'Cooler 2').getByRole('button', { name: /^Reply/u })).toHaveCount(0);
    await first.getByRole('button', { name: /^Reply to Adam Diaz/u }).click();
    await expect(bar(sara.page)).toContainText('Replying to Adam Diaz'); await expect(bar(sara.page)).toContainText('Cooler 2 was at 45 degrees'); await expect(composer(sara.page)).toBeFocused();
    await sara.page.getByRole('button', { name: 'Cancel reply' }).click(); await expect(bar(sara.page)).toHaveCount(0); await expect(composer(sara.page)).toBeFocused();

    // The server saves it but the answer is lost: the bar and the words stay, and trying again sends nothing twice.
    await first.getByRole('button', { name: /^Reply/u }).click();
    let lost = 0; const path = (url: URL) => url.pathname === '/api/v1/messages/team';
    await sara.page.route(path, async route => {
      if (route.request().method() === 'POST' && lost === 0) { lost = 1; await route.fetch(); await route.abort('connectionreset'); return; }
      if (route.request().method() === 'GET' && lost === 1) { await route.abort(); return; }
      await route.continue();
    });
    await composer(sara.page).fill('It is 38 now'); await sara.page.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(sara.page.getByText(/Not sent yet. Check your connection/u)).toBeVisible(); await expect(bar(sara.page)).toBeVisible(); await expect(composer(sara.page)).toHaveValue('It is 38 now');
    lost = 2; await sara.page.getByRole('button', { name: 'Try again' }).click().catch(() => undefined);
    await expect(bubble(sara.page, 'It is 38 now')).toHaveCount(1); await expect(bar(sara.page)).toHaveCount(0); await expect(composer(sara.page)).toHaveValue(''); await sara.page.unroute(path);
    const saved = await at.inspect.query<{ n: number }>("SELECT count(*)::int AS n FROM bm.msg_messages r JOIN bm.msg_messages o ON o.tenant_id=r.tenant_id AND o.id=r.reply_to WHERE r.tenant_id=$1 AND r.body='It is 38 now' AND o.body LIKE 'Cooler 2%'", [at.target.tenantId]); expect(saved.rows[0]?.n).toBe(1);

    // Both see the quote; it changes when the original is edited, and says when it is removed.
    const quote = bubble(adam.page, 'It is 38 now').locator('.msg-quote'), hers = bubble(sara.page, 'It is 38 now').locator('.msg-quote');
    await refresh(adam.page); await expect(quote).toContainText('You'); await expect(quote).toContainText('Cooler 2'); await expect(hers).toContainText('Adam Diaz');
    await (await mine(adam.page, 'Cooler 2')).getByRole('button', { name: 'Edit' }).click(); const sheet = adam.page.getByRole('dialog', { name: 'Edit message' });
    await expect(sheet.getByText('People will see “Edited” next to it.')).toBeVisible(); await expect(sheet.getByRole('textbox', { name: 'Message' })).toBeFocused(); await sheet.getByRole('textbox', { name: 'Message' }).fill('Cooler 3 was at 45 degrees'); await sheet.getByRole('button', { name: 'Save' }).click();
    await expect(quote).toContainText('Cooler 3'); await refresh(sara.page); await expect(hers).toContainText('Cooler 3'); await expect(bubble(sara.page, 'Cooler 3')).toContainText('Edited');
    await hers.click(); await expect(bubble(sara.page, 'Cooler 3')).toBeFocused(); await expect(bubble(sara.page, 'Cooler 3')).toHaveClass(/msg-bubble--found/u);

    // Replying to oneself, from the sheet; what is answered is kept with the unsent words when the person looks elsewhere.
    await (await mine(adam.page, 'The ice')).getByRole('button').nth(1).click(); await expect(bar(adam.page)).toContainText('Replying to yourself'); await expect(composer(adam.page)).toBeFocused(); await composer(adam.page).fill('It is there now');
    await adam.page.getByRole('link', { name: 'Back to messages' }).click(); await adam.page.getByRole('link', { name: /Crown Belair team/u }).click(); await expect(bar(adam.page)).toContainText('The ice is by the back door'); await expect(composer(adam.page)).toHaveValue('It is there now');
    await adam.page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(bubble(adam.page, 'It is there now').locator('.msg-quote')).toContainText('You'); await expect(bar(adam.page)).toHaveCount(0);

    // The original goes while Sara is answering it: nothing is lost, and it says what to do.
    await refresh(sara.page); await bubble(sara.page, 'It is there now').getByRole('button', { name: /^Reply/u }).click(); await composer(sara.page).fill('Thank you'); await deleteOwn(adam.page, 'It is there now');
    await sara.page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(sara.page.getByText('The message you are replying to was removed.', { exact: false })).toBeVisible(); await expect(composer(sara.page)).toHaveValue('Thank you'); await expect(bar(sara.page)).toContainText('Message removed');
    await sara.page.getByRole('button', { name: 'Cancel reply' }).click(); await sara.page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(bubble(sara.page, 'Thank you')).toHaveCount(1); await expect(bubble(sara.page, 'Thank you').locator('.msg-quote')).toHaveCount(0);
    await deleteOwn(adam.page, 'Cooler 3'); await expect(quote).toContainText('Message removed'); await refresh(sara.page); await expect(hers).toHaveText(/Message removed/u); await expect(hers).not.toContainText('Cooler');
    await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'Message removed' }).filter({ hasNot: sara.page.locator('.msg-quote') }).first().getByRole('button')).toHaveCount(0);

    // Far back: a tap loads the older pages and goes there.
    await say(adam.page, 'Far back words'); await refresh(sara.page); await bubble(sara.page, 'Far back').getByRole('button', { name: /^Reply/u }).click(); await composer(sara.page).fill('Answer to far back'); await sara.page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(bubble(sara.page, 'Answer to far back')).toHaveCount(1);
    // 120 other messages come between them.
    await at.inspect.query(`WITH c AS (SELECT * FROM bm.msg_channels WHERE tenant_id=$1 AND kind='team'), r AS (UPDATE bm.msg_messages m SET seq=c.last_seq+200 FROM c WHERE m.tenant_id=$1 AND m.body='Answer to far back' RETURNING m.seq), u AS (UPDATE bm.msg_channels h SET last_seq=h.last_seq+200 FROM c WHERE h.tenant_id=$1 AND h.id=c.id)
      INSERT INTO bm.msg_messages (tenant_id,id,channel_id,kind,seq,author_id,body) SELECT $1, gen_random_uuid(), c.id, 'team', c.last_seq+n, $2, 'Filler '||n FROM c, generate_series(1,120) n`, [at.target.tenantId, at.adam.userId]);
    await sara.page.reload(); const far = bubble(sara.page, 'Answer to far back').locator('.msg-quote'); await expect(far).toContainText('Far back words'); await expect(bubble(sara.page, 'Far back words')).toHaveCount(0);
    await far.click(); await expect(bubble(sara.page, 'Far back words')).toBeInViewport({ timeout: 15_000 }); await expect(bubble(sara.page, 'Far back words')).toBeFocused();
    // Cleared after a year: the reply stays and says so, with nothing to tap.
    await at.inspect.query("DELETE FROM bm.msg_messages WHERE tenant_id=$1 AND body='Far back words'", [at.target.tenantId]);
    await sara.page.reload(); await expect(far).toContainText('Original message no longer available'); await expect(bubble(sara.page, 'Answer to far back').getByRole('button', { name: /Original/u })).toHaveCount(0);
    // Announcements have no Reply.
    await post(adam.page.url().includes('view=') ? (await adam.page.goto(home(at)), adam.page) : adam.page, 'Ice machine is off', 'Use the bags.'); await sara.page.goto(home(at)); await sara.page.getByRole('link', { name: /Ice machine/u }).click(); await expect(sara.page.getByRole('article')).toBeVisible(); await expect(sara.page.getByRole('button', { name: /Reply/u })).toHaveCount(0);
  } finally { await close(at, adam.context, sara.context); }
});

test('Private chat: replies and edits stay sealed, "Edited" shows for both, and only while the chat can be written in', async ({ browser }) => {
  test.setTimeout(240_000);
  const at = await world('sealed'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), sent: { url: string; method: string; body: string }[] = [];
  for (const { page } of [adam, sara]) page.on('request', request => { sent.push({ url: request.url(), method: request.method(), body: request.postDataBuffer()?.toString('latin1') ?? '' }); });
  const save = async (page: Page, words: string) => { const sheet = page.getByRole('dialog', { name: 'Edit message' }); await sheet.getByRole('textbox', { name: 'Message' }).fill(words); await sheet.getByRole('button', { name: 'Save' }).click(); return sheet; };
  try {
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); await setUp(adam.page); await notNow(adam.page);
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    const id = chatId(sara.page); await expect(composer(adam.page)).toBeVisible({ timeout: 12_000 }); await say(adam.page, 'Can I take Saturday');
    await expect(bubble(sara.page, 'Can I take')).toBeVisible({ timeout: 12_000 }); await bubble(sara.page, 'Can I take').getByRole('button', { name: /^Reply to Adam Diaz/u }).click(); await expect(bar(sara.page)).toContainText('Replying to Adam Diaz');
    await say(sara.page, 'Yes, that works'); await expect(bar(sara.page)).toHaveCount(0); await expect(bubble(sara.page, 'Yes, that').locator('.msg-quote')).toContainText('Adam Diaz');
    const quote = bubble(adam.page, 'Yes, that').locator('.msg-quote'); await expect(quote).toContainText('You', { timeout: 12_000 }); await expect(quote).toContainText('Can I take Saturday');
    await adam.page.reload(); await expect(bubble(adam.page, 'Can I take')).toContainText('Read');

    // An edit whose answer is lost: the words stay in the sheet, and Save again is the same edit.
    const original = await bubble(adam.page, 'Can I take').getAttribute('data-message') ?? '', path = (url: URL) => url.pathname === `/api/v1/messages/private/${id}`; let turn = 0;
    await adam.page.route(path, async route => {
      if (route.request().method() !== 'PATCH') { await route.continue(); return; }
      turn += 1; if (turn === 1) { await route.fulfill({ status: 409, json: { code: 'STATE_CONFLICT', request_id: 'x', message: 'x' } }); return; }
      if (turn === 2) { await route.fetch(); await route.abort('connectionreset'); return; }
      await route.continue();
    });
    await (await mine(adam.page, 'Can I take')).getByRole('button', { name: 'Edit' }).click(); const sheet = await save(adam.page, 'Can I take Friday');
    await expect(sheet.getByText('Sara will see “Edited” next to it.')).toBeVisible(); await expect(sheet.getByRole('alert')).toContainText('Your text is still here'); await expect(sheet.getByRole('textbox')).toHaveValue('Can I take Friday');
    await sheet.getByRole('button', { name: 'Save' }).click(); await expect(sheet.getByRole('alert')).toContainText('Not saved yet'); await expect(sheet.getByRole('textbox')).toHaveValue('Can I take Friday');
    await sheet.getByRole('button', { name: 'Save' }).click(); await expect(sheet).toHaveCount(0); await adam.page.unroute(path);
    await expect(bubble(adam.page, 'Can I take Friday')).toContainText('Edited'); await expect(quote).toContainText('Friday');
    expect((await at.inspect.query<{ version: number }>('SELECT version FROM bm.msg_messages WHERE id=$1', [original])).rows[0]?.version).toBe(2);
    // The other open screen gets it like any other change, says so, and its quote follows. Reading starts again and is recorded for the new words.
    await refresh(sara.page); await expect(bubble(sara.page, 'Can I take Friday')).toContainText('Edited'); await expect(bubble(sara.page, 'Yes, that').locator('.msg-quote')).toContainText('Friday'); await expect(sara.page.getByText('Saturday')).toHaveCount(0);
    await expect.poll(async () => { await refresh(adam.page); return await bubble(adam.page, 'Can I take Friday').textContent(); }, { timeout: 12_000 }).toMatch(/Edited.*Read/u);
    const reads = sent.filter(item => item.url.endsWith('/reads')).map(item => JSON.parse(item.body) as { ids: string[]; versions: number[] }); expect(reads.some(item => item.versions[item.ids.indexOf(original)] === 2)).toBe(true);
    // Nothing readable, and not which message is answered, was in any request about the chat.
    const chatRequests = sent.filter(item => item.url.includes('/messages/private')); expect(chatRequests.some(item => item.method === 'POST' && item.body.includes('envelope'))).toBe(true);
    for (const words of ['Saturday', 'Friday', 'that works', 'reply']) expect(sent.some(item => item.url.includes(words) || item.body.includes(words))).toBe(false);
    // The original's id is there for its own sending and editing only, never in Sara's reply and never in an address.
    expect(chatRequests.filter(item => item.url.includes(original) || item.body.includes(original)).map(item => item.method)).toEqual(['POST', 'PATCH', 'PATCH', 'PATCH']);
    expect(await adam.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toMatch(/Friday|Saturday/u);
    // Photos: the picture stays after an edit, and may have no words.
    await adam.page.getByLabel('Choose a photo').setInputFiles({ name: 'note.png', mimeType: 'image/png', buffer: await picture(adam.page) }); await expect(adam.page.getByAltText('Photo to send')).toBeVisible(); await say(adam.page, 'This one');
    await (await mine(adam.page, 'This one')).getByRole('button', { name: 'Edit' }).click(); await save(adam.page, ''); await expect(adam.page.locator('.msg-bubble').last()).toContainText('Edited'); await expect(adam.page.getByRole('button', { name: 'Open Photo from you' }).locator('img')).toHaveCount(1);
    await refresh(sara.page); await expect(sara.page.getByRole('button', { name: 'Open Photo from Adam Diaz' }).locator('img')).toHaveCount(1); await sara.page.locator('.msg-bubble').last().getByRole('button', { name: /^Reply/u }).click(); await expect(bar(sara.page)).toContainText('Photo'); await sara.page.getByRole('button', { name: 'Cancel reply' }).click();

    // Many messages later the original is not on the screen: it says so until a tap finds it, without asking for it by its id.
    await at.inspect.query(`WITH c AS (UPDATE bm.msg_channels SET last_seq=last_seq+200 WHERE tenant_id=$1 AND id=$2 RETURNING last_seq-200 AS last), r AS (UPDATE bm.msg_messages m SET seq=c.last+199 FROM c WHERE m.channel_id=$2 AND m.author_id=$3)
      INSERT INTO bm.msg_messages (tenant_id,id,channel_id,kind,seq,author_id,removed_at,version) SELECT $1, gen_random_uuid(), $2, 'private', c.last+n, $3, clock_timestamp(), 2 FROM c, generate_series(1,70) n`, [at.target.tenantId, id, at.sara.userId]);
    await adam.page.reload(); await expect(quote).toContainText('An earlier message. Tap to show it.'); await quote.click(); await expect(bubble(adam.page, 'Can I take Friday')).toBeFocused({ timeout: 15_000 }); await expect(bubble(adam.page, 'Can I take Friday')).toBeInViewport(); await expect(quote).toContainText('Can I take Friday');

    // Blocked: nobody can reply or edit, and one can still delete one's own.
    await sara.page.reload(); await sara.page.getByRole('button', { name: 'Chat options' }).click(); await sara.page.getByRole('button', { name: 'Block Adam' }).click(); await sara.page.getByRole('dialog', { name: 'Block Adam?' }).getByRole('button', { name: 'Block', exact: true }).click();
    await expect(sara.page.getByRole('region', { name: 'Sending is stopped' })).toBeVisible(); await expect(sara.page.getByRole('button', { name: /^Reply to/u })).toHaveCount(0);
    const options = await mine(sara.page, 'Yes, that'); await expect(options.getByRole('button', { name: 'Delete' })).toBeVisible(); await expect(options.getByRole('button', { name: /Reply|Edit/u })).toHaveCount(0); await sara.page.keyboard.press('Escape');
    await expect(adam.page.getByRole('region', { name: 'Sending is stopped' })).toBeVisible({ timeout: 12_000 }); await expect(adam.page.getByRole('button', { name: /^Reply to/u })).toHaveCount(0);
    await deleteOwn(adam.page, 'Can I take Friday'); await expect(quote).toContainText('Message removed'); await expect(quote).not.toContainText('Friday');
  } finally { await close(at, adam.context, sara.context); }
});

test('Replying and editing fit a 320 and a 390 phone and a computer, in light and dark', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const at = await world('reply looks'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), omar = await as(browser, at.omar), shots = process.env.MESSAGES_SHOTS;
  const { page } = adam, team = `${home(at)}&view=team`;
  const shot = async (name: string) => { await page.waitForTimeout(250); await page.screenshot({ path: shots ? `${shots}/${name}.png` : info.outputPath(`${name}.png`) }); expect(await fits(page), name).toBe(true); expect(await small(page), name).toEqual([]); };
  const answer = async (who: Page, text: string, words: string) => { await refresh(who); await bubble(who, text).getByRole('button', { name: /^Reply/u }).click(); await say(who, words); };
  try {
    await omar.page.goto(team); await say(omar.page, 'Cooler 2 was at 45 degrees this morning. Somebody has to look at it before the milk delivery comes at noon, or we lose all of it again like last week.'); await say(omar.page, 'The ice is in the freezer.');
    await sara.page.goto(team); await say(sara.page, 'Thanks Omar. The repair is booked for Friday.'); await (await mine(sara.page, 'Thanks Omar')).getByRole('button', { name: 'Edit' }).click();
    await sara.page.getByRole('dialog', { name: 'Edit message' }).getByRole('textbox').fill('Thanks Omar. The repair is booked for Saturday.'); await sara.page.getByRole('button', { name: 'Save' }).click(); await expect(bubble(sara.page, 'Saturday')).toContainText('Edited');
    await page.goto(team); await answer(page, 'Cooler 2', 'It was 38 degrees when I checked just now.'); await answer(sara.page, 'The ice is', 'The ice is by the back door.'); await deleteOwn(omar.page, 'The ice is in');
    // The private chat: a question, an answer to it, and an edited one.
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page); await page.goto(home(at)); await openPrivate(page, 'Sara Haddad'); await setUp(page); await notNow(page);
    const chat = page.url(); await say(page, 'Can I take Saturday morning instead of Sunday?'); await sara.page.goto(chat); await answer(sara.page, 'Can I take', 'Yes, that works. I will change the schedule.');
    await say(page, 'Thank you. I will be there at 8.'); await (await mine(page, 'Thank you')).getByRole('button', { name: 'Edit' }).click(); await page.getByRole('dialog', { name: 'Edit message' }).getByRole('textbox').fill('Thank you. I will be there at 7.'); await page.getByRole('button', { name: 'Save' }).click(); await expect(bubble(page, 'at 7')).toContainText('Edited');
    for (const [width, height, theme] of [[390, 844, 'light'], [390, 844, 'dark'], [320, 640, 'light'], [1280, 820, 'light'], [1280, 820, 'dark']] as const) {
      const at = `${width}-${theme}`; await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: theme });
      await page.goto(team); await expect(bubble(page, 'by the back door').locator('.msg-quote')).toContainText('Message removed'); await page.waitForTimeout(1500); await page.reload(); await expect(bubble(page, 'It was 38')).toBeVisible(); await shot(`after-${at}`);
      await bubble(page, 'Saturday').getByRole('button', { name: /^Reply/u }).click(); await composer(page).fill('I will be there to open the door for them.'); await expect(bar(page)).toBeInViewport({ ratio: 1 }); await shot(`replying-${at}`); await page.getByRole('button', { name: 'Cancel reply' }).click(); await composer(page).fill('');
      const sheet = await mine(page, 'It was 38'); await expect(sheet.getByRole('button', { name: 'Reply' })).toBeVisible(); await shot(`own-message-${at}`);
      await sheet.getByRole('button', { name: 'Edit' }).click(); await shot(`edit-${at}`); await page.getByRole('dialog', { name: 'Edit message' }).getByRole('button', { name: 'Cancel' }).click();
      await bubble(page, 'It was 38').locator('.msg-quote').click(); await expect(bubble(page, 'Cooler 2')).toHaveClass(/--found/u); await shot(`found-${at}`);
      await page.goto(chat); await expect(bubble(page, 'at 7')).toBeVisible(); await shot(`private-chat-${at}`);
      await bubble(page, 'Yes, that').getByRole('button', { name: /^Reply/u }).click(); await shot(`private-replying-${at}`); await page.getByRole('button', { name: 'Cancel reply' }).click();
      await (await mine(page, 'at 7')).getByRole('button', { name: 'Edit' }).click(); await shot(`private-edit-${at}`); await page.keyboard.press('Escape');
    }
  } finally { await close(at, adam.context, sara.context, omar.context); }
});

test('A hidden tab neither asks for messages nor counts as reading; it catches up on return', async ({ browser }) => {
  test.setTimeout(90_000);
  const at = await world('hidden'), adam = await as(browser, at.adam), sara = await as(browser, at.sara);
  const visible = (page: Page, state: 'hidden' | 'visible') => page.evaluate(value => { Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value }); document.dispatchEvent(new Event('visibilitychange')); }, state);
  try {
    await adam.page.goto(`${home(at)}&view=team`); await expect(composer(adam.page)).toBeVisible(); await visible(adam.page, 'hidden');
    let asked = 0; adam.page.on('request', request => { if (/messages\/(team|reads)/u.test(request.url())) asked += 1; });
    await sara.page.goto(`${home(at)}&view=team`); await say(sara.page, 'Are you there?');
    await adam.page.waitForTimeout(7000); expect(asked).toBe(0); await expect(adam.page.getByText('Are you there?')).toHaveCount(0);
    await visible(adam.page, 'visible'); await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'Are you there?' })).toBeVisible({ timeout: 3000 });
    await expect.poll(async () => (await get(sara.page, `/team?location=${at.location}`)).text, { timeout: 8000 }).toContain('"read_count":1');
  } finally { await close(at, adam.context, sara.context); }
});

test('Private chat: two people only; a new phone opens the whole history with only the recovery code', async ({ browser }) => {
  test.setTimeout(240_000);
  const at = await world('private'), adam = await as(browser, at.adam), sara = await as(browser, at.sara, 1280, 900), omar = await as(browser, at.omar), owner = await as(browser, at.target.owner, 1280, 900);
  const fresh: BrowserContext[] = [], secret = 'Can I take Saturday instead of Sunday', bodies: string[] = [];
  for (const { page } of [adam, sara]) page.on('request', request => { bodies.push(`${request.url()} ${request.postDataBuffer()?.toString('latin1') ?? ''}`); });
  try {
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad');
    const adamCode = await setUp(adam.page); await notNow(adam.page);
    const id = chatId(adam.page);
    await expect(adam.page.getByText('Sara has not set up private chat yet.', { exact: false })).toBeVisible(); await expect(composer(adam.page)).toHaveCount(0);
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page); expect(chatId(sara.page)).toBe(id);
    await expect(composer(adam.page)).toBeVisible({ timeout: 12_000 });
    await say(adam.page, secret);
    await expect(sara.page.locator('.msg-bubble').filter({ hasText: secret })).toBeVisible({ timeout: 12_000 });
    await say(sara.page, 'Yes, that works');
    await adam.page.getByLabel('Choose a photo').setInputFiles({ name: 'note.png', mimeType: 'image/png', buffer: await picture(adam.page) }); await expect(adam.page.getByAltText('Photo to send')).toBeVisible();
    await adam.page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(adam.page.getByRole('button', { name: 'Open Photo from you' }).locator('img')).toHaveCount(1);
    await expect(sara.page.getByRole('button', { name: 'Open Photo from Adam Diaz' }).locator('img')).toHaveCount(1, { timeout: 12_000 });
    // The sender sees "Read" on their own message only.
    await adam.page.reload(); await expect(adam.page.locator('.msg-bubble--mine').filter({ hasText: secret })).toContainText('Read');
    await expect(adam.page.locator('.msg-bubble:not(.msg-bubble--mine)').filter({ hasText: 'that works' }).getByText(/^(Read|Sent)$/u)).toHaveCount(0);
    // The list shows the last words, opened on this phone; the address and the title never do.
    await sara.page.goto(home(at)); await expect(sara.page.locator('.msg-row').filter({ hasText: 'Adam Diaz' })).toContainText('Photo'); expect(await sara.page.title()).not.toContain('Adam'); expect(sara.page.url()).not.toContain('Adam');

    // Nothing readable left the two browsers, and nothing readable is kept: not in requests, the database or the phone's storage.
    for (const plain of [secret, 'Yes, that works', adamCode, adamCode.replaceAll('-', '')]) expect(bodies.some(text => text.includes(plain) || text.includes(encodeURIComponent(plain)))).toBe(false);
    const rows = await at.inspect.query<{ all: string }>('SELECT string_agg(m::text, chr(10)) AS all FROM bm.msg_messages m WHERE tenant_id=$1', [at.target.tenantId]); expect(rows.rows[0]?.all).not.toContain('Saturday');
    expect(await adam.page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toMatch(/Saturday|that works/u);

    // The owner, another employee: no chat, no messages, no readers.
    const message = (JSON.parse((await get(adam.page, `/private/${id}`)).text) as { items: { id: string }[] }).items[0]?.id ?? '';
    for (const page of [owner.page, omar.page]) {
      await page.goto(`${home(at)}&view=private&id=${id}`); await page.waitForTimeout(300);
      expect((await get(page, `/private/${id}`)).status).toBe(404); expect((await get(page, `/items/${message}/readers`)).status).toBe(404);
      expect((await get(page, `/home?location=${at.location}`)).text).not.toContain(id);
    }
    await setUp(omar.page); await notNow(omar.page).catch(() => undefined); await expect(omar.page.getByText('This chat is not available to you.')).toBeVisible();

    // A new phone: no key there. A wrong code is refused; the right one opens everything.
    const phone = await as(browser, at.adam); fresh.push(phone.context);
    await phone.page.goto(`${home(at)}&view=private&id=${id}`); await expect(phone.page.getByRole('heading', { name: 'Open my old messages' })).toBeVisible();
    await phone.page.getByRole('radio', { name: /my own phone/u }).check();
    await phone.page.getByLabel('Recovery code').fill('AAAA-'.repeat(6) + 'AAAA'); await phone.page.getByRole('button', { name: 'Open with my code' }).click(); await expect(phone.page.locator('.msg-problem')).toContainText('does not open your messages');
    await phone.page.getByLabel('Recovery code').fill(adamCode.toLowerCase().replaceAll('-', ' ')); await phone.page.getByRole('button', { name: 'Open with my code' }).click();
    await expect(phone.page.locator('.msg-bubble--mine').filter({ hasText: secret })).toBeVisible(); await expect(phone.page.locator('.msg-bubble').filter({ hasText: 'Yes, that works' })).toBeVisible(); await expect(phone.page.getByRole('button', { name: 'Open Photo from you' }).locator('img')).toHaveCount(1);
    await phone.page.reload(); await expect(phone.page.locator('.msg-bubble').filter({ hasText: 'Yes, that works' })).toBeVisible();
    await say(phone.page, 'From my new phone'); await sara.page.goto(`${home(at)}&view=private&id=${id}`); await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'From my new phone' })).toBeVisible();

    // Both see the same security number.
    const number = async (page: Page) => { await page.getByRole('button', { name: 'Chat options' }).click(); await page.getByRole('button', { name: 'Check security number' }).click(); const groups = page.getByRole('list', { name: 'Security number' }).getByRole('listitem'); await expect(groups).toHaveCount(12); const text = await groups.allTextContents(); await page.getByRole('button', { name: 'Close' }).click(); return text; };
    const mine = await number(phone.page); expect(mine.every(group => /^\d{5}$/u.test(group))).toBe(true); expect(await number(sara.page)).toEqual(mine);

    // A shared phone keeps the key in the tab only: after closing it, the code is asked again.
    const shared = await as(browser, at.adam); fresh.push(shared.context);
    await shared.page.goto(`${home(at)}&view=private&id=${id}`); await shared.page.getByRole('radio', { name: /shared phone/u }).check(); await shared.page.getByLabel('Recovery code').fill(adamCode); await shared.page.getByRole('button', { name: 'Open with my code' }).click();
    await expect(shared.page.locator('.msg-bubble').filter({ hasText: secret })).toBeVisible();
    await shared.page.getByRole('link', { name: 'Back to messages' }).click(); await shared.page.getByRole('link', { name: /Sara Haddad/u }).click(); await expect(shared.page.locator('.msg-bubble').filter({ hasText: secret })).toBeVisible();
    await shared.page.reload(); await expect(shared.page.getByRole('heading', { name: 'Open my old messages' })).toBeVisible();
  } finally { await close(at, adam.context, sara.context, omar.context, owner.context, ...fresh); }
});

test('Private chat: a changed key stops sending, a new code replaces the old one, block, remove and no longer together', async ({ browser }) => {
  test.setTimeout(240_000);
  const at = await world('keys'), adam = await as(browser, at.adam), sara = await as(browser, at.sara, 1280, 900), fresh: BrowserContext[] = [];
  try {
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); const first = await setUp(adam.page); await notNow(adam.page);
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    const id = chatId(sara.page), chat = `${home(at)}&view=private&id=${id}`;
    await say(sara.page, 'First words'); await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'First words' })).toBeVisible({ timeout: 12_000 });

    // A new recovery code: the old one stops working.
    await adam.page.goto(`${home(at)}&view=keys`); await adam.page.getByRole('button', { name: 'New recovery code' }).click();
    const sheet = adam.page.getByRole('dialog', { name: 'New recovery code' }); await sheet.getByLabel('Current code').fill(first); await sheet.getByRole('button', { name: 'Use my code' }).click();
    await expect(sheet.locator('.msg-code code')).toHaveCount(7); const second = await sheet.getByRole('list', { name: 'Your recovery code' }).locator('code').allTextContents(); expect(second).toHaveLength(7); await sheet.getByRole('button', { name: 'I saved it' }).click(); await typeBack(adam.page, second, 'Use the new code');
    await expect(adam.page.getByText('For up to a year, the old one can still open your messages')).toBeVisible();
    const phone = await as(browser, at.adam); fresh.push(phone.context);
    await phone.page.goto(chat); await phone.page.getByRole('radio', { name: /my own phone/u }).check();
    await phone.page.getByLabel('Recovery code').fill('AAAA-'.repeat(6) + 'AAAA'); await phone.page.getByRole('button', { name: 'Open with my code' }).click(); await expect(phone.page.locator('.msg-problem')).toContainText('does not open your messages');

    // Start again: a strong question first, then a new key. Old messages are shown as closed, never hidden.
    await phone.page.getByText('I lost my code').click(); await phone.page.getByRole('button', { name: 'Start again', exact: true }).click();
    const ask = phone.page.getByRole('dialog', { name: 'Start again?' }); await expect(ask.getByText(/never be able to open your old private messages/u)).toBeVisible(); await expect(ask.getByRole('button', { name: /Lose my old messages/u })).toBeDisabled();
    await ask.getByLabel('Type START AGAIN').fill('start again'); await ask.getByRole('button', { name: /Lose my old messages/u }).click();
    await setUp(phone.page); await notNow(phone.page);
    await expect(phone.page.locator('.msg-bubble').first()).toContainText("This message can't be opened"); await say(phone.page, 'Hello from a new key');

    // Sara is told, cannot send and does not see it as Adam's until she continues.
    const stopped = sara.page.getByRole('region', { name: 'Sending is stopped' });
    await expect(stopped).toContainText('Adam’s security key changed', { timeout: 12_000 }); await expect(composer(sara.page)).toHaveCount(0); await expect(sara.page.getByText('Hello from a new key')).toHaveCount(0);
    await stopped.getByRole('button', { name: 'Continue' }).click();
    await expect(composer(sara.page)).toBeVisible(); await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'Hello from a new key' })).toBeVisible(); await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'First words' })).toBeVisible();
    await say(sara.page, 'Welcome back'); await expect(phone.page.locator('.msg-bubble').filter({ hasText: 'Welcome back' })).toBeVisible({ timeout: 12_000 });
    // The old phone holds only the older key now: it says so plainly, still shows the older messages, and cannot send.
    await adam.page.goto(chat); const older = adam.page.getByRole('region', { name: 'Sending is stopped' });
    await expect(older).toContainText('Private chat was started again on another device.'); await expect(older).toContainText('check it now'); await expect(composer(adam.page)).toHaveCount(0);
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'First words' })).toBeVisible(); await expect(adam.page.locator('.msg-bubble').last()).toContainText("can't be opened here");
    await older.getByRole('button', { name: 'Open private chat here' }).click(); await adam.page.getByRole('radio', { name: /my own phone/u }).check(); await adam.page.getByLabel('Recovery code').fill(second.join('-')); await adam.page.getByRole('button', { name: 'Open with my code' }).click(); await expect(adam.page.getByText('That is an older code.', { exact: false })).toBeVisible();
    // The older code still opens the older messages on a new phone, and says the same.
    const third = await as(browser, at.adam); fresh.push(third.context); await third.page.goto(chat); await third.page.getByRole('radio', { name: /my own phone/u }).check(); await third.page.getByLabel('Recovery code').fill(second.join('-')); await third.page.getByRole('button', { name: 'Open with my code' }).click();
    await expect(third.page.getByRole('region', { name: 'Sending is stopped' })).toContainText('started again on another device'); await expect(third.page.locator('.msg-bubble').filter({ hasText: 'First words' })).toBeVisible();
    // The notice about it leads to the private chat security screen.
    await third.page.goto('/messages?view=private'); await expect(third.page.getByRole('heading', { name: 'Open private chat here' })).toBeVisible();

    // Remove one's own message.
    await sara.page.getByRole('button', { name: /^Options for your message/u }).last().click(); await sara.page.getByRole('dialog', { name: 'Your message' }).getByRole('button', { name: 'Delete' }).click(); await sara.page.getByRole('dialog', { name: 'Delete this message?' }).getByRole('button', { name: 'Delete' }).click();
    await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'Message removed' })).toHaveCount(1); await expect(sara.page.getByText('Welcome back')).toHaveCount(0);

    // Block and unblock.
    await sara.page.getByRole('button', { name: 'Chat options' }).click(); await sara.page.getByRole('button', { name: 'Block Adam' }).click(); await sara.page.getByRole('dialog', { name: 'Block Adam?' }).getByRole('button', { name: 'Block', exact: true }).click();
    await expect(stopped).toContainText('You blocked Adam.'); const phoneStop = phone.page.getByRole('region', { name: 'Sending is stopped' }); await expect(phoneStop).toContainText("You can’t write here now", { timeout: 12_000 }); await expect(phoneStop).not.toContainText('blocked');
    await stopped.getByRole('button', { name: 'Unblock' }).click(); await expect(composer(sara.page)).toBeVisible();

    // Adam leaves the store: both can still read, nobody can send.
    await at.inspect.query("UPDATE bm.employee_location_assignments SET active_until=CURRENT_DATE-1, status='inactive' WHERE tenant_id=$1 AND employee_membership_id=$2", [at.target.tenantId, at.adam.membershipId]);
    await expect(stopped).toContainText('may no longer work at the same store', { timeout: 12_000 }); await expect(sara.page.locator('.msg-bubble').filter({ hasText: 'First words' })).toBeVisible();
  } finally { await close(at, adam.context, sara.context, ...fresh); }
});

test('A shared phone: after Ann signs out, Ben finds no key, words or reading of hers', async ({ browser }) => {
  test.setTimeout(180_000);
  const at = await world('shared'), sara = await as(browser, at.sara), context = await browser.newContext(), page = await context.newPage(); await page.setViewportSize({ width: 390, height: 844 });
  const signIn = async (userId: string) => {
    const email = (await at.inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [userId])).rows[0]?.email ?? '';
    await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click(); await expect(page.getByText('A one-time code was sent')).toBeVisible({ timeout: 20_000 });
    const captured = await (await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } })).json() as { otp: string };
    await page.getByLabel('One-time code').fill(captured.otp); await page.getByRole('button', { name: 'Verify and sign in' }).click(); await expect(page).not.toHaveURL(/sign-in$/u); await expect(page.locator('main').first()).toBeVisible();
  };
  // A move inside the app, without a new page, so memory would survive if nothing cleared it.
  const inside = async (path: string) => { await page.evaluate(to => { (window as unknown as { next: { router: { push: (href: string) => void } } }).next.router.push(to); }, path); };
  try {
    await sara.page.goto(home(at)); await post(sara.page, 'Ice is late', 'It comes at noon.'); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    await page.goto('/sign-in'); await signIn(at.adam.userId);
    await page.goto(home(at)); await page.getByRole('link', { name: /Ice is late/u }).click(); await expect(page.getByRole('heading', { name: 'Ice is late' })).toBeVisible(); await page.waitForTimeout(1500); await page.getByRole('link', { name: 'Back to messages' }).click();
    await openPrivate(page, 'Sara Haddad'); await setUp(page, true); await notNow(page); await say(page, 'Ann private words'); await composer(page).fill('Ann private draft');
    await page.getByRole('link', { name: 'Back to messages' }).click(); await page.getByRole('link', { name: /Crown Belair team/u }).click(); await composer(page).fill('Ann team draft');
    const mark = await page.evaluate(() => { (window as unknown as { annTab?: boolean }).annTab = true; return true; }); expect(mark).toBe(true);
    await inside('/account/security'); await page.getByRole('button', { name: 'Sign out and revoke this session' }).click(); await expect(page).toHaveURL(/\/sign-in$/u);
    // A new page was loaded: nothing of the old one is in memory.
    await expect.poll(() => page.evaluate(() => (window as unknown as { annTab?: boolean }).annTab ?? false)).toBe(false);
    await signIn(at.omar.userId); await inside(home(at));
    await expect(page.getByRole('link', { name: /Ice is late/u })).toContainText('New'); await page.getByRole('link', { name: /Crown Belair team/u }).click(); await expect(composer(page)).toHaveValue('');
    await page.getByRole('link', { name: 'Back to messages' }).click(); await openPrivate(page, 'Sara Haddad'); await expect(page.getByRole('heading', { name: 'Set up private chat' })).toBeVisible(); await expect(page.getByText(/Ann private/u)).toHaveCount(0);
    // Nothing was kept on the phone for either of them.
    const kept = await page.evaluate(async () => { if (!(await indexedDB.databases()).some(item => item.name === 'bm-messages')) return 0; const database = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open('bm-messages'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(new Error('storage')); });
      const count = await new Promise<number>((resolve, reject) => { const request = database.transaction('keys').objectStore('keys').count(); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(new Error('storage')); }); database.close(); return count; });
    expect(kept).toBe(0);
    expect(await draftsOnPhone(page)).toEqual({ rows: 0, readable: '' });
  } finally { await close(at, sara.context, context); }
});

test('A message made up with an invented old key is never shown as someone\'s words, in the chat or in the list', async ({ browser }) => {
  test.setTimeout(120_000);
  const at = await world('forged'), adam = await as(browser, at.adam), sara = await as(browser, at.sara);
  try {
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); await setUp(adam.page); await notNow(adam.page); await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    const chat = chatId(sara.page); await say(sara.page, 'Real words'); await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'Real words' })).toBeVisible({ timeout: 12_000 });
    // Someone with the whole database invents an old key of Sara's and writes with it, once as Sara and once as Adam himself.
    const adamKey = (await at.inspect.query<{ key_id: string; public_key: Buffer }>('SELECT key_id, public_key FROM bm.msg_user_keys WHERE tenant_id=$1 AND user_id=$2 AND active', [at.target.tenantId, at.adam.userId])).rows[0];
    if (adamKey === undefined) throw Error('No key');
    const invented = await generateAccountKey();
    await at.inspect.query('INSERT INTO bm.msg_user_keys (tenant_id,user_id,key_id,public_key,active,retired_at) VALUES ($1,$2,$3,$4,false,clock_timestamp())', [at.target.tenantId, at.sara.userId, invented.keyId, Buffer.from(invented.publicKey, 'base64url')]);
    for (const [author, words] of [[at.adam.userId, 'I quit'], [at.sara.userId, 'Send me the safe code']] as const) {
      const id = randomUUID(), made = await encryptMessage({ myPrivate: invented.privateKey, myKeyId: invented.keyId, theirPublicKey: adamKey.public_key.toString('base64url'), theirKeyId: adamKey.key_id, conversationId: chat, messageId: id, senderUserId: author, content: { v: 1, text: words, photo: null } });
      // As Sara this one would open cleanly. As Adam the row only claims it: it must be refused for the invented key before anything is opened.
      const [sender, recipient] = author === at.adam.userId ? [adamKey.key_id, invented.keyId] : [made.sender_key_id, made.recipient_key_id];
      await at.inspect.query(`WITH c AS (UPDATE bm.msg_channels SET last_seq=last_seq+1 WHERE tenant_id=$1 AND id=$2 RETURNING last_seq)
        INSERT INTO bm.msg_messages (tenant_id,id,channel_id,kind,seq,author_id,sender_key_id,recipient_key_id,salt,iv,ciphertext) SELECT $1,$3,$2,'private',c.last_seq,$4,$5,$6,$7,$8,$9 FROM c`,
        [at.target.tenantId, chat, id, author, sender, recipient, Buffer.from(made.salt, 'base64url'), Buffer.from(made.iv, 'base64url'), Buffer.from(made.ciphertext, 'base64url')]);
    }
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'This message could not be verified.' })).toHaveCount(2, { timeout: 12_000 });
    await adam.page.getByRole('link', { name: 'Back to messages' }).click(); await expect(adam.page.locator('.msg-row').filter({ hasText: 'Sara Haddad' })).toContainText('Message could not be verified');
    await adam.page.reload(); await expect(adam.page.locator('.msg-row').filter({ hasText: 'Sara Haddad' })).toContainText('Message could not be verified'); await expect(adam.page.getByText(/safe code|I quit/u)).toHaveCount(0);
  } finally { await close(at, adam.context, sara.context); }
});

test('A passkey also opens the old messages on another browser', async ({ browser }) => {
  test.setTimeout(150_000);
  const at = await world('passkey'), sara = await as(browser, at.sara), fresh: BrowserContext[] = [];
  const email = (await at.inspect.query<{ email: string }>('SELECT email FROM bm_auth.users WHERE id=$1', [at.adam.userId])).rows[0]?.email ?? '';
  const signIn = async (page: Page) => {
    await page.goto('/sign-in'); await page.getByLabel('Email address').fill(email); await page.getByRole('button', { name: 'Send one-time code' }).click(); await expect(page.getByText('A one-time code was sent')).toBeVisible({ timeout: 20_000 });
    const captured = await (await page.request.get(`/api/test/otp?email=${encodeURIComponent(email)}`, { headers: { authorization: `Bearer ${process.env.AUTH_TEST_CAPTURE_TOKEN}` } })).json() as { otp: string };
    await page.getByLabel('One-time code').fill(captured.otp); await page.getByRole('button', { name: 'Verify and sign in' }).click(); await expect(page).not.toHaveURL(/sign-in$/u);
  };
  const authenticator = async (page: Page) => { const cdp = await page.context().newCDPSession(page); await cdp.send('WebAuthn.enable');
    const added = await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', ctap2Version: 'ctap2_1', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true } }); return { cdp, id: added.authenticatorId }; };
  try {
    const one = await browser.newContext(), page = await one.newPage(); fresh.push(one); await page.setViewportSize({ width: 390, height: 844 });
    const key = await authenticator(page); await signIn(page);
    await page.goto('/account/security'); await page.getByRole('button', { name: 'Register a passkey' }).click(); await expect(page.getByText('Passkey registered.')).toBeVisible();
    await page.goto(home(at)); await openPrivate(page, 'Sara Haddad'); await setUp(page);
    await page.getByRole('button', { name: 'Also open with my passkey' }).click();
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    await expect(composer(page)).toBeVisible({ timeout: 12_000 }); await say(page, 'Sent from the first phone'); const chat = page.url();

    const kept = (await key.cdp.send('WebAuthn.getCredentials', { authenticatorId: key.id })).credentials;
    // The same passkey on another browser, as a synced passkey would be.
    const two = await browser.newContext(), other = await two.newPage(); fresh.push(two); const copy = await authenticator(other); await signIn(other);
    for (const credential of kept) await copy.cdp.send('WebAuthn.addCredential', { authenticatorId: copy.id, credential });
    await other.goto(chat); await other.getByRole('radio', { name: /my own phone/u }).check(); await other.getByRole('button', { name: 'Open with my passkey' }).click();
    const opened = other.locator('.msg-bubble').filter({ hasText: 'Sent from the first phone' }), refused = other.locator('.msg-problem').filter({ hasText: /recovery code/u });
    await expect(opened.or(refused).first()).toBeVisible();
    // CDP does not carry the PRF secret with a copied credential, so a copy may be refused; then the screen says to use the code.
    test.info().annotations.push({ type: 'passkey on a second browser', description: await opened.isVisible() ? 'opened' : 'refused by the copied virtual credential, code offered' });
    console.log(`Second browser with the same passkey: ${await opened.isVisible() ? 'opened' : 'refused, code offered'}`);

    // The same authenticator after the browser's storage is gone: the passkey alone brings everything back.
    await page.evaluate(async () => { for (const database of await indexedDB.databases()) if (database.name !== undefined) indexedDB.deleteDatabase(database.name); });
    await page.goto(chat); await expect(page.getByRole('heading', { name: 'Open my old messages' })).toBeVisible();
    await page.getByRole('radio', { name: /my own phone/u }).check(); await page.getByRole('button', { name: 'Open with my passkey' }).click();
    await expect(page.locator('.msg-bubble').filter({ hasText: 'Sent from the first phone' })).toBeVisible();
  } finally { await close(at, sara.context, ...fresh); }
});

test('Several stores: the person chooses one; support has no Messages', async ({ browser }) => {
  test.setTimeout(90_000);
  const at = await world('stores'), owner = await as(browser, at.target.owner), support = await createSupportActor(at.pool, at.inspect, at.target, { label: 'support', mode: 'FULL', recordTypes: ['locations', 'operations'], actions: ['view'], fields: ['locations.settings'] }), helper = await as(browser, support, 1280, 900);
  try {
    await owner.page.goto('/messages'); await owner.page.getByRole('list', { name: 'Stores' }).getByRole('link', { name: 'Crown Belair' }).click(); await expect(owner.page.getByRole('heading', { name: 'Announcements' })).toBeVisible();
    await helper.page.goto('/'); await expect(helper.page.getByRole('navigation', { name: 'Primary navigation' })).toBeVisible(); await expect(helper.page.getByRole('link', { name: 'Messages' })).toHaveCount(0);
    await helper.page.goto('/messages'); await expect(helper.page.getByText(/Support can.t open the messages/u)).toBeVisible(); expect((await get(helper.page, `/home?location=${at.location}`)).status).toBe(404);
  } finally { await close(at, owner.context, helper.context); }
});

// Owner, 31 Dec 2026: the number adds up every store, so the page says which store it is about.
for (const width of [390, 1280]) test(`The number leads to the store: labels on the list and inside a store (${width}px)`, async ({ browser }, info) => {
  const at = await world('where'), [, second] = at.target.locations;
  await at.inspect.query("UPDATE bm.locations SET name='Liberty' WHERE tenant_id=$1 AND id=$2", [at.target.tenantId, second]);
  const lena = await createTenantActor(at.pool, at.target, 'employee', [second], 'Lena'), hers = await as(browser, lena), adam = await as(browser, at.adam), owner = await as(browser, at.target.owner, width);
  try {
    await hers.page.goto(`/messages?location=${second}&view=team`); await say(hers.page, 'The freezer is off'); await say(hers.page, 'I called the technician');
    await owner.page.goto('/?location=all'); await owner.page.getByRole('banner').getByRole('link', { name: 'Messages, 2 unread' }).click();
    const stores = owner.page.getByRole('list', { name: 'Stores' }).getByRole('listitem');
    await expect(stores).toHaveCount(3); await expect(stores.first()).toContainText('Liberty'); await expect(stores.first()).toContainText('2 new');
    await expect(owner.page.getByText(/ new$/u)).toHaveCount(1); expect(await fits(owner.page)).toBe(true); expect(await small(owner.page)).toEqual([]);
    await owner.page.screenshot({ path: info.outputPath(`stores-${width}.png`) });
    // In another store: the way to the one with the messages, which opens that store.
    await adam.page.goto(`${home(at)}&view=team`); await say(adam.page, 'Milk is here');
    await stores.filter({ hasText: 'Crown Belair' }).getByRole('link').click();
    const others = owner.page.getByRole('navigation', { name: 'New at other stores' });
    await expect(others.getByRole('link')).toHaveText('Liberty2 new'); expect(await fits(owner.page)).toBe(true); expect(await small(owner.page)).toEqual([]);
    await owner.page.screenshot({ path: info.outputPath(`others-${width}.png`) });
    await others.getByRole('link').click(); await expect(owner.page.locator('.msg-head p')).toHaveText('Liberty');
    // Read by itself after a moment on the screen.
    const read = owner.page.waitForResponse(reply => reply.request().method() === 'POST' && reply.url().endsWith('/api/v1/messages/reads') && reply.ok());
    if (width < 1000) await owner.page.getByRole('link', { name: /Liberty team/u }).click();
    await expect(owner.page.locator('.msg-bubble').filter({ hasText: 'I called the technician' })).toBeVisible(); await read;
    // Read: the label goes.
    await expect(async () => { await owner.page.goto('/messages'); await expect(stores.filter({ hasText: 'Liberty' })).not.toContainText('new', { timeout: 1000 }); }).toPass({ timeout: 20_000 });
  } finally { await close(at, hers.context, adam.context, owner.context); }
});

test('Messages is one tap away for everyone: in the top bar of every page and near the top of the home page', async ({ browser }) => {
  const at = await world('entry'), shots = process.env.MESSAGES_SHOTS, people = [['employee', at.adam], ['manager', at.sara], ['owner', at.target.owner]] as const, omar = await as(browser, at.omar), open: BrowserContext[] = [omar.context];
  try {
    await omar.page.goto(home(at)); await post(omar.page, 'Ice machine is off', 'Use the bags in the freezer.');
    for (const [name, actor] of people) for (const [width, height] of [[390, 844], [320, 640], [1280, 820]] as const) {
      const { context, page } = await as(browser, actor, width, height); open.push(context);
      await page.goto(`/?location=${at.location}`);
      const top = page.getByRole('banner').getByRole('link', { name: 'Messages, 1 unread' }), card = page.locator('.home-messages');
      await expect(top).toBeInViewport({ ratio: 1 }); await expect(card).toContainText('New announcement: Ice machine is off'); await expect(card).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${name} ${width}`).toBe(true);
      expect(await page.locator('.header-messages, .header-notifications, .home-messages').evaluateAll(items => items.every(item => item.getBoundingClientRect().right <= document.documentElement.clientWidth))).toBe(true);
      // This manager has none of the areas the page shows: it says so instead of looking broken.
      if (name === 'manager') await expect(page.getByText(/Nothing on this page is open to you at this store/u)).toBeVisible();
      await expect(page.getByText('The overview is unavailable right now.')).toHaveCount(0);
      if (shots) await page.screenshot({ path: `${shots}/entry-${name}-${width}.png` });
      // Seeing the title here is not reading it.
      await page.waitForTimeout(1300); await page.reload(); await expect(top).toBeVisible();
      if (width === 320) { await page.goto(`/documents?location=${at.location}`); await expect(top).toBeInViewport({ ratio: 1 }); await top.click(); } else { await card.click(); }
      await expect(page.getByRole('heading', { name: 'Messages', level: 1 })).toBeVisible();
    }
  } finally { await close(at, ...open); }
});

test('Every screen fits a 320 and a 390 phone and a computer, in light and dark, with touch targets of 44 px', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const at = await world('looks'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), shots = process.env.MESSAGES_SHOTS;
  const shot = async (page: Page, name: string) => { await page.screenshot({ path: shots ? `${shots}/${name}.png` : info.outputPath(`${name}.png`) }); };
  try {
    await sara.page.goto(home(at)); await post(sara.page, 'Christmas Day hours', 'We open at 8 AM and close at 6 PM tomorrow. The evening shift ends at 6:30 PM so there is time to finish the PNC report.\n\nThank you all, and happy holidays.');
    await adam.page.goto(home(at)); await post(adam.page, 'Pump 4 card reader is down', 'Send customers inside to pay. I called the technician.');
    await sara.page.goto(`${home(at)}&view=team`); await say(sara.page, 'The repair is booked for Saturday.'); await adam.page.goto(`${home(at)}&view=team`); await say(adam.page, 'I will check the temperature again at 6.');
    await say(adam.page, 'A-very-long-word-without-any-space-that-must-never-push-the-page-sideways-on-a-small-phone-at-the-store');
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); await shot(adam.page, 'setup-1-390'); await adam.page.getByRole('button', { name: 'Continue' }).click(); await shot(adam.page, 'setup-2-390'); expect(await small(adam.page)).toEqual([]);
    await adam.page.getByRole('radio', { name: /my own phone/u }).check(); await adam.page.getByRole('button', { name: 'Continue' }).click(); await expect(adam.page.getByRole('button', { name: 'I saved it' })).toBeVisible(); await shot(adam.page, 'setup-3-390');
    await adam.page.setViewportSize({ width: 320, height: 640 }); expect(await fits(adam.page)).toBe(true); await shot(adam.page, 'setup-3-320'); expect(await small(adam.page)).toEqual([]);
    const code = await adam.page.locator('.msg-code code').allTextContents(); await adam.page.getByRole('button', { name: 'I saved it' }).click(); await shot(adam.page, 'setup-4-320'); await typeBack(adam.page, code); await adam.page.waitForTimeout(400); await shot(adam.page, 'setup-5-320'); await notNow(adam.page);
    const chat = adam.page.url(); await say(adam.page, 'Can I take Saturday morning instead of Sunday?'); await sara.page.goto(chat); await say(sara.page, 'Yes, that works. I will change the schedule.');
    const postId = (JSON.parse((await get(adam.page, `/home?location=${at.location}`)).text) as { announcements: { id: string; mine: boolean }[] }).announcements, mine = postId.find(item => item.mine)?.id ?? '', theirs = postId.find(item => !item.mine)?.id ?? '';
    await sara.page.goto(`${home(at)}&view=post&id=${mine}`); await sara.page.waitForTimeout(1800);
    const views = [['home', ''], ['team', '&view=team'], ['private', new URL(chat).search.replace(/^\?location=[^&]+/u, '')], ['post', `&view=post&id=${theirs}`], ['my-post', `&view=post&id=${mine}`], ['new', '&view=new'], ['keys', '&view=keys']] as const;
    for (const [width, height] of [[390, 844], [320, 640], [820, 1100], [1280, 820]] as const) for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark' && width === 320) continue;
      for (const [name, query] of views) {
        const page = name === 'new' && width === 1280 ? sara.page : adam.page;
        await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: theme });
        await page.goto(`${home(at)}${query}`); await expect(page.locator('.msg')).toBeVisible(); await page.waitForLoadState('networkidle'); await page.waitForTimeout(250);
        await shot(page, `${name}-${width}-${theme}`);
        expect(await fits(page), `${name} at ${width}`).toBe(true); expect(await small(page), `${name} at ${width}`).toEqual([]);
        if (name === 'team' || name === 'private') await expect(composer(page)).toBeInViewport({ ratio: 1 });
      }
    }
    // The keyboard alone sends a message, and the focus stays in the box.
    await adam.page.setViewportSize({ width: 1280, height: 820 }); await adam.page.goto(`${home(at)}&view=team`); await composer(adam.page).focus(); await adam.page.keyboard.type('By keyboard'); await adam.page.keyboard.press('Enter');
    await expect(adam.page.locator('.msg-bubble').filter({ hasText: 'By keyboard' })).toHaveCount(1); await expect(composer(adam.page)).toBeFocused();
  } finally { await close(at, adam.context, sara.context); }
});

/** A small real picture, made by the browser. */
async function picture(page: Page): Promise<Buffer> {
  return Buffer.from(await page.evaluate(() => { const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480; const draw = canvas.getContext('2d'); if (draw) { draw.fillStyle = '#3a7'; draw.fillRect(0, 0, 640, 480); draw.fillStyle = '#fff'; draw.fillRect(80, 80, 200, 120); } return canvas.toDataURL('image/png').split(',')[1] ?? ''; }), 'base64');
}

test('A guest sees Messages from the day they got access, and everyone sees who is a guest', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const at = await world('guests'), sara = await as(browser, at.sara), omar = await as(browser, at.omar), shots = process.env.MESSAGES_SHOTS, open: BrowserContext[] = [sara.context, omar.context];
  const shot = async (page: Page, name: string) => { await page.waitForTimeout(250); await page.screenshot({ path: shots ? `${shots}/${name}.png` : info.outputPath(`${name}.png`) }); expect(await fits(page), name).toBe(true); expect(await small(page), name).toEqual([]); };
  const team = `${home(at)}&view=team`, bubble = (page: Page, text: string) => page.locator('.msg-bubble').filter({ hasText: text });
  try {
    await sara.page.goto(home(at)); await post(sara.page, 'Old cash drawer rules', 'From last month.'); await sara.page.goto(team); await say(sara.page, 'Omar was late again on Monday.');
    // The guest signs up.
    const email = `guest-${randomUUID()}@example.invalid`, day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const made = await createGuest(at.pool, { sessionId: at.target.owner.sessionId, locationId: at.location, firstName: 'Ali', lastName: 'Hassan', email, periodFrom: day(0), periodTo: day(2), days: [{ date: day(0), start: null, end: null }], hourlyRate: null });
    const userId = (await at.inspect.query<{ id: string }>('UPDATE bm_auth.users SET email_verified=true WHERE email=$1 RETURNING id', [email])).rows[0]?.id ?? '';
    const start = async (tenantId: string | null) => { const sessionId = randomUUID(), sessionToken = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
      await at.pool.query(`INSERT INTO bm_auth.sessions (id,user_id,token,expires_at,auth_method,authenticated_at,selected_tenant_id) VALUES ($1,$2,$3,statement_timestamp()+interval '4 hours','passkey',statement_timestamp(),$4)`, [sessionId, userId, sessionToken, tenantId]); return { sessionId, sessionToken }; };
    const first = await start(null); await redeemEnrollmentInvitation(at.pool, first.sessionId, made.secret ?? '', randomUUID()); await activateMyGuestAccess(at.pool, first.sessionId);
    const guest = await as(browser, { userId, employeeLocationIds: [], ...await start(at.target.tenantId) }); open.push(guest.context);
    // Reachable from the home page, and empty: nothing from before.
    await guest.page.goto(`/?location=${at.location}`); await guest.page.locator('.home-messages').click();
    await expect(guest.page.getByText('No announcements yet.')).toBeVisible(); await expect(guest.page.getByText('No messages yet', { exact: true })).toBeVisible();
    await guest.page.goto(team); await expect(guest.page.getByText('You see messages sent since you joined.')).toBeVisible(); await expect(guest.page.getByText('Omar was late')).toHaveCount(0);
    await say(guest.page, 'Hello, I am here until Sunday.');
    // Everyone sees the mark. What is said now reaches the guest, a quote from before does not.
    await omar.page.goto(team); await expect(bubble(omar.page, 'I am here until Sunday').locator('.msg-guest')).toHaveText('Guest');
    await expect(bubble(omar.page, 'late again').locator('.msg-guest')).toHaveCount(0);
    await bubble(omar.page, 'late again').getByRole('button', { name: /^Reply/u }).click(); await say(omar.page, 'I was on time today.'); await say(omar.page, 'Welcome Ali! The keys are in the office.');
    await guest.page.reload(); await expect(bubble(guest.page, 'I was on time today.')).toContainText('A message from before you joined'); await expect(guest.page.getByText('late again')).toHaveCount(0);
    expect((await get(guest.page, `/team?location=${at.location}`)).text).not.toContain('late again');
    await sara.page.goto(home(at)); await post(sara.page, 'Closing early on Sunday', 'We close at 6 PM.');
    await sara.page.getByRole('button', { name: 'New private chat' }).click(); const people = sara.page.getByRole('list', { name: 'People at this store' });
    await expect(people.getByRole('button').filter({ hasText: 'Ali Hassan' }).locator('.msg-guest')).toBeVisible(); await expect(people.locator('.msg-guest')).toHaveCount(1); await shot(sara.page, 'guest-people-390-light');
    await omar.page.goto(home(at)); await post(omar.page, 'Freezer is fixed', 'You can use it again.'); await guest.page.goto(home(at)); await post(guest.page, 'Found a phone charger', 'It is at the counter.');
    await omar.page.goto(home(at)); await expect(omar.page.getByRole('link', { name: 'Found a phone charger' }).locator('.msg-guest')).toBeVisible();
    for (const [width, height] of [[390, 844], [320, 640], [1280, 820]] as const) for (const theme of ['light', 'dark'] as const) for (const [who, page] of [['staff', omar.page], ['guest', guest.page]] as const) {
      await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: theme });
      await page.goto(team); await expect(composer(page)).toBeVisible(); await expect(bubble(page, 'Welcome Ali')).toBeVisible(); await shot(page, `guests-team-${who}-${width}-${theme}`);
      await page.goto(home(at)); await expect(page.getByRole('link', { name: 'Freezer is fixed' })).toBeVisible(); await shot(page, `guests-home-${who}-${width}-${theme}`);
    }
  } finally { await close(at, ...open); }
});

test('A reply to a photo shows a small copy of it, in team and private chat, and never tells the server which private photo it answers', async ({ browser }, info) => {
  test.setTimeout(240_000);
  const at = await world('photo replies'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), shots = process.env.MESSAGES_SHOTS, team = `${home(at)}&view=team`;
  const bubble = (page: Page, text: string) => page.locator('.msg-bubble').filter({ has: page.locator('.msg-bubble__box > p', { hasText: text }) }), thumb = (page: Page, text: string) => bubble(page, text).locator('.msg-quote__photo img');
  const loaded = async (image: Locator) => { await expect(image).toBeVisible(); await expect.poll(() => image.evaluate(element => element instanceof HTMLImageElement ? element.naturalWidth : 0)).toBeGreaterThan(0); };
  const add = async (page: Page, words: string) => { await page.getByLabel('Choose a photo').setInputFiles({ name: 'cooler.png', mimeType: 'image/png', buffer: await picture(page) }); await expect(page.getByAltText('Photo to send')).toBeVisible();
    if (words !== '') { await say(page, words); return; } await page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(page.getByAltText('Photo to send')).toHaveCount(0, { timeout: 15_000 }); };
  const looks = async (page: Page, name: string) => { for (const [width, height] of [[390, 844], [320, 640], [1280, 820]] as const) for (const theme of ['light', 'dark'] as const) {
    await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: theme }); await page.waitForTimeout(300);
    await page.screenshot({ path: shots ? `${shots}/${name}-${width}-${theme}.png` : info.outputPath(`${name}-${width}-${theme}.png`) }); expect(await fits(page), name).toBe(true); expect(await small(page), name).toEqual([]); }
    await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'light' }); };
  try {
    // Team chat: in the bar, in the quote, also far from the original, and gone with it.
    await sara.page.goto(team); await add(sara.page, 'Cooler 2 this morning.'); await adam.page.goto(team);
    await bubble(adam.page, 'Cooler 2').getByRole('button', { name: /^Reply/u }).click(); const bar = adam.page.locator('.msg-replying');
    await expect(bar).toContainText('Cooler 2 this morning.'); await loaded(bar.locator('.msg-quote__photo img')); await looks(adam.page, 'photo-replying');
    await say(adam.page, 'That is too warm.'); await expect(bar).toHaveCount(0); await loaded(thumb(adam.page, 'That is too warm.'));
    await bubble(adam.page, 'Cooler 2').getByRole('button', { name: /^Reply/u }).click(); await add(adam.page, 'It is cold again now.');
    await refresh(sara.page); await loaded(thumb(sara.page, 'That is too warm.')); await loaded(thumb(sara.page, 'It is cold again now.')); await expect(bubble(sara.page, 'It is cold again now.').getByRole('button', { name: 'Open Photo from Adam Diaz' }).locator('img')).toBeVisible();
    await looks(sara.page, 'photo-team');
    await bubble(sara.page, 'That is too warm.').locator('.msg-quote').click(); await expect(bubble(sara.page, 'Cooler 2')).toBeFocused();
    const cooler = (await at.inspect.query<{ id: string }>("SELECT id FROM bm.msg_messages WHERE tenant_id=$1 AND body='Cooler 2 this morning.'", [at.target.tenantId])).rows[0]?.id ?? '';
    expect((await sara.page.request.delete(`/api/v1/messages/items/${cooler}`, { headers: { origin: new URL(sara.page.url()).origin } })).ok()).toBe(true);
    await adam.page.reload(); await expect(bubble(adam.page, 'That is too warm.').locator('.msg-quote')).toContainText('Message removed'); await expect(thumb(adam.page, 'That is too warm.')).toHaveCount(0);

    // Private chat: the same look, from what the phone has already opened.
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page); await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); await setUp(adam.page); await notNow(adam.page);
    const chat = adam.page.url(); await sara.page.goto(chat); await say(sara.page, 'Can you check the shelf?'); await add(sara.page, '');
    // The photo is far above when the answer arrives.
    for (let n = 1; n <= 9; n += 1) await say(sara.page, `Line ${n}`);
    await adam.page.goto(chat); await expect(bubble(adam.page, 'Line 9')).toBeVisible();
    await adam.page.locator('.msg-bubble').filter({ has: adam.page.locator('.msg-photo') }).getByRole('button', { name: /^Reply/u }).click(); await expect(bar).toContainText('Photo'); await loaded(bar.locator('.msg-quote__photo img'));
    // Sara's fresh page asks for the photo as soon as the chat opens, before anything answers it...
    const asked: string[] = []; sara.page.on('request', request => { if (request.url().includes('/messages/photos/')) asked.push(request.url()); });
    await sara.page.reload(); await expect(bubble(sara.page, 'Line 9')).toBeVisible(); await expect.poll(() => asked.length).toBe(1);
    await say(adam.page, 'It looks full to me.'); await loaded(thumb(adam.page, 'It looks full to me.'));
    // ...and nothing more when the answer comes, though its small copy shows.
    await refresh(sara.page); await loaded(thumb(sara.page, 'It looks full to me.')); await sara.page.waitForTimeout(500); expect(asked).toHaveLength(1);
    await looks(sara.page, 'photo-private');
    await sara.page.locator('.msg-bubble').filter({ hasText: 'It looks full to me.' }).locator('.msg-quote').click(); await expect(sara.page.getByRole('button', { name: 'Open Photo from you' })).toBeInViewport();
  } finally { await close(at, adam.context, sara.context); }
});

test('Unsent words stay after the page is reloaded: text, photo and what is answered, encrypted on the phone, and gone once sent', async ({ browser }) => {
  test.setTimeout(240_000);
  const at = await world('kept drafts'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), omar = await as(browser, at.omar), { page } = adam, team = `${home(at)}&view=team`;
  const asked: string[] = []; page.on('dialog', dialog => { asked.push(dialog.type()); void dialog.accept(); });
  const kept = async (rows: number) => { await expect.poll(async () => (await draftsOnPhone(page)).rows).toBe(rows); };
  try {
    await sara.page.goto(team); await say(sara.page, 'Who ordered the drinks?');
    await page.goto(team); await page.getByRole('button', { name: /^Reply to Sara/u }).click(); await composer(page).pressSequentially('Canada dry order');
    await page.getByLabel('Choose a photo').setInputFiles({ name: 'order.png', mimeType: 'image/png', buffer: await picture(page) }); await expect(page.getByAltText('Photo to send')).toBeVisible(); await kept(2);
    expect((await draftsOnPhone(page)).readable).not.toMatch(/Canada|order|JFIF/u); expect(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]))).not.toContain('Canada');
    await page.reload(); await expect(composer(page)).toHaveValue('Canada dry order'); await expect(page.getByAltText('Photo to send')).toBeVisible(); await expect(page.locator('.msg-replying')).toContainText('Who ordered the drinks?');
    await page.getByRole('button', { name: 'Send', exact: true }).click(); const sent = page.locator('.msg-bubble--mine').filter({ hasText: 'Canada dry order' }); await expect(sent).toHaveCount(1); await expect(sent.locator('.msg-quote')).toContainText('Who ordered'); await expect(sent.getByRole('button', { name: 'Open Photo from you' })).toBeVisible();
    await kept(0); await page.reload(); await expect(sent).toHaveCount(1); await expect(composer(page)).toHaveValue('');
    // Taken away by hand is taken away.
    await composer(page).fill('Never mind'); await kept(1); await composer(page).fill(''); await kept(0); await page.reload(); await expect(sent).toHaveCount(1); await expect(composer(page)).toHaveValue('');

    // The page goes while a message is on its way. It arrived: the box empties itself and there is one message.
    const send = (url: URL) => url.pathname === '/api/v1/messages/team'; let went = false;
    await page.route(send, async route => { if (route.request().method() !== 'POST') { await route.continue(); return; } await route.fetch(); went = true; });
    await composer(page).fill('Sent as the page went'); await page.getByRole('button', { name: 'Send', exact: true }).click(); await expect.poll(() => went).toBe(true); await page.unrouteAll({ behavior: 'ignoreErrors' });
    await page.reload(); await expect(page.locator('.msg-bubble').filter({ hasText: 'Sent as the page went' })).toHaveCount(1); await expect(composer(page)).toHaveValue(''); await kept(0);
    // It did not arrive: the words are there to send, once.
    await page.route(send, async route => { if (route.request().method() === 'POST') return; await route.continue(); });
    await composer(page).fill('This one was stuck'); await page.getByRole('button', { name: 'Send', exact: true }).click(); await expect(page.getByRole('button', { name: 'Sending…' })).toBeVisible(); await kept(1);
    await page.reload(); await page.unrouteAll({ behavior: 'ignoreErrors' }); await expect(composer(page)).toHaveValue('This one was stuck'); await page.getByRole('button', { name: /^(Send|Try again)$/u }).click(); await expect(composer(page)).toHaveValue('');
    expect((await at.inspect.query<{ body: string; n: number }>("SELECT body, count(*)::int AS n FROM bm.msg_messages WHERE tenant_id=$1 AND author_id=$2 GROUP BY body ORDER BY body", [at.target.tenantId, at.adam.userId])).rows).toEqual([{ body: 'Canada dry order', n: 1 }, { body: 'Sent as the page went', n: 1 }, { body: 'This one was stuck', n: 1 }]);

    // A new announcement, with its switches and photo.
    await page.goto(`${home(at)}&view=new`); await page.getByLabel('Title').fill('Christmas hours'); await page.getByLabel('Message', { exact: true }).fill('We close at 6.'); await kept(1);
    await page.reload(); await expect(page.getByLabel('Title')).toHaveValue('Christmas hours'); await expect(page.locator('.msg-form textarea')).toHaveValue('We close at 6.'); await expect(page.getByText('This was not posted yet.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click(); await kept(0); await page.goto(`${home(at)}&view=new`); await expect(page.getByLabel('Title')).toHaveValue('');

    // Private chat: the same on one's own phone, never readable. On a shared phone the words are not kept, and the browser asks first.
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page);
    await page.goto(home(at)); await openPrivate(page, 'Sara Haddad'); await setUp(page); await notNow(page); await composer(page).fill('Private raise question'); await kept(1); expect((await draftsOnPhone(page)).readable).not.toMatch(/raise|question/u);
    await page.reload(); await expect(composer(page)).toHaveValue('Private raise question'); expect(asked).toEqual([]); await say(page, 'Private raise question'); await kept(0);
    await omar.page.goto(home(at)); await openPrivate(omar.page, 'Sara Haddad'); await setUp(omar.page, true); await notNow(omar.page); await composer(omar.page).click(); await composer(omar.page).pressSequentially('Shared phone words'); await omar.page.waitForTimeout(500);
    expect(await draftsOnPhone(omar.page)).toEqual({ rows: 0, readable: '' }); const question = omar.page.waitForEvent('dialog'); void omar.page.reload().catch(() => undefined); const dialog = await question; expect(dialog.type()).toBe('beforeunload'); await dialog.accept();
  } finally { await close(at, adam.context, sara.context, omar.context); }
});

test('An open chat fills just what can be seen when the keyboard is open: the header stays, no gap under the box, nothing slides', async ({ browser }, info) => {
  test.setTimeout(120_000);
  const at = await world('keyboard'), sara = await as(browser, at.sara), { page } = sara, shots = process.env.MESSAGES_SHOTS;
  // The browser's keyboard can't be opened here, so what it reports is set by hand: a shorter visible part, slid down.
  const visible = (height: number, top: number) => page.evaluate(([h, t]) => { const view = window.visualViewport; if (view === null) return; Object.defineProperty(view, 'height', { configurable: true, value: h }); Object.defineProperty(view, 'offsetTop', { configurable: true, value: t }); view.dispatchEvent(new Event('resize')); }, [height, top] as const);
  const box = async (selector: string) => await page.locator(selector).evaluate(element => { const at = element.getBoundingClientRect(); return { top: Math.round(at.top), bottom: Math.round(at.bottom) }; });
  try {
    await page.goto(`${home(at)}&view=team`); for (let n = 1; n <= 12; n += 1) await say(page, `Line ${n}`);
    for (const [height, top] of [[844, 0], [430, 0], [430, 90], [380, 0], [844, 0]] as const) {
      await visible(height, top); await page.waitForTimeout(150);
      expect((await box('.msg-room__head')).top, `header ${height}/${top}`).toBe(top); expect((await box('.msg-composer')).bottom, `box ${height}/${top}`).toBe(top + height);
      await expect(page.locator('.msg-bubble').last()).toBeInViewport({ ratio: 0.9 });
      if (height === 430 && top === 0) await page.screenshot({ path: shots ? `${shots}/keyboard-390.png` : info.outputPath('keyboard-390.png'), clip: { x: 0, y: 0, width: 390, height } });
      // The page behind can't be moved.
      await page.evaluate(() => { window.scrollTo(0, 400); }); expect(await page.evaluate(() => [window.scrollY, document.documentElement.scrollTop])).toEqual([0, 0]);
    }
    // Leaving the chat gives the page back.
    await page.getByRole('link', { name: 'Back to messages' }).click(); await expect(page.getByRole('heading', { name: 'Messages', level: 1 })).toBeVisible();
    expect(await page.evaluate(() => [document.documentElement.style.getPropertyValue('--msg-height'), getComputedStyle(document.documentElement).overflowY === 'hidden'])).toEqual(['', false]);
  } finally { await close(at, sara.context); }
});

test('Anyone in a chat pins a message; pinned announcements stay above it; three at most; a private pin is never told in words', async ({ browser }, info) => {
  test.setTimeout(300_000);
  const at = await world('pins'), adam = await as(browser, at.adam), sara = await as(browser, at.sara), omar = await as(browser, at.omar), shots = process.env.MESSAGES_SHOTS, team = `${home(at)}&view=team`;
  const shot = async (page: Page, name: string) => { await page.waitForTimeout(250); await page.screenshot({ path: shots ? `${shots}/${name}.png` : info.outputPath(`${name}.png`) }); expect(await fits(page), name).toBe(true); expect(await small(page), name).toEqual([]); };
  const looks = async (page: Page, name: string) => { for (const [width, height] of [[390, 844], [320, 640], [1280, 820]] as const) for (const theme of ['light', 'dark'] as const) { await page.setViewportSize({ width, height }); await page.emulateMedia({ colorScheme: theme }); await shot(page, `${name}-${width}-${theme}`); } await page.setViewportSize({ width: 390, height: 844 }); await page.emulateMedia({ colorScheme: 'light' }); };
  const pins = (page: Page) => page.getByRole('region', { name: 'Pinned' }), options = async (page: Page, text: string) => { await bubble(page, text).getByRole('button', { name: /^Options for/u }).click(); return page.getByRole('dialog'); };
  const pin = async (page: Page, text: string, button = 'Pin to the top') => { const sheet = await options(page, text); await sheet.getByRole('button', { name: button, exact: true }).click(); await expect(sheet).toHaveCount(0); };
  try {
    await omar.page.goto(team); await say(omar.page, 'The new door code is with Sara. Ask her before your shift.');
    for (let n = 1; n <= 54; n += 1) expect((await omar.page.evaluate(async ([location, id, body]) => (await fetch('/api/v1/messages/team', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, location_id: location, body }) })).status, [at.location, randomUUID(), `Delivery ${n} is in`] as const))).toBeLessThan(300);
    await adam.page.goto(team); await expect(pins(adam.page)).toHaveCount(0);
    // An employee pins somebody else's message, and it shows on the other phone by itself.
    const sheet = await options(adam.page, 'Delivery 54'); await expect(sheet).toContainText('Message from Omar Khalil'); await expect(sheet.getByRole('button', { name: 'Edit' })).toHaveCount(0); await expect(sheet.getByRole('button', { name: 'Delete' })).toHaveCount(0); await expect(sheet.getByRole('button', { name: 'Who read this' })).toHaveCount(0);
    await shot(adam.page, 'pin-sheet-390'); await sheet.getByRole('button', { name: 'Pin to the top' }).click();
    await expect(pins(adam.page)).toContainText('Delivery 54 is in'); await expect(bubble(adam.page, 'Delivery 54')).toContainText('Pinned'); await expect(pins(omar.page)).toContainText('Delivery 54 is in', { timeout: 12_000 });
    // Far up, not loaded yet: tapping the pin goes to it.
    await omar.page.goto(team); const list = omar.page.locator('.msg-list'); await expect(bubble(omar.page, 'Delivery 54')).toBeVisible();
    await expect(async () => { await list.evaluate(element => { element.scrollTop = 0; }); const older = omar.page.getByRole('button', { name: /older/iu }); if (await older.count() > 0) await older.first().click(); await expect(bubble(omar.page, 'The new door code')).toHaveCount(1, { timeout: 1500 }); }).toPass();
    await pin(omar.page, 'The new door code'); await adam.page.reload(); await expect(bubble(adam.page, 'The new door code')).toHaveCount(0);
    await pins(adam.page).getByRole('button', { name: /The new door code/u }).click(); await expect(bubble(adam.page, 'The new door code')).toHaveClass(/--found/u); await expect(bubble(adam.page, 'The new door code')).toBeInViewport();
    // The announcement a manager pinned comes first, above both; the third is allowed and the fourth is not.
    await sara.page.goto(`${home(at)}`); await sara.page.getByRole('link', { name: 'New announcement' }).click(); await sara.page.getByLabel('Title').fill('Inspection on Monday at 9'); await sara.page.getByLabel('Message', { exact: true }).fill('Please have the binders ready.'); await sara.page.getByRole('switch', { name: 'Pin to the top' }).click(); await sara.page.getByRole('button', { name: 'Post', exact: true }).click(); await expect(sara.page.getByRole('link', { name: 'Inspection on Monday' }).first()).toBeVisible();
    await adam.page.goto(team); await expect(pins(adam.page).getByRole('listitem')).toHaveCount(2); await expect(pins(adam.page).getByRole('listitem').first()).toContainText('Announcement'); await expect(pins(adam.page).getByRole('listitem').first()).toContainText('Inspection on Monday at 9'); await expect(pins(adam.page).getByRole('listitem').nth(1)).toContainText('The new door code');
    await looks(adam.page, 'pins');
    await pins(adam.page).getByRole('button', { name: 'Show all 3 pinned' }).click(); await expect(pins(adam.page).getByRole('listitem')).toHaveCount(3); await looks(adam.page, 'pins-all'); await pins(adam.page).getByRole('button', { name: 'Show less' }).click();
    await pin(adam.page, 'Delivery 53'); const full = await options(adam.page, 'Delivery 52'); await full.getByRole('button', { name: 'Pin to the top' }).click(); await expect(full.getByRole('alert')).toContainText('3 messages are already pinned here. Unpin one first.'); await adam.page.keyboard.press('Escape');
    // Someone else takes one away; a deleted one goes by itself; the announcement opens.
    await sara.page.goto(team); const pinned = await options(sara.page, 'Delivery 54'); await expect(pinned).toContainText('Pinned by Adam Diaz'); await pinned.getByRole('button', { name: 'Unpin' }).click(); await expect(pinned).toHaveCount(0); await expect(bubble(sara.page, 'Delivery 54')).not.toContainText('Pinned');
    await omar.page.goto(team); await deleteOwn(omar.page, 'Delivery 53'); await omar.page.reload(); await expect(pins(omar.page).getByRole('listitem')).toHaveCount(2); await expect(pins(omar.page).getByRole('button', { name: /Show all/u })).toHaveCount(0);
    await pins(omar.page).getByRole('link', { name: /Inspection on Monday/u }).click(); await expect(omar.page.getByText('Please have the binders ready.')).toBeVisible();
    // Keyboard open: one line only, so the messages keep their room.
    await adam.page.reload(); await expect(pins(adam.page).getByRole('listitem')).toHaveCount(2);
    await adam.page.evaluate(() => { const view = window.visualViewport; if (view === null) return; Object.defineProperty(view, 'height', { configurable: true, value: 430 }); view.dispatchEvent(new Event('resize')); });
    await expect(pins(adam.page).getByRole('listitem')).toHaveCount(1); await expect(pins(adam.page)).toContainText('Inspection on Monday at 9'); await expect(composer(adam.page)).toBeInViewport();
    await adam.page.screenshot({ path: shots ? `${shots}/pins-keyboard.png` : info.outputPath('pins-keyboard.png'), clip: { x: 0, y: 0, width: 390, height: 430 } });

    // Private: the server is told which one, never what it says.
    await adam.page.goto(home(at)); await openPrivate(adam.page, 'Sara Haddad'); await setUp(adam.page); await notNow(adam.page);
    await sara.page.goto(home(at)); await openPrivate(sara.page, 'Adam Diaz'); await setUp(sara.page); await notNow(sara.page); await expect(composer(adam.page)).toBeVisible({ timeout: 12_000 });
    await say(adam.page, 'My new number starts Monday'); await expect(bubble(sara.page, 'My new number')).toBeVisible({ timeout: 12_000 });
    const asked = sara.page.waitForRequest(request => request.method() === 'PATCH'), answer = sara.page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/api/v1/messages/private/') && response.request().method() === 'GET');
    await pin(sara.page, 'My new number'); expect((await asked).postDataJSON()).toEqual({ pinned: true }); expect(await (await answer).text()).not.toContain('My new number');
    await expect(pins(sara.page)).toContainText('My new number starts Monday'); await expect(pins(adam.page)).toContainText('My new number starts Monday', { timeout: 12_000 }); await expect(pins(adam.page)).toContainText('Pinned by Sara Haddad'); await looks(sara.page, 'pins-private');
    await pin(adam.page, 'My new number', 'Unpin'); await expect(pins(adam.page)).toHaveCount(0); await expect(pins(sara.page)).toHaveCount(0, { timeout: 12_000 });
  } finally { await close(at, adam.context, sara.context, omar.context); }
});
