'use client';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { CashCategories, CashCategory, CategoryKind } from '@bm/database';
import { cashSettingsChanged } from '../cash-labels';
import { ModalDialog } from '../modal-dialog';
import { apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { categoryHref, changeText, inUse, kindName } from './model';
import '../hours-pay.css';
import './categories.css';

const said = (error: unknown, fallback: string) => error instanceof Error && error.message !== '' ? error.message : fallback;
const shortDay = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
type Open = { readonly what: 'add'; readonly kind: CategoryKind } | { readonly what: 'edit' | 'remove'; readonly item: CashCategory } | null;

/** In Names and alerts: the safe drop and payout categories of a store, and the ones that were removed. `onNames`: a name changed. */
export function CategoryLists({ locationId, locationName, onNames }: { readonly locationId: string; readonly locationName: string; readonly onNames: () => void }) {
  const url = `/api/v1/locations/${locationId}/categories`;
  const [data, setData] = useState<CashCategories | null>(null), [open, setOpen] = useState<Open>(null), [note, setNote] = useState(''), [problem, setProblem] = useState(''), [busy, setBusy] = useState('');
  const load = useCallback(() => apiGet<CashCategories>(url).then((value) => { setData(value); setProblem(''); }, (error: unknown) => setProblem(said(error, 'The categories could not be loaded.'))), [url]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  async function done(text: string) { setOpen(null); setNote(text); await load(); window.dispatchEvent(new Event(cashSettingsChanged)); onNames(); }
  async function bringBack(item: CashCategory) {
    setBusy(item.key); setProblem(''); setNote('');
    try { await apiSend(`${url}/removed`, 'PUT', { key: item.key, removed: false }, idempotencyKey('category')); await done(`${item.name} is back.`); }
    catch (error) { setProblem(said(error, 'It was not brought back. Try again.')); } finally { setBusy(''); }
  }
  if (data === null) return <p className="field-note" role={problem === '' ? 'status' : 'alert'}>{problem || 'Loading categories…'}{problem !== '' && <> <button type="button" className="text-link" onClick={() => void load()}>Try again</button></>}</p>;
  const removed = data.items.filter((item) => item.removed_at !== null);
  const list = (kind: CategoryKind) => <section className="cat-group" aria-label={`${kind === 'payout' ? 'Payout' : 'Safe drop'} categories`}><h3>{kind === 'payout' ? 'Payout categories' : 'Safe drop categories'}</h3>
    <ul className="cat-names">{inUse(data.items, kind).map((item) => <li key={item.key}><span><strong>{item.name}</strong>{item.standard && <small>Standard</small>}</span>
      {data.can_change && <button type="button" className="text-link" aria-label={`${item.standard ? 'Rename' : 'Edit'} ${item.name}`} onClick={() => { setNote(''); setOpen({ what: 'edit', item }); }}>{item.standard ? 'Rename' : 'Edit'}</button>}</li>)}</ul>
    {data.can_change && <button type="button" className="text-link cat-add" onClick={() => { setNote(''); setOpen({ what: 'add', kind }); }}>+ Add a {kindName(kind)} category</button>}</section>;
  return <>
    {note !== '' && <p role="status" className="module-message module-message--success">{note}</p>}{problem !== '' && <p role="alert" className="module-message module-message--error">{problem}</p>}
    {list('safe_drop')}{list('payout')}
    {removed.length > 0 && <section className="cat-group" aria-label="Removed categories"><h3>Removed</h3><ul className="cat-names">{removed.map((item) => <li key={item.key}><span><strong>{item.name}</strong>
      <small>{item.kind === 'payout' ? 'Payout' : 'Safe drop'} · removed {shortDay(item.removed_at ?? '')}{item.removed_by === null ? '' : ` by ${item.removed_by}`}</small></span>
      {data.can_change ? <button type="button" className="text-link" disabled={busy !== ''} aria-label={`Bring back ${item.name}`} onClick={() => void bringBack(item)}>{busy === item.key ? 'Saving…' : 'Bring back'}</button> : null}</li>)}</ul></section>}
    {!data.can_change && <p className="field-note">Only the owner, partners and managers they allow can change categories.</p>}
    {open?.what === 'add' && <AddCategory url={url} kind={open.kind} here={locationId} stores={data.stores} onClose={() => setOpen(null)} onDone={(text) => void done(text)} />}
    {open?.what === 'edit' && <EditCategory key={open.item.key} url={url} item={open.item} locationId={locationId} locationName={locationName} onClose={() => setOpen(null)} onRemove={() => setOpen({ what: 'remove', item: open.item })} onDone={(text) => void done(text)} />}
    {open?.what === 'remove' && <RemoveCategory url={url} item={open.item} locationName={locationName} onClose={() => setOpen({ what: 'edit', item: open.item })} onDone={(text) => void done(text)} />}
  </>;
}

const Problem = ({ text }: { readonly text: string }) => text === '' ? null : <p className="module-message module-message--error" role="alert">{text}</p>;

function AddCategory({ url, kind, here, stores, onClose, onDone }: { readonly url: string; readonly kind: CategoryKind; readonly here: string; readonly stores: CashCategories['stores']; readonly onClose: () => void; readonly onDone: (text: string) => void }) {
  const [name, setName] = useState(''), [picked, setPicked] = useState<readonly string[]>([here]), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() === '') return setProblem('Enter a name.');
    if (picked.length === 0) return setProblem('Pick at least one store.');
    setBusy(true); setProblem('');
    try { await apiSend(url, 'POST', { kind, name: name.trim(), location_ids: picked }, idempotencyKey('category')); onDone(`${name.trim()} was added${picked.length > 1 ? ` to ${picked.length} stores` : ''}.`); }
    catch (error) { setProblem(said(error, 'It was not added. Try again.')); setBusy(false); }
  }
  return <ModalDialog panel="screen" title={`Add a ${kindName(kind)} category`} onClose={onClose}><form className="tx-form" onSubmit={(event) => void submit(event)}>
    <label className="form-field">Name<input value={name} maxLength={40} required autoComplete="off" onChange={(event) => setName(event.target.value)} /></label>
    {stores.length > 1 && <fieldset className="cat-stores"><legend>Stores</legend>{stores.map((store) => <label key={store.id}><input type="checkbox" checked={picked.includes(store.id)} onChange={(event) => setPicked((now) => event.target.checked ? [...now, store.id] : now.filter((id) => id !== store.id))} /><span>{store.name}</span></label>)}
      <small className="tx-hint">You see only the stores where you are allowed to change categories.</small></fieldset>}
    <Problem text={problem} />
    <div className="tx-foot"><button className="module-button" disabled={busy}>{busy ? 'Saving…' : picked.length > 1 ? `Add to ${picked.length} stores` : 'Add category'}</button><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Cancel</button></div>
  </form></ModalDialog>;
}

