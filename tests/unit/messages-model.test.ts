import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  attemptFor, badge, dayName, firstUnread, initials, inView, mergeRows, messagesHref, nameAndRole, placeFrom, receiptText, sendBlock, teamLine, twoGroups, whenText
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
  it('starts the new messages at the oldest unread one from someone else', () => {
    const list = [{ id: 'a', mine: false }, { id: 'b', mine: false }, { id: 'c', mine: true }, { id: 'd', mine: false }];
    expect(firstUnread(list, 0)).toBeNull(); expect(firstUnread(list, 1)).toBe('d'); expect(firstUnread(list, 2)).toBe('b'); expect(firstUnread(list, 9)).toBe('a');
  });
  it('counts something as on screen at half its height, or half the window when it is taller', () => {
    expect(inView(0.5, 40, 800)).toBe(true); expect(inView(0.2, 40, 800)).toBe(false); expect(inView(0.2, 420, 800)).toBe(true); expect(inView(0, 0, 0)).toBe(false);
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
    for (const [name, text] of files.filter(([file]) => /^(private|key-setup|account-key)/u.test(file))) expect(text, name).not.toMatch(/form-session|apiSend|useKept|KeptForm|intent/u);
    expect(files.find(([name]) => name === 'room.tsx')?.[1]).toContain('ready: !privately');
  });
  it('has no button to say something was read', () => {
    for (const [name, text] of files) expect(text, name).not.toMatch(/mark (as )?read|i read (it|this)/iu);
  });
});
