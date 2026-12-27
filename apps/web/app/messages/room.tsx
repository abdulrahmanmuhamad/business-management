'use client';
import { Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { PinnedBar, type PinnedThings } from './pins';
import { clock, attemptFor, dayName, draftSignature, firstUnread, type Attempt, type Quote } from './model';
import { isStatus, sendProblem, uncertain } from './messages-api';
import { GuestTag } from './readers';
import { PhotoButton, PhotoDraft } from './photos';
import { attemptAgain, useSavedDraft } from './saved-draft';
import { useSeen, type Seen } from './seen';
import type { Found, Thread } from './use-thread';

export interface RoomRow {
  readonly id: string; readonly seq: number; readonly mine: boolean; readonly who: string; /** Their name carries the Guest mark. */ readonly guest: boolean; readonly at: string; readonly text: string;
  /** Shown instead of the text: removed, or a message that cannot be opened. */
  readonly note: string | null; readonly photo: ReactNode; readonly edited: boolean;
  /** Only on one's own messages. */ readonly receipt: ReactNode;
  readonly onOptions: (() => void) | null; readonly pinned: boolean;
  /** What this message answers, or null. */
  readonly quote: Quote | null; /** The small photo of that message, when it has one to show. */ readonly quotePhoto: ReactNode;
  /** Only on other people's messages that can be answered now. */
  readonly onReply: (() => void) | null;
  /** Null for one's own and for anything not really shown. */
  readonly seen: Seen | null;
}

/** For a screen reader, which does not get the small photo. */
function PhotoWord({ photo, line }: { readonly photo: ReactNode; readonly line: string }) { return photo !== null && line !== 'Photo' ? <span className="visually-hidden">Photo: </span> : null; }
function QuoteBox({ quote, photo, onOpen }: { readonly quote: Quote; readonly photo: ReactNode; readonly onOpen: () => void }) {
  const words = <><span className="visually-hidden">In reply to: </span>{quote.who !== null && <strong>{quote.who}</strong>}<span className={quote.who === null ? 'msg-quote__note' : 'msg-quote__line'}><PhotoWord photo={photo} line={quote.line} />{quote.line}</span></>;
  const look = photo === null ? 'msg-quote' : 'msg-quote msg-quote--photo', inside = photo === null ? words : <>{photo}<span className="msg-quote__words">{words}</span></>;
  return quote.there ? <button type="button" className={look} onClick={onOpen}>{inside}</button> : <div className={look}>{inside}</div>;
}
function Bubble({ row, showWho, found, onQuote }: { readonly row: RoomRow; readonly showWho: boolean; readonly found: boolean; readonly onQuote: (id: string) => void }) {
  const seen = useSeen(row.seen);
  return <li ref={seen} tabIndex={-1} className={`msg-bubble${row.mine ? ' msg-bubble--mine' : ''}${found ? ' msg-bubble--found' : ''}`} data-message={row.id}>
    {showWho && <span className="msg-bubble__who">{row.who}<GuestTag person={row} /></span>}
    <div className={`msg-bubble__box${row.note === null ? '' : ' msg-bubble__box--note'}`}>
      {row.mine && <span className="visually-hidden">You: </span>}
      {row.note ?? <>{row.quote !== null && <QuoteBox quote={row.quote} photo={row.quotePhoto} onOpen={() => { if (row.quote !== null) onQuote(row.quote.id); }} />}{row.photo}{row.text !== '' && <p>{row.text}</p>}</>}</div>
    <span className={`msg-bubble__meta${row.onReply === null || row.onOptions !== null ? '' : ' msg-bubble__meta--reply'}`}><time dateTime={row.at}>{clock(row.at)}</time>{row.edited && row.note === null && <span>Edited</span>}{row.pinned && row.note === null && <span>Pinned</span>}{row.receipt}
      {row.onReply !== null && <button type="button" className="msg-reply" aria-label={`Reply to ${row.who}, ${clock(row.at)}`} onClick={row.onReply}>Reply</button>}
      {row.onOptions !== null && <button type="button" className="msg-options" aria-label={row.mine ? `Options for your message of ${clock(row.at)}` : `Options for the message from ${row.who}, ${clock(row.at)}`} onClick={row.onOptions}><span aria-hidden="true">•••</span></button>}</span>
  </li>;
}

const LOOKING = 'Looking for the original message…';
const NOT_FOUND: Record<Exclude<Found, 'here'>, string> = {
  gone: 'The original message is no longer available.',
  further: 'The original message is further back. Press “Show older messages” to go on.',
  failed: 'The original message could not be loaded. Check your connection, then tap it again.'
};
/** The messages of one chat: keeps the place where the person is reading, and follows new ones only at the bottom. */
export function MessageList<T>({ thread, rows, unread, label, empty, onOlder, onRetry, onFind, names = true, start, pinned }: {
  /** What is pinned, above the messages; tapping a message goes to it. */ readonly pinned: PinnedThings;
  readonly thread: Thread<T>; readonly rows: readonly RoomRow[]; readonly unread: number; readonly label: string; readonly empty: string; readonly onOlder: () => void; readonly onRetry: () => void;
  /** Brings a message onto the screen, for a tap on what a reply answers. */ readonly onFind: (id: string) => Promise<Found>;
  /** Off in a private chat: there is only one other person. */ readonly names?: boolean;
  /** A line above the very first message this person can see. */ readonly start?: string | undefined;
}) {
  const box = useRef<HTMLDivElement>(null), bottom = useRef(true), shown = useRef<{ first: string; last: string; height: number } | null>(null);
  const [away, setAway] = useState(false), [spoken, setSpoken] = useState('');
  // The line stays where it was when the chat was opened.
  const [line, setLine] = useState<string | null>(null);
  const placed = useRef(false);
  const [target, setTarget] = useState<{ readonly id: string } | null>(null), [search, setSearch] = useState(''), searching = useRef(false);
  const first = rows[0]?.id ?? '', last = rows.at(-1);
  const now = new Date();
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null || last === undefined) return;
    const before = shown.current, height = element.scrollHeight;
    if (!placed.current) {
      placed.current = true;
      const start = firstUnread(rows, unread), mark = start === null ? null : element.querySelector<HTMLElement>(`[data-message="${start}"]`);
      element.scrollTop = height;
      if (mark !== null) {
        const top = mark.getBoundingClientRect().top - element.getBoundingClientRect().top;
        if (top < 0) element.scrollTop += top - 48;
      }
      bottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
      window.setTimeout(() => setLine(start), 0);
    } else if (before !== null && before.first !== first) {
      // Older messages were added above: what the person was looking at stays put.
      element.scrollTop += height - before.height;
    } else if (before !== null && before.last !== last.id) {
      if (bottom.current || last.mine) { element.scrollTop = height; bottom.current = true; }
      else window.setTimeout(() => setAway(true), 0);
      if (!last.mine) { const text = `${last.who}: ${last.note ?? (last.text === '' ? 'Photo' : last.text)}`; window.setTimeout(() => setSpoken(text), 0); }
    } else if (bottom.current) element.scrollTop = height;
    shown.current = { first, last: last.id, height: element.scrollHeight };
  }, [rows, first, last, unread]);
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    // The keyboard opening makes the list shorter: stay at the newest message.
    const observer = new ResizeObserver(() => { if (bottom.current) element.scrollTop = element.scrollHeight; });
    observer.observe(element);
    return () => observer.disconnect();
  }, [thread.phase]);
  // The original of a reply: in the middle of the list, focused, and marked for a moment. It moves there at once, never by gliding.
  useLayoutEffect(() => {
    const element = box.current, item = target === null ? null : element?.querySelector<HTMLElement>(`[data-message="${target.id}"]`) ?? null;
    if (element === null || item === null) return;
    const at = item.getBoundingClientRect(), view = element.getBoundingClientRect();
    element.scrollTop += at.top - view.top - Math.max(16, (view.height - at.height) / 2);
    bottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
    item.focus({ preventScroll: true });
    const timer = window.setTimeout(() => setTarget(null), 2500);
    return () => window.clearTimeout(timer);
  }, [target]);
  useEffect(() => {
    if (search === '' || search === LOOKING) return;
    const timer = window.setTimeout(() => setSearch(''), 8000);
    return () => window.clearTimeout(timer);
  }, [search]);
  async function goTo(id: string) {
    if (searching.current) return;
    searching.current = true; bottom.current = false; setSearch(LOOKING);
    const found = await onFind(id);
    searching.current = false; setSearch(found === 'here' ? '' : NOT_FOUND[found]);
    if (found === 'here') { setTarget({ id }); return; }
    const element = box.current;
    if (element !== null) bottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
  }
  if (thread.phase === 'loading') return <div className="msg-list"><p role="status" className="msg-note">Loading messages…</p></div>;
  if (thread.phase === 'denied') return <div className="msg-list"><p role="alert" className="module-message module-message--error">This chat is not available to you.</p></div>;
  if (thread.phase === 'failed') return <div className="msg-list"><p role="alert" className="module-message module-message--error">The messages could not be loaded. Check your connection. <button type="button" className="msg-link" onClick={onRetry}>Try again</button></p></div>;
  return <>
    <PinnedBar {...pinned} onGo={id => void goTo(id)} />
    <div ref={box} className="msg-list" tabIndex={0} role="region" aria-label={label} onScroll={event => {
      const element = event.currentTarget; bottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
      if (bottom.current && away) setAway(false);
    }}>
      {thread.older && <button type="button" className="module-button module-button--secondary msg-older" disabled={thread.loadingOlder} onClick={onOlder}>{thread.loadingOlder ? 'Loading…' : 'Show older messages'}</button>}
      {rows.length === 0 && <p className="msg-note msg-empty">{empty}</p>}
      {start !== undefined && !thread.older && <p className="msg-note msg-start">{start}</p>}
      <ol className="msg-rows">{rows.map((row, at) => {
        const previous = rows[at - 1], day = dayName(row.at, now), newDay = previous === undefined || dayName(previous.at, now) !== day;
        return <Fragment key={row.id}>
          {newDay && <li className="msg-day"><span>{day}</span></li>}
          {row.id === line && <li className="msg-day msg-day--new"><span>New messages</span></li>}
          <Bubble row={row} found={target?.id === row.id} onQuote={id => void goTo(id)} showWho={names && !row.mine && (newDay || previous === undefined || previous.mine || previous.who !== row.who)} /></Fragment>;
      })}</ol>
    </div>
    <div className="visually-hidden" role="log" aria-live="polite" aria-label="New messages">{spoken}</div>
    {away && <button type="button" className="module-button msg-jump" onClick={() => { const element = box.current; if (element) { element.scrollTop = element.scrollHeight; bottom.current = true; } setAway(false); }}>New messages below</button>}
    {search !== '' && <p role="status" className="msg-search">{search}</p>}
    {thread.offline && <p role="status" className="msg-offline">No connection. New messages may be missing. Trying again…</p>}
  </>;
}

