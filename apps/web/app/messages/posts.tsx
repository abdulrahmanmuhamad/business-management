'use client';
import { attemptAgain, useSavedDraft } from './saved-draft';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { MsgPost } from '@bm/database';
import { useConfirm } from '../confirm-dialog';
import { useToast } from '../toast';
import { API, apiGet, isStatus, readProblem, send, sendPhoto, sendProblem } from './messages-api';
import { attemptFor, receiptText, roleWord, whenText, type Attempt } from './model';
import { MessagePhoto, PhotoButton, PhotoDraft } from './photos';
import { Avatar, GuestTag, ReaderList } from './readers';
import { useSeen } from './seen';

function Switch({ label, help, on, onChange, disabled }: { readonly label: string; readonly help: string; readonly on: boolean; readonly onChange: (on: boolean) => void; readonly disabled: boolean }) {
  return <div className="msg-switch"><div><strong>{label}</strong><small>{help}</small></div>
    <button type="button" role="switch" className="access-switch" aria-checked={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)}><span /></button></div>;
}

export function NewPost({ me, locationId, locationName, canPin, canUrgent, onPosted, onCancel }: { readonly me: string; readonly locationId: string; readonly locationName: string; readonly canPin: boolean; readonly canUrgent: boolean; readonly onPosted: () => void; readonly onCancel: () => void }) {
  const [title, setTitle] = useState(''), [body, setBody] = useState(''), [photo, setPhoto] = useState<File | null>(null), [pinned, setPinned] = useState(false), [urgent, setUrgent] = useState(false);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const attempt = useRef<Attempt | null>(null), sending = useRef(false), toast = useToast();
  const [back, setBack] = useState(false);
  const kept = useSavedDraft({ id: `${me}:post:${locationId}`, onPhone: true, value: { title, body, pinned, urgent }, photo, empty: title.trim() === '' && body.trim() === '' && photo === null,
    restore: draft => { const { value } = draft; setTitle(value.title); setBody(value.body); setPinned(value.pinned); setUrgent(value.urgent); setPhoto(draft.photo); attempt.current = attemptAgain(draft.attempt, () => crypto.randomUUID()); setBack(true); } });
  async function post(event: FormEvent) {
    event.preventDefault();
    if (sending.current) return;
    if (title.trim() === '' || body.trim() === '') { setProblem(title.trim() === '' ? 'Write a title.' : 'Write a message.'); return; }
    sending.current = true; setBusy(true); setProblem('');
    const mine = attemptFor(attempt.current, JSON.stringify([title.trim(), body.trim(), pinned, urgent, photo === null ? null : [photo.name, photo.size, photo.lastModified]]), () => crypto.randomUUID());
    attempt.current = mine;
    try {
      await kept.sending(mine);
      if (photo !== null && !mine.uploaded) {
        try { await sendPhoto({ location: locationId }, mine.photoId, 'image/jpeg', photo); } catch (error) { if (!isStatus(error, 409)) throw error; }
        mine.uploaded = true;
      }
      await send<MsgPost>(`${API}/posts?location=${locationId}`, 'POST', { id: mine.id, title: title.trim(), body: body.trim(), photo_id: photo === null ? null : mine.photoId, pinned: canPin && pinned, urgent: canUrgent && urgent }, mine.id);
      kept.drop(); toast.success(`Posted to everyone at ${locationName}.`); onPosted();
    } catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not posted').replace("won't be sent twice", "won't be posted twice").replace('press Try again', 'press Post again')); }
    finally { sending.current = false; setBusy(false); }
  }
  return <form className="msg-page" onSubmit={event => void post(event)}>
    <h1>New announcement</h1>{back && <p role="status" className="msg-note">This was not posted yet. Finish it, or press Cancel to remove it.</p>}
    <section className="msg-card msg-form"><p className="msg-to"><span>Goes to</span><strong>Everyone at {locationName}</strong></p>
      <label className="form-field">Title<input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} readOnly={busy} /></label>
      <label className="form-field">Message<textarea rows={6} value={body} maxLength={4000} onChange={event => setBody(event.target.value)} readOnly={busy} /></label>
      {photo === null ? <PhotoButton disabled={busy} onPhoto={file => { setPhoto(file); setProblem(''); }} onProblem={setProblem} /> : <PhotoDraft file={photo} disabled={busy} onRemove={() => setPhoto(null)} />}</section>
    {(canPin || canUrgent) && <section className="msg-card msg-switches">
      {canPin && <Switch label="Pin to the top" help="Stays first until someone with pin access removes it" on={pinned} onChange={setPinned} disabled={busy} />}
      {canUrgent && <Switch label="Urgent" help="Alerts phones even when people are off shift" on={urgent} onChange={setUrgent} disabled={busy} />}</section>}
    {problem !== '' && <p role="alert" className="msg-problem">{problem}</p>}
    <button type="submit" className="module-button msg-wide" disabled={busy}>{busy ? 'Posting…' : 'Post'}</button>
    <button type="button" className="module-button module-button--secondary msg-wide" disabled={busy} onClick={() => { kept.drop(); onCancel(); }}>Cancel</button></form>;
}

