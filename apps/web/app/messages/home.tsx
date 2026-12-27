'use client';
import { useEffect, useRef, useState } from 'react';
import type { MsgPerson, MsgPost, MsgPrivateChat, MsgPublicKey, MsgReceipt, MsgTeamMessage } from '@bm/database';
import { useToast } from '../toast';
import { API, apiGet, readProblem, send, sendProblem } from './messages-api';
import { firstName, messagesHref, nameAndRole, receiptText, roleWord, teamLine, whenText, type Place } from './model';
import { loadDeviceKeys } from '../../lib/message-keys';
import type { AccountKey } from './account-key';
import { contactFrom, openMessage } from './private-open';
import { Avatar, GuestTag } from './readers';

export interface HomeData {
  readonly location: { readonly id: string; readonly name: string }; readonly people_count: number; readonly can_urgent: boolean; readonly can_pin: boolean;
  readonly announcements: readonly MsgPost[]; readonly team: { readonly unread: number; readonly last: MsgTeamMessage | null }; readonly private: readonly MsgPrivateChat[];
  readonly key: { readonly ready: boolean; readonly key_id: string | null }; readonly me: MsgPerson;
}
type Person = MsgPerson & { readonly has_key: boolean; readonly chat_id: string | null };
const Count = ({ unread }: { readonly unread: number }) => unread === 0 ? null : <span className="msg-count" aria-label={`${unread} unread`}>{unread}</span>;
function By({ post, receipt, now }: { readonly post: MsgPost; readonly receipt: MsgReceipt | undefined; readonly now: Date }) {
  return <span>{post.pinned && 'Pinned · '}{post.mine ? 'You' : <>{nameAndRole(post.author)}<GuestTag person={post.author} /></>}{!post.pinned && ` · ${whenText(post.created_at, now)}`}{receipt !== undefined && ` · ${receiptText(receipt)}`}</span>;
}

export function Home({ home, place, wide, account, onOpen }: { readonly home: HomeData; readonly place: Place; readonly wide: boolean; readonly account: AccountKey; readonly onOpen: (place: Place) => void }) {
  const here = home.location.id, now = new Date();
  const [older, setOlder] = useState<readonly MsgPost[]>([]), [more, setMore] = useState<string | null | undefined>(undefined), [busy, setBusy] = useState(false), [picking, setPicking] = useState(false);
  const toast = useToast();
  const shown = [...home.announcements, ...older.filter(post => !home.announcements.some(other => other.id === post.id))];
  const lastPlain = home.announcements.findLast(post => !post.pinned)?.id;
  async function loadOlder() {
    const before = more ?? lastPlain;
    if (before === undefined || busy) return;
    setBusy(true);
    try { const page = await apiGet<{ items: readonly MsgPost[]; next: string | null }>(`${API}/posts?location=${here}&before=${before}`); setOlder(old => [...old, ...page.items.filter(post => !old.some(other => other.id === post.id))]); setMore(page.next); }
    catch (error) { toast.error(readProblem(error)); } finally { setBusy(false); }
  }
  const link = (view: Place['view'], id = '') => ({ href: messagesHref(here, view, id), 'aria-current': place.view === view && place.id === id || wide && view === 'team' && place.view === 'home' ? 'page' as const : undefined });
  return <div className="msg-home">
    <section aria-labelledby="msg-announcements"><div className="msg-section"><h2 id="msg-announcements">Announcements</h2>{!wide && <a className="msg-new" href={messagesHref(here, 'new')}>New announcement</a>}</div>
      {shown.length === 0 && <p className="msg-card msg-note">No announcements yet.</p>}
      <ul className="msg-posts">{shown.map(post => <li key={post.id}><a className="msg-card msg-post" {...link('post', post.id)}>
        <Avatar name={post.author.name} /><span className="msg-post__text"><span className="msg-post__by"><By post={post} receipt={post.mine && !post.removed ? post.receipt : undefined} now={now} />{post.unread && !post.mine && !post.removed && <strong className="msg-is-new">New</strong>}</span>
          {post.removed ? <span className="msg-note">Message removed</span> : <><strong>{post.urgent && <span className="msg-urgent">Urgent</span>}{post.title}</strong><span className="msg-post__body">{post.body}</span></>}</span></a></li>)}</ul>
      {home.announcements.length >= 20 && more !== null && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void loadOlder()}>{busy ? 'Loading…' : 'Older announcements'}</button>}</section>
    <section aria-labelledby="msg-team"><h2 id="msg-team">Team</h2>
      <a className="msg-card msg-row" {...link('team')}><Avatar name={home.location.name} square /><span className="msg-row__text"><strong>{home.location.name} team</strong><span>{teamLine(home.team.last)}</span></span><Count unread={home.team.unread} /></a></section>
    <section aria-labelledby="msg-private"><div className="msg-section"><h2 id="msg-private">Private</h2><button type="button" className="msg-new" aria-expanded={picking} onClick={() => setPicking(value => !value)}>{picking ? 'Close list' : 'New private chat'}</button></div>
      {picking ? <People locationId={here} onPick={id => { setPicking(false); onOpen({ view: 'private', id }); }} />
        : home.private.length === 0 ? <p className="msg-card msg-note">No private chats yet. Only you and the other person can read a private chat.</p>
          : <ul className="msg-card msg-list-card">{home.private.map((chat, place) => <li key={chat.id}><a className="msg-row" {...link('private', chat.id)}><Avatar name={chat.other.name} />
            <span className="msg-row__text"><strong>{chat.other.name}<GuestTag person={chat.other} /></strong><PrivateLine chat={chat} me={home.me.user_id} account={account} open={place < LINES} /></span><Count unread={chat.unread} /></a></li>)}</ul>}
      {account.status !== 'loading' && account.status !== 'setup' && <a className="msg-new" href={messagesHref(here, 'keys')}>{account.status === 'locked' ? 'Open my old messages' : account.status === 'older' ? 'Open private chat here' : 'Private chat settings'}</a>}</section></div>;
}

