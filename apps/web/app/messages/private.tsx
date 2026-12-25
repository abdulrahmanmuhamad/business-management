'use client';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { MsgEnvelope, MsgPrivateChat, MsgPrivateMessage, MsgPublicKey } from '@bm/database';
import { encryptMessage, encryptPhoto, securityNumber, type PrivatePhoto } from '../../lib/message-crypto';
import { acceptContactKeys, loadDeviceKeys, type DeviceKey } from '../../lib/message-keys';
import { ModalDialog } from '../modal-dialog';
import { useConfirm } from '../confirm-dialog';
import { API, ApiRequestError, isStatus, send, sendPhoto, sendProblem } from './messages-api';
import { activeKey, firstName, sendBlock } from './model';
import { Limits } from './key-setup';
import { MessagePhoto } from './photos';
import { contactFrom, noteFor, openMessage, openPhoto, type Contact, type Opened, type OpenedMessage } from './private-open';
import { Composer, MessageList, RoomHead, type Draft, type RoomRow } from './room';
import { useThread, type Page } from './use-thread';

type PrivatePage = Page<MsgPrivateMessage> & { readonly chat: MsgPrivateChat; readonly keys: { readonly mine: readonly MsgPublicKey[]; readonly theirs: readonly MsgPublicKey[] } };
interface Talk { readonly chat: MsgPrivateChat; readonly contact: Contact }
const same = (a: Talk | null, b: Talk) => a !== null && JSON.stringify(a) === JSON.stringify(b);

export function PrivateRoom({ chatId, me, accountKey, older, wide, backHref, onChanged }: { readonly chatId: string; readonly me: string; readonly accountKey: DeviceKey; /** Shown in place of the box when this phone holds only an older key: reading only. */ readonly older: ReactNode; readonly wide: boolean; readonly backHref: string; readonly onChanged: () => void }) {
  const [talk, setTalk] = useState<Talk | null>(null), [startUnread, setStartUnread] = useState<number | null>(null), [panel, setPanel] = useState<'options' | 'number' | null>(null), [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const confirm = useConfirm();
  // Opened once per message: the text is kept in this page's memory only, and goes away with it.
  const opened = useRef(new Map<string, Opened>()), latest = useRef<Talk | null>(null);
  const openAll = useCallback(async (items: readonly MsgPrivateMessage[], from: Contact) => {
    if (items.length === 0) return [];
    // Every key of mine this phone holds: older messages may need an older one.
    const held = await loadDeviceKeys(me);
    return await Promise.all(items.map(async (item): Promise<OpenedMessage> => {
    const before = item.removed ? undefined : opened.current.get(item.id);
    const value = before ?? await openMessage(item, chatId, me, held, from);
    if (value.state === 'open') opened.current.set(item.id, value); else opened.current.delete(item.id);
    return { ...item, opened: value };
    }));
  }, [chatId, me]);
  const { thread, refresh, loadOlder, put } = useThread<MsgPrivateMessage, OpenedMessage, PrivatePage>(`${API}/private/${chatId}`, async page => {
    const next: Talk = { chat: { ...page.chat, last: null }, contact: await contactFrom(page.chat.other.user_id, page.keys.theirs) };
    latest.current = next;
    setTalk(now => same(now, next) ? now : next);
    setStartUnread(now => now ?? page.chat.unread);
    return await openAll(page.items, next.contact);
  });
  const ids = useMemo(() => new Set(thread.items.map(item => item.id)), [thread.items]);
  const name = talk?.chat.other.name ?? '', first = firstName(name);
  const rows = useMemo(() => thread.items.map((item): RoomRow => {
    // Who sent it is decided here, not by a flag from the server.
    const mine = item.sender_user_id === me, content = item.opened.state === 'open' ? item.opened.content : null;
    return { id: item.id, seq: item.seq, mine, who: name, at: item.created_at, text: content?.text ?? '', edited: false,
      note: noteFor(item.opened.state),
      photo: content === null || content.photo === null ? null : <MessagePhoto key={content.photo.id} alt={`Photo from ${mine ? 'you' : name}`} load={() => openPhoto(content, chatId)} />,
      receipt: mine && !item.removed ? <span>{item.read === true ? 'Read' : 'Sent'}</span> : null,
      onOptions: mine && !item.removed ? () => setPicked(item.id) : null,
      // A message that could not be opened was not read.
      seen: mine || content === null ? null : { me, id: item.id, version: 1 } };
  }), [thread.items, me, name, chatId]);

  const sealed = useRef(new Map<string, { envelope?: MsgEnvelope; photo?: { readonly bytes: Blob; readonly ref: PrivatePhoto } }>());
  async function post({ attempt, text, photo }: Draft) {
    const now = latest.current, theirs = now === null ? null : activeKey(now.contact.theirs);
    if (now === null || theirs === null || sendBlock(now.chat, theirs, now.contact.state) !== null) throw new ApiRequestError('You can\'t write here now.', 403);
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
      conversationId: chatId, messageId: attempt.id, senderUserId: me, content: { v: 1, text, photo: kept.photo?.ref ?? null } });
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
  const why = talk === null ? null : sendBlock(talk.chat, activeKey(talk.contact.theirs), talk.contact.state);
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
  async function remove(id: string) {
    setPicked(null);
    if (!(await confirm({ title: 'Delete this message?', message: `${first} will see “Message removed” in its place. This cannot be undone.`, confirmLabel: 'Delete', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    await act(async () => { await send(`${API}/items/${id}`, 'DELETE'); const item = thread.items.find(row => row.id === id); opened.current.delete(id); if (item !== undefined) put([{ ...item, removed: true, envelope: null, photo_id: null, opened: { state: 'removed' } }]); onChanged(); });
  }
  return <section className="msg-room" aria-label="Private chat">
    <RoomHead title={name === '' ? 'Private chat' : name} sub={name === '' ? 'Only you two can read this chat.' : `Private. Only you and ${first} can read this chat.`} wide={wide} backHref={backHref}>
      {talk !== null && <button type="button" className="msg-options msg-options--head" aria-label="Chat options" onClick={() => setPanel('options')}><span aria-hidden="true">•••</span></button>}</RoomHead>
    {problem !== '' && <p role="alert" className="msg-problem msg-problem--bar">{problem}</p>}
    <MessageList names={false} thread={thread} rows={rows} unread={startUnread ?? 0} label={`Messages with ${name}`} empty={why === null ? `No messages yet. Write to ${first}.` : 'No messages yet.'} onOlder={() => void loadOlder()} onRetry={() => void refresh(true)} />
    {older !== null ? <div className="msg-closed" role="region" aria-label="Sending is stopped">{older}</div> : thread.phase === 'ready' && talk !== null && (why === null
      ? <Composer keepAs={`${me}:private:${chatId}`} label={`Message to ${name}`} ids={ids} onSend={post} onProblem={error => error instanceof ApiRequestError && error.code === 'KEY_CHANGED' ? `Not sent. ${first}'s security key changed. Check it first.` : null} privately />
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
    {picked !== null && <ModalDialog panel title="Your message" onClose={() => setPicked(null)}><div className="msg-sheet"><button type="button" className="module-button module-button--secondary msg-danger" onClick={() => void remove(picked)}>Delete</button></div></ModalDialog>}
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
