import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  attemptFor, badge, dayName, draftSignature, firstUnread, initials, inView, mergeRows, messagesHref, nameAndRole, placeFrom, quoteOf, receiptText, replyBar, sendBlock, teamLine, twoGroups, whenText
} from '../../apps/web/app/messages/model';
import type { MsgPublicKey, MsgTeamMessage } from '@bm/database';

const id = '00000000-0000-4000-8000-000000000101';
describe('Messages: addresses', () => {
  it('opens only known views, with an id where one is needed', () => {
    const at = (query: string) => placeFrom(new URLSearchParams(query));
    expect(at('')).toEqual({ view: 'home', id: '' });
    expect(at('view=team')).toEqual({ view: 'team', id: '' });
    expect(at(`view=private&id=${id}`)).toEqual({ view: 'private', id });
    expect(at('view=private')).toEqual({ view: 'keys', id: '' });
    expect(at('view=private&id=../../x')).toEqual({ view: 'home', id: '' });
    expect(at('view=anything')).toEqual({ view: 'home', id: '' });
  });
  it('round-trips through an address made of ids only', () => {
    expect(messagesHref('loc')).toBe('/messages?location=loc');
    expect(placeFrom(new URL(messagesHref(id, 'post', id), 'http://x').searchParams)).toEqual({ view: 'post', id });
  });
});
describe('Messages: words', () => {
  const now = new Date(2026, 11, 25, 15, 0), at = (day: number, hour: number) => new Date(2026, 11, day, hour, 10).toISOString();
  it('says today, yesterday and the date', () => {
    expect(whenText(at(25, 14), now)).toBe('today, 2:10 PM');
    expect(whenText(at(24, 9), now)).toBe('yesterday, 9:10 AM');
    expect(whenText(at(20, 9), now)).toBe('Dec 20, 9:10 AM');
    expect(dayName(new Date(2025, 0, 2).toISOString(), now)).toBe('Jan 2, 2025');
  });
  it('names people and who read something', () => {
    expect(initials('Sara Haddad')).toBe('SH'); expect(initials('omar')).toBe('O'); expect(initials('  ')).toBe('?');
    expect(nameAndRole({ name: 'Sara Haddad', role: 'manager' })).toBe('Sara Haddad, manager');
    expect(nameAndRole({ name: 'Omar Khalil', role: 'employee' })).toBe('Omar Khalil');
    expect(receiptText({ read_count: 3, audience_count: 5 })).toBe('Read by 3 of 5');
    expect(receiptText({ read_count: 0, audience_count: 5 })).toBe('Not read yet');
    expect(receiptText({ read_count: 0, audience_count: 0 })).toBe('No one else is here yet');
    expect(badge(0, false)).toBeUndefined(); expect(badge(100, true)).toBe('100+');
  });
  it('shows the last team message in one line', () => {
    const last = { mine: false, author: { user_id: id, name: 'Omar Khalil', role: 'employee' }, body: 'Ice is here', removed: false } as MsgTeamMessage;
    expect(teamLine(last)).toBe('Omar: Ice is here');
    expect(teamLine({ ...last, mine: true, body: '' })).toBe('You: Photo');
    expect(teamLine({ ...last, removed: true, body: null })).toBe('Omar: Message removed');
    expect(teamLine(null)).toBe('No messages yet');
  });
});
describe('Messages: the list', () => {
  const row = (name: string, seq: number, text = '') => ({ id: name, seq, text });
  it('never shows a message twice and keeps the order', () => {
    const list = mergeRows([row('a', 1), row('b', 2)], [row('c', 3), row('b', 2, 'edited')]);
    expect(list.map(item => item.id)).toEqual(['a', 'b', 'c']); expect(list[1]?.text).toBe('edited');
    expect(mergeRows(list, [row('z', 0)]).map(item => item.id)).toEqual(['z', 'a', 'b', 'c']);
    expect(mergeRows(list, [])).toBe(list);
  });
  it('an answer that was on its way during an edit never brings the older words back', () => {
    const at = (version: number, text: string) => ({ id: 'a', seq: 1, version, text });
    expect(mergeRows([at(2, 'new')], [at(1, 'old')])).toEqual([at(2, 'new')]); expect(mergeRows([at(2, 'new')], [at(3, 'newer')])).toEqual([at(3, 'newer')]);
    expect(mergeRows([at(2, 'sent')], [at(2, 'read')])).toEqual([at(2, 'read')]);
  });
  it('starts the new messages at the oldest unread one from someone else', () => {
    const list = [{ id: 'a', mine: false }, { id: 'b', mine: false }, { id: 'c', mine: true }, { id: 'd', mine: false }];
    expect(firstUnread(list, 0)).toBeNull(); expect(firstUnread(list, 1)).toBe('d'); expect(firstUnread(list, 2)).toBe('b'); expect(firstUnread(list, 9)).toBe('a');
  });
  it('counts something as on screen at half its height, or half the window when it is taller', () => {
    expect(inView(0.5, 40, 800)).toBe(true); expect(inView(0.2, 40, 800)).toBe(false); expect(inView(0.2, 420, 800)).toBe(true); expect(inView(0, 0, 0)).toBe(false);
  });
});
describe('Messages: replies', () => {
  const lina = { who: 'Lina Morris', mine: false, text: 'Cooler 2 was at 45 degrees', photo: false, removed: false };
  it('quotes the original as it is now, and says plainly when there is nothing left of it', () => {
    expect(quoteOf(id, lina)).toEqual({ id, who: 'Lina Morris', line: 'Cooler 2 was at 45 degrees', there: true });
    expect(quoteOf(id, { ...lina, mine: true })).toMatchObject({ who: 'You' });
    expect(quoteOf(id, { ...lina, text: ' ', photo: true })).toMatchObject({ line: 'Photo' });
    expect(quoteOf(id, { ...lina, removed: true })).toEqual({ id, who: null, line: 'Message removed', there: true });
    expect(quoteOf(id, { ...lina, text: '', closed: true }).line).toBe("This message can't be opened here");
    expect(quoteOf(id, 'gone')).toEqual({ id, who: null, line: 'Original message no longer available', there: false });
    expect(quoteOf(id, 'before')).toEqual({ id, who: null, line: 'A message from before you joined', there: false });
    expect(quoteOf(id, 'earlier')).toMatchObject({ who: null, there: true });
  });
  it('says who is being answered', () => {
    expect(replyBar(lina)).toEqual({ title: 'Replying to Lina Morris', line: 'Cooler 2 was at 45 degrees' });
    expect(replyBar({ ...lina, mine: true, text: '', photo: true })).toEqual({ title: 'Replying to yourself', line: 'Photo' });
    expect(replyBar({ ...lina, removed: true }).line).toBe('Message removed'); expect(replyBar(null).title).toBe('Replying to an earlier message');
  });
  it('what is answered is part of the draft: another original, or none, is another message', () => {
    const photo = { name: 'a.jpg', size: 3, lastModified: 4 }, one = draftSignature('hi ', photo, id);
    expect(draftSignature('hi', photo, id)).toBe(one);
    for (const other of [draftSignature('hi', photo, null), draftSignature('hi', photo, 'b'), draftSignature('hi', null, id), draftSignature('ho', photo, id)]) expect(other).not.toBe(one);
  });
});
describe('Messages: sending', () => {
  it('keeps the same ids for the same words and photo, and makes new ones when they change', () => {
    let next = 0; const uuid = () => `id-${++next}`;
    const first = attemptFor(null, 'hello', uuid);
    expect(attemptFor(first, 'hello', uuid)).toBe(first);
    expect(attemptFor(first, 'hello!', uuid).id).not.toBe(first.id);
  });
  const key: MsgPublicKey = { key_id: 'b'.repeat(64), public_key: '', created_at: '', active: true }, open = { can_send: true, blocked_by_me: false };
  it('stops sending when blocked, closed, not set up, or after a key change until the person continues', () => {
    expect(sendBlock(open, key, 'same')).toBeNull(); expect(sendBlock(open, key, 'first')).toBeNull();
    expect(sendBlock(open, key, 'changed')).toBe('key_changed'); expect(sendBlock(open, null, 'changed')).toBe('key_changed');
    expect(sendBlock(open, key, 'wrong')).toBe('key_wrong'); expect(sendBlock(open, null, 'none')).toBe('no_key');
    expect(sendBlock({ can_send: false, blocked_by_me: true }, key, 'same')).toBe('blocked_by_me'); expect(sendBlock({ can_send: false, blocked_by_me: false }, key, 'same')).toBe('closed');
  });
  it('asks for two different groups of the code', () => {
    for (let a = 0; a < 1; a += 0.05) for (let b = 0; b < 1; b += 0.05) {
      const [one, two] = twoGroups((values => () => values.shift() ?? 0)([a, b]));
      expect(one).toBeLessThan(two); expect(one).toBeGreaterThanOrEqual(0); expect(two).toBeLessThanOrEqual(6);
    }
  });
});
describe('Messages: what the screens never do', () => {
  const folder = 'apps/web/app/messages', files = readdirSync(folder).filter(name => /\.tsx?$/u.test(name)).map(name => [name, readFileSync(`${folder}/${name}`, 'utf8')] as const);
  it('writes nothing to browser storage, the online drafts, the console or the page title', () => {
    for (const [name, text] of files) expect(text, name).not.toMatch(/localStorage|sessionStorage|form-drafts|persist|console\.|document\.title/u);
  });
  it('keeps private chat away from the shared draft, saved-command and submission helpers', () => {
    for (const [name, text] of files.filter(([file]) => /^(private|key-setup|account-key|options|reply-target)/u.test(file))) expect(text, name).not.toMatch(/form-session|apiSend|useKept|KeptForm|intent/u);
    // The box of a chat uses none of them either. Its unsent words stay on the phone, encrypted, and are never sent anywhere.
    const source = (file: string) => files.find(([name]) => name === file)?.[1] ?? '';
    for (const name of ['room.tsx', 'saved-draft.ts']) expect(source(name), name).not.toMatch(/form-session|apiSend|useKept|KeptForm|intent/u);
    expect(source('saved-draft.ts')).not.toMatch(/fetch\(|messages-api|XMLHttpRequest|sendBeacon/u);
    expect(source('saved-draft.ts')).toContain("generateKey({ name: 'AES-GCM', length: 256 }, false,"); expect(source('saved-draft.ts').match(/objectStore\(DRAFTS\)\.put\(([^)]*)\)/u)?.[1]).toBe('{ id, savedAt: Date.now(');
    // On a shared phone private words are not stored at all.
    expect(source('private.tsx')).toContain('onPhone={!onlyInThisTab(me, accountKey.keyId)}');
  });
  it('never asks the server for the original of a private reply', () => {
    // It is looked up among the pages on the screen; an address with its id would tell the server what is answered.
    const text = files.find(([name]) => name === 'private.tsx')?.[1] ?? '', addresses = [...text.matchAll(/`\$\{API\}[^`]*`/gu)].map(match => match[0]);
    expect(new Set(addresses)).toEqual(new Set(['`${API}/private/${chatId}`', '`${API}/blocks`', '`${API}/items/${item.id}`']));
    expect(text).not.toMatch(/reply_to: (?!replyTo \})/u);
  });
  it('has no button to say something was read', () => {
    for (const [name, text] of files) expect(text, name).not.toMatch(/mark (as )?read|i read (it|this)/iu);
  });
});