function People({ locationId, onPick }: { readonly locationId: string; readonly onPick: (chatId: string) => void }) {
  const [people, setPeople] = useState<readonly Person[] | null>(null), [problem, setProblem] = useState(''), [busy, setBusy] = useState(''), [find, setFind] = useState('');
  useEffect(() => { let live = true; void apiGet<{ items: readonly Person[] }>(`${API}/people?location=${locationId}`).then(page => { if (live) setPeople(page.items); }, error => { if (live) setProblem(readProblem(error)); }); return () => { live = false; }; }, [locationId]);
  async function pick(person: Person) {
    setBusy(person.user_id); setProblem('');
    try { onPick((await send<MsgPrivateChat>(`${API}/private`, 'POST', { user_id: person.user_id })).id); } catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not opened')); setBusy(''); }
  }
  const typed = find.trim().toLowerCase(), shown = (people ?? []).filter(person => person.name.toLowerCase().includes(typed));
  return <div className="msg-card msg-list-card">{problem !== '' && <p role="alert" className="msg-problem">{problem}</p>}
    {people === null ? problem === '' && <p role="status" className="msg-note">Loading people…</p> : people.length === 0 ? <p className="msg-note">No one else works at this store yet.</p> : <>
      {people.length > 8 && <label className="form-field msg-find">Find a person<input type="search" value={find} onChange={event => setFind(event.target.value)} /></label>}
      <ul aria-label="People at this store">{shown.map(person => <li key={person.user_id}><button type="button" className="msg-row" disabled={busy !== ''} onClick={() => void pick(person)}><Avatar name={person.name} />
        <span className="msg-row__text"><strong>{person.name}<GuestTag person={person} /></strong><span>{busy === person.user_id ? 'Opening…' : `${roleWord(person.role)}${person.has_key ? '' : ' · Has not set up private chat yet'}`}</span></span></button></li>)}</ul>
      {shown.length === 0 && <p className="msg-note">No one matches.</p>}</>}</div>;
}

/** Only the newest chats show their last words here: each one costs a request, and an open chat shares the same limit. */
const LINES = 10;
/** One chat at a time, so a long list does not ask for everything at once. */
let queue: Promise<unknown> = Promise.resolve();
/** The last message of a private chat, opened on this phone by the same rules as the open chat. */
function PrivateLine({ chat, me, account, open }: { readonly open: boolean; readonly chat: MsgPrivateChat; readonly me: string; readonly account: AccountKey }) {
  const [line, setLine] = useState<{ readonly mark: string; readonly text: string } | null>(null);
  const last = chat.last, key = account.status === 'ready' || account.status === 'older' ? account.key : null, mark = last === null ? '' : `${last.id}:${last.version}:${last.removed}:${key?.keyId ?? ''}`;
  const now = useRef({ chat, key });
  useEffect(() => { now.current = { chat, key }; });
  const wanted = open && last !== null && !last.removed && key !== null;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    const show = async () => {
      const { chat: current, key: mine } = now.current, message = current.last;
      if (!live || message === null || mine === null) return;
      const page = await apiGet<{ keys: { theirs: readonly MsgPublicKey[] } }>(`${API}/private/${current.id}`);
      const opened = await openMessage(message, current.id, me, await loadDeviceKeys(me), await contactFrom(current.other.user_id, page.keys.theirs));
      if (live) setLine({ mark, text: opened.state === 'open' ? `${message.sender_user_id === me ? 'You: ' : ''}${opened.content.text === '' ? 'Photo' : opened.content.text}` : opened.state === 'unverified' ? 'Message could not be verified' : "Message can't be opened" });
    };
    queue = queue.then(show).catch(() => undefined);
    return () => { live = false; };
  }, [wanted, mark, me]);
  if (last === null) return <span>No messages yet</span>;
  if (last.removed) return <span>Message removed</span>;
  if (line?.mark === mark) return <span>{line.text}</span>;
  return <span>{last.sender_user_id === me ? 'You sent a message' : `Message from ${firstName(chat.other.name)}`}</span>;
}
