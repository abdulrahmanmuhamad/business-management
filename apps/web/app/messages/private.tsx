'use client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MsgEnvelope, MsgPrivateChat, MsgPrivateMessage, MsgPrivatePin, MsgPublicKey } from '@bm/database';
import { encryptMessage, encryptPhoto, securityNumber, type PrivatePhoto } from '../../lib/message-crypto';
import { acceptContactKeys, loadDeviceKeys, onlyInThisTab, type DeviceKey } from '../../lib/message-keys';
import { ModalDialog } from '../modal-dialog';
import { useConfirm } from '../confirm-dialog';
import { API, ApiRequestError, isStatus, send, sendPhoto, sendProblem } from './messages-api';
import { activeKey, firstName, messageLine, quoteOf, replyBar, sendBlock, type Original } from './model';
import { MessageOptions } from './options';
import { Limits } from './key-setup';
import { MessagePhoto, QuotePhoto } from './photos';
import { contactFrom, noteFor, openMessage, type Contact, type Opened, type OpenedMessage } from './private-open';
import { usePrivatePhotos } from './private-photos';
import { Composer, MessageList, RoomHead, type Draft, type RoomRow } from './room';
import { useReplyTarget } from './reply-target';
import { useThread, type Page } from './use-thread';

type PrivatePage = Page<MsgPrivateMessage> & { readonly chat: MsgPrivateChat; readonly keys: { readonly mine: readonly MsgPublicKey[]; readonly theirs: readonly MsgPublicKey[] }; readonly pins: readonly MsgPrivatePin[] };
/** A pinned message, opened on this phone like any other. */
interface Pin { readonly message: OpenedMessage; readonly by: string }
interface Talk { readonly chat: MsgPrivateChat; readonly contact: Contact }
const originalOf = (item: OpenedMessage, me: string, name: string): Original => ({ who: name, mine: item.sender_user_id === me, removed: item.opened.state === 'removed', closed: item.opened.state !== 'open',
  text: item.opened.state === 'open' ? item.opened.content.text : '', photo: item.opened.state === 'open' && item.opened.content.photo !== null });
const same = (a: Talk | null, b: Talk) => a !== null && JSON.stringify(a) === JSON.stringify(b);

