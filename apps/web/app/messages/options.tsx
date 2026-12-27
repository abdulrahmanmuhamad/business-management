'use client';
import { useEffect, useRef, useState } from 'react';
import { ModalDialog } from '../modal-dialog';
import { useConfirm } from '../confirm-dialog';
import { ApiRequestError, isStatus, sendProblem } from './messages-api';

export interface EditRules {
  /** Who will see "Edited". */ readonly hint: string;
  /** A private photo needs no words. */ readonly mayBeEmpty: boolean;
  readonly save: (text: string) => Promise<void>;
  readonly problem?: (error: unknown) => string | null;
}
export interface PinRules { readonly on: boolean; readonly by: string | null; readonly set: (on: boolean) => Promise<void> }
/**
 * A message, in the team chat and in a private one: reply and pin; for one's own also edit, who read it, delete. What cannot be done now is
 * left out. The words typed here stay on this screen: nothing keeps them.
 */
export function MessageOptions({ from = null, text, line, removed, edit, pin, remove, removedFor, onReply, onReaders, onClose }: {
  /** Whose message it is; null for one's own. */ readonly from?: string | null; /** Null: can't be pinned now. */ readonly pin: PinRules | null;
  readonly text: string; /** One line of the message; empty when it cannot be opened here. */ readonly line: string; readonly removed: boolean; readonly edit: EditRules | null;
  /** Null: someone else's. */ readonly remove: (() => Promise<void>) | null; readonly removedFor: string; readonly onReply: (() => void) | null; readonly onReaders?: () => void; readonly onClose: () => void;
}) {
  const [editing, setEditing] = useState(false), [body, setBody] = useState(text), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  const field = useRef<HTMLTextAreaElement>(null), confirm = useConfirm();
  useEffect(() => { const box = field.current; if (editing && box !== null) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); } }, [editing]);
  async function save() {
    if (edit === null) return;
    const words = body.trim();
    if (words === text) { onClose(); return; }
    setBusy(true); setProblem('');
    try { await edit.save(words); onClose(); }
    catch (error) {
      setProblem(edit.problem?.(error) ?? (isStatus(error, 409) && (!(error instanceof ApiRequestError) || error.code === 'STATE_CONFLICT') ? 'This message was changed somewhere else. Your text is still here. Save again to use it.'
        : sendProblem(error).replace(/^Not sent/u, 'Not saved').replace('Try again', 'Save').replace('sent twice', 'saved twice')));
      setBusy(false);
    }
  }
  async function setPin() {
    if (pin === null) return;
    setBusy(true); setProblem('');
    try { await pin.set(!pin.on); onClose(); }
    catch (error) {
      setProblem(error instanceof ApiRequestError && error.code === 'PIN_LIMIT' ? '3 messages are already pinned here. Unpin one first.' : isStatus(error, 409) ? 'This message was removed.'
        : sendProblem(error).replace(/^Not sent/u, pin.on ? 'Not unpinned' : 'Not pinned').replace("press Try again. It won't be sent twice", 'try again'));
      setBusy(false);
    }
  }
  async function askRemove() {
    if (remove === null) return;
    if (!(await confirm({ title: 'Delete this message?', message: `${removedFor} will see “Message removed” in its place. This cannot be undone.`, confirmLabel: 'Delete', cancelLabel: 'Keep it', tone: 'danger' })).confirmed) return;
    setBusy(true); setProblem('');
    try { await remove(); onClose(); }
    catch (error) { setProblem(sendProblem(error).replace(/^Not sent/u, 'Not deleted').replace('Try again. It won\'t be sent twice', 'Delete again')); setBusy(false); }
  }
  // It changed while this was open: the typed words stay on the screen, and it says why they can't be saved.
  const stopped = !editing ? '' : removed ? 'This message was deleted, so it can’t be edited.' : edit === null ? 'You can’t edit messages in this chat now.' : '';
  return <ModalDialog panel title={editing ? 'Edit message' : from === null ? 'Your message' : `Message from ${from}`} onClose={onClose}><div className="msg-sheet">
    {editing ? <><label className="form-field">Message<textarea ref={field} rows={4} maxLength={4000} value={body} readOnly={busy} onChange={event => setBody(event.target.value)} /></label>
      {edit !== null && <p className="msg-note msg-sheet__hint">{edit.hint}</p>}
      <button type="button" className="module-button" disabled={busy || stopped !== '' || body.trim() === '' && edit?.mayBeEmpty !== true} onClick={() => void save()}>{busy ? 'Saving…' : 'Save'}</button>
      <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Cancel</button></>
      : <>{line !== '' && <p className="msg-note msg-sheet__line">{line}</p>}
        {onReply !== null && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onReply}>Reply</button>}
        {pin !== null && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void setPin()}>{pin.on ? 'Unpin' : 'Pin to the top'}</button>}
        {edit !== null && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { setBody(text); setEditing(true); }}>Edit</button>}
        {onReaders !== undefined && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onReaders}>Who read this</button>}
        {remove !== null && <button type="button" className="module-button module-button--secondary msg-danger" disabled={busy} onClick={() => void askRemove()}>Delete</button>}
        {pin?.on === true && pin.by !== null && <p className="msg-note msg-sheet__hint">Pinned by {pin.by}</p>}</>}
    {(stopped !== '' || problem !== '') && <p role="alert" className="msg-problem">{stopped === '' ? problem : stopped}</p>}</div></ModalDialog>;
}
