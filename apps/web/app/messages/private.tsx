'use client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MsgEnvelope, MsgPrivateChat, MsgPrivateMessage, MsgPublicKey } from '@bm/database';
import { encryptMessage, encryptPhoto, securityNumber, type PrivatePhoto } from '../../lib/message-crypto';
import { acceptContactKeys, checkContactKeys, type DeviceKey } from '../../lib/message-keys';
import { ModalDialog } from '../modal-dialog';
import { useConfirm } from '../confirm-dialog';
import { API, ApiRequestError, isStatus, send, sendPhoto, sendProblem } from './messages-api';
import { activeKey, firstName, sendBlock, type ContactKeyState } from './model';
import { MessagePhoto } from './photos';
import { CANNOT, openMessage, openPhoto, UNTRUSTED, type Opened, type OpenedMessage } from './private-open';
import { Composer, MessageList, RoomHead, type Draft, type RoomRow } from './room';
import { useThread, type Page } from './use-thread';

type PrivatePage = Page<MsgPrivateMessage> & { readonly chat: MsgPrivateChat; readonly keys: { readonly mine: readonly MsgPublicKey[]; readonly theirs: readonly MsgPublicKey[] } };
interface Contact { readonly chat: MsgPrivateChat; readonly theirs: readonly MsgPublicKey[]; readonly state: ContactKeyState; readonly untrusted: readonly string[] }
const same = (a: Contact | null, b: Contact) => a !== null && JSON.stringify(a) === JSON.stringify(b);

