import type { MsgPerson, MsgPrivateChat, MsgPublicKey, MsgReceipt, MsgTeamMessage } from '@bm/database';

/** Messages (owner, 25 Dec 2026): the pure rules of the screens. No network, no storage, no React. */

export type View = 'home' | 'team' | 'private' | 'post' | 'new' | 'keys';
export interface Place { readonly view: View; readonly id: string }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
export function placeFrom(query: { get(name: string): string | null }): Place {
  const view = query.get('view') ?? '', id = query.get('id') ?? '';
  if (view === 'team' || view === 'new' || view === 'keys') return { view, id: '' };
  // The "private chat security changed" notice names no chat: it opens the private chat security screen.
  if (view === 'private' && id === '') return { view: 'keys', id: '' };
  if ((view === 'private' || view === 'post') && UUID.test(id)) return { view, id };
  return { view: 'home', id: '' };
}
/** Addresses carry ids only: never a name, never message text. */
export function messagesHref(locationId: string, view: View = 'home', id = ''): string {
  const query = new URLSearchParams({ location: locationId });
  if (view !== 'home') query.set('view', view);
  if (id !== '') query.set('id', id);
  return `/messages?${query.toString()}`;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/u).filter(Boolean);
  return (parts.length > 1 ? [parts[0], parts.at(-1)] : parts).map(part => part?.[0]?.toUpperCase() ?? '').join('') || '?';
}
export const firstName = (name: string) => name.trim().split(/\s+/u)[0] ?? name;
const ROLE: Record<MsgPerson['role'], string> = { owner: 'Owner', partner: 'Partner', manager: 'Manager', employee: 'Employee' };
export const roleWord = (role: MsgPerson['role']) => ROLE[role];
/** "Sara Haddad, manager"; an employee is just the name. */
export const nameAndRole = (person: Pick<MsgPerson, 'name' | 'role'>) => person.role === 'employee' ? person.name : `${person.name}, ${ROLE[person.role].toLowerCase()}`;

