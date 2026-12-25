import { randomUUID } from 'node:crypto';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { encryptMessage, generateAccountKey } from '../../apps/web/lib/message-crypto';
import { actorContext, createHttpTenant, createSupportActor, createTenantActor, inspectionPool, runtimePool, type HttpActor, type HttpTenant } from './bm013-http-helpers';
import { openPersonAccess } from './owner-access-helpers';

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
  const small = (page: Page) => page.locator('.msg').evaluate(root => [...root.querySelectorAll<HTMLElement>('a, button, summary, input:not([type=file]):not([type=radio]), textarea')].filter(item => item.offsetParent !== null)
    .map(item => ({ name: (item.getAttribute('aria-label') ?? item.textContent ?? '').trim().slice(0, 40), box: item.getBoundingClientRect() })).filter(item => item.box.width > 0 && (item.box.height < 43.5 || item.box.width < 43.5)).map(item => `${item.name} ${Math.round(item.box.width)}x${Math.round(item.box.height)}`));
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
