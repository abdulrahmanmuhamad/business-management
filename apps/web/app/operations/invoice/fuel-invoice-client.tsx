'use client';
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import type { FuelInvoiceLine, FuelInvoicePage } from '@bm/database';
import { apiGet, apiSend, intentFor, idempotencyKey, type ApiRecord } from '../../module-client-utils';
import { KeptNotice, discardAllUnsaved, useKeptState, useLeaveGuard } from '../../form-session';
import { useToast } from '../../toast';
import { useConfirm } from '../../confirm-dialog';
import { PhotoViewer, type ViewerItem } from '../../photo-viewer';
import { useInvoicePhotos } from '../fuel-invoice-photos';
import { cameraLabelClick } from '../../in-page-camera';

type Product = FuelInvoicePage['deliveries'][number]['product'];
const GRADE: Readonly<Record<Product, string>> = { regular: 'Regular (87)', mid: 'Mid-grade (89)', premium: 'Premium (93)', diesel: 'Diesel' };
const SHORT: Readonly<Record<Product, string>> = { regular: '87', mid: '89', premium: '93', diesel: 'Diesel' };
const ORDER: readonly Product[] = ['regular', 'mid', 'premium', 'diesel'];
const utc = (date: string) => new Date(`${date}T00:00:00Z`);
const dayMonth = (date: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' }).format(utc(date));
const dayMonthYear = (date: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(utc(date));
const stamp = (value: string) => new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(new Date(value));

// Numbers as the canvas writes them, and back. Stored as whole integers: gallons × 1,000, price × 1,000,000, cents.
const grouped = (whole: number) => whole.toLocaleString('en-US');
export const showGallons = (e3: number | null | undefined) => e3 === null || e3 === undefined ? ''
  : `${grouped(Math.trunc(e3 / 1000))}${e3 % 1000 === 0 ? '' : `.${String(e3 % 1000).padStart(3, '0').replace(/0+$/u, '')}`}`;
export const showPrice = (e6: number | null | undefined) => {
  if (e6 === null || e6 === undefined) return '';
  const decimals = String(e6 % 1_000_000).padStart(6, '0').replace(/0{1,2}$/u, (zeros) => zeros.length === 2 ? '' : zeros).replace(/^(\d{4})0+$/u, '$1');
  return `$${grouped(Math.trunc(e6 / 1_000_000))}.${decimals.length < 4 ? decimals.padEnd(4, '0') : decimals}`;
};
export const showMoney = (cents: number | null | undefined) => cents === null || cents === undefined ? ''
  : `$${grouped(Math.trunc(cents / 100))}.${String(cents % 100).padStart(2, '0')}`;
export function parseFixed(text: string, decimals: number, max: number): number | null | undefined {
  const value = text.replace(/[$,\s]/gu, '').replace(/gal$/iu, '');
  if (value === '') return null;
  const match = new RegExp(`^(\\d{0,${String(max).length}})(?:\\.(\\d{0,${decimals}}))?$`, 'u').exec(value);
  if (match === null || (match[1] === '' && (match[2] ?? '') === '')) return undefined;
  const whole = Number(match[1] || '0') * 10 ** decimals + Number((match[2] ?? '').padEnd(decimals, '0'));
  return whole > max ? undefined : whole;
}

interface Row { readonly key: string; readonly kind: 'fuel' | 'tax'; readonly product?: Product; readonly label: string; readonly gallons: string; readonly price: string; readonly amount: string }
let rowCounter = 0;
const rowOf = (line: FuelInvoiceLine): Row => ({ key: `row-${++rowCounter}`, kind: line.kind, ...(line.product ? { product: line.product } : {}), label: line.label ?? '',
  gallons: line.kind === 'tax' && line.gallons_e3 !== null && line.gallons_e3 !== undefined ? `${showGallons(line.gallons_e3)} gal` : showGallons(line.gallons_e3),
  price: showPrice(line.price_e6), amount: showMoney(line.amount_cents) });
/** The lines to start from: what was saved or read, else one fuel line per delivered grade with its gallons. */
function startRows(page: FuelInvoicePage): Row[] {
  const lines = page.invoice?.lines ?? [];
  if (lines.length > 0) return [...lines].sort((a, b) => a.kind === b.kind ? 0 : a.kind === 'fuel' ? -1 : 1).map(rowOf);
  return page.deliveries.map((delivery) => ({ key: `row-${++rowCounter}`, kind: 'fuel' as const, product: delivery.product, label: '',
    gallons: grouped(delivery.net), price: '', amount: '' }));
}
function toLine(row: Row): FuelInvoiceLine | null | undefined {
  const gallons = parseFixed(row.gallons, 3, 100_000_000_000), price = parseFixed(row.price, 6, 100_000_000_000), amount = parseFixed(row.amount, 2, 100_000_000_000);
  if (row.kind === 'tax' && row.label.trim() === '' && row.gallons.trim() === '' && row.price.trim() === '' && row.amount.trim() === '') return null;
  if (row.kind === 'fuel' && row.gallons.trim() === '' && row.price.trim() === '' && row.amount.trim() === '') return null;
  if (gallons === undefined || price === undefined || amount === undefined || amount === null || (row.kind === 'tax' && row.label.trim() === '')) return undefined;
  return row.kind === 'fuel' ? { kind: 'fuel', product: row.product ?? 'regular', gallons_e3: gallons, price_e6: price, amount_cents: amount }
    : { kind: 'tax', label: row.label.trim(), gallons_e3: gallons, price_e6: price, amount_cents: amount };
}

export function FuelInvoiceClient({ locationId, recordId }: { readonly locationId: string; readonly recordId: string }) {
  const url = `/api/v1/locations/${locationId}/fuel-invoices/${recordId}`;
  const [page, setPage] = useState<FuelInvoicePage | null>(null), [failed, setFailed] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setPage(await apiGet<FuelInvoicePage>(url)); setFailed(null); }
    catch (error) { setFailed(error instanceof Error ? error.message : 'This delivery invoice is unavailable.'); }
  }, [url]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  // While the photo is being read, check again every few seconds.
  const reading = page?.invoice?.read_state === 'reading';
  useEffect(() => {
    if (!reading) return;
    const timer = window.setInterval(() => void load(), 4000);
    return () => window.clearInterval(timer);
  }, [reading, load]);
  if (page === null) return <div className="fuel-inv">{failed ? <p role="alert">{failed}</p> : <p role="status">Loading the delivery invoice…</p>}</div>;
  const fuelHref = `/operations?location=${locationId}&module=fuel&date=${page.business_date}`;
  // A new reading replaces the form only while it has not been typed in (the key changes with the invoice's state).
  return <InvoiceForm key={`${page.invoice?.version ?? 0}:${page.invoice?.read_state ?? 'none'}`} url={url} locationId={locationId} page={page} fuelHref={fuelHref}
    onChanged={load} onSaved={setPage} />;
}