export function PrivateRoom({ chatId, me, accountKey, older, wide, backHref, onChanged }: { readonly chatId: string; readonly me: string; readonly accountKey: DeviceKey; /** Shown in place of the box when this phone holds only an older key: reading only. */ readonly older: ReactNode; readonly wide: boolean; readonly backHref: string; readonly onChanged: () => void }) {
  const [talk, setTalk] = useState<Talk | null>(null), [startUnread, setStartUnread] = useState<number | null>(null), [panel, setPanel] = useState<'options' | 'number' | null>(null), [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const [pins, setPins] = useState<readonly Pin[]>([]);
  const confirm = useConfirm();
  // Opened once per message and version: the text is kept in this page's memory only, and goes away with it.
  const opened = useRef(new Map<string, { readonly version: number; readonly value: Opened }>()), latest = useRef<Talk | null>(null);
  const openAll = useCallback(async (items: readonly MsgPrivateMessage[], from: Contact) => {
    if (items.length === 0) return [];
    // Every key of mine this phone holds: older messages may need an older one.
    const held = await loadDeviceKeys(me);
    return await Promise.all(items.map(async (item): Promise<OpenedMessage> => {
    const before = item.removed ? undefined : opened.current.get(item.id);
    const value = before?.version === item.version ? before.value : await openMessage(item, chatId, me, held, from);
    if (value.state === 'open') opened.current.set(item.id, { version: item.version, value }); else opened.current.delete(item.id);
    return { ...item, opened: value };
    }));
  }, [chatId, me]);
  const { thread, refresh, loadOlder, find, put } = useThread<MsgPrivateMessage, OpenedMessage, PrivatePage>(`${API}/private/${chatId}`, async page => {
    const next: Talk = { chat: { ...page.chat, last: null }, contact: await contactFrom(page.chat.other.user_id, page.keys.theirs) };
    latest.current = next;
    setTalk(now => same(now, next) ? now : next);
    setStartUnread(now => now ?? page.chat.unread);
    const by = new Map(page.pins.map(pin => [pin.message.id, pin.by_user_id])), kept = (await openAll(page.pins.map(pin => pin.message), next.contact)).map(message => ({ message, by: by.get(message.id) ?? '' }));
    setPins(now => JSON.stringify(now) === JSON.stringify(kept) ? now : kept);
    return await openAll(page.items, next.contact);
  });
  const ids = useMemo(() => new Set(thread.items.map(item => item.id)), [thread.items]);
  const name = talk?.chat.other.name ?? '', first = firstName(name);
  const why = talk === null ? null : sendBlock(talk.chat, activeKey(talk.contact.theirs), talk.contact.state), canWrite = talk !== null && why === null && older === null;
  const keepAs = `${me}:private:${chatId}`, { target, answer, bring, drop } = useReplyTarget(keepAs);
  const byId = useMemo(() => new Map(thread.items.map(item => [item.id, item])), [thread.items]);
  const pinnedIds = useMemo(() => new Set(pins.map(pin => pin.message.id)), [pins]);
  const { load, opened: openedPhoto } = usePrivatePhotos(chatId, thread.items);
  /** The small photo of a message that is answered. Until the chat has loaded it there is a camera: a quote never asks for it. */
  const small = useCallback((item: OpenedMessage | undefined) => item?.opened.state !== 'open' || item.opened.content.photo === null ? null : <QuotePhoto blob={openedPhoto(item.opened.content)} />, [openedPhoto]);
  const rows = useMemo(() => thread.items.map((item): RoomRow => {
    // Who sent it is decided here, not by a flag from the server.
    const mine = item.sender_user_id === me, content = item.opened.state === 'open' ? item.opened.content : null;
    // What it answers is looked up among this chat's own messages: the reply brings only an id. An original always comes first.
    const answers = content?.reply_to, original = answers === undefined ? undefined : byId.get(answers);
    return { id: item.id, seq: item.seq, mine, who: name, guest: false, at: item.created_at, text: content?.text ?? '',
      // From the version sealed into the message, not from a flag of the server.
      edited: content !== null && item.version > 1,
      quote: answers === undefined ? null : quoteOf(answers, original === undefined ? thread.older ? 'earlier' : 'gone' : original.seq < item.seq ? originalOf(original, me, name) : 'gone'),
      quotePhoto: original !== undefined && original.seq < item.seq ? small(original) : null,
      onReply: mine || content === null || !canWrite ? null : () => answer(item.id),
      note: noteFor(item.opened.state),
      photo: content === null || content.photo === null ? null : <MessagePhoto key={content.photo.id} alt={`Photo from ${mine ? 'you' : name}`} load={() => load(content)} />,
      receipt: mine && !item.removed ? <span>{item.read === true ? 'Read' : 'Sent'}</span> : null,
      onOptions: item.removed || !mine && content === null ? null : () => setPicked(item.id), pinned: pinnedIds.has(item.id),
      // A message that could not be opened was not read.
      seen: mine || content === null ? null : { me, id: item.id, version: item.version } };
  }), [thread.items, thread.older, byId, me, name, canWrite, answer, load, small, pinnedIds]);

  const sealed = useRef(new Map<string, { envelope?: MsgEnvelope; photo?: { readonly bytes: Blob; readonly ref: PrivatePhoto } }>());
  /** The other person's key in use now, or a refusal. */
  function writable() {
    const now = latest.current, theirs = now === null ? null : activeKey(now.contact.theirs);
    if (now === null || theirs === null || older !== null || sendBlock(now.chat, theirs, now.contact.state) !== null) throw new ApiRequestError('You can\'t write here now.', 403);
    return { now, theirs };
  }
  async function post({ attempt, text, photo, replyTo }: Draft) {
    const { now, theirs } = writable();
    const kept = sealed.current.get(attempt.id) ?? {};
    sealed.current.set(attempt.id, kept);
    if (photo !== null && kept.photo === undefined) {
      const picture = await createImageBitmap(photo), size = { w: picture.width, h: picture.height };
      picture.close();
      const made = await encryptPhoto(new Uint8Array(await photo.arrayBuffer()), chatId, attempt.photoId);
      kept.photo = { bytes: new Blob([made.encrypted]), ref: { ...made.photo, ...size } };
    }
    if (kept.photo !== undefined && !attempt.uploaded) {
      try { await sendPhoto({ chat: chatId }, attempt.photoId, 'application/octet-stream', kept.photo.bytes); } catch (error) { if (!isStatus(error, 409)) throw error; }
      attempt.uploaded = true;
    }
    // The same sealed message is sent again after a lost answer, never a second one.
    kept.envelope ??= await encryptMessage({ myPrivate: accountKey.privateKey, myKeyId: accountKey.keyId, theirPublicKey: theirs.public_key, theirKeyId: theirs.key_id,
      conversationId: chatId, messageId: attempt.id, senderUserId: me, content: { v: 1, text, photo: kept.photo?.ref ?? null, ...(replyTo === null ? {} : { reply_to: replyTo }) } });
    try {
      const saved = await send<MsgPrivateMessage>(`${API}/private/${chatId}`, 'POST', { id: attempt.id, envelope: kept.envelope, photo_id: photo === null ? null : attempt.photoId }, attempt.id);
      put(await openAll([saved], now.contact));
    } catch (error) {
      if (isStatus(error, 409)) { delete kept.envelope; void refresh(true); onChanged(); }
      throw error;
    }
    sealed.current.delete(attempt.id);
    onChanged();
  }
  async function act(work: () => Promise<unknown>) { setBusy(true); setProblem(''); try { await work(); await refresh(true); } catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not done')); } finally { setBusy(false); } }
  async function accept() {
    if (talk === null) return;
    // Exactly the key shown on this screen is accepted. If the server names another one meanwhile, it asks again.
    await act(async () => {
      const { userId, theirs } = talk.contact;
      await acceptContactKeys(userId, theirs);
      const next: Talk = { ...talk, contact: await contactFrom(userId, theirs) };
      latest.current = next; setTalk(next); put(await openAll(thread.items, next.contact));
    });
  }
  async function block(blocked: boolean) {
    if (talk === null) return;
    if (blocked && !(await confirm({ title: `Block ${first}?`, message: `${first} can't send you private messages until you unblock. You can still read the old ones.`, confirmLabel: 'Block', cancelLabel: 'Keep chatting', tone: 'danger' })).confirmed) return;
    setPanel(null);
    await act(() => send(`${API}/blocks`, 'PUT', { user_id: talk.chat.other.user_id, blocked }));
  }
  const resealed = useRef<{ readonly mark: string; readonly envelope: MsgEnvelope } | null>(null);
  /** New words in a new envelope for the keys in use now. Its photo and what it answers stay. */
  async function edit(item: OpenedMessage, text: string) {
    const { now, theirs } = writable();
    if (item.opened.state !== 'open') throw new ApiRequestError('This message can\'t be edited here.', 403);
    // After a lost answer the same envelope is sent again, so the server can tell it is the same edit.
    const mark = JSON.stringify([item.id, item.version, text]);
    if (resealed.current?.mark !== mark) resealed.current = { mark, envelope: await encryptMessage({ myPrivate: accountKey.privateKey, myKeyId: accountKey.keyId, theirPublicKey: theirs.public_key, theirKeyId: theirs.key_id,
      conversationId: chatId, messageId: item.id, senderUserId: me, content: { ...item.opened.content, text }, revision: item.version + 1 }) };
    try { put(await openAll([await send<MsgPrivateMessage>(`${API}/private/${chatId}`, 'PATCH', { id: item.id, envelope: resealed.current.envelope, expected_version: item.version })], now.contact)); }
    catch (error) {
      if (isStatus(error, 409)) { resealed.current = null; void refresh(true); onChanged(); }
      throw error;
    }
    resealed.current = null;
    onChanged();
  }
  /** The server is told which message is pinned, never what it says. */
  async function pin(item: OpenedMessage, on: boolean) { try { await send(`${API}/items/${item.id}`, 'PATCH', { pinned: on }); } finally { void refresh(true); } }
  async function remove(item: OpenedMessage) {
    await send(`${API}/items/${item.id}`, 'DELETE');
    opened.current.delete(item.id);
    put([{ ...item, removed: true, envelope: null, photo_id: null, version: item.version + 1, opened: { state: 'removed' } }]); onChanged();
  }
  const own = picked === null ? undefined : byId.get(picked), ownWords = own?.opened.state === 'open' ? own.opened.content : null, answered = target === null ? undefined : byId.get(target.id);
  const keyChanged = (error: unknown, what: string) => error instanceof ApiRequestError && error.code === 'KEY_CHANGED' ? `${what} ${first}'s security key changed. Check it first.` : null;
  return <section className="msg-room" aria-label="Private chat">
    <RoomHead title={name === '' ? 'Private chat' : name} guest={talk?.chat.other.guest ?? false} sub={name === '' ? 'Only you two can read this chat.' : `Private. Only you and ${first} can read this chat.`} wide={wide} backHref={backHref}>
      {talk !== null && <button type="button" className="msg-options msg-options--head" aria-label="Chat options" onClick={() => setPanel('options')}><span aria-hidden="true">•••</span></button>}</RoomHead>
    {problem !== '' && <p role="alert" className="msg-problem msg-problem--bar">{problem}</p>}
    <MessageList names={false} thread={thread} rows={rows} unread={startUnread ?? 0} label={`Messages with ${name}`} empty={why === null ? `No messages yet. Write to ${first}.` : 'No messages yet.'} onOlder={() => void loadOlder()} onRetry={() => void refresh(true)} onFind={find}
      pinned={{ posts: [], postHref: () => '', pins: pins.map(({ message, by }) => { const words = originalOf(message, me, name); return { id: message.id, who: words.mine ? 'You' : words.who, line: quoteOf(message.id, words).line, by: by === me ? 'you' : name }; }) }} />
    {older !== null ? <div className="msg-closed" role="region" aria-label="Sending is stopped">{older}</div> : thread.phase === 'ready' && talk !== null && (why === null
      ? <Composer keepAs={keepAs} reply={target === null ? null : { ...target, ...replyBar(answered === undefined ? null : originalOf(answered, me, name)), photo: small(answered) }} onReplyDone={drop} onReplyKept={bring} label={`Message to ${name}`} ids={ids} onSend={post} onProblem={error => keyChanged(error, 'Not sent.')} onPhone={!onlyInThisTab(me, accountKey.keyId)} />
      : <div className="msg-closed" role="region" aria-label="Sending is stopped">
        {why === 'blocked_by_me' && <><p>You blocked {first}.</p><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void block(false)}>Unblock</button></>}
        {why === 'closed' && <p>You can&rsquo;t write here now. You two may no longer work at the same store, or this chat was turned off. You can still read it.</p>}
        {why === 'no_key' && <p>{first} has not set up private chat yet. You can write here after {first} opens Messages and sets it up.</p>}
        {why === 'key_changed' && <><p><strong>{first}&rsquo;s security key changed.</strong> This happens when {first} starts private chat again. To be sure it is really {first}, ask in person or compare the security number.</p>
          <div className="msg-actions"><button type="button" className="module-button" disabled={busy} onClick={() => void accept()}>Continue</button><button type="button" className="module-button module-button--secondary" onClick={() => setPanel('number')}>Check security number</button></div></>}
        {why === 'key_wrong' && <p role="alert">The security key we got for {first} is not right, so nothing can be sent. Tell the owner.</p>}</div>)}
    {panel === 'options' && talk !== null && <ModalDialog panel title={name} onClose={() => setPanel(null)}><div className="msg-sheet">
      <button type="button" className="module-button module-button--secondary" disabled={activeKey(talk.contact.theirs) === null} onClick={() => setPanel('number')}>Check security number</button>
      <button type="button" className="module-button module-button--secondary msg-danger" disabled={busy} onClick={() => void block(!talk.chat.blocked_by_me)}>{talk.chat.blocked_by_me ? 'Unblock' : 'Block'} {first}</button><Limits /></div></ModalDialog>}
    {panel === 'number' && talk !== null && <SecurityNumber mine={accountKey.keyId} theirs={activeKey(talk.contact.theirs)?.key_id ?? null} first={first} onClose={() => setPanel(null)} />}
    {own !== undefined && <MessageOptions key={own.id} from={own.sender_user_id === me ? null : name}
      pin={own.removed || !canWrite && !pinnedIds.has(own.id) ? null : { on: pinnedIds.has(own.id), by: pinnedIds.has(own.id) ? pins.find(item => item.message.id === own.id)?.by === me ? 'you' : name : null, set: on => pin(own, on) }} text={ownWords?.text ?? ''} line={ownWords === null ? '' : messageLine(ownWords.text, ownWords.photo !== null)} removed={own.removed} removedFor={first}
      onClose={() => setPicked(null)} onReply={ownWords === null || !canWrite ? null : () => { setPicked(null); answer(own.id); }}
      edit={own.sender_user_id !== me || ownWords === null || !canWrite ? null : { hint: `${first} will see “Edited” next to it.`, mayBeEmpty: ownWords.photo !== null, save: text => edit(own, text), problem: error => keyChanged(error, 'Not saved.') }} remove={own.sender_user_id === me ? () => remove(own) : null} />}
  </section>;
}
function SecurityNumber({ mine, theirs, first, onClose }: { readonly mine: string; readonly theirs: string | null; readonly first: string; readonly onClose: () => void }) {
  const [number, setNumber] = useState('');
  useEffect(() => { let live = true; if (theirs !== null) void securityNumber(mine, theirs).then(value => { if (live) setNumber(value); }, () => undefined); return () => { live = false; }; }, [mine, theirs]);
  return <ModalDialog panel title="Check security number" onClose={onClose}><div className="msg-sheet">
    <p>Open this same screen on both phones, side by side. If the numbers are the same, nobody is between you and {first}.</p>
    {number === '' ? <p role="status">Loading…</p> : <ol className="msg-number" aria-label="Security number">{number.split(' ').map((group, at) => <li key={at}>{group}</li>)}</ol>}
    <p className="msg-note">If they are different, stop writing private things here and tell the owner.</p></div></ModalDialog>;
}
