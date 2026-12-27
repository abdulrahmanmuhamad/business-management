'use client';
import { useMemo, useState } from 'react';
import type { MsgPinnedPost, MsgTeamMessage, MsgTeamPin } from '@bm/database';
import { ModalDialog } from '../modal-dialog';
import { API, isStatus, send, sendPhoto } from './messages-api';
import { messageLine, messagesHref, nameAndRole, quoteOf, receiptText, replyBar, type Original } from './model';
import { MessageOptions } from './options';
import { MessagePhoto, QuotePhoto } from './photos';
import { ReaderList } from './readers';
import { Composer, MessageList, RoomHead, type Draft, type RoomRow } from './room';
import { useReplyTarget } from './reply-target';
import { useThread, type Page } from './use-thread';

type TeamPage = Page<MsgTeamMessage> & { readonly people_count: number; readonly pinned_posts: readonly MsgPinnedPost[]; readonly pins: readonly MsgTeamPin[] };
interface Pinned { readonly posts: readonly MsgPinnedPost[]; readonly pins: readonly MsgTeamPin[] }
const same = (a: Pinned, b: Pinned) => JSON.stringify(a) === JSON.stringify(b);

const originalOf = (item: MsgTeamMessage): Original => ({ who: item.author.name, mine: item.mine, text: item.body ?? '', photo: item.photo_id !== null, photoId: item.photo_id, removed: item.removed });
const small = (original: Original | 'gone' | 'before' | null) => original === null || typeof original === 'string' || original.removed || (original.photoId ?? null) === null ? null : <QuotePhoto src={`${API}/photos/${original.photoId}`} />;

