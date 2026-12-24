'use client';
import { useEffect, useRef, useState } from 'react';
import { apiGet, apiSend, ApiRequestError, idempotencyKey } from '../module-client-utils';

/** Which stores a partner has (owner, 24 Dec 2026): every store, or only the ones picked. Only the owner opens this. */
interface Stores { readonly role: string; readonly all_stores: boolean; readonly location_ids: readonly string[]; readonly version: string }
interface Place { readonly locationId: string; readonly name: string }
const count = (value: number) => value === 1 ? '1 store' : `${value} stores`;

/** The two choices and the list of stores. Also used by the invitation form. */
export function StoreChoice({ all, picked, stores, onAll, onPick }: { readonly all: boolean; readonly picked: readonly string[]; readonly stores: readonly Place[];
  readonly onAll: (all: boolean) => void; readonly onPick: (picked: readonly string[]) => void }) {
  return <fieldset className="partner-stores"><legend>Stores</legend>
    <label className="partner-stores__scope"><input type="radio" name="partner_scope" value="all" checked={all} onChange={() => onAll(true)} /><span><strong>All stores</strong><small>Every store you have now, and new ones you open.</small></span></label>
    <label className="partner-stores__scope"><input type="radio" name="partner_scope" value="some" checked={!all} onChange={() => onAll(false)} /><span><strong>Only these stores</strong><small>Full partner access there. The other stores are hidden.</small></span></label>
    {!all && <div className="partner-stores__list" role="group" aria-label="Pick the stores">{stores.map(store => <label key={store.locationId} className="partner-stores__store">
      <input type="checkbox" checked={picked.includes(store.locationId)} onChange={event => onPick(event.target.checked ? [...picked, store.locationId] : picked.filter(id => id !== store.locationId))} />{store.name}</label>)}</div>}
  </fieldset>;
}

export function PartnerStores({ membershipId, name, stores, onClose, onSaved }: { readonly membershipId: string; readonly name: string; readonly stores: readonly Place[];
  readonly onClose: () => void; readonly onSaved: (text: string) => void }) {
  const [now, setNow] = useState<Stores | null>(null), [all, setAll] = useState(false), [picked, setPicked] = useState<readonly string[]>([]);
  const [review, setReview] = useState(false), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const alive = useRef(true), heading = useRef<HTMLHeadingElement>(null), first = name.split(/\s+/u)[0] ?? name;
  async function load() {
    try {
      const value = await apiGet<Stores>(`/api/v1/partner-stores?${new URLSearchParams({ membership: membershipId })}`);
      if (!alive.current) return;
      setNow(value); setAll(value.role === 'partner' && value.all_stores); setPicked(value.location_ids); setReview(false);
    } catch (error) { if (alive.current) setMessage(error instanceof Error ? error.message : 'Stores unavailable. Try again.'); }
  }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { alive.current = true; const timer = window.setTimeout(() => void load(), 0); return () => { alive.current = false; window.clearTimeout(timer); }; }, [membershipId]);
  useEffect(() => { heading.current?.focus(); }, [review]);
  const chosen = stores.filter(store => picked.includes(store.locationId)), partner = now?.role === 'partner';
  const had = (id: string) => now !== null && (now.all_stores || now.location_ids.includes(id)), will = (id: string) => all || picked.includes(id);
  const changed = now !== null && (!partner || all !== now.all_stores || (!all && (chosen.length !== now.location_ids.length || chosen.some(store => !now.location_ids.includes(store.locationId)))));
  async function save() {
    if (now === null) return;
    setBusy(true); setMessage('');
    try {
      await apiSend('/api/v1/partner-stores', 'PUT', { membership_id: membershipId, all_stores: all, location_ids: all ? [] : chosen.map(store => store.locationId), version: now.version }, idempotencyKey('partner-stores'));
      onSaved(`Saved. ${name} ${all ? 'has every store' : `has ${count(chosen.length)}`}.`);
    } catch (error) {
      if (!alive.current) return;
      setMessage(error instanceof Error ? error.message : 'Not saved. Try again.'); setBusy(false);
      if (error instanceof ApiRequestError && error.status === 409) await load();
    }
  }
  const before = now === null ? '' : now.all_stores ? 'all stores' : count(now.location_ids.length), after = all ? 'all stores' : count(chosen.length);
  return <section className="partner-stores__panel" aria-label="Partner's stores">
    <h3 ref={heading} tabIndex={-1}>{review ? `Change ${first}’s stores?` : `Which stores can ${first} see and work in?`}</h3>
    {message !== '' && <p role="alert" className="module-message module-message--error">{message}</p>}
    {now === null ? message === '' && <p role="status">Loading stores…</p> : review ? <>
      <p>{partner ? `Now: ${before}. After: ${after}.` : `${name} becomes a partner with ${after}.`}</p>
      <ul className="partner-stores__review">{stores.filter(store => had(store.locationId) || will(store.locationId)).map(store => { const word = had(store.locationId) ? will(store.locationId) ? 'Keeps' : 'Loses' : 'Gets';
        return <li key={store.locationId} data-loses={word === 'Loses' ? '' : undefined}><span>{word}</span><strong>{store.name}</strong><small>{word === 'Loses' ? 'Hidden as soon as you save' : 'Partner access'}</small></li>; })}</ul>
      {!all && stores.some(store => had(store.locationId) && !will(store.locationId)) && <p className="field-note">People {first} added at a store {first} loses keep their own access; you can change it on each person’s page. What {first} entered stays in that store’s history. You can give a store back at any time.</p>}
      {all && <p className="field-note">With all stores, {first} sees everything you see, now and in stores you open later.</p>}
      <div className="button-cluster"><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => setReview(false)}>Go back</button>
        <button type="button" className="module-button" disabled={busy} onClick={() => void save()}>{busy ? 'Saving…' : all ? 'Save all stores' : `Save ${count(chosen.length)}`}</button></div>
    </> : <>
      <StoreChoice all={all} picked={picked} stores={stores} onAll={setAll} onPick={setPicked} />
      {!all && <div className="field-note"><p>With only some stores, {first} can open a new store. It becomes one of {first}’s stores, and you see it right away.</p>
        <p>{first} can’t see the other stores, their people or their money, see totals for the whole business, or add another partner.</p></div>}
      {!all && chosen.length === 0 && <p role="status">Pick at least one store.</p>}
      <div className="button-cluster"><button type="button" className="module-button module-button--secondary" onClick={onClose}>Cancel</button>
        <button type="button" className="module-button" disabled={!changed || (!all && chosen.length === 0)} onClick={() => setReview(true)}>Review</button></div>
    </>}
  </section>;
}
