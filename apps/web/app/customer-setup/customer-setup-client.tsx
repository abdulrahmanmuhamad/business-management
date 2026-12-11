'use client';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import type { CustomerSetup, CustomerSetupIntent, CustomerSetupRecovery, CustomerSetupRecoveryPage, CustomerSetupReview } from '@bm/database';
import { authClient } from '../../lib/auth-client';
import { CustomerSetupAttempt, OnboardingSessionScope, decodeCustomerSetup, decodeCustomerSetupReview, decodeCustomerSetupRecoveryPage, sameCustomerSetupIdentity, onboardingAuthorityDenied, operatorCanProvision, ownerCanAccept, setupStateText, validateCustomerSetupFields, type CustomerSetupFields, type SetupField, type OnboardingOperation } from '../../lib/customer-onboarding-model';
import { idempotencyKey, ApiRequestError, ApiTransportError } from '../module-client-utils';
import { KeptForm } from '../form-session';
import { useRefreshSignal } from '../refresh-signal';
import { ConfirmProvider, useConfirm } from '../confirm-dialog';
import { announceWorkspace } from '../app-shell-interactions';

// Memory only, bound to the actual actor/session. Full reload recovers saved
// source intent/key through the gated operator index, never browser storage.
const originalAttempts = new Map<string, CustomerSetupAttempt>();
const recoveryUrl = '/api/v1/platform/customer-onboarding';
type Selected = { readonly setup: CustomerSetup; readonly intent: Required<CustomerSetupIntent> | null };

const OperationContext = createContext<OnboardingSessionScope | null>(null);
function useOperationScope(): OnboardingSessionScope { const scope = useContext(OperationContext); if (!scope) throw new Error('Current onboarding session is unavailable.'); return scope; }