export function PostView({ me, id, onChanged, onGone }: { readonly me: string; readonly id: string; readonly onChanged: () => void; readonly onGone: () => void }) {
  const [post, setPost] = useState<MsgPost | null>(null), [problem, setProblem] = useState(''), [failed, setFailed] = useState(''), [busy, setBusy] = useState(false), [editing, setEditing] = useState(false), [names, setNames] = useState(true);
  const confirm = useConfirm(), toast = useToast();
  const load = useCallback(async () => { try { setPost(await apiGet<MsgPost>(`${API}/posts/${id}`)); setFailed(''); } catch (error) { setFailed(readProblem(error)); if (isStatus(error, 403, 404)) setPost(null); } }, [id]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0), again = window.setInterval(() => { if (document.visibilityState === 'visible') void load(); }, 30_000); return () => { window.clearTimeout(first); window.clearInterval(again); }; }, [load]);
  const seen = useSeen(post === null || post.mine || post.removed || !post.unread ? null : { me, id: post.id, version: post.version });
  if (post === null) return failed === '' ? <p role="status" className="msg-note">Loading…</p> : <p role="alert" className="module-message module-message--error">{failed} <button type="button" className="msg-link" onClick={() => void load()}>Try again</button></p>;
  if (post.removed) return <article className="msg-card"><p>Message removed</p></article>;
  const now = new Date(), when = whenText(post.created_at, now), extra = `${post.pinned ? ' · Pinned' : ''}${post.edited_at === null ? '' : ' · Edited'}`;
  async function act(work: () => Promise<unknown>) { setBusy(true); setProblem(''); try { await work(); onChanged(); return true; } catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not done')); return false; } finally { setBusy(false); } }
  async function remove() {
    if (!(await confirm({ title: 'Delete this announcement?', message: 'Everyone will see “Message removed” in its place. This cannot be undone.', confirmLabel: 'Delete', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    if (await act(() => send(`${API}/items/${id}`, 'DELETE'))) { toast.success('Announcement deleted.'); onGone(); }
  }
  return <div className="msg-page">
    <article ref={seen} className="msg-card msg-article" data-message={post.id}>
      {post.mine ? <p className="msg-note">You · {when}{extra}</p> : <div className="msg-author"><Avatar name={post.author.name} /><div><strong>{post.author.name}<GuestTag person={post.author} /></strong><p className="msg-note">{roleWord(post.author.role)} · {when}{extra}</p></div></div>}
      {post.urgent && <span className="msg-urgent">Urgent</span>}
      {editing ? <EditPost post={post} onCancel={() => setEditing(false)} onSaved={saved => { setPost(saved); setEditing(false); onChanged(); }} onStale={() => void load()} /> : <><h1>{post.title}</h1><p className="msg-body">{post.body}</p>
        {post.photo_id !== null && <MessagePhoto src={`${API}/photos/${post.photo_id}`} alt={`Photo: ${post.title}`} />}</>}
      {!editing && (post.mine || post.can_pin) && <div className="msg-actions">
        {post.mine && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setEditing(true)}>Edit</button>}
        {post.can_pin && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void act(async () => setPost(await send<MsgPost>(`${API}/posts/${id}`, 'PATCH', { pinned: !post.pinned })))}>{post.pinned ? 'Unpin' : 'Pin to the top'}</button>}
        {post.mine && <button type="button" className="module-button module-button--secondary msg-danger" disabled={busy} onClick={() => void remove()}>Delete</button>}</div>}
      {problem !== '' && <p role="alert" className="msg-problem">{problem}</p>}</article>
    {post.mine && post.receipt !== undefined && <section className="msg-card"><h2 className="msg-readby"><button type="button" aria-expanded={names} onClick={() => setNames(value => !value)}>{receiptText(post.receipt)}</button></h2>
      {names && <ReaderList key={`${post.receipt.read_count}/${post.receipt.audience_count}`} id={post.id} />}</section>}</div>;
}
function EditPost({ post, onCancel, onSaved, onStale }: { readonly post: MsgPost; readonly onCancel: () => void; readonly onSaved: (post: MsgPost) => void; readonly onStale: () => void }) {
  const [title, setTitle] = useState(post.title), [body, setBody] = useState(post.body), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function save(event: FormEvent) {
    event.preventDefault();
    if (title.trim() === '' || body.trim() === '') { setProblem('Write a title and a message.'); return; }
    setBusy(true); setProblem('');
    try { onSaved(await send<MsgPost>(`${API}/posts/${post.id}`, 'PATCH', { title: title.trim(), body: body.trim(), expected_version: post.version })); }
    catch (error) { if (isStatus(error, 409)) { setProblem('This was changed somewhere else. Your text is still here. Save again to use it.'); onStale(); } else setProblem(sendProblem(error).replace(/^Not sent/u, 'Not saved').replace('press Try again', 'press Save again')); setBusy(false); }
  }
  return <form className="msg-form" onSubmit={event => void save(event)}><h1>Edit announcement</h1>
    <label className="form-field">Title<input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} /></label><label className="form-field">Message<textarea rows={6} value={body} maxLength={4000} onChange={event => setBody(event.target.value)} /></label>
    {problem !== '' && <p role="alert" className="msg-problem">{problem}</p>}
    <div className="msg-actions"><button type="submit" className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onCancel}>Cancel</button></div></form>;
}