function EditCategory({ url, item, locationId, locationName, onClose, onRemove, onDone }: { readonly url: string; readonly item: CashCategory; readonly locationId: string; readonly locationName: string; readonly onClose: () => void; readonly onRemove: () => void; readonly onDone: (text: string) => void }) {
  const [name, setName] = useState(item.name), [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (name.trim() === '') return setProblem('Enter a name.');
    if (name.trim() === item.name) return onClose();
    setBusy(true); setProblem('');
    try { await apiSend(url, 'PUT', { key: item.key, was: item.name, name: name.trim() }, idempotencyKey('category')); onDone(`${item.name} is now ${name.trim()}.`); }
    catch (error) { setProblem(said(error, 'The name was not saved. Try again.')); setBusy(false); }
  }
  return <ModalDialog panel="screen" title={`${item.standard ? 'Rename' : 'Edit'} ${item.name}`} sub={`${item.kind === 'payout' ? 'Payout' : 'Safe drop'} category · ${locationName}`} onClose={onClose}><form className="tx-form" onSubmit={(event) => void submit(event)}>
    <label className="form-field">Name<input value={name} maxLength={40} required autoComplete="off" onChange={(event) => setName(event.target.value)} /><small className="tx-hint">Old entries show the new name too. Other stores keep their own name.</small></label>
    <a className="tx-link" href={categoryHref(locationId, item.key, { name: 'month' })}>See its entries</a>
    <section className="cat-group"><h3>Changes</h3>{item.changes.length === 0 ? <p className="field-note">No changes yet.</p> : <ul className="cat-changes">{item.changes.map((change) => <li key={`${change.at}:${change.action}:${change.now ?? ''}`}><small>{shortDay(change.at)} · {change.by}</small><span>{changeText(change)}</span></li>)}</ul>}</section>
    {!item.standard && <button type="button" className="text-link cat-remove" onClick={onRemove}>Remove this category</button>}
    <Problem text={problem} />
    <div className="tx-foot"><button className="module-button" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></div>
  </form></ModalDialog>;
}

function RemoveCategory({ url, item, locationName, onClose, onDone }: { readonly url: string; readonly item: CashCategory; readonly locationName: string; readonly onClose: () => void; readonly onDone: (text: string) => void }) {
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState('');
  async function remove() {
    setBusy(true); setProblem('');
    try { await apiSend(`${url}/removed`, 'PUT', { key: item.key, removed: true }, idempotencyKey('category')); onDone(`${item.name} was removed. Its entries are kept.`); }
    catch (error) { setProblem(said(error, 'It was not removed. Try again.')); setBusy(false); }
  }
  return <ModalDialog panel title={`Remove ${item.name}?`} onClose={onClose}><div className="tx-form">
    <p>It won’t be offered for new {kindName(item.kind)}s at {locationName}.</p>
    <dl className="tx-facts"><div><dt>Past entries</dt><dd>Kept</dd></div><div><dt>Totals and reports</dt><dd>Kept</dd></div><div><dt>Later</dt><dd>You can bring it back</dd></div></dl>
    <Problem text={problem} />
    <div className="cat-buttons"><button type="button" className="module-button module-button--danger" disabled={busy} onClick={() => void remove()}>{busy ? 'Removing…' : `Remove ${item.name}`}</button><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={onClose}>Keep it</button></div>
  </div></ModalDialog>;
}