async function scopedRequest<T>(operation: OnboardingOperation, path: string, method: 'GET' | 'POST' = 'GET', body?: unknown, key?: string): Promise<T> {
  operation.assertCurrent();
  const requestId = crypto.randomUUID();
  let response: Response;
  try {
    response = await fetch(path, { method, cache: 'no-store', credentials: 'same-origin', signal: operation.signal,
      headers: { 'x-bm-expected-session': operation.expectedSessionId, 'x-bm-request-id': requestId,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(key === undefined ? {} : { 'idempotency-key': key }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  } catch {
    operation.assertCurrent();
    throw new ApiTransportError('The answer is unavailable. A request may already have been saved; check its original setup reference or retry the same request.', { requestId, method, ...(key === undefined ? {} : { idempotencyKey: key }) });
  }
  operation.assertCurrent();
  if (onboardingAuthorityDenied(response.status)) { operation.denyAuthority(); operation.assertCurrent(); }
  let value: unknown;
  try { value = await response.json(); }
  catch {
    operation.assertCurrent();
    throw new ApiTransportError('The server did not return a readable answer. A request may already have been saved; check the original setup.', { requestId, method, ...(key === undefined ? {} : { idempotencyKey: key }) });
  }
  operation.assertCurrent();
  if (!response.ok) {
    const error = value as { message?: unknown; code?: unknown } | null;
    if (onboardingAuthorityDenied(response.status, error?.code)) { operation.denyAuthority(); operation.assertCurrent(); }
    throw new ApiRequestError(typeof error?.message === 'string' ? error.message : 'The request could not be completed. Check the original setup before retrying.', response.status,
      { requestId, method, ...(typeof error?.code === 'string' ? { code: error.code } : {}), ...(key === undefined ? {} : { idempotencyKey: key }) });
  }
  return value as T;
}

function useScopedRead<T>(url: string) {
  const scope = useOperationScope(), generation = useRef(0), active = useRef<OnboardingOperation | null>(null);
  const [result, setResult] = useState<{ url: string; data: T | null; loading: boolean; denied: boolean; error: string }>({ url, data: null, loading: true, denied: false, error: '' });
  const clear = useCallback(() => {
    generation.current++; active.current?.cancel(); active.current = null;
    setResult({ url, data: null, loading: false, denied: true, error: 'This setup is no longer available to this request. Its original reference is retained; refresh from your current authorized account.' });
  }, [url]);
  const refresh = useCallback(async (): Promise<T | null> => {
    active.current?.cancel();
    let operation: OnboardingOperation;
    try { operation = scope.capture(); } catch { return null; }
    active.current = operation;
    const current = ++generation.current;
    operation.publish(() => setResult((old) => ({ url, data: old.url === url ? old.data : null, loading: true, denied: false, error: '' })));
    try {
      const data = await scopedRequest<T>(operation, url);
      if (current === generation.current) operation.publish(() => setResult({ url, data, loading: false, denied: false, error: '' }));
      return current === generation.current ? data : null;
    } catch (error) {
      if (current === generation.current && operation.isCurrent()) {
        const denied = error instanceof ApiRequestError && [401, 403, 404].includes(error.status);
        operation.publish(() => setResult((old) => ({ url, data: denied ? null : old.url === url ? old.data : null, loading: false, denied,
          error: denied ? 'Current access or sign-in changed. Protected information has been cleared. Check your account before continuing.' : 'The current setup could not be checked. A previous view may be stale; retry before relying on it.' })));
      }
      return null;
    } finally { if (active.current === operation) active.current = null; operation.release(); }
  }, [url, scope]);
  useEffect(() => {
    const ownedGeneration = generation, ownedRead = active;
    void refresh();
    return () => { ownedGeneration.current++; ownedRead.current?.cancel(); ownedRead.current = null; };
  }, [refresh]);
  const signal = useRefreshSignal(), seen = useRef(signal.tick);
  useEffect(() => { if (seen.current === signal.tick) return; seen.current = signal.tick; if (document.visibilityState === 'visible') void refresh(); }, [signal.tick, refresh]);
  return { ...(result.url === url ? result : { data: null, loading: true, denied: false, error: '' }), refresh, clear };
}

export function CustomerSetupClient({ actorId, sessionId, operator, initialSetupId }: { readonly actorId: string; readonly sessionId: string; readonly operator: boolean; readonly initialSetupId: string | null }) {
  const session = authClient.useSession(), scope = `${actorId}:${sessionId}`;
  useEffect(() => {
    const clear = () => originalAttempts.clear(); window.addEventListener('bm:signed-out', clear);
    return () => window.removeEventListener('bm:signed-out', clear);
  }, []);
  useEffect(() => { if (!session.isPending && (session.error || !session.data || session.data.user.id !== actorId || session.data.session.id !== sessionId)) originalAttempts.delete(scope); }, [session.isPending, session.error, session.data, actorId, sessionId, scope]);
  if (session.isPending) return <p role="status">Checking your sign-in…</p>;
  if (session.error || !session.data || session.data.user.id !== actorId || session.data.session.id !== sessionId) return <section className="module-card" role="status"><h2>Check your current account</h2><p>Your sign-in changed or could not be checked. A request may already have been saved. Reload under your current authorized account before reviewing or saving customer information.</p><a className="module-button" href="/customer-setup">Check sign-in again</a></section>;
  return <SessionBoundSetup key={scope} actorId={actorId} sessionId={sessionId} operator={operator} initialSetupId={initialSetupId} />;
}
function SessionBoundSetup({ actorId, sessionId, operator, initialSetupId }: { readonly actorId: string; readonly sessionId: string; readonly operator: boolean; readonly initialSetupId: string | null }) {
  const [authorityDenied, setAuthorityDenied] = useState(false);
  const operationScope = useMemo(() => new OnboardingSessionScope(actorId, sessionId, () => setAuthorityDenied(true)), [actorId, sessionId]);
  useLayoutEffect(() => { operationScope.activate(); return () => operationScope.retire(); }, [operationScope]);
  if (authorityDenied) return <section className="module-card" role="status"><h2>Check your current account</h2><p>The server could not confirm this session’s current authority. Protected setup information and actions have been cleared. An earlier request may already be saved; its original request identity remains reserved for recovery.</p>{operationScope.originalReference && <p>Original setup reference: <code>{operationScope.originalReference}</code></p>}<a className="module-button" href="/customer-setup">Check sign-in and recover</a></section>;
  // Keep the confirmation dialog inside the same session lifetime as its PII.
  return <OperationContext.Provider value={operationScope}><ConfirmProvider>{operator ? <OperatorSetup actorId={actorId} scope={`${actorId}:${sessionId}`} /> : <OwnerSetups actorId={actorId} initialSetupId={initialSetupId} />}</ConfirmProvider></OperationContext.Provider>;
}

function SetupSummary({ setup, intent }: { readonly setup: CustomerSetup; readonly intent: Required<CustomerSetupIntent> | null }) {
  return <>
    <p role="status"><strong>{setupStateText[setup.state]}</strong></p>
    <dl className="metric-list">
      <div><dt>Business</dt><dd>{setup.business_name}</dd></div><div><dt>Legal entity</dt><dd>{setup.legal_name}</dd></div>
      <div><dt>First location</dt><dd>{setup.location_name} · {setup.location_type === 'restaurant' ? 'Restaurant' : 'Gas station'}</dd></div>
      <div><dt>Time zone</dt><dd>{setup.timezone}</dd></div><div><dt>Currency</dt><dd>{setup.currency}</dd></div>
      {intent && <><div><dt>Intended owner email</dt><dd>{intent.owner_email}</dd></div><div><dt>Business day starts at</dt><dd>{intent.business_day_cutoff} · {intent.timezone} local time</dd></div><div><dt>PNC report window starts at</dt><dd>{intent.pnc_window_cutoff} · {intent.timezone} local time</dd></div></>}
      <div><dt>Owner sign-in verified</dt><dd>{setup.owner_verified ? 'Yes' : 'Waiting for sign-in'}</dd></div>
      <div><dt>Owner confirmed</dt><dd>{setup.owner_accepted_at ? 'Yes' : 'Not yet'}</dd></div>
      <div><dt>Request expires</dt><dd>{new Date(setup.expires_at).toLocaleString()}</dd></div>
      <div><dt>Setup reference</dt><dd><code>{setup.id}</code></dd></div>
    </dl>
    {intent ? <p className="field-note">These are the stored request’s exact calendar choices. The PNC window is separate from the business day.</p>
      : <p className="field-note">This reference lookup does not include calendar choices. Open the request from Recent setup requests to review its stored intent.</p>}
    {setup.state === 'provisioned' && <p className="field-note">Business creation is confirmed. Operational readiness has not been checked. Review the location calendar, people, shifts, pay and source connections in Location setup.</p>}
  </>;
}

const FIELD_LABELS: Readonly<Record<SetupField, string>> = {
  owner_email: 'Intended owner email', business_name: 'Business name', legal_name: 'Legal entity name', location_name: 'First location name',
  location_type: 'Location type', timezone: 'Location time zone', business_day_cutoff: 'Business day starts at', pnc_window_cutoff: 'PNC report window starts at'
};
const MAX_LENGTHS: Partial<Record<SetupField, number>> = { owner_email: 254, business_name: 150, legal_name: 200, location_name: 150, timezone: 100 };
function CreateSetup({ actorId, scope, onSaved }: { readonly actorId: string; readonly scope: string; readonly onSaved: (setup: CustomerSetupRecovery) => void }) {
  const [attempt, setAttempt] = useState<CustomerSetupAttempt | null>(() => originalAttempts.get(scope) ?? null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [errors, setErrors] = useState<Readonly<Partial<Record<SetupField, string>>>>({});
  const active = useRef<CustomerSetupAttempt | null>(attempt), sending = useRef(false), operationScope = useOperationScope();
  const formId = `customer-setup-form-${actorId}`;
  function resetForm() { const form = document.getElementById(formId); if (form instanceof HTMLFormElement) form.reset(); }
  async function send(saved: CustomerSetupAttempt, form?: HTMLFormElement) {
    if (sending.current) return;
    let operation: OnboardingOperation;
    try { operation = operationScope.capture(); } catch { return; }
    sending.current = true; operation.publish(() => { setBusy(true); setMessage(''); });
    try {
      const result = await saved.send((intent, key) => scopedRequest<CustomerSetupRecovery>(operation, recoveryUrl, 'POST', intent, key));
      operation.publish(() => { onSaved(result); if (form) form.reset(); else resetForm(); setMessage('The original or matching saved request is confirmed. Keep its reference, then ask the intended owner to sign in and review it.'); });
    } catch (error) { if (operation.isCurrent()) operation.publish(() => setMessage(error instanceof Error ? error.message : 'The request outcome is unknown. Retry this original request.')); }
    finally { sending.current = false; if (operation.isCurrent()) operation.publish(() => setBusy(false)); operation.release(); }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (active.current) { void send(active.current); return; }
    const form = event.currentTarget, data = new FormData(form);
    const fields = Object.fromEntries(Object.keys(FIELD_LABELS).map((key) => [key, String(data.get(key) ?? '')])) as unknown as CustomerSetupFields;
    const checked = validateCustomerSetupFields(fields); setErrors(checked.errors);
    if (!checked.intent) { setMessage('Check the highlighted setup fields.'); return; }
    const prepared = new CustomerSetupAttempt(checked.intent, idempotencyKey('customer-setup'));
    active.current = prepared; originalAttempts.set(scope, prepared); setAttempt(prepared); void send(prepared, form);
  }
  return <section className="module-card" aria-labelledby="customer-create-heading"><h2 id="customer-create-heading">2. Prepare the owner’s business</h2>
    <p>The operator saves an immutable request. The owner signs in and confirms it before the operator creates the business. This action sends no invitation or message.</p>
    <p className="field-note">Check recent requests first. If an earlier answer was lost, resume its saved reference. An empty or unavailable list does not prove an earlier request was refused; this save safely checks for the same exact stored intent.</p>
    <div hidden={attempt !== null}><KeptForm id={formId} kind="customer.setup" locationId="" record={actorId} label="Customer setup request" className="module-form" onSubmit={submit} noValidate>
      {Object.entries(FIELD_LABELS).map(([key, label]) => {
        const field = key as SetupField, id = `customer-setup-${field}`;
        return <label className="form-field" key={field} htmlFor={id}>{label}
          {field === 'location_type' ? <select id={id} name={field} defaultValue="" aria-invalid={Boolean(errors[field]) || undefined} aria-describedby={errors[field] ? `${id}-error` : undefined} required><option value="">Choose a type</option><option value="gas_station">Gas station</option><option value="restaurant">Restaurant</option></select>
            : <input id={id} name={field} type={field === 'owner_email' ? 'email' : field.endsWith('_cutoff') ? 'time' : 'text'} maxLength={MAX_LENGTHS[field]} autoComplete="off" required aria-invalid={Boolean(errors[field]) || undefined} aria-describedby={errors[field] ? `${id}-error` : undefined} placeholder={field === 'timezone' ? 'America/New_York' : undefined} />}
          {errors[field] && <small id={`${id}-error`} className="field-error">{errors[field]}</small>}
        </label>;
      })}
      <p className="field-note">Enter both local calendar cutoffs explicitly; the PNC window is separate from the business day. USD is the current supported currency. Staff, opening balances, rates and provider connections are configured separately by authorized business users.</p>
      <button className="module-button" disabled={busy}>Save or recover setup request</button>
    </KeptForm></div>
    {attempt && <section aria-label="Original setup request"><h3>{attempt.confirmed ? 'Request confirmed' : 'Keep this original request'}</h3>
      <dl className="metric-list">{Object.entries(attempt.intent).map(([key, value]) => <div key={key}><dt>{FIELD_LABELS[key as SetupField] ?? key}</dt><dd>{value}</dd></div>)}</dl>
      {!attempt.confirmed ? <><p>Retry uses the same fields and request identity. An unavailable answer does not mean the request was refused. Keep this page open until its reference is confirmed.</p><button type="button" className="module-button" disabled={busy} onClick={() => void send(attempt)}>{busy ? 'Checking original request…' : 'Retry original setup request'}</button>
        {attempt.canEdit && <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => { originalAttempts.delete(scope); active.current = null; setAttempt(null); setMessage('The original request was refused before any uncertain response. You can correct its fields.'); }}>Edit refused request</button>}
      </> : <button type="button" className="module-button module-button--secondary" onClick={() => { originalAttempts.delete(scope); active.current = null; resetForm(); setAttempt(null); setMessage(''); }}>Prepare another customer</button>}
    </section>}
    {message && <p role="status">{message}</p>}
  </section>;
}

function OperatorSetup({ actorId, scope }: { readonly actorId: string; readonly scope: string }) {
  const [selected, setSelected] = useState<Selected | null>(() => originalAttempts.get(scope)?.result ?? null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const [cursor, setCursor] = useState<CustomerSetupRecoveryPage['next_cursor']>(null);
  const list = useScopedRead<CustomerSetupRecoveryPage>(cursor ? `${recoveryUrl}?${new URLSearchParams({ cursor_created_at: cursor.created_at, cursor_id: cursor.id })}` : recoveryUrl);
  const savedPage = decodeCustomerSetupRecoveryPage(list.data), savedItems = savedPage?.items;
  const pageReadable = savedPage !== null;
  const available = list.data !== null && !list.denied && pageReadable;
  const lookupGeneration = useRef(0), confirm = useConfirm(), operationScope = useOperationScope();
  const selectedReference = selected?.setup.id;
  useEffect(() => { if (selectedReference) operationScope.rememberReference(selectedReference); }, [operationScope, selectedReference]);
  async function lookup(id: string) {
    let operation: OnboardingOperation;
    try { operation = operationScope.capture(); } catch { return; }
    operationScope.rememberReference(id);
    const generation = ++lookupGeneration.current;
    operation.publish(() => { setBusy(true); setMessage(''); setSelected((previous) => previous?.setup.id === id ? previous : null); });
    try {
      const result = decodeCustomerSetup(await scopedRequest<unknown>(operation, `/api/v1/platform/customer-setups/${id}`), { setupId: id });
      if (!result) throw new Error('The setup reference returned an unreadable receipt. Its previous status is unconfirmed; check this original reference again.');
      if (generation === lookupGeneration.current) operation.publish(() => setSelected((previous) => ({ setup: result, intent: previous?.setup.id === id ? previous.intent : null })));
    } catch (error) { if (generation === lookupGeneration.current && operation.isCurrent()) operation.publish(() => { if (error instanceof ApiRequestError && error.status === 404) setSelected(null); setMessage(error instanceof Error ? error.message : 'The setup status could not be checked.'); }); }
    finally { if (generation === lookupGeneration.current && operation.isCurrent()) operation.publish(() => setBusy(false)); operation.release(); }
  }

  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const id = String(new FormData(event.currentTarget).get('setup_reference') ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) { setMessage('Enter the complete setup reference.'); return; }
    void lookup(id);
  }
  async function provision() {
    const setup = selected?.setup;
    if (!setup || !operatorCanProvision(setup) || busy || !available) return;
    let operation: OnboardingOperation;
    try { operation = operationScope.capture(); } catch { return; }
    operationScope.rememberReference(setup.id);
    operation.publish(() => { setBusy(true); setMessage(''); });
    try {
      const choice = await confirm({ title: 'Create this business?', message: `Create ${setup.business_name} with ${setup.location_name} for the owner who confirmed this request. This does not check location readiness or grant platform support access.`, confirmLabel: 'Create business' });
      operation.assertCurrent(); if (!choice.confirmed) return;
      if (!decodeCustomerSetupRecoveryPage(await scopedRequest<unknown>(operation, recoveryUrl)))
        throw new Error('Current onboarding access returned an unreadable page. Check this original request before creating the business.');
      const result = decodeCustomerSetup(await scopedRequest<unknown>(operation, `/api/v1/platform/customer-setups/${setup.id}/provision`, 'POST', {}, `customer-provision-${setup.id}`), { setupId: setup.id, ownerId: setup.owner_user_id });
      if (!result || result.state !== 'provisioned' || !sameCustomerSetupIdentity(result, setup))
        throw new Error('Creation may already be saved, but its receipt is unreadable. Keep this original setup reference and check its current status.');
      operation.publish(() => setSelected((previous) => previous?.setup.id === setup.id ? { ...previous, setup: result } : previous));
      await list.refresh(); operation.assertCurrent();
    } catch (error) { if (operation.isCurrent()) operation.publish(() => { if (error instanceof ApiRequestError && error.status === 404) setSelected(null); setMessage(error instanceof Error ? error.message : 'The creation outcome is unknown. Refresh this original setup reference before retrying.'); }); }
    finally { if (operation.isCurrent()) operation.publish(() => setBusy(false)); operation.release(); }
  }

  return <div className="module-stack"><p>Customer setup is separate from business finances. Operator actions require the current approved platform role and passkey sign-in.</p>
    <section className="module-card" aria-labelledby="recent-setups-heading"><h2 id="recent-setups-heading">1. Recent setup requests</h2>
      <p>Resume a saved request after a lost reply or reload. Only requests available to your current operator account appear.</p>
      {list.loading && !list.data && <p role="status">Checking saved setup requests…</p>}{list.error && <p role="alert">{list.error}</p>}
      {list.data && !pageReadable && <p role="alert">The saved request page is unreadable. Refresh it before relying on or completing any request.</p>}
      {available && savedItems?.length === 0 && <p>No requests appear in this page. This is not proof that a prior save was refused.</p>}
      {available && savedItems?.map((item) => item && <div className="record-row" key={item.setup.id}><span><strong>{item.setup.business_name}</strong> · {item.setup.location_name}<small>{setupStateText[item.setup.state]}</small></span><button className="module-button module-button--secondary" disabled={busy} onClick={() => setSelected(item)}>Review saved request</button></div>)}
      <div className="settings-form__actions"><button className="module-button module-button--secondary" disabled={list.loading} onClick={() => void list.refresh()}>Refresh saved requests</button>
        {savedPage?.next_cursor && <button className="module-button module-button--secondary" disabled={list.loading} onClick={() => setCursor(savedPage.next_cursor)}>Older requests</button>}
        {cursor && <button className="module-button module-button--secondary" disabled={list.loading} onClick={() => setCursor(null)}>Latest requests</button>}
      </div>
    </section>
    {available && <CreateSetup actorId={actorId} scope={scope} onSaved={(result) => { setSelected(result); void list.refresh(); }} />}
    <section className="module-card" aria-labelledby="customer-lookup-heading"><h2 id="customer-lookup-heading">3. Complete a saved request</h2>
      <form className="module-form" onSubmit={find}><label className="form-field" htmlFor="setup-reference">Complete setup reference<input id="setup-reference" name="setup_reference" autoComplete="off" required /></label><button className="module-button module-button--secondary" disabled={busy}>Check setup status</button></form>
      {available && selected && <><SetupSummary setup={selected.setup} intent={selected.intent} />
        {operatorCanProvision(selected.setup) && <button type="button" className="module-button" disabled={busy} onClick={() => void provision()}>{busy ? 'Creating…' : 'Create the confirmed business'}</button>}
        {selected.setup.state === 'awaiting_owner_verification' || selected.setup.state === 'awaiting_owner_acceptance' ? <p>The intended owner uses their own sign-in, then opens <code>/customer-setup</code> to confirm the request. Owner confirmation cannot be supplied by the operator.</p> : null}
        {selected.setup.state === 'provisioned' && <p>The owner can now choose this business and complete its location setup. This page gives the operator no access to its financial records.</p>}
        <button type="button" className="module-button module-button--secondary" disabled={busy} onClick={() => void lookup(selected.setup.id)}>Refresh this request</button>
      </>}
      {message && <p role="alert">{message}</p>}{!selected && operationScope.originalReference && <p>Original setup reference: <code>{operationScope.originalReference}</code></p>}
    </section>
  </div>;
}

function OwnerSetups({ actorId, initialSetupId }: { readonly actorId: string; readonly initialSetupId: string | null }) {
  const read = useScopedRead<{ readonly items: readonly CustomerSetup[] }>('/api/v1/me/customer-setups');
  const [selectedId, setSelectedId] = useState<string | null>(initialSetupId), [lookupError, setLookupError] = useState('');
  const items = Array.isArray(read.data?.items) ? read.data.items.map((item) => decodeCustomerSetup(item, { ownerId: actorId })) : null;
  const readable = items !== null && items.every((item) => item !== null);
  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const id = String(new FormData(event.currentTarget).get('own_setup_reference') ?? '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(id)) { setLookupError('Enter the complete setup reference.'); return; }
    setLookupError(''); setSelectedId(id);
  }
  return <div className="module-stack"><p>Only setup requests addressed to your verified account appear here. Review the exact business identity and calendar choices before confirming. Staff, pay and connections are reviewed after creation through Location setup.</p>
    {read.loading && !read.data && <p role="status">Checking your setup requests…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data && !readable && <p role="alert">The request list could not be read safely. Refresh it or use your exact setup reference.</p>}
    {readable && items?.length === 0 && <p>No recent request appears for this account. You can check an older request using its complete reference.</p>}
    {readable && items?.map((setup) => setup && <div className="record-row" key={setup.id}><span><strong>{setup.business_name}</strong> · {setup.location_name}<small>{setupStateText[setup.state]}</small></span><button className="module-button module-button--secondary" onClick={() => setSelectedId(setup.id)}>Review my setup</button></div>)}
    <form className="module-form" onSubmit={find}><label className="form-field" htmlFor="own-setup-reference">Your complete setup reference<input id="own-setup-reference" name="own_setup_reference" autoComplete="off" required /></label><button className="module-button module-button--secondary">Review this exact request</button></form>
    {lookupError && <p role="alert">{lookupError}</p>}
    {selectedId && <OwnerSetupCard key={selectedId} actorId={actorId} setupId={selectedId} refresh={() => read.refresh()} />}
    <button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>Check current requests</button>
  </div>;
}
function reviewIdentity(review: CustomerSetupReview): string { return JSON.stringify([review.setup.id, review.setup.owner_user_id, review.intent]); }
function OwnerSetupCard({ actorId, setupId, refresh }: { readonly actorId: string; readonly setupId: string; readonly refresh: () => Promise<unknown> }) {
  const read = useScopedRead<unknown>(`/api/v1/me/customer-onboarding/${setupId}`);
  const review = decodeCustomerSetupReview(read.data, { setupId, ownerId: actorId }), operationScope = useOperationScope();
  useEffect(() => { operationScope.rememberReference(setupId); }, [operationScope, setupId]);
  const [acceptedIdentity, setAcceptedIdentity] = useState<string | null>(null), [busy, setBusy] = useState(false), [message, setMessage] = useState('');
  const identity = review ? reviewIdentity(review) : null, accepted = identity !== null && acceptedIdentity === identity;
  async function accept(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!review || !accepted || !ownerCanAccept(review.setup) || busy) return;
    let operation: OnboardingOperation;
    try { operation = operationScope.capture(); } catch { return; }
    operationScope.rememberReference(setupId);
    operation.publish(() => { setBusy(true); setMessage(''); });
    try {
      const current = decodeCustomerSetupReview(await scopedRequest<unknown>(operation, `/api/v1/me/customer-onboarding/${setupId}`), { setupId, ownerId: actorId });
      if (!current || reviewIdentity(current) !== acceptedIdentity) throw new Error('The stored choices could not be confirmed as the ones you reviewed. Refresh and review this original request before accepting.');
      const receipt = decodeCustomerSetup(await scopedRequest<unknown>(operation, `/api/v1/me/customer-setups/${setupId}/accept`, 'POST', {}, `customer-accept-${setupId}`), { setupId, ownerId: actorId });
      if (!receipt || receipt.owner_accepted_at === null || !['ready_to_provision', 'provisioned'].includes(receipt.state) || !sameCustomerSetupIdentity(receipt, current.setup))
        throw new Error('Your confirmation may already be saved, but its receipt is unreadable. Check this original request before retrying.');
      const checked = decodeCustomerSetupReview(await read.refresh(), { setupId, ownerId: actorId });
      operation.assertCurrent(); await refresh(); operation.assertCurrent();
      if (!checked) operation.publish(() => setMessage('Your confirmation receipt was received, but current setup status is unavailable. Refresh this original request to check it.'));
    } catch (error) { if (operation.isCurrent()) operation.publish(() => { if (error instanceof ApiRequestError && error.status === 404) { read.clear(); setAcceptedIdentity(null); } setMessage(error instanceof Error ? error.message : 'Your confirmation could not be checked. Refresh this original request before retrying.'); }); }
    finally { if (operation.isCurrent()) operation.publish(() => setBusy(false)); operation.release(); }
  }
  async function openSetup() {
    if (!review?.setup.tenant_id || !review.setup.location_id || review.setup.state !== 'provisioned' || busy) return;
    let operation: OnboardingOperation;
    try { operation = operationScope.capture(); } catch { return; }
    operationScope.rememberReference(setupId);
    operation.publish(() => { setBusy(true); setMessage(''); });
    try {
      const current = decodeCustomerSetupReview(await scopedRequest<unknown>(operation, `/api/v1/me/customer-onboarding/${setupId}`), { setupId, ownerId: actorId });
      if (!current || current.setup.state !== 'provisioned' || !current.setup.tenant_id || !current.setup.location_id) throw new Error('Current business access could not be confirmed. Refresh this original setup.');
      const selected = await scopedRequest<{ readonly selected?: unknown }>(operation, '/api/v1/session/tenant', 'POST', { tenantId: current.setup.tenant_id }, `customer-open-${setupId}`);
      if (selected?.selected !== true) throw new Error('The business selection answer is unreadable. Check your current account before continuing.');
      operation.publish(() => {
        // A full document change clears protected state from the previous business.
        announceWorkspace(current.setup.tenant_id as string);
        window.location.assign(new URL(`/setup?location=${encodeURIComponent(current.setup.location_id as string)}`, window.location.href).href);
      });
    } catch (error) { if (operation.isCurrent()) operation.publish(() => { if (error instanceof ApiRequestError && error.status === 404) read.clear(); setMessage(error instanceof Error ? error.message : 'The business could not be selected. Refresh your current access before retrying.'); }); }
    finally { if (operation.isCurrent()) operation.publish(() => setBusy(false)); operation.release(); }
  }
  return <section className="module-card" aria-label="Review exact business setup">
    {read.loading && !review && <p role="status">Reading the stored setup choices…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data !== null && !review && <p role="alert">The stored setup review is unreadable or does not match this account and reference. Refresh it; no confirmation is available.</p>}
    {read.denied && !review && <p>Original setup reference: <code>{setupId}</code></p>}
    {review && <><SetupSummary setup={review.setup} intent={review.intent} />
      {ownerCanAccept(review.setup) && <form className="module-form" onSubmit={(event) => void accept(event)}><label><input type="checkbox" name="confirm_business" checked={accepted} onChange={(event) => setAcceptedIdentity(event.target.checked ? identity : null)} /> I confirm this business, legal entity, location, time zone and both calendar cutoffs are the setup I requested.</label><button className="module-button" disabled={!accepted || busy}>{busy ? 'Confirming…' : 'Confirm my setup request'}</button></form>}
      {review.setup.state === 'ready_to_provision' && <p>Your confirmation is saved. The operator must finish creating the business.</p>}
      {review.setup.state === 'provisioned' && <button type="button" className="module-button" disabled={busy} onClick={() => void openSetup()}>{busy ? 'Opening…' : 'Open my location setup'}</button>}
    </>}
    <button className="module-button module-button--secondary" disabled={read.loading || busy} onClick={() => void read.refresh()}>Refresh stored choices</button>
    {message && <p role="alert">{message}</p>}
  </section>;
}