export function PrivateRoom({ chatId, me, accountKey, wide, backHref, onChanged }: { readonly chatId: string; readonly me: string; readonly accountKey: DeviceKey; readonly wide: boolean; readonly backHref: string; readonly onChanged: () => void }) {
  const [contact, setContact] = useState<Contact | null>(null), [startUnread, setStartUnread] = useState<number | null>(null), [panel, setPanel] = useState<'options' | 'number' | null>(null), [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const confirm = useConfirm();
  // Opened once per message: the text is kept in this page's memory only, and goes away with it.
  const opened = useRef(new Map<string, Opened>()), latest = useRef<Contact | null>(null);
  const openAll = useCallback(async (items: readonly MsgPrivateMessage[], from: Contact) => await Promise.all(items.map(async (item): Promise<OpenedMessage> => {
    const before = item.removed ? undefined : opened.current.get(item.id);
    const value = before ?? await openMessage(item, chatId, me, accountKey, from.theirs, from.untrusted);
    if (value.state === 'open') opened.current.set(item.id, value); else opened.current.delete(item.id);
    return { ...item, opened: value };
  })), [chatId, me, accountKey]);
  const { thread, refresh, loadOlder, put } = useThread<MsgPrivateMessage, OpenedMessage, PrivatePage>(`${API}/private/${chatId}`, async page => {
    const theirs = page.keys.theirs;
    // Every key the server names is checked before it is used, old ones too.
    const check = await checkContactKeys(page.chat.other.user_id, theirs).catch(() => ({ state: 'wrong' as const, untrusted: theirs.map(item => item.key_id) }));
    const next: Contact = { chat: { ...page.chat, last: null }, theirs, state: check.state, untrusted: check.untrusted };
    latest.current = next;
    setContact(now => same(now, next) ? now : next);
    setStartUnread(now => now ?? page.chat.unread);
    return await openAll(page.items, next);
  });
  const ids = useMemo(() => new Set(thread.items.map(item => item.id)), [thread.items]);
  const name = contact?.chat.other.name ?? '', first = firstName(name);
  const rows = useMemo(() => thread.items.map((item): RoomRow => {
    // Who sent it is decided here, not by a flag from the server.
    const mine = item.sender_user_id === me, content = item.opened.state === 'open' ? item.opened.content : null;
    return { id: item.id, seq: item.seq, mine, who: name, at: item.created_at, text: content?.text ?? '', edited: false,
      note: item.opened.state === 'removed' ? 'Message removed' : item.opened.state === 'cannot' ? CANNOT : item.opened.state === 'untrusted' ? UNTRUSTED : null,
      photo: content === null || content.photo === null ? null : <MessagePhoto key={content.photo.id} alt={`Photo from ${mine ? 'you' : name}`} load={() => openPhoto(content, chatId)} />,
      receipt: mine && !item.removed ? <span>{item.read === true ? 'Read' : 'Sent'}</span> : null,
      onOptions: mine && !item.removed ? () => setPicked(item.id) : null,
      // A message that could not be opened was not read.
      seenId: mine || content === null ? null : item.id };
  }), [thread.items, me, name, chatId]);

  const sealed = useRef(new Map<string, { envelope?: MsgEnvelope; photo?: { readonly bytes: Blob; readonly ref: PrivatePhoto } }>());
  async function post({ attempt, text, photo }: Draft) {
    const now = latest.current, theirs = now === null ? null : activeKey(now.theirs);
    if (now === null || theirs === null || sendBlock(now.chat, theirs, now.state) !== null) throw new ApiRequestError('You can\'t write here now.', 403);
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
      put(await openAll([saved], now));
    } catch (error) {
      if (isStatus(error, 409)) { delete kept.envelope; void refresh(true); onChanged(); }
      throw error;
    }
    sealed.current.delete(attempt.id);
    onChanged();
  }
  const why = contact === null ? null : sendBlock(contact.chat, activeKey(contact.theirs), contact.state);
  async function act(work: () => Promise<unknown>) { setBusy(true); setProblem(''); try { await work(); await refresh(true); } catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not done')); } finally { setBusy(false); } }
  async function accept() {
    if (contact === null) return;
    // Exactly the keys shown on this screen are accepted. If the server names others meanwhile, it asks again.
    await act(async () => {
      await acceptContactKeys(contact.chat.other.user_id, contact.theirs);
      const check = await checkContactKeys(contact.chat.other.user_id, contact.theirs), next: Contact = { ...contact, state: check.state, untrusted: check.untrusted };
      latest.current = next; setContact(next); put(await openAll(thread.items, next));
    });
  }
  async function block(blocked: boolean) {
    if (contact === null) return;
    if (blocked && !(await confirm({ title: `Block ${first}?`, message: `${first} can't send you private messages until you unblock. You can still read the old ones.`, confirmLabel: 'Block', cancelLabel: 'Keep chatting', tone: 'danger' })).confirmed) return;
    setPanel(null);
    await act(() => send(`${API}/blocks`, 'PUT', { user_id: contact.chat.other.user_id, blocked }));
  }
  async function remove(id: string) {
    setPicked(null);
    if (!(await confirm({ title: 'Delete this message?', message: `${first} will see “Message removed” in its place. This cannot be undone.`, confirmLabel: 'Delete', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    await act(async () => { await send(`${API}/items/${id}`, 'DELETE'); const item = thread.items.find(row => row.id === id); opened.current.delete(id); if (item !== undefined) put([{ ...item, removed: true, envelope: null, photo_id: null, opened: { state: 'removed' } }]); onChanged(); });
  }
  return <section className="msg-room" aria-label="Private chat">
    <RoomHead title={name === '' ? 'Private chat' : name} sub={name === '' ? 'Only you two can read this chat.' : `Private. Only you and ${first} can read this chat.`} wide={wide} backHref={backHref}>
      {contact !== null && <button type="button" className="msg-options msg-options--head" aria-label="Chat options" onClick={() => setPanel('options')}><span aria-hidden="true">•••</span></button>}</RoomHead>
    {problem !== '' && <p role="alert" className="msg-problem msg-problem--bar">{problem}</p>}
    <MessageList thread={thread} rows={rows} unread={startUnread ?? 0} label={`Messages with ${name}`} empty={why === null ? `No messages yet. Write to ${first}.` : 'No messages yet.'} onOlder={() => void loadOlder()} onRetry={() => void refresh(true)} />
    {thread.phase === 'ready' && contact !== null && (why === null
      ? <Composer keepAs={`private:${chatId}`} label={`Message to ${name}`} ids={ids} onSend={post} onProblem={error => isStatus(error, 409) ? `Not sent. ${first}'s security key may have changed. Check below, then try again.` : null} />
      : <div className="msg-closed" role="region" aria-label="Sending is stopped">
        {why === 'blocked_by_me' && <><p>You blocked {first}.</p><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void block(false)}>Unblock</button></>}
        {why === 'closed' && <p>You can&rsquo;t write here now. You two may no longer work at the same store, or this chat was turned off. You can still read it.</p>}
        {why === 'no_key' && <p>{first} has not set up private chat yet. You can write here after {first} opens Messages and sets it up.</p>}
        {why === 'key_changed' && <><p><strong>{first}&rsquo;s security key changed.</strong> This happens when {first} starts private chat again. To be sure it is really {first}, ask in person or compare the security number.</p>
          <div className="msg-actions"><button type="button" className="module-button" disabled={busy} onClick={() => void accept()}>Continue</button><button type="button" className="module-button module-button--secondary" onClick={() => setPanel('number')}>Check security number</button></div></>}
        {why === 'key_wrong' && <p role="alert">The security key we got for {first} is not right, so nothing can be sent. Tell the owner.</p>}</div>)}
    {panel === 'options' && contact !== null && <ModalDialog panel title={name} onClose={() => setPanel(null)}><div className="msg-sheet">
      <button type="button" className="module-button module-button--secondary" disabled={activeKey(contact.theirs) === null} onClick={() => setPanel('number')}>Check security number</button>
      <button type="button" className="module-button module-button--secondary msg-danger" disabled={busy} onClick={() => void block(!contact.chat.blocked_by_me)}>{contact.chat.blocked_by_me ? 'Unblock' : 'Block'} {first}</button></div></ModalDialog>}
    {panel === 'number' && contact !== null && <SecurityNumber mine={accountKey.keyId} theirs={activeKey(contact.theirs)?.key_id ?? null} first={first} onClose={() => setPanel(null)} />}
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
