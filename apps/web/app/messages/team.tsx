'use client';
import { useMemo, useState } from 'react';
import type { MsgTeamMessage } from '@bm/database';
import { ModalDialog } from '../modal-dialog';
import { useConfirm } from '../confirm-dialog';
import { API, isStatus, send, sendPhoto, sendProblem } from './messages-api';
import { nameAndRole, receiptText } from './model';
import { MessagePhoto } from './photos';
import { ReaderList } from './readers';
import { Composer, MessageList, RoomHead, type Draft, type RoomRow } from './room';
import { useThread, type Page } from './use-thread';

type TeamPage = Page<MsgTeamMessage> & { readonly people_count: number };

export function TeamRoom({ me, locationId, locationName, people, unread, wide, backHref, onChanged }: {
  readonly me: string; readonly locationId: string; readonly locationName: string; readonly people: number; readonly unread: number; readonly wide: boolean; readonly backHref: string; readonly onChanged: () => void;
}) {
  const [count, setCount] = useState(people), [opened, setOpened] = useState<string | null>(null), [startUnread] = useState(unread);
  const { thread, refresh, loadOlder, put } = useThread<MsgTeamMessage, MsgTeamMessage, TeamPage>(`${API}/team?location=${locationId}`,
    page => { setCount(page.people_count); return Promise.resolve(page.items); });
  const ids = useMemo(() => new Set(thread.items.map(item => item.id)), [thread.items]);
  const rows = useMemo(() => thread.items.map((item): RoomRow => ({
    id: item.id, seq: item.seq, mine: item.mine, who: nameAndRole(item.author), at: item.created_at, text: item.body ?? '', note: item.removed ? 'Message removed' : null,
    photo: item.photo_id === null ? null : <MessagePhoto src={`${API}/photos/${item.photo_id}`} alt={`Photo from ${item.mine ? 'you' : item.author.name}`} />,
    edited: item.edited_at !== null, seen: item.mine || item.removed ? null : { me, id: item.id, version: item.version },
    receipt: item.mine && !item.removed && item.receipt !== undefined ? <button type="button" className="msg-receipt" onClick={() => setOpened(`read:${item.id}`)}>{receiptText(item.receipt)}</button> : null,
    onOptions: item.mine && !item.removed ? () => setOpened(item.id) : null
  })), [thread.items, me]);
  async function post(draft: Draft) { try { await sendIt(draft); } catch (error) { if (isStatus(error, 409)) void refresh(true); throw error; } }
  async function sendIt({ attempt, text, photo }: Draft) {
    if (photo !== null && !attempt.uploaded) {
      try { await sendPhoto({ location: locationId }, attempt.photoId, 'image/jpeg', photo); } catch (error) { if (!isStatus(error, 409)) throw error; }
      attempt.uploaded = true;
    }
    put([await send<MsgTeamMessage>(`${API}/team?location=${locationId}`, 'POST', { id: attempt.id, body: text, photo_id: photo === null ? null : attempt.photoId }, attempt.id)]);
    onChanged();
  }
  const [kind, id] = opened === null ? ['', ''] : opened.startsWith('read:') ? ['read', opened.slice(5)] : ['options', opened];
  const picked = thread.items.find(item => item.id === id && item.mine);
  return <section className="msg-room" aria-label="Team chat">
    <RoomHead title={`${locationName} team`} sub={`${count} ${count === 1 ? 'person' : 'people'} at this store`} wide={wide} backHref={backHref} />
    <MessageList thread={thread} rows={rows} unread={startUnread} label={`Messages of ${locationName} team`} empty="No messages yet. Say hello to your team." onOlder={() => void loadOlder()} onRetry={() => void refresh(true)} />
    {thread.phase === 'ready' && <Composer keepAs={`${me}:team:${locationId}`} label={`Message to ${locationName} team`} ids={ids} onSend={post} needsText />}
    {picked !== undefined && kind === 'read' && <ModalDialog panel title={picked.receipt === undefined ? 'Read by' : receiptText(picked.receipt)} onClose={() => setOpened(null)}><ReaderList id={picked.id} /></ModalDialog>}
    {picked !== undefined && kind === 'options' && <TeamOptions item={picked} onClose={() => setOpened(null)} onReaders={() => setOpened(`read:${picked.id}`)}
      onSaved={item => { put([item]); setOpened(null); onChanged(); }} onStale={() => void refresh(true)} />}
  </section>;
}

function TeamOptions({ item, onClose, onReaders, onSaved, onStale }: { readonly item: MsgTeamMessage; readonly onClose: () => void; readonly onReaders: () => void; readonly onSaved: (item: MsgTeamMessage) => void; readonly onStale: () => void }) {
  const [editing, setEditing] = useState(false), [body, setBody] = useState(item.body ?? ''), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const confirm = useConfirm();
  async function save() {
    setBusy(true); setProblem('');
    try { onSaved(await send<MsgTeamMessage>(`${API}/team/${item.id}`, 'PATCH', { body: body.trim(), expected_version: item.version })); }
    catch (error) { if (isStatus(error, 409)) { setProblem('This message was changed somewhere else. Your text is still here. Save again to use it.'); onStale(); } else setProblem(sendProblem(error).replace(/^Not sent/u, 'Not saved').replace('Try again', 'Save')); setBusy(false); }
  }
  async function remove() {
    if (!(await confirm({ title: 'Delete this message?', message: 'Everyone will see “Message removed” in its place. This cannot be undone.', confirmLabel: 'Delete', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    setBusy(true);
    try { await send(`${API}/items/${item.id}`, 'DELETE'); onSaved({ ...item, body: null, photo_id: null, removed: true }); }
    catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not deleted')); setBusy(false); }
  }
  return <ModalDialog panel title={editing ? 'Edit message' : 'Your message'} onClose={onClose}><div className="msg-sheet">
    {editing ? <><label className="form-field">Message<textarea rows={4} maxLength={4000} value={body} onChange={event => setBody(event.target.value)} /></label>
      <button type="button" className="module-button" disabled={busy || body.trim() === ''} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Cancel</button></>
      : <><button type="button" className="module-button module-button--secondary" onClick={onReaders}>Who read this</button>
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setEditing(true)}>Edit</button>
        <button type="button" className="module-button module-button--secondary msg-danger" disabled={busy} onClick={() => void remove()}>Delete</button></>}
    {problem !== '' && <p role="alert" className="msg-problem">{problem}</p>}</div></ModalDialog>;
}