// ---------- times (the reader's own clock) ----------
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const dayBefore = (now: Date) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
export const clock = (iso: string) => new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
export function dayName(iso: string, now: Date): string {
  const at = new Date(iso);
  if (sameDay(at, now)) return 'Today';
  if (sameDay(at, dayBefore(now))) return 'Yesterday';
  return at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(at.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' }) });
}
/** "today, 2:10 PM" */
export function whenText(iso: string, now: Date): string {
  const day = dayName(iso, now);
  return `${day === 'Today' || day === 'Yesterday' ? day.toLowerCase() : day}, ${clock(iso)}`;
}

// ---------- who read it (own items only: the server sends a receipt for nothing else) ----------
export function receiptText(receipt: MsgReceipt): string {
  if (receipt.audience_count === 0) return 'No one else is here yet';
  return receipt.read_count === 0 ? 'Not read yet' : `Read by ${receipt.read_count} of ${receipt.audience_count}`;
}

// ---------- lists ----------
export interface Row { readonly id: string; readonly seq: number; /** Goes up with each change of the message. */ readonly version?: number }
/** Adds new rows and replaces changed ones by id, in sequence order. The same message never shows twice, and an answer that was on its way during an edit never brings the older words back. */
export function mergeRows<T extends Row>(now: readonly T[], incoming: readonly T[]): readonly T[] {
  if (incoming.length === 0) return now;
  const byId = new Map(now.map(item => [item.id, item]));
  for (const item of incoming) if ((byId.get(item.id)?.version ?? 0) <= (item.version ?? 0)) byId.set(item.id, item);
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}
/** Where "New messages" starts: the oldest of the last `unread` messages from other people. */
export function firstUnread(items: readonly { readonly id: string; readonly mine: boolean }[], unread: number): string | null {
  let left = unread, found: string | null = null;
  for (let at = items.length - 1; at >= 0 && left > 0; at -= 1) {
    const item = items[at];
    if (item !== undefined && !item.mine) { found = item.id; left -= 1; }
  }
  return found;
}
export function badge(unread: number, capped: boolean): string | undefined {
  return unread > 0 ? `${unread}${capped ? '+' : ''}` : undefined;
}
export function teamLine(last: MsgTeamMessage | null): string {
  if (last === null) return 'No messages yet';
  const who = last.mine ? 'You' : firstName(last.author.name);
  if (last.removed) return `${who}: Message removed`;
  return `${who}: ${last.body !== null && last.body !== '' ? last.body : 'Photo'}`;
}

/** True when an item is really in view: half of it, or half of the window for something taller than the window. */
export function inView(ratio: number, visibleHeight: number, windowHeight: number): boolean {
  return ratio >= 0.5 || (windowHeight > 0 && visibleHeight >= windowHeight * 0.5);
}

// ---------- replies ----------
/** What a reply shows of the message it answers, taken from the message itself as it is now. */
export interface Original { readonly who: string; readonly mine: boolean; readonly text: string; readonly photo: boolean; /** Team chat: where its photo is. */ readonly photoId?: string | null; readonly removed: boolean; /** Can't be opened on this phone. */ readonly closed?: boolean }
export interface Quote { readonly id: string; /** Null: only a line that says what became of it. */ readonly who: string | null; readonly line: string; /** False: there is nothing to go to. */ readonly there: boolean }
export const messageLine = (text: string, photo: boolean) => text.trim() === '' && photo ? 'Photo' : text.trim();
/** `earlier`: not among the messages on this screen, and there are older ones still to load. */
export function quoteOf(id: string, original: Original | 'earlier' | 'gone' | 'before'): Quote {
  if (original === 'before') return { id, who: null, line: 'A message from before you joined', there: false };
  if (original === 'gone') return { id, who: null, line: 'Original message no longer available', there: false };
  if (original === 'earlier') return { id, who: null, line: 'An earlier message. Tap to show it.', there: true };
  if (original.removed) return { id, who: null, line: 'Message removed', there: true };
  return { id, who: original.mine ? 'You' : original.who, line: original.closed === true ? "This message can't be opened here" : messageLine(original.text, original.photo), there: true };
}
/** The bar above the box while a reply is written. */
export function replyBar(original: Original | null): { readonly title: string; readonly line: string } {
  if (original === null) return { title: 'Replying to an earlier message', line: '' };
  return { title: `Replying to ${original.mine ? 'yourself' : original.who}`, line: original.removed ? 'Message removed' : messageLine(original.text, original.photo) };
}

// ---------- sending ----------
export interface Attempt { readonly id: string; readonly photoId: string; readonly signature: string; uploaded: boolean }
/** Everything that makes a draft the same message: its words, its photo and what it answers. */
export function draftSignature(text: string, photo: { readonly name: string; readonly size: number; readonly lastModified: number } | null, replyTo: string | null): string {
  return JSON.stringify([text.trim(), photo === null ? null : [photo.name, photo.size, photo.lastModified], replyTo]);
}
/** The same text, photo and original keep the same ids, so pressing Send again can never post it twice. Changed text is a new message. */
export function attemptFor(last: Attempt | null, signature: string, uuid: () => string): Attempt {
  return last !== null && last.signature === signature ? last : { id: uuid(), photoId: uuid(), signature, uploaded: false };
}

// ---------- private chats ----------
export type SendBlock = 'blocked_by_me' | 'closed' | 'key_wrong' | 'key_changed' | 'no_key' | null;
export type ContactKeyState = 'first' | 'same' | 'changed' | 'none' | 'wrong';
export const activeKey = (keys: readonly MsgPublicKey[]) => keys.find(key => key.active) ?? null;
/** Why nothing can be sent now, in the order the person must deal with it. A changed key always stops sending. */
export function sendBlock(chat: Pick<MsgPrivateChat, 'can_send' | 'blocked_by_me'>, theirs: MsgPublicKey | null, state: ContactKeyState): SendBlock {
  if (chat.blocked_by_me) return 'blocked_by_me';
  if (!chat.can_send) return 'closed';
  if (state === 'wrong') return 'key_wrong';
  if (state === 'changed') return 'key_changed';
  return theirs === null ? 'no_key' : null;
}
/** Two different groups of the seven, in order, for typing the code back. `random` gives a number from 0 up to 1. */
export function twoGroups(random: () => number): readonly [number, number] {
  const first = Math.min(6, Math.floor(random() * 7)), step = 1 + Math.min(5, Math.floor(random() * 6)), second = (first + step) % 7;
  return first < second ? [first, second] : [second, first];
}