export interface Draft { readonly attempt: Attempt; readonly text: string; readonly photo: File | null; /** The message it answers. */ readonly replyTo: string | null }
/** The message being answered, as shown above the box. `turn`: see reply-target.ts. */
export interface ReplyDraft { readonly id: string; readonly turn: number; readonly title: string; readonly line: string; /** Its small photo, when it has one. */ readonly photo: ReactNode }
/**
 * The box at the bottom. What was typed stays in it until the message is really sent. The same words, photo and original keep the
 * same message id, so a second press after a lost answer never sends it twice. Typing is kept on the phone: saved-draft.ts.
 */
export function Composer({ keepAs, label, ids, onSend, onProblem, reply, onReplyDone, onReplyKept, needsText = false, onPhone = true }: {
  /** False: what is typed is kept by this page alone, in memory (private chat on a shared phone). */ readonly onPhone?: boolean; /** Unsent words came back with the message they answer. */ readonly onReplyKept: (id: string) => void;
  readonly reply: ReplyDraft | null; /** The reply was sent, or let go. */ readonly onReplyDone: (id: string) => void;
  /** Team chat: a photo goes with a few words. */ readonly needsText?: boolean;
  readonly keepAs: string; readonly label: string; /** Messages already in the chat: a send whose answer was lost shows up here. */ readonly ids: ReadonlySet<string>;
  readonly onSend: (draft: Draft) => Promise<void>; readonly onProblem?: (error: unknown) => string | null;
}) {
  const [text, setText] = useState(''), [photo, setPhoto] = useState<File | null>(null), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const [pending, setPending] = useState<string | null>(null);
  const attempt = useRef<Attempt | null>(null), sending = useRef(false), field = useRef<HTMLTextAreaElement>(null), problemId = useId();
  const replyTo = reply?.id ?? null, signature = draftSignature(text, photo, replyTo);
  const kept = useSavedDraft({ id: keepAs, onPhone, value: { text, replyTo }, photo, empty: text.trim() === '' && photo === null, restore: draft => {
    setText(draft.value.text); setPhoto(draft.photo); if (draft.value.replyTo !== null) onReplyKept(draft.value.replyTo);
    // Was it on its way when the page went? If it arrived it is in the chat, and the box empties itself.
    attempt.current = attemptAgain(draft.attempt, () => crypto.randomUUID()); setPending(draft.attempt?.id ?? null); } });
  const clear = useRef(kept.drop), done = useRef(onReplyDone);
  useEffect(() => { clear.current = kept.drop; done.current = onReplyDone; });
  const sent = useCallback((answered: string | null) => { attempt.current = null; setPending(null); setProblem(''); setText(''); setPhoto(null); clear.current(); if (answered !== null) done.current(answered); }, []);
  // The answer was lost but the message is there: it was sent.
  useEffect(() => {
    if (pending === null || sending.current || !ids.has(pending) || attempt.current?.signature !== signature) return;
    const timer = window.setTimeout(() => sent(replyTo), 0);
    return () => window.clearTimeout(timer);
  }, [ids, pending, signature, replyTo, sent, busy]);
  // Reply was pressed: write at once.
  const turn = reply?.turn ?? 0;
  useEffect(() => { if (turn > 0) field.current?.focus({ preventScroll: true }); }, [turn]);
  useLayoutEffect(() => {
    const element = field.current;
    if (element === null) return;
    element.style.height = 'auto'; element.style.height = `${Math.min(element.scrollHeight + 2, 140)}px`;
  }, [text]);
  async function submit() {
    if (sending.current || (text.trim() === '' && photo === null)) return;
    if (needsText && text.trim() === '') { setProblem('Write a few words with the photo.'); field.current?.focus(); return; }
    sending.current = true; setBusy(true); setProblem('');
    const mine = attemptFor(attempt.current, signature, () => crypto.randomUUID());
    attempt.current = mine;
    try { await kept.sending(mine); await onSend({ attempt: mine, text: text.trim(), photo, replyTo }); sent(replyTo); field.current?.focus({ preventScroll: true }); }
    catch (error) { if (uncertain(error) || isStatus(error, 409)) setPending(mine.id); setProblem(onProblem?.(error) ?? sendProblem(error)); }
    finally { sending.current = false; setBusy(false); }
  }
  return <form className="msg-composer" aria-label={label} onSubmit={event => { event.preventDefault(); void submit(); }}>
    {problem !== '' && <p id={problemId} role="alert" className="msg-problem">{problem}</p>}
    {reply !== null && <div className={`msg-replying${reply.photo === null ? '' : ' msg-replying--photo'}`}>{reply.photo}<div role="status"><strong>{reply.title}</strong>{reply.line !== '' && <span><PhotoWord photo={reply.photo} line={reply.line} />{reply.line}</span>}</div>
      <button type="button" aria-label="Cancel reply" disabled={busy} onClick={() => { onReplyDone(reply.id); setProblem(''); field.current?.focus({ preventScroll: true }); }}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round"><path d="M5 5l14 14M19 5L5 19" /></svg></button></div>}
    {photo !== null && <PhotoDraft file={photo} disabled={busy} onRemove={() => setPhoto(null)} />}
    <div className="msg-composer__row">
      <PhotoButton compact disabled={busy} onPhoto={file => { setPhoto(file); setProblem(''); }} onProblem={setProblem} />
      <textarea ref={field} rows={1} value={text} maxLength={4000} readOnly={busy} aria-label="Message" placeholder="Message" enterKeyHint="enter" aria-describedby={problem === '' ? undefined : problemId}
        onChange={event => setText(event.target.value)} onKeyDown={event => {
          // On a computer Enter sends and Shift+Enter makes a new line; on a phone Enter is a new line.
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || !window.matchMedia('(pointer: fine)').matches) return;
          event.preventDefault(); void submit();
        }} />
      <button type="submit" className="module-button msg-send" disabled={busy || (text.trim() === '' && photo === null)}>{busy ? 'Sending…' : problem === '' ? 'Send' : 'Try again'}</button></div>
  </form>;
}

export function RoomHead({ title, guest = false, sub, wide, backHref, children }: { readonly title: string; readonly guest?: boolean; readonly sub: string; readonly wide: boolean; readonly backHref: string; readonly children?: ReactNode }) {
  return <header className="msg-room__head">
    {!wide && <a className="msg-back" href={backHref}>Back to messages</a>}
    <div className="msg-room__title"><div>{wide ? <h2>{title}<GuestTag person={{ guest }} /></h2> : <h1>{title}<GuestTag person={{ guest }} /></h1>}<p>{sub}</p></div>{children}</div></header>;
}