function InvoiceForm({ url, locationId, page, fuelHref, onChanged, onSaved }: {
  readonly url: string; readonly locationId: string; readonly page: FuelInvoicePage; readonly fuelHref: string;
  readonly onChanged: () => Promise<void>; readonly onSaved: (page: FuelInvoicePage) => void;
}) {
  const router = useRouter(), toast = useToast(), confirm = useConfirm();
  const leave = useLeaveGuard();
  const invoice = page.invoice, read = invoice?.read ?? null;
  const [start] = useState(() => ({ supplier: invoice?.supplier ?? '', number: invoice?.invoice_number ?? '', due: invoice?.due_date ?? '',
    rows: startRows(page), note: invoice?.note ?? '' }));
  const [supplier, setSupplier] = useState(start.supplier);
  const [number, setNumber] = useState(start.number);
  const [due, setDue] = useState(start.due);
  const [rows, setRows] = useState<Row[]>(start.rows);
  const [note, setNote] = useState(start.note);
  // FX-06: the supplier, number, due date, lines and note are kept for this delivery in this app session until a confirmed
  // save; a server refresh (the photo is read) never overwrites them. Photos are uploads, never kept.
  const keptInvoice = useKeptState({ kind: 'fuel.invoice', path: url, record: page.record_id, label: 'Fuel invoice cost',
    value: { supplier, number, due, rows, note }, initial: start,
    restore: (value) => { setSupplier(value.supplier); setNumber(value.number); setDue(value.due); setRows(value.rows); setNote(value.note); } });
  const [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  // A closed month is locked unless it is reopened and this person may fix it (post-#190 audit: invoice form during a reopen).
  const locked = page.closed && page.can_fix_closed !== true;
  const editable = page.can_manage && !locked && page.model === 'buy_sell' && !busy;

  // Photos: the delivery's invoice photos, and new ones added here (they are read again while the cost is missing).
  const uploads = useInvoicePhotos(locationId);
  const attaching = useRef(false);
  useEffect(() => {
    if (attaching.current || uploads.busy || uploads.evidenceIds.length === 0 || page.deliveries[0] === undefined) return;
    attaching.current = true;
    const target = page.deliveries[0].id;
    void (async () => {
      try {
        for (const evidenceId of uploads.evidenceIds) {
          await apiSend(`/api/v1/locations/${locationId}/fuel-ledger/deliveries/${target}/photos`, 'POST', { evidence_id: evidenceId, kind: 'cost' }, idempotencyKey('fuel-invoice-add'));
        }
        uploads.clear(); toast.success('Invoice photo added.'); await onChanged();
      } catch (error) { setMessage(error instanceof Error ? error.message : 'The photo could not be added.'); }
      finally { attaching.current = false; }
    })();
  }, [uploads, page.deliveries, locationId, onChanged, toast]);
  const failedUpload = uploads.photos.find((item) => item.status === 'failed');

  const [types, setTypes] = useState<Readonly<Record<string, string>>>({});
  const photoKey = page.photos.map((photo) => photo.evidence_id).join(',');
  useEffect(() => {
    let live = true;
    for (const id of photoKey === '' ? [] : photoKey.split(',')) {
      void apiGet<ApiRecord>(`/api/v1/evidence/${id}`).then((record) => { if (live) setTypes((current) => ({ ...current, [id]: String(record.media_type ?? '') })); }).catch(() => undefined);
    }
    return () => { live = false; };
  }, [photoKey]);
  const [viewer, setViewer] = useState<number | null>(null);
  // Two kinds of photo: the delivery invoice the employee took, and the cost invoice (prices) only managers and owners see.
  const deliveryPhotos = page.photos.filter((photo) => photo.kind !== 'cost'), costPhotos = page.photos.filter((photo) => photo.kind === 'cost');
  const ordered = [...costPhotos, ...deliveryPhotos];
  const viewerItems: ViewerItem[] = ordered.map((photo) => ({ id: photo.evidence_id, mediaType: types[photo.evidence_id] ?? '',
    label: photo.kind === 'cost' ? `Cost invoice page ${costPhotos.indexOf(photo) + 1}` : `Delivery invoice page ${deliveryPhotos.indexOf(photo) + 1}` }));
  const open = (photo: { readonly evidence_id: string }) => setViewer(ordered.findIndex((item) => item.evidence_id === photo.evidence_id));
  const isImage = (photo: { readonly evidence_id: string } | undefined) => photo !== undefined && (types[photo.evidence_id] ?? '').startsWith('image/');
  const photoTile = (photo: { readonly evidence_id: string } | undefined, label: string, empty: string) => photo === undefined
    ? <div role="img" aria-label={empty} className="fuel-inv__photo">{empty}</div>
    : <button type="button" aria-label={`${label}, tap to zoom`} className={`fuel-inv__photo${isImage(photo) ? ' fuel-inv__photo--image' : ''}`} onClick={() => open(photo)}
        style={isImage(photo) ? { backgroundImage: `url("/api/v1/evidence/${photo.evidence_id}/download?view=1")` } : undefined}>
        {isImage(photo) ? '' : <>{label}<br />tap to open</>}
      </button>;
  const pages = (photos: readonly { readonly id: string; readonly evidence_id: string }[]) => photos.length > 1 && <span className="fuel-inv__more">{photos.map((photo, index) =>
    <button key={photo.id} type="button" className="fuel-inv__add" onClick={() => open(photo)}>Page {index + 1}</button>)
    .reduce<React.ReactNode[]>((all, item, index) => index === 0 ? [item] : [...all, ' · ', item], [])}</span>;

  const lines = rows.map(toLine);
  const sum = lines.reduce((total, line) => total + (line?.amount_cents ?? 0), 0);
  const printed = read?.total_cents ?? null;
  // Fuel gallons against the delivery: each grade's invoice gallons equal its net or gross gallons.
  const gallonsCheck = (() => {
    const billed = new Map<Product, number>();
    for (const line of lines) if (line?.kind === 'fuel' && line.product && line.gallons_e3 !== null && line.gallons_e3 !== undefined) {
      billed.set(line.product, (billed.get(line.product) ?? 0) + line.gallons_e3);
    }
    const delivered = page.deliveries.reduce((total, delivery) => total + delivery.net, 0);
    const same = page.deliveries.every((delivery) => [delivery.net * 1000, delivery.gross * 1000].includes(billed.get(delivery.product) ?? -1))
      && [...billed.keys()].every((product) => page.deliveries.some((delivery) => delivery.product === product));
    return { same, delivered, billed: [...billed.values()].reduce((total, value) => total + value, 0) };
  })();

  function edit(key: string, change: Partial<Row>) { setRows((current) => current.map((row) => row.key === key ? { ...row, ...change } : row)); setMessage(null); }
  /** What the reader found for this cell, when it differs from what is there now. */
  function readHint(row: Row, field: 'gallons' | 'price' | 'amount' | 'label'): string | null {
    if (read === null) return null;
    const index = rows.filter((other) => other.kind === row.kind && (row.kind === 'tax' || other.product === row.product)).indexOf(row);
    const match = read.lines.filter((line) => line.kind === row.kind && (row.kind === 'tax' || line.product === row.product))[index];
    if (match === undefined) return null;
    const value = field === 'gallons' ? `${showGallons(match.gallons_e3)}${row.kind === 'tax' && match.gallons_e3 != null ? ' gal' : ''}` : field === 'price' ? showPrice(match.price_e6) : field === 'amount' ? showMoney(match.amount_cents) : match.label ?? '';
    const typedGallons = parseFixed(row.gallons, 3, 1e11) ?? null;
    const now = field === 'label' ? row.label.trim() : field === 'gallons' ? `${showGallons(typedGallons)}${row.kind === 'tax' && typedGallons !== null ? ' gal' : ''}`
      : field === 'price' ? showPrice(parseFixed(row.price, 6, 1e11) ?? null) : showMoney(parseFixed(row.amount, 2, 1e11) ?? null);
    return value !== '' && value !== now ? `Read ${value}` : null;
  }
  const headHint = (value: string, readValue: string | null | undefined) => read !== null && readValue && readValue !== value.trim() ? <span className="fuel-inv__read">Read {readValue}</span> : null;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (lines.some((line) => line === undefined)) { setMessage('Check the lines: each needs an amount, and tax lines a name. Numbers only, for example 6,000 · $2.4205 · $14,523.00.'); return; }
    const kept = lines.filter((line): line is FuelInvoiceLine => line !== null && line !== undefined);
    if (kept.length === 0) { setMessage('Add the invoice lines first.'); return; }
    if (supplier.trim() === '' || number.trim() === '') { setMessage('Write the supplier and the invoice number.'); return; }
    if (printed !== null && printed !== sum && !(await confirm({ title: 'The lines do not match the invoice total',
      message: `The lines add up to ${showMoney(sum)}, and the invoice total was read as ${showMoney(printed)}. Check the paper. Save ${showMoney(sum)} as the total?`,
      confirmLabel: `Save ${showMoney(sum)}`, cancelLabel: 'Check again' })).confirmed) return;
    setBusy(true); setMessage(null); keptInvoice.markSubmitted();
    try {
      const saved = await apiSend<FuelInvoicePage>(url, 'PUT', { expected_version: invoice?.version ?? 0, supplier: supplier.trim(), invoice_number: number.trim(),
        due_date: due === '' ? null : due, lines: kept, total_cents: sum, note }, idempotencyKey('fuel-invoice-save'), undefined, undefined, intentFor('fuel.ledger', url));
      keptInvoice.confirmSaved(); onSaved(saved); toast.success('Invoice cost saved.');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'The invoice cost could not be saved.'); }
    finally { setBusy(false); }
  }

  const delivered = [...page.deliveries].sort((a, b) => ORDER.indexOf(a.product) - ORDER.indexOf(b.product))
    .map((delivery) => `${SHORT[delivery.product]}: ${grouped(delivery.net)} gal`).join(' · ');
  const missing = invoice === null || invoice.cost_state === 'missing';
  const fuelRows = rows.filter((row) => row.kind === 'fuel'), taxRows = rows.filter((row) => row.kind === 'tax');
  const cell = (row: Row, field: 'gallons' | 'price' | 'amount', label: string, placeholder: string) => {
    const hint = readHint(row, field);
    return <td className="num"><input className="fuel-inv__cell" aria-label={label} inputMode="decimal" autoComplete="off" placeholder={placeholder} disabled={!editable}
      value={row[field]} onChange={(event) => edit(row.key, { [field]: event.target.value })} />{hint && <span className="fuel-inv__read">{hint}</span>}</td>;
  };

  if (page.model === 'commission') return <div className="fuel-inv">
    <h1>Delivery invoice · {dayMonthYear(page.business_date)}</h1>
    <p className="fuel-inv__lead">{page.location_name} earns a commission per gallon on this day, so the delivery has no cost. <a href={fuelHref}>Back to Fuel</a></p>
  </div>;

  return <form className="fuel-inv" onSubmit={(event) => void save(event)}>
    <KeptNotice session={keptInvoice} />
    {missing && page.can_manage && <div role="status" className="fuel-inv__notice">
      <div><strong>Notice to managers and owner:</strong> A delivery was recorded at {page.location_name} on {dayMonth(page.business_date)} ({delivered}). Upload the invoice and add the cost.</div>
      <span>Until then it shows &quot;Cost missing&quot;</span>
    </div>}
    {invoice?.read_state === 'reading' && <div role="status" className="fuel-inv__notice"><div>Reading the invoice photo… The lines fill in by themselves in a moment.</div><span>You can type them yourself</span></div>}
    {invoice?.read_state === 'unreadable' && missing && <div role="status" className="fuel-inv__notice fuel-inv__notice--warn"><div>The invoice photo could not be read. Type the lines from the paper, or add a clearer photo.</div></div>}
    {page.closed && !page.reopened && <div role="status" className="fuel-inv__notice fuel-inv__notice--warn"><div>This month is closed. Only the owner can reopen it (Reports, Months).</div></div>}
    {page.closed && page.reopened && (page.can_fix_closed
      ? <div role="status" className="fuel-inv__notice"><div>This month is reopened until {stamp(page.reopened.ends_at)}. You can fix the cost now; the change is listed for the accountant.</div></div>
      : <div role="status" className="fuel-inv__notice fuel-inv__notice--warn"><div>This month is reopened for the owner only, until {stamp(page.reopened.ends_at)}.</div></div>)}
    <div>
      <h1>Delivery invoice · {dayMonthYear(page.business_date)}</h1>
      <p className="fuel-inv__lead">{page.location_name} · we buy and sell fuel here. The cost is optional to save the delivery; add it when the invoice arrives.</p>
    </div>

    <div className="fuel-inv__layout">
      <div className="fuel-inv__photo-col">
      <section aria-labelledby="fuel-inv-delivery" className="fuel-inv__card fuel-inv__photo-card">
        <div className="fuel-inv__photo-head"><h2 id="fuel-inv-delivery">Delivery invoice</h2><span className="fuel-inv__who fuel-inv__who--all">Everyone with Fuel access</span></div>
        <p className="fuel-inv__photo-note">Taken by the employee when the truck came.</p>
        {photoTile(deliveryPhotos[0], 'Delivery invoice photo', 'No delivery photo')}
        {pages(deliveryPhotos)}
      </section>
      <section aria-labelledby="fuel-inv-photo" className="fuel-inv__card fuel-inv__photo-card fuel-inv__photo-card--cost">
        <div className="fuel-inv__photo-head"><h2 id="fuel-inv-photo"><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="4" y="11" width="16" height="10" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg> Cost invoice</h2>
          <span className="fuel-inv__who">Owner, partners, managers, accountant</span></div>
        <p className="fuel-inv__photo-note">The supplier’s invoice with prices. Employees never see this photo. {costPhotos.length > 0 ? 'The cost is read from it.' : 'Until one is added, the cost is read from the delivery invoice.'}</p>
        {photoTile(costPhotos[0], invoice?.supplier ? `${invoice.supplier}${invoice.invoice_number ? ` · invoice ${invoice.invoice_number}` : ''}` : 'Cost invoice photo', 'No cost invoice photo yet')}
        {pages(costPhotos)}
        {page.can_manage && !locked && <div className="fuel-inv__pick">
          <label onClick={(event) => cameraLabelClick(event, (file) => uploads.add([file]), { title: 'Cost invoice' })}>Take photo<input type="file" accept="image/*" capture="environment" aria-label="Cost invoice: take photo" onChange={(event) => { uploads.add(event.target.files); event.target.value = ''; }} /></label>
          <label>Choose file or PDF<input type="file" accept="image/*,application/pdf" multiple aria-label="Cost invoice: choose file or PDF" onChange={(event) => { uploads.add(event.target.files); event.target.value = ''; }} /></label>
        </div>}
        {uploads.busy && <p className="fuel-inv__uploading" role="status">Uploading the photo…</p>}
        {failedUpload && <p className="fuel-inv__message" role="alert">{failedUpload.message} <button type="button" className="fuel-inv__add" onClick={() => uploads.remove(failedUpload.key)}>Dismiss</button></p>}
      </section>
      {viewer !== null && <PhotoViewer items={viewerItems} start={viewer} onClose={() => setViewer(null)} />}
      </div>

      <section aria-labelledby="fuel-inv-lines" className="fuel-inv__card fuel-inv__lines-card">
        <div className="fuel-inv__head">
          <label className="fuel-inv__field">Supplier<input value={supplier} disabled={!editable} maxLength={120} onChange={(event) => { setSupplier(event.target.value); setMessage(null); }} />{headHint(supplier, read?.supplier)}</label>
          <label className="fuel-inv__field">Invoice number<input value={number} disabled={!editable} maxLength={60} onChange={(event) => { setNumber(event.target.value); setMessage(null); }} />{headHint(number, read?.invoice_number)}</label>
          <label className="fuel-inv__field">Due date<input type="date" value={due} disabled={!editable} onChange={(event) => setDue(event.target.value)} />{headHint(due, read?.due_date)}</label>
        </div>
        <h2 id="fuel-inv-lines">Fuel</h2>
        <div className="fuel-inv__scroll">
          <table>
            <thead><tr><th scope="col">Grade</th><th scope="col" className="num">Gallons</th><th scope="col" className="num">Price / gal</th><th scope="col" className="num">Amount</th></tr></thead>
            <tbody>{fuelRows.map((row) => <tr key={row.key}>
              <td className="fuel-inv__grade">{GRADE[row.product ?? 'regular']}</td>
              {cell(row, 'gallons', `${GRADE[row.product ?? 'regular']} gallons`, '0')}
              {cell(row, 'price', `${GRADE[row.product ?? 'regular']} price per gallon`, '$0.0000')}
              {cell(row, 'amount', `${GRADE[row.product ?? 'regular']} amount`, '$0.00')}
            </tr>)}</tbody>
          </table>
        </div>
        <h2>Taxes</h2>
        <div className="fuel-inv__scroll">
          <table>
            <tbody>
              {taxRows.map((row, index) => {
                const hint = readHint(row, 'label');
                return <tr key={row.key}>
                  <td><input className="fuel-inv__cell" aria-label={`Tax or fee ${index + 1} name`} placeholder="Tax or fee name" disabled={!editable} maxLength={80} value={row.label}
                    onChange={(event) => edit(row.key, { label: event.target.value })} />{hint && <span className="fuel-inv__read">{hint}</span>}</td>
                  {cell(row, 'gallons', `Tax or fee ${index + 1} gallons`, '— gal')}
                  {cell(row, 'price', `Tax or fee ${index + 1} rate`, '$0.0000')}
                  {cell(row, 'amount', `Tax or fee ${index + 1} amount`, '$0.00')}
                </tr>;
              })}
              {editable && <tr><td colSpan={4}><button type="button" className="fuel-inv__add"
                onClick={() => setRows((current) => [...current, { key: `row-${++rowCounter}`, kind: 'tax', label: '', gallons: '', price: '', amount: '' }])}>+ Add a tax or fee line</button></td></tr>}
            </tbody>
          </table>
        </div>
        <div className="fuel-inv__foot">
          <div className="fuel-inv__checks">
            {printed === null ? <span>Check the total against the paper</span>
              : printed === sum ? <span className="fuel-inv__ok">Matches the invoice total</span>
              : <span className="fuel-inv__bad">The invoice total reads {showMoney(printed)}</span>}
            {' · '}{gallonsCheck.same ? <span>gallons match the delivery ({grouped(gallonsCheck.delivered)})</span>
              : <span className="fuel-inv__bad">gallons differ from the delivery (invoice {showGallons(gallonsCheck.billed)}, delivery {grouped(gallonsCheck.delivered)})</span>}
          </div>
          <div className="fuel-inv__total num">Total {showMoney(sum)}</div>
        </div>
        <label className="fuel-inv__field">Note (optional)<textarea rows={2} maxLength={2000} disabled={!editable} value={note} onChange={(event) => setNote(event.target.value)} /></label>
        {message && <p className="fuel-inv__message" role="alert">{message}</p>}
        <div className="fuel-inv__actions">
          {invoice?.cost_state === 'saved' && invoice.saved_at && <span className="fuel-inv__saved">Saved by {invoice.saved_by} · {stamp(invoice.saved_at)}</span>}
          <button type="button" className="fuel-inv__button fuel-inv__button--secondary" disabled={busy}
            onClick={() => { void leave(fuelHref, { canKeep: false }).then((choice) => {
              // FX-06: Fuel is another page load, so unsaved typing cannot travel with it: Stay, or Discard and go.
              if (choice === 'stay') return;
              if (choice === 'discard') discardAllUnsaved();
              if (window.history.length > 1) router.back(); else router.push(fuelHref);
            }); }}>Later</button>
          {page.can_manage && !locked && <button type="submit" className="fuel-inv__button" disabled={busy}>Save invoice cost</button>}
        </div>
      </section>
    </div>
  </form>;
}
