'use client';
import { KeptForm } from '../form-session';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiRequestError, apiGet, apiSend, idempotencyKey } from '../module-client-utils';
import { useToast } from '../toast';

interface Account { readonly id: string; readonly bank_name: string; readonly account_type: 'checking' | 'savings' | 'other'; readonly last4: string; readonly number: string | null; readonly active: boolean }
const TYPES: readonly { readonly value: Account['account_type']; readonly label: string }[] = [{ value: 'checking', label: 'Checking' }, { value: 'savings', label: 'Savings' }, { value: 'other', label: 'Other' }];
const typeLabel = (value: Account['account_type']) => TYPES.find((item) => item.value === value)?.label ?? value;

/**
 * Bank accounts in Location settings (owner, 16 Nov 2026). The owner adds a bank name, an account type and an account
 * number; the accounts become choices in Money transfers. They are tracked only: nothing connects to a bank.
 * Lists show the last 4 digits; the full number is shown here, to owners and partners only.
 */
export function BankAccounts({ locationId }: { readonly locationId: string }) {
  const toast = useToast();
  const [items, setItems] = useState<readonly Account[] | null>(null), [hidden, setHidden] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null), [name, setName] = useState(''), [type, setType] = useState<Account['account_type']>('checking'), [number, setNumber] = useState('');
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null), [reveal, setReveal] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setItems((await apiGet<{ items: readonly Account[] }>(`/api/v1/cash/banks?location=${locationId}`)).items); setHidden(false); }
    catch (error) { if (error instanceof ApiRequestError && error.status === 404) setHidden(true); }
  }, [locationId]);
  useEffect(() => { const timer = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(timer); }, [load]);
  if (hidden || items === null) return null;

  const reset = () => { setEditing(null); setName(''); setType('checking'); setNumber(''); setMessage(null); };
  const write = async (body: { account_id: string | null; bank_name: string; account_type: Account['account_type']; account_number: string; active: boolean | null }, done: string) => {
    setBusy(true); setMessage(null);
    try { await apiSend('/api/v1/cash/banks', 'POST', { location_id: locationId, ...body }, idempotencyKey('bank-account')); reset(); await load(); toast.success(done); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'The bank account could not be saved.'); }
    finally { setBusy(false); }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void write({ account_id: editing?.id ?? null, bank_name: name.trim(), account_type: type, account_number: number.replace(/[\s-]/gu, ''), active: editing ? editing.active : null },
      editing ? 'Bank account changed.' : 'Bank account added.');
  };
  const edit = (item: Account) => { setEditing(item); setName(item.bank_name); setType(item.account_type); setNumber(item.number ?? ''); setMessage(null); };
  return <section id="bank-accounts" className="module-card module-stack" aria-labelledby="bank-accounts-title">
    <div><h2 id="bank-accounts-title">Bank accounts</h2>
      <p className="field-note">Owner only. These appear as choices in Money transfers, so you can record money moved to or from a bank. Nothing is connected to the bank: the system only tracks what you enter. Lists show the last 4 digits only.</p></div>
    {items.length === 0 ? <p className="field-note">No bank accounts yet.</p> : <ul className="related-config">{items.map((item) => <li key={item.id}>
      <span className="related-config__icon" aria-hidden="true" />
      <span className="related-config__text"><strong>{item.bank_name}{item.active ? '' : ' · Archived'}</strong>
        <small>{typeLabel(item.account_type)} · {reveal === item.id && item.number ? item.number : `••••${item.last4}`}</small></span>
      <button type="button" className="text-link" onClick={() => setReveal(reveal === item.id ? null : item.id)}>{reveal === item.id ? 'Hide number' : 'Show number'}</button>
      <button type="button" className="text-link" onClick={() => edit(item)}>Edit</button>
      <button type="button" className="text-link" disabled={busy} onClick={() => void write({ account_id: item.id, bank_name: item.bank_name, account_type: item.account_type, account_number: item.number ?? '', active: !item.active },
        item.active ? 'Bank account archived.' : 'Bank account restored.')}>{item.active ? 'Archive' : 'Restore'}</button>
    </li>)}</ul>}
    <KeptForm kind="setup.bank-account" locationId={locationId} label="New bank account" className="module-form" onSubmit={submit}>
      <h3>{editing ? 'Change bank account' : 'Add a bank account'}</h3>
      <label className="form-field">Bank name<input required name="bank_name" maxLength={80} value={name} placeholder="e.g. Bank of America" onChange={(event) => setName(event.target.value)} /></label>
      <label className="form-field">Account type<select name="account_type" value={type} onChange={(event) => setType(event.target.value as Account['account_type'])}>
        {TYPES.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label>
      <label className="form-field">Account number<input required inputMode="numeric" autoComplete="off" value={number} placeholder="Digits only" onChange={(event) => setNumber(event.target.value)} /></label>
      <p className="field-note">Only the owner sees the full number. Every list shows the last 4 digits. An account can be archived but never deleted, so old transfers stay readable.</p>
      <div className="settings-form__actions">
        <button className="module-button" disabled={busy}>{editing ? 'Save changes' : 'Save bank account'}</button>
        {editing && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={reset}>Cancel</button>}
      </div>
      {message && <p className="module-message module-message--error" role="alert">{message}</p>}
    </KeptForm>
  </section>;
}