export function TeamRoom({ me, guest, locationId, locationName, people, unread, wide, backHref, onChanged }: {
  readonly me: string; /** The person looking is a guest: they see the chat from the day they got access. */ readonly guest: boolean; readonly locationId: string; readonly locationName: string; readonly people: number; readonly unread: number; readonly wide: boolean; readonly backHref: string; readonly onChanged: () => void;
}) {
  const [count, setCount] = useState(people), [opened, setOpened] = useState<string | null>(null), [startUnread] = useState(unread), [pinned, setPinned] = useState<Pinned>({ posts: [], pins: [] });
  const { thread, refresh, loadOlder, find, put } = useThread<MsgTeamMessage, MsgTeamMessage, TeamPage>(`${API}/team?location=${locationId}`,
    page => { setCount(page.people_count); const next = { posts: page.pinned_posts, pins: page.pins }; setPinned(now => same(now, next) ? now : next); return Promise.resolve(page.items); });
  const ids = useMemo(() => new Set(thread.items.map(item => item.id)), [thread.items]);
  const keepAs = `${me}:team:${locationId}`, { target, answer, bring, drop } = useReplyTarget(keepAs);
  const byId = useMemo(() => new Map(thread.items.map(item => [item.id, item])), [thread.items]);
  const pinnedIds = useMemo(() => new Set(pinned.pins.map(pin => pin.message.id)), [pinned]);
  const rows = useMemo(() => thread.items.map((item): RoomRow => { const original = item.reply_to === null ? null : quoted(item.reply_to, byId.get(item.reply_to.id)); return {
    id: item.id, seq: item.seq, mine: item.mine, who: nameAndRole(item.author), guest: item.author.guest, at: item.created_at, text: item.body ?? '', note: item.removed ? 'Message removed' : null,
    photo: item.photo_id === null ? null : <MessagePhoto src={`${API}/photos/${item.photo_id}`} alt={`Photo from ${item.mine ? 'you' : item.author.name}`} />,
    edited: item.edited_at !== null, seen: item.mine || item.removed ? null : { me, id: item.id, version: item.version },
    receipt: item.mine && !item.removed && item.receipt !== undefined ? <button type="button" className="msg-receipt" onClick={() => setOpened(`read:${item.id}`)}>{receiptText(item.receipt)}</button> : null,
    onOptions: item.removed ? null : () => setOpened(item.id), pinned: pinnedIds.has(item.id),
    quote: item.reply_to === null || original === null ? null : quoteOf(item.reply_to.id, original), quotePhoto: small(original),
    onReply: item.mine || item.removed ? null : () => answer(item.id)
  }; }), [thread.items, byId, pinnedIds, me, answer]);
  async function post(draft: Draft) { try { await sendIt(draft); } catch (error) { if (isStatus(error, 409)) void refresh(true); throw error; } }
  async function sendIt({ attempt, text, photo, replyTo }: Draft) {
    if (photo !== null && !attempt.uploaded) {
      try { await sendPhoto({ location: locationId }, attempt.photoId, 'image/jpeg', photo); } catch (error) { if (!isStatus(error, 409)) throw error; }
      attempt.uploaded = true;
    }
    put([await send<MsgTeamMessage>(`${API}/team?location=${locationId}`, 'POST', { id: attempt.id, body: text, photo_id: photo === null ? null : attempt.photoId, reply_to: replyTo }, attempt.id)]);
    onChanged();
  }
  async function edit(item: MsgTeamMessage, text: string) {
    try { put([await send<MsgTeamMessage>(`${API}/team/${item.id}`, 'PATCH', { body: text, expected_version: item.version })]); onChanged(); }
    catch (error) { if (isStatus(error, 409)) void refresh(true); throw error; }
  }
  async function remove(item: MsgTeamMessage) {
    await send(`${API}/items/${item.id}`, 'DELETE');
    put([{ ...item, body: null, photo_id: null, reply_to: null, removed: true, version: item.version + 1 }]); onChanged();
  }
  async function pin(item: MsgTeamMessage, on: boolean) { try { await send(`${API}/items/${item.id}`, 'PATCH', { pinned: on }); } finally { void refresh(true); } }
  const [kind, id] = opened === null ? ['', ''] : opened.startsWith('read:') ? ['read', opened.slice(5)] : ['options', opened];
  const picked = thread.items.find(item => item.id === id), answered = target === null ? undefined : byId.get(target.id), replied = answered === undefined ? null : originalOf(answered);
  return <section className="msg-room" aria-label="Team chat">
    <RoomHead title={`${locationName} team`} sub={`${count} ${count === 1 ? 'person' : 'people'} at this store`} wide={wide} backHref={backHref} />
    <MessageList thread={thread} rows={rows} unread={startUnread} label={`Messages of ${locationName} team`} empty="No messages yet. Say hello to your team." onOlder={() => void loadOlder()} onRetry={() => void refresh(true)} onFind={find}
      pinned={{ posts: pinned.posts, postHref: post => messagesHref(locationId, 'post', post), pins: pinned.pins.map(({ message, by }) => ({ id: message.id, who: message.mine ? 'You' : message.author.name, line: messageLine(message.body ?? '', message.photo_id !== null), by: pinnedBy(by, me) ?? '' })) }} start={guest ? 'You see messages sent since you joined.' : undefined} />
    {thread.phase === 'ready' && <Composer keepAs={keepAs} reply={target === null ? null : { ...target, ...replyBar(replied), photo: small(replied) }} onReplyDone={drop} onReplyKept={bring} label={`Message to ${locationName} team`} ids={ids} onSend={post} needsText />}
    {picked?.mine === true && kind === 'read' && <ModalDialog panel title={picked.receipt === undefined ? 'Read by' : receiptText(picked.receipt)} onClose={() => setOpened(null)}><ReaderList id={picked.id} /></ModalDialog>}
    {picked !== undefined && kind === 'options' && <MessageOptions key={picked.id} from={picked.mine ? null : picked.author.name} pin={picked.removed ? null : { on: pinnedIds.has(picked.id), by: pinnedBy(pinned.pins.find(item => item.message.id === picked.id)?.by, me), set: on => pin(picked, on) }} text={picked.body ?? ''} line={messageLine(picked.body ?? '', picked.photo_id !== null)} removed={picked.removed} removedFor="Everyone"
      onClose={() => setOpened(null)} onReply={() => { setOpened(null); answer(picked.id); }} {...(picked.mine ? { onReaders: () => setOpened(`read:${picked.id}`) } : {})}
      edit={picked.mine ? { hint: 'People will see “Edited” next to it.', mayBeEmpty: false, save: text => edit(picked, text) } : null} remove={picked.mine ? () => remove(picked) : null} />}
  </section>;
}
const pinnedBy = (by: MsgTeamPin['by'] | undefined, me: string) => by === undefined ? null : by.user_id === me ? 'you' : by.name;
/** The original as this screen has it, or as the server gave it with the reply: whichever is newer. */
function quoted(reply: NonNullable<MsgTeamMessage['reply_to']>, here: MsgTeamMessage | undefined): Original | 'gone' | 'before' {
  if (reply.hidden) return 'before';
  const sent = reply.original;
  if (here !== undefined && (sent === null || here.version >= sent.version)) return originalOf(here);
  return sent === null ? 'gone' : { who: sent.author.name, mine: sent.mine, text: sent.body ?? '', photo: sent.photo, photoId: sent.photo_id, removed: sent.removed };
}
