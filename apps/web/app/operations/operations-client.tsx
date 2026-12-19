"use client";
import { Field, focusFirstInvalid } from "../form-field";
import { useConfirm } from "../confirm-dialog";
import { EntryPhotoField, EntryPhotoGallery, useEntryPhoto, type EntryPhoto } from "./entry-photo-field";
import { useConfirmLarge } from "../use-confirm-large";
import { categoryName, useCashLabels, type CashLabels } from "../cash-labels";
import { CashSettingsCard } from "../administration/cash-settings-card";
import { editedWorkInstant, workInstantInput } from "../../lib/work-record-edit";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { KeptForm, KeptNotice, useFormSession, useKeptForm } from "../form-session";
import { ApiRequestError, apiGet, apiSend, intentAt, displayDateTime, displayMoney, idleState, idempotencyKey, moneyMinorUnits, serverFieldErrors, today, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery, type DiscoveryController } from "../discovery-client";
import { selectAuthoritativeBusinessDate } from "../../lib/business-date";
import { businessDateForLocationLocal, formatInstantForLocationInput, locationLocalDateTimeToInstant } from "../../lib/location-local-time";

import { LotteryDays } from "./lottery-days";
import { EbtInPayouts, EbtShifts } from "./ebt-shifts";
import { applicablePayoutFields } from '../../lib/employee-presentation';
import { PncDayQuestion, questionEntry } from "./pnc-day-question";
import { dayLabel } from "../../lib/pnc-day";
import { PrivateAmount } from '../employee-home';

interface Props { readonly pncSafe?: boolean; readonly dailyBusinessDate?:string; readonly lotteryAvailable:boolean; readonly lotteryEnabled:boolean; readonly lotterySettingsVersion:number; readonly canLotterySettings:boolean; readonly ebtEnabled:boolean; readonly locationId: string; readonly locationName: string; readonly timezone:string;readonly businessDayCutoff:string;readonly defaultBusinessDate:string;readonly evaluatedAt:string;readonly canView:boolean;readonly canCreate:boolean; readonly canEdit:boolean; readonly canCancel:boolean; readonly canViewEvidence:boolean;readonly canUploadEvidence:boolean;readonly canUsePayroll:boolean;readonly isEmployee:boolean;readonly membershipId:string;readonly accessMessage:string }
type Selection = { readonly kind: "safe-drop" | "payout"; readonly record: ApiRecord };
type ListKind = "safe-drops" | "payouts" | "vendors";
type RecordStatus = "active" | "cancelled" | "all";
type PageState = {
  readonly nextCursor: string | null;
  readonly loading: boolean;
  readonly error: string;
};
const initialPageState: PageState = { nextCursor: null, loading: false, error: "" };
const OPERATIONS_PAGE_LIMIT = 50;
const asText = (record: ApiRecord, key: string, fallback = "Not provided") => typeof record[key] === "string" && String(record[key]).trim() ? String(record[key]) : fallback;
const asVersion = (record: ApiRecord) => typeof record.version === "number" ? record.version : 1;
/** Payroll payouts read as "Employee payment" on Operations (owner, 14 Nov 2026). */
const purposeText = (purpose: string) => purpose === 'Payroll' ? 'Employee payment' : purpose;
const attachments = (record: ApiRecord) => Array.isArray(record.evidence_ids) ? record.evidence_ids.filter((item): item is string => typeof item === "string") : [];
const recordId = (record: ApiRecord) => typeof record.id === "string" ? record.id : "";
const capability = (record: ApiRecord, name: "can_correct" | "can_cancel") => {
  const capabilities = record.capabilities;
  const camelName = name === "can_correct" ? "canCorrect" : "canCancel";
  return capabilities !== null && typeof capabilities === "object" && !Array.isArray(capabilities) &&
    ((capabilities as ApiRecord)[name] === true || (capabilities as ApiRecord)[camelName] === true);
};
function mergeRecords(current: readonly ApiRecord[], incoming: readonly ApiRecord[]): readonly ApiRecord[] {
  const seen = new Set(current.map(recordId).filter(Boolean));
  const merged = [...current];
  for (const item of incoming) {
    const id = recordId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    merged.push(item);
  }
  return merged;
}

function Notice({ state }: { readonly state: ApiState }) { return state.message ? <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p> : null; }
function Detail({ selection,authorLabel,labels }: { readonly selection: Selection;readonly authorLabel:string;readonly labels: CashLabels }) {
  const { kind, record } = selection;
  return <dl className="detail-grid">
    <div><dt>Type</dt><dd>{kind === "safe-drop" ? categoryName(labels, asText(record, "category")) : asText(record, "purpose")}</dd></div>
    <div><dt>Status</dt><dd><span className={`status-pill status-pill--${record.status === "cancelled" ? "danger" : "ok"}`}>{asText(record, "status", "active")}</span></dd></div>
    <div><dt>Amount</dt><dd><PrivateAmount amount={record.amount} restricted={record.projection === "restricted"} /></dd></div>
    <div><dt>Business date</dt><dd>{asText(record, "business_date")}</dd></div>
    <div><dt>Occurred</dt><dd>{displayDateTime(record.occurred_at)}</dd></div>
    {kind === "safe-drop" ? <div><dt>PNC report day</dt><dd>{typeof record.pnc_day === "string" ? dayLabel(record.pnc_day) : "Not on PNC"}</dd></div> : null}
    <div><dt>Original saved</dt><dd>{displayDateTime(record.created_at)}</dd></div><div><dt>Original correction deadline</dt><dd>{displayDateTime(record.correction_deadline_at ?? record.editable_until) || "Not provided"}</dd></div>
    <div><dt>Current revision</dt><dd>{asVersion(record)}</dd></div>
    <div><dt>Recorded by</dt><dd>{authorLabel}</dd></div>
    <div><dt>Method</dt><dd>{kind === "payout" ? asText(record, "method") : "Safe deposit"}</dd></div>
    {record.invoice_number ? <div><dt>Invoice</dt><dd>{asText(record, "invoice_number")}</dd></div> : null}
    {record.check_number ? <div><dt>Check</dt><dd>{asText(record, "check_number")}</dd></div> : null}
    {record.other_name ? <div><dt>Vendor</dt><dd>{asText(record, "other_name")}</dd></div> : null}
    <div className="detail-grid__wide"><dt>Notes</dt><dd>{asText(record, "notes", "None")}</dd></div>
    <div className="detail-grid__wide"><dt>Photo</dt><dd><EntryPhotoGallery evidenceIds={attachments(record)} canView /></dd></div>
  </dl>;
}
function PayoutInputs({ errors = {}, record, occurrenceValue, vendors, vendorPage, onLoadMoreVendors, onRefreshVendors, people, peopleDiscovery,canUsePayroll,endpoint }: { readonly endpoint?: string; readonly errors?: Readonly<Record<string, string | undefined>>; readonly record?: ApiRecord; readonly occurrenceValue:string;readonly vendors: readonly ApiRecord[]; readonly vendorPage: PageState; readonly onLoadMoreVendors: () => void; readonly onRefreshVendors: () => void; readonly people: readonly ApiRecord[]; readonly peopleDiscovery: DiscoveryController;readonly canUsePayroll:boolean }) {
  const [purpose, setPurpose] = useState(asText(record ?? {}, 'purpose', 'Vendor'));
  // Team pay's "Record employee payment" opens this same form with Employee payment (Payroll) selected.
  useEffect(() => {
    if (record !== undefined || !canUsePayroll) return;
    const handle = window.setTimeout(() => { if (new URLSearchParams(window.location.search).get('purpose') === 'Payroll') setPurpose('Payroll'); }, 0);
    return () => window.clearTimeout(handle);
  }, [record, canUsePayroll]);
  const [method, setMethod] = useState(asText(record ?? {}, 'method', 'Cash'));
  const [vendor, setVendor] = useState(asText(record ?? {}, 'vendor_id', ''));
  const [vendorFilter, setVendorFilter] = useState('');
  const [other, setOther] = useState(asText(record ?? {}, 'other_name', ''));
  const [check, setCheck] = useState(asText(record ?? {}, 'check_number', ''));
  // Managers who work shifts are paid like employees (owner, 16 Nov 2026); the owner is not (the owner uses Money transfers).
  const payrollPeople = people.filter(person => person.location_role === 'employee' || person.location_role === 'manager');
  const savedPayrollSubject = asText(record ?? {}, 'pay_subject_id', '');
  // Audit FIN-A (migration 195): a new employee payment is recorded for one of the person's pay periods, by the same
  // command as Team Pay. The periods come with dates only.
  const [subject, setSubject] = useState(savedPayrollSubject);
  const [loaded, setLoaded] = useState<{ readonly key: string; readonly items: readonly { readonly from: string; readonly through: string; readonly current: boolean }[]; readonly error: string } | null>(null);
  const wanted = record === undefined && endpoint !== undefined && purpose === 'Payroll' && subject !== '' ? subject : '';
  useEffect(() => {
    if (wanted === '' || endpoint === undefined) return;
    let live = true;
    apiGet<{ items: { from: string; through: string; current: boolean }[] }>(`${endpoint}/pay-employee?employee_location=${encodeURIComponent(wanted)}`)
      .then(result => { if (live) setLoaded({ key: wanted, items: result.items, error: '' }); })
      .catch((error: unknown) => { if (live) setLoaded({ key: wanted, items: [], error: error instanceof Error ? error.message : 'Pay periods could not be loaded.' }); });
    return () => { live = false; };
  }, [wanted, endpoint]);
  const periods = loaded !== null && loaded.key === wanted ? loaded.items : null, periodsError = loaded !== null && loaded.key === wanted ? loaded.error : '';
  const periodLabel = (p: { readonly from: string; readonly through: string; readonly current: boolean }) =>
    `${new Date(`${p.from}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })} – ${new Date(`${p.through}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })}${p.current ? ' (current)' : ''}`;
  return <>
    <div className="segmented-fields"><Field label="Purpose"><select name="purpose" value={purpose} onChange={event => { if (event.target.value !== purpose) { setPurpose(event.target.value); setVendor(''); setOther(''); } }}><option value="Vendor">Vendor</option>{canUsePayroll || savedPayrollSubject ? <option value="Payroll" disabled={!canUsePayroll || payrollPeople.length === 0 && !savedPayrollSubject}>Employee payment</option> : null}<option>Owner Expense</option></select></Field><Field label="Method"><select name="method" value={method} onChange={event => { setMethod(event.target.value); if (event.target.value === 'Cash') setCheck(''); }}><option>Cash</option><option>Check</option></select></Field></div>
    {canUsePayroll && payrollPeople.length === 0 && !savedPayrollSubject && <p className="field-note">No eligible employee assignment is available through your current access. Recorded payroll payments require an employee assignment at this location.</p>}
    {purpose === 'Payroll' && canUsePayroll ? <><DiscoveryControls controller={peopleDiscovery} label="Search payroll employees" />
    <Field label="Payroll employee"><select name="pay_subject_id" required value={subject} onChange={event => setSubject(event.target.value)}><option value="">Choose for Payroll</option>{savedPayrollSubject && !payrollPeople.some(person => person.employee_location_id === savedPayrollSubject) && <option value={savedPayrollSubject}>Current saved employee</option>}{payrollPeople.map((person)=><option key={String(person.id)} value={String(person.employee_location_id)}>{asText(person,"label")}{person.location_role === 'manager' ? " (Manager)" : ""}</option>)}</select></Field>
    {record === undefined && subject !== '' ? <Field label="Pay period" error={errors.pay_period ?? (periodsError || undefined)}>{periods === null ? <select disabled><option>Loading pay periods…</option></select>
      : periods.length === 0 ? <select disabled name="pay_period_date"><option value="">No pay schedule yet — ask the owner to set one in Team Pay</option></select>
      : <select name="pay_period_date" required defaultValue={periods[0]?.from}>{periods.map(p => <option key={p.from} value={p.from}>{periodLabel(p)}</option>)}</select>}</Field> : null}
    {record === undefined ? <p className="field-note">The payment goes on this pay period, the same as paying from Team Pay. It can&apos;t be more than is still due.</p> : null}</>:null}
    <Field label="Amount" error={errors.amount}><input name="amount" inputMode="decimal" required defaultValue={record ? displayMoney(record.amount).replace(/[^0-9.]/gu, "") : ""} /></Field>
    <Field label="Occurred at" error={errors.occurred_at}><input name="occurred_at" type="datetime-local" step="any" required defaultValue={occurrenceValue} /></Field>
    {purpose === 'Vendor' && <>{vendors.length > 6 && <Field label="Search vendors"><input type="search" value={vendorFilter} onChange={event => setVendorFilter(event.target.value)} /></Field>}<Field label="Permanent vendor"><select name="vendor_id" value={vendor} onChange={event => { setVendor(event.target.value); if (event.target.value) setOther(''); }}><option value="">Other / Vendor not listed</option>{vendor && !vendors.some(item => item.id === vendor) && <option value={vendor}>Current saved vendor</option>}{[...vendors].sort((a, b) => asText(a, "name").localeCompare(asText(b, "name"))).filter(item => vendorFilter.trim() === '' || String(item.id) === vendor || asText(item, "name").toLocaleLowerCase().includes(vendorFilter.trim().toLocaleLowerCase())).map((vendor) => <option key={String(vendor.id)} value={String(vendor.id)}>{asText(vendor, "name")}</option>)}</select></Field>
    <PaginationControls label="vendors" state={vendorPage} onLoadMore={onLoadMoreVendors} onRefresh={onRefreshVendors} />
    {vendor === '' && <Field label="Other vendor name"><input name="other_name" required maxLength={200} value={other} onChange={event => setOther(event.target.value)} /></Field>}
    <p className="field-note">Selecting Other records the name on this payout.</p>
    <Field label="Invoice number"><input name="invoice_number" required maxLength={120} defaultValue={asText(record ?? {}, "invoice_number", "")} /></Field></>}
    {method === 'Check' && <><Field label="Check number"><input name="check_number" maxLength={80} value={check} onChange={event => setCheck(event.target.value)} /></Field><p className="field-note">The current command accepts an optional Check number. Server validation applies.</p></>}
    <Field label="Notes"><textarea name="notes" rows={3} defaultValue={asText(record ?? {}, "notes", "")} /></Field>
  </>;
}

function SafeDropInputs({ record, occurrenceValue, pncSafe = true, errors = {}, labels }: {
  readonly labels: CashLabels;
  readonly errors?: Readonly<Record<string, string | undefined>>;
  readonly pncSafe?: boolean;
  readonly record?: ApiRecord;
  readonly occurrenceValue: string;
}) {
  return <>
    <Field label="Category"><select name="category" defaultValue={asText(record ?? {}, "category", "Reg Safe")}><option value="Reg Safe">{labels.reg_safe}</option><option value="Liquid Cash">{labels.liquid_cash}</option>{pncSafe||asText(record ?? {}, "category", "")==="PNC Safe"?<option value="PNC Safe">{labels.pnc_safe}</option>:null}</select></Field>

    <Field label="Amount" error={errors.amount}><input name="amount" inputMode="decimal" required defaultValue={record ? displayMoney(record.amount).replace(/[^0-9.]/gu, "") : ""} /></Field>
    <Field label="Occurred at" error={errors.occurred_at}><input name="occurred_at" type="datetime-local" step="any" required defaultValue={occurrenceValue} /></Field>
    <Field label="Notes"><textarea name="notes" rows={3} defaultValue={asText(record ?? {},"notes","")} /></Field>
  </>;
}

function PaginationControls({ label, state, onLoadMore, onRefresh }: {
  readonly label: string;
  readonly state: PageState;
  readonly onLoadMore: () => void;
  readonly onRefresh: () => void;
}) {
  return <div className="pagination-controls">
    {state.error ? <p className="field-note" role="alert">{state.error}</p> : null}
    {state.error ? <button className="module-button module-button--secondary" type="button" onClick={onRefresh}>Refresh {label}</button> : null}
    {state.nextCursor ? <button className="module-button module-button--secondary" type="button" disabled={state.loading} aria-busy={state.loading} onClick={onLoadMore}>{state.loading ? "Loading..." : `Load more ${label}`}</button> : null}
  </div>;
}

export function OperationsClient({ pncSafe = true, dailyBusinessDate,lotteryAvailable,lotteryEnabled,lotterySettingsVersion,canLotterySettings,ebtEnabled, locationId, locationName,timezone,businessDayCutoff,defaultBusinessDate,evaluatedAt,canView:initialCanView,canCreate:initialCanCreate,canEdit:initialCanEdit,canCancel:initialCanCancel,canUsePayroll,isEmployee,membershipId,accessMessage }: Props) {
  const confirmLarge = useConfirmLarge(), confirm = useConfirm();
  const labels = useCashLabels(locationId);
  const [denied, setDenied] = useState(false);
  const canView=initialCanView&&!denied, canCreate=initialCanCreate&&!denied, canEdit=initialCanEdit&&!denied, canCancel=initialCanCancel&&!denied;
  const detailGeneration=useRef(0);
  const detailTrigger=useRef<HTMLButtonElement|null>(null), refreshTrigger=useRef<HTMLButtonElement|null>(null);
  function deny(error:unknown) {
    if (!(error instanceof ApiRequestError) || ![401,403,404].includes(error.status)) return false;
    generation.current++; detailGeneration.current++;
    for (const kind of ["safe-drops","payouts","vendors"] as const) listGeneration.current[kind]++;
    setDenied(true);setSafeDropRead(null);setSelection(null);setAttachment(null);setRevisions([]);setSafeDrops([]);setPayouts([]);setVendors([]);setSafeTotals(null);
    return true;
  }
  const [lotterySettings,setLotterySettings]=useState({enabled:lotteryEnabled,version:lotterySettingsVersion});
  const [largeLimit, setLargeLimit] = useState<bigint>(200000n);
  useEffect(() => { let live = true; apiGet<{ large_amount_minor_units: string }>(`/api/v1/locations/${locationId}/amount-limit`).then(value => { if (live && /^[1-9][0-9]{0,15}$/u.test(value.large_amount_minor_units)) setLargeLimit(BigInt(value.large_amount_minor_units)); }, () => undefined); return () => { live = false; }; }, [locationId]);
  const [localDate, setBusinessDate] = useState(selectAuthoritativeBusinessDate(defaultBusinessDate,today(timezone)));
  const businessDate = dailyBusinessDate ?? localDate;
  // FX-06: unsent Safe Drop and Payout typing is kept per location and business day while the app session lives.
  const safeDropForm = useRef<HTMLFormElement>(null), payoutForm = useRef<HTMLFormElement>(null);
  const safeDropSession = useFormSession(safeDropForm, { kind: "operations.safe-drop", scope: { locationId, date: businessDate }, label: "New Safe Drop",
    fields: ["category", "amount", "occurred_at", "notes"], persist: canCreate });
  const payoutSession = useFormSession(payoutForm, { kind: "operations.payout", scope: { locationId, date: businessDate }, label: "New Payout", persist: canCreate,
    fields: ["purpose", "method", "amount", "occurred_at", "notes", "vendor_id", "other_name", "invoice_number", "check_number", "pay_subject_id", "pay_period_date"] });
  const [safeDropStatus,setSafeFilter]=useState<RecordStatus>("active"),[payoutStatus,setPayoutFilter]=useState<RecordStatus>("active");
  function setFilter(kind:"safe_status"|"payout_status",value:RecordStatus) {
    const url=new URL(window.location.href);url.searchParams.set(kind,value);window.history.replaceState(null,"",url);
    if(kind==="safe_status")setSafeFilter(value);else setPayoutFilter(value);
  }
  const setSafeDropStatus=(value:RecordStatus)=>setFilter("safe_status",value),setPayoutStatus=(value:RecordStatus)=>setFilter("payout_status",value);
  useEffect(()=>{const params=new URLSearchParams(window.location.search);const safe=params.get("safe_status"),payout=params.get("payout_status");
    const handle=window.setTimeout(()=>{if(safe==="cancelled"||safe==="all")setSafeFilter(safe);if(payout==="cancelled"||payout==="all")setPayoutFilter(payout);},0);
    return()=>window.clearTimeout(handle);},[]);
  const [safeDrops, setSafeDrops] = useState<readonly ApiRecord[]>([]), [payouts, setPayouts] = useState<readonly ApiRecord[]>([]), [vendors, setVendors] = useState<readonly ApiRecord[]>([]);
  const [safeDropPage, setSafeDropPage] = useState<PageState>(initialPageState), [payoutPage, setPayoutPage] = useState<PageState>(initialPageState), [vendorPage, setVendorPage] = useState<PageState>(initialPageState);
  const [safeTotals, setSafeTotals] = useState<ApiRecord | null>(null), [selection, setSelection] = useState<Selection | null>(null), [attachment, setAttachment] = useState<ApiRecord | null>(null);
  // FX-06: a correction's unsent typing is kept per record in this app session; a confirmed save forgets it.
  const correctionRef = useRef<HTMLFormElement>(null);
  const correctionKept = useKeptForm(correctionRef, { kind: "operations.correction", path: `/api/v1/locations/${locationId}`, record: selection === null ? "none" : String(selection.record.id), label: "Correction" });
  const [revisions, setRevisions] = useState<readonly ApiRecord[]>([]), [status, setStatus] = useState<ApiState>(idleState), [busy, setBusy] = useState(false);
  const [safeDropErrors, setSafeDropErrors] = useState<Record<string, string>>({}), [payoutErrors, setPayoutErrors] = useState<Record<string, string>>({}), [correctionErrors, setCorrectionErrors] = useState<Record<string, string>>({});
  const safePhoto = useEntryPhoto(locationId), payoutPhoto = useEntryPhoto(locationId);
  const [photoRule, setPhotoRule] = useState<{ readonly required: boolean } | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<{ required?: unknown }>(`/api/v1/locations/${locationId}/entry-photo-rule`)
      .then((value) => { if (live) setPhotoRule({ required: value.required === true }); }, () => undefined);
    return () => { live = false; };
  }, [locationId]);
  const [safeDropRead, setSafeDropRead] = useState<{ recordId: string; phase: "loading" | "failed" } | null>(null);
  const [clock, setClock] = useState(Date.parse(evaluatedAt));
  const detailPanel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const refreshClock = () => setClock(Date.now());
    const deadline = selection?.record.correction_deadline_at ?? selection?.record.editable_until;
    const expiry = typeof deadline === 'string' ? window.setTimeout(refreshClock, Math.max(0, Math.min(2_147_483_647, Date.parse(deadline) - Date.now()))) : undefined;
    const interval = window.setInterval(refreshClock, 30_000);
    window.addEventListener('focus', refreshClock);
    return () => { window.clearTimeout(expiry); window.clearInterval(interval); window.removeEventListener('focus', refreshClock); };
  }, [selection]);
  const [newPayoutVersion, setNewPayoutVersion] = useState(0);
  const [search, setSearch] = useState(''), [ownOnly, setOwnOnly] = useState(false);
  const commandPending = useRef(false);
  const [pncQuestion, setPncQuestion] = useState<{ readonly record: ApiRecord; readonly body: ApiRecord } | null>(null);
  const generation = useRef(0);
  const listGeneration = useRef<Record<ListKind, number>>({ "safe-drops": 0, payouts: 0, vendors: 0 });
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const peopleDiscovery=useDiscovery(`${endpoint}/discovery`,"person",25,canUsePayroll);
  const people=peopleDiscovery.items;
  const defaultOccurrence=formatInstantForLocationInput(evaluatedAt,timezone);
  const authorLabel=(record:ApiRecord)=>String(record.original_author_id) === membershipId ? "You" : people.find(person=>String(person.membership_id)===String(record.original_author_id))?.label?.toString()??(record.original_author_id?"Authorized member":"Not available");

  function occurrenceInstant(value:string, record?: ApiRecord):string {
    if (record) return editedWorkInstant(value, record.occurred_at, timezone);
    const resolved=locationLocalDateTimeToInstant(value,timezone);
    if(resolved.ok){
      if(!businessDateForLocationLocal(value,businessDayCutoff))throw new Error("Enter an occurrence time within the supported date and time bounds.");
      return resolved.instant;
    }
    if(resolved.reason==="nonexistent")throw new Error(`That local time does not exist in ${timezone} because of the daylight-saving transition.`);
    if(resolved.reason==="ambiguous")throw new Error(`That local time occurs twice in ${timezone}. Choose an unambiguous occurrence time.`);
    if(resolved.reason==="timezone")throw new Error("The selected location timezone is invalid. Refresh before recording operations.");
    throw new Error("Enter a valid occurrence date and time.");
  }

  // Lists refresh by themselves when the page comes back into view and every minute, so entries made
  // by others (an employee on shift) show up without a manual refresh.
  const refreshLists = useRef<() => void>(() => undefined);
  useEffect(() => {
    refreshLists.current = () => {
      if (!canView || commandPending.current) return;
      void loadList("safe-drops", "replace"); void loadList("payouts", "replace");
    };
  });
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible") refreshLists.current(); };
    const timer = window.setInterval(tick, 60_000);
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, []);
  const photoRequired = isEmployee && photoRule?.required === true;
  /** A photo is required for employees where the location rule is on; a chosen photo must finish its check first. */
  function photoIssue(status: string, ready: boolean): string {
    if (status === "uploading" || status === "checking") return "The photo is still uploading. Try saving again in a moment.";
    if (status === "failed") return "This photo was not accepted. Take another one or remove it.";
    if (photoRequired && !ready) return "Add a photo of the receipt or drop slip before saving.";
    return "";
  }
  /** Waits for a photo that is still uploading, showing that the entry will save once it is ready. */
  async function waitForPhoto(entry: { readonly photo: EntryPhoto; readonly settled: () => Promise<EntryPhoto> },
    showErrors: (errors: Record<string, string>) => void): Promise<EntryPhoto> {
    if (entry.photo.status !== "uploading" && entry.photo.status !== "checking") return entry.photo;
    showErrors({});
    setStatus({ tone: "idle", message: "Saving as soon as the photo has uploaded…" });
    commandPending.current = true; setBusy(true);
    try { return await entry.settled(); } finally { commandPending.current = false; setBusy(false); }
  }
  /** Checks the amount and occurrence time of a new entry and says what is wrong beside each field. */
  function entryProblems(amountText: string, occurredText: string, record?: ApiRecord): { readonly errors: Record<string, string>; readonly occurred: string | null } {
    const errors: Record<string, string> = {};
    let occurred: string | null = null;
    if (!moneyMinorUnits(amountText)) errors.amount = "Enter a valid amount, like 25.00.";
    try { occurred = occurrenceInstant(occurredText, record); } catch (error) { errors.occurred_at = error instanceof Error ? error.message : "Enter a valid date and time."; }
    return { errors, occurred };
  }

  const pageSetter = (kind: ListKind) => kind === "safe-drops" ? setSafeDropPage : kind === "payouts" ? setPayoutPage : setVendorPage;
  const itemSetter = (kind: ListKind) => kind === "safe-drops" ? setSafeDrops : kind === "payouts" ? setPayouts : setVendors;
  const pageState = (kind: ListKind) => kind === "safe-drops" ? safeDropPage : kind === "payouts" ? payoutPage : vendorPage;
  const pageLabel = (kind: ListKind) => kind === "safe-drops" ? "Safe Drop" : kind === "payouts" ? "Payout" : "Vendor";
  const listPath = (kind: ListKind, cursor?: string) => {
    const params = new URLSearchParams({ limit: String(OPERATIONS_PAGE_LIMIT) });
    if (kind !== "vendors") {
      params.set("business_date", businessDate);
      params.set("status", kind === "safe-drops" ? safeDropStatus : payoutStatus);
    }
    if (cursor) params.set("cursor", cursor);
    return `${endpoint}/${kind}?${params.toString()}`;
  };

  async function loadList(kind: ListKind, mode: "replace" | "append") {
    const state = pageState(kind);
    if (mode === "append" && (state.loading || !state.nextCursor)) return;
    const cursor = mode === "append" ? state.nextCursor : null;
    const current = ++listGeneration.current[kind], setPage = pageSetter(kind), setItems = itemSetter(kind);
    setPage((value) => ({ ...value, loading: true, error: "" }));
    try {
      const page = await apiGet<PageResult>(listPath(kind, cursor ?? undefined));
      if (current !== listGeneration.current[kind]) return;
      const nextCursor = typeof page.next_cursor === "string" && page.next_cursor ? page.next_cursor : null;
      setItems((items) => mode === "append" ? mergeRecords(items, page.items ?? []) : page.items ?? []);
      if (kind === "safe-drops") setSafeTotals((page.safe_drop_totals as ApiRecord | undefined) ?? null);
      setPage({ nextCursor, loading: false, error: "" });
      setStatus(idleState);
    } catch (error) {
      if (current !== listGeneration.current[kind]) return;
      deny(error);
      const message = error instanceof Error ? error.message : `${pageLabel(kind)} records could not be loaded.`;
      setPage((value) => ({ ...value, loading: false, error: mode === "append" ? `${message} Refresh ${pageLabel(kind).toLowerCase()} records before continuing.` : message }));
      if (mode === "replace") setStatus({ tone: "error", message });
    }
  }
  // The payout vendor list is complete before anyone picks: keep loading pages (A–Z search happens on the full list).
  useEffect(() => {
    if (!vendorPage.nextCursor || vendorPage.loading || vendorPage.error) return;
    const handle = window.setTimeout(() => void loadList("vendors", "append"), 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- loadList reads the current page state on every render
  }, [vendorPage.nextCursor, vendorPage.loading, vendorPage.error]);
  async function load(preserveDetail = false) {
    detailGeneration.current++;
    if (preserveDetail && selection?.kind === "safe-drop" && safeDropRead?.recordId === String(selection.record.id)) {
      setSafeDropRead({ recordId: safeDropRead.recordId, phase: "failed" });
    }
    if (!preserveDetail) { setSafeDropRead(null); setSelection(null); setRevisions([]); }
    if (!canView) {
      setSafeDrops([]); setPayouts([]); setVendors([]); setSafeTotals(null);
      setStatus({ tone: "idle", message: accessMessage });
      return;
    }
    const current = ++generation.current;
    const kinds = ["safe-drops", "payouts", "vendors"] as const;

    setStatus({ tone: "idle", message: "Loading operations records..." });

    for (const kind of kinds) {
      listGeneration.current[kind] += 1;
    }

    setSafeDropPage({ ...initialPageState, loading: true });
    setPayoutPage({ ...initialPageState, loading: true });
    setVendorPage({ ...initialPageState, loading: true });

    const results = await Promise.allSettled(
      kinds.map((kind) => apiGet<PageResult>(listPath(kind)))
    );

    if (current !== generation.current) return;

    if(results.some(result=>result.status==="rejected"&&deny(result.reason)))return;
    let successCount = 0;

    results.forEach((result, index) => {
      const kind = kinds[index];
      if (kind === undefined) return;

      const setPage = pageSetter(kind);
      const setItems = itemSetter(kind);

      if (result.status === "fulfilled") {
        successCount += 1;

        const page = result.value;
        const nextCursor =
          typeof page.next_cursor === "string" && page.next_cursor
            ? page.next_cursor
            : null;

        setItems(page.items ?? []);

        if (kind === "safe-drops") {
          setSafeTotals(
            (page.safe_drop_totals as ApiRecord | undefined) ?? null
          );
        }



        setPage({
          nextCursor,
          loading: false,
          error: ""
        });

        return;
      }

            const message =
        result.reason instanceof Error
          ? result.reason.message
          : `${pageLabel(kind)} records could not be loaded.`;

      setItems([]);

      if (kind === "safe-drops") {
        setSafeTotals(null);
      }

      setPage({
        nextCursor: null,
        loading: false,
        error: message
      });
    });

    setStatus(
      successCount === 0
        ? {
            tone: "error",
            message: "Operations records could not be loaded."
          }
        : idleState
    );
  }
  useEffect(() => {
    generation.current += 1;
    const details=detailGeneration,lists=listGeneration;
    const handle = window.setTimeout(() => { setSelection(null); setAttachment(null); void load(); }, 0);
    return () => { generation.current += 1; details.current++; for(const kind of ["safe-drops","payouts","vendors"] as const)lists.current[kind]++; window.clearTimeout(handle); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessDate, endpoint, safeDropStatus, payoutStatus, canView]);

  async function createSafeDrop(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (commandPending.current) return; const formElement = event.currentTarget, form = new FormData(formElement), amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    const problems = entryProblems(String(form.get("amount") ?? ""), String(form.get("occurred_at") ?? ""));
    // Save as soon as a photo that is still uploading is ready, instead of making staff tap again.
    const dropPhoto = await waitForPhoto(safePhoto, setSafeDropErrors);
    const photoProblem = photoIssue(dropPhoto.status, dropPhoto.status === "ready" && dropPhoto.evidenceId !== null);
    if (photoProblem) problems.errors.photo = photoProblem;
    setSafeDropErrors(problems.errors);
    if (problems.occurred === null || !amount || photoProblem) return focusFirstInvalid(formElement, problems.errors);
    const occurred = problems.occurred;
    const category=String(form.get("category"));
    const largeSafeDrop=await confirmLarge(amount,!isEmployee,largeLimit); if(!largeSafeDrop.ok)return setStatus({tone:"error",message:largeSafeDrop.message});
    setBusy(true); commandPending.current = true; const g = generation.current;
    try { await apiSend(`${endpoint}/safe-drops`, "POST", { occurred_at: occurred, shift_assignment_id: null, category, amount: { currency: "USD", minor_units: amount }, pnc_machine_id: null, notes: String(form.get("notes") ?? ""), evidence_ids: dropPhoto.status === "ready" && dropPhoto.evidenceId ? [dropPhoto.evidenceId] : [] }, idempotencyKey("safe-drop"), undefined, undefined, { intent: { kind: "operations.safe-drop", locationId } }); if (g !== generation.current) return; formElement.reset(); safePhoto.clear(); setAttachment(null); await loadList("safe-drops", "replace"); if (g === generation.current) setStatus({ tone: "success", message: "Safe Drop saved." }); }
    catch (error) { if (g !== generation.current) return; deny(error); const named = serverFieldErrors(error); if (Object.keys(named).length > 0) setSafeDropErrors((current) => ({ ...current, ...named })); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Safe Drop was not saved. Your entries remain in the form." }); } finally { commandPending.current = false; setBusy(false); }
  }
  function safeDropBody(form: FormData, record?: ApiRecord) {
    const amount=moneyMinorUnits(String(form.get("amount")??"")),occurred=occurrenceInstant(String(form.get("occurred_at")??""), record);
    if(!amount||!occurred)throw new Error("Enter a valid amount and occurrence time.");
    const category=String(form.get("category"));
    return { occurred_at:occurred,category,amount:{currency:"USD",minor_units:amount},
      pnc_machine_id:null,notes:String(form.get("notes")??""),
      evidence_ids:attachment?[String(attachment.id)]:attachments(record??{}) };
  }
  function payoutBody(form: FormData, record?: ApiRecord) {
    const purpose = String(form.get("purpose")), method = String(form.get("method")), amount = moneyMinorUnits(String(form.get("amount") ?? "")), occurred = occurrenceInstant(String(form.get("occurred_at") ?? ""), record); if (!amount) throw new Error("Enter a valid amount.");
    const body: ApiRecord = { occurred_at: occurred, method, purpose, ...applicablePayoutFields(form), amount: { currency: "USD", minor_units: amount }, notes: String(form.get("notes") ?? ""), evidence_ids: attachment ? [String(attachment.id)] : attachments(record ?? {}) }; if (!record) body.shift_assignment_id = null;
    return body;
  }
  async function createPayout(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (commandPending.current) return; const form = event.currentTarget, g = generation.current; const entered = new FormData(form), problems = entryProblems(String(entered.get("amount") ?? ""), String(entered.get("occurred_at") ?? "")); const paidPhoto = await waitForPhoto(payoutPhoto, setPayoutErrors); const payoutPhotoProblem = photoIssue(paidPhoto.status, paidPhoto.status === "ready" && paidPhoto.evidenceId !== null); if (payoutPhotoProblem) problems.errors.photo = payoutPhotoProblem; setPayoutErrors(problems.errors); if (Object.keys(problems.errors).length > 0) return focusFirstInvalid(form, problems.errors); commandPending.current = true; setBusy(true); try { const payoutForm: ApiRecord={...payoutBody(entered), evidence_ids: paidPhoto.status === "ready" && paidPhoto.evidenceId ? [paidPhoto.evidenceId] : []}; const largePayout=await confirmLarge((payoutForm.amount as {minor_units:string}).minor_units,!isEmployee,largeLimit); if(!largePayout.ok)throw new Error(largePayout.message); if (payoutForm.purpose === "Payroll") { const periodDate = String(entered.get("pay_period_date") ?? ""); if (!periodDate) throw new Error("Pick the pay period this payment is for.");
      await apiSend(`${endpoint}/pay-employee`, "POST", { employee_location_id: String(entered.get("pay_subject_id") ?? ""), period_date: periodDate,
        amount_minor: (payoutForm.amount as { minor_units: string }).minor_units, method: payoutForm.method, check_number: payoutForm.method === "Check" ? (String(entered.get("check_number") ?? "").trim() || null) : null,
        evidence_ids: payoutForm.evidence_ids, occurred_at: payoutForm.occurred_at, notes: String(payoutForm.notes ?? "") || null }, idempotencyKey("pay-employee"), undefined, undefined, { intent: { kind: "operations.payout", locationId } }); }
      else await apiSend(`${endpoint}/payouts`, "POST", payoutForm, idempotencyKey("payout"), undefined, undefined, { intent: { kind: "operations.payout", locationId } }); if (g !== generation.current) return; form.reset(); setNewPayoutVersion(value => value + 1); payoutPhoto.clear(); setAttachment(null); await loadList("payouts", "replace"); if (g === generation.current) setStatus({ tone: "success", message: "Payout saved." }); } catch (error) { if (g !== generation.current) return; deny(error); const named = serverFieldErrors(error); if (Object.keys(named).length > 0) setPayoutErrors((current) => ({ ...current, ...named })); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payout was not saved. Your entries remain in the form." }); } finally { commandPending.current = false; setBusy(false); } }
  async function open(kind: Selection["kind"], item: ApiRecord) { const g=++detailGeneration.current; setSafeDropRead(null); setStatus({ tone: "idle", message: "Loading record detail..." }); try { const base = `${endpoint}/${kind === "payout" ? "payouts" : "safe-drops"}/${String(item.id)}`, record = await apiGet<ApiRecord>(base); const history=record.projection !== "restricted" ? (await apiGet<PageResult>(`${base}/revisions?limit=50`)).items ?? [] : []; if(g!==detailGeneration.current)return;setSelection({ kind, record }); window.requestAnimationFrame(() => detailPanel.current?.focus()); setRevisions(history); setStatus(idleState); } catch (error) { if (g !== detailGeneration.current) return; deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Record detail could not be loaded." }); } }
  // A notice opens its exact entry: ?open=safe_drop:<id> or ?open=payout:<id> (owner, 12 Nov 2026).
  const openedFromLink = useRef(false);
  useEffect(() => {
    if (openedFromLink.current || !canView) return;
    const match = /^(safe_drop|payout):([0-9a-f-]{36})$/u.exec(new URLSearchParams(window.location.search).get("open") ?? "");
    if (match === null) return;
    const timer = window.setTimeout(() => { openedFromLink.current = true; void open(match[1] === "payout" ? "payout" : "safe-drop", { id: match[2] }); }, 0);
    return () => window.clearTimeout(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once for the link the page was opened with
  }, [canView]);
  async function recoverConflict(error:unknown,selected:Selection,g:number) {
    if(!(error instanceof ApiRequestError)||error.status!==409||g!==detailGeneration.current)return;
    const plural=selected.kind==="payout"?"payouts":"safe-drops";
    try{const fresh=await apiGet<ApiRecord>(`${endpoint}/${plural}/${String(selected.record.id)}`);
      const history=fresh.projection!=="restricted"?(await apiGet<PageResult>(`${endpoint}/${plural}/${String(selected.record.id)}/revisions?limit=50`)).items??[]:[];
      await loadList(plural,"replace");
      if(g!==detailGeneration.current)return;setSelection({kind:selected.kind,record:fresh});setRevisions(history);
      setStatus({tone:"error",message:"This record changed. Your editable proposal is retained. Review the current details and capabilities before saving again."});
    }catch(failure){if(g!==detailGeneration.current)return;deny(failure);setStatus({tone:"error",message:"Current record access is unavailable. Reload before continuing."});}
  }
  async function refreshCorrectedSafeDrop(recordId: string, g: number) {
    if (g !== detailGeneration.current) return;
    setSafeDropRead({ recordId, phase: "loading" });
    try {
      const base = `${endpoint}/safe-drops/${recordId}`;
      const record = await apiGet<ApiRecord>(base);
      if (g !== detailGeneration.current) return;
      const history = record.projection !== "restricted"
        ? (await apiGet<PageResult>(`${base}/revisions?limit=50`)).items ?? [] : [];
      if (g !== detailGeneration.current) return;
      setSelection({ kind: "safe-drop", record });
      setRevisions(history);
      setSafeDropRead(null);
      setStatus({ tone: "success", message: "Safe Drop correction saved and prior revisions retained." });
    } catch (error) {
      if (g !== detailGeneration.current) return;
      if (deny(error)) {
        setStatus({ tone: "error", message: "Safe Drop correction saved. Current record access is denied or revoked." });
        return;
      }
      setSafeDropRead({ recordId, phase: "failed" });
      setStatus({ tone: "error", message: "Safe Drop correction saved. Current details and action permissions could not be refreshed. Retry the detail read." });
    }
  }

  async function correct(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!selection||busy||commandPending.current) return; const g=detailGeneration.current,selected=selection; const correctionForm=event.currentTarget,entered=new FormData(correctionForm),problems=entryProblems(String(entered.get("amount")??""),String(entered.get("occurred_at")??""),selected.record);setCorrectionErrors(problems.errors);if(Object.keys(problems.errors).length>0)return focusFirstInvalid(correctionForm,problems.errors); setBusy(true); try { const body:ApiRecord = selected.kind==="payout"?payoutBody(new FormData(event.currentTarget),selected.record):safeDropBody(new FormData(event.currentTarget),selected.record); body.expected_version=asVersion(selected.record); const largeCorrection=await confirmLarge(String((body.amount as {minor_units:string}).minor_units),!isEmployee,largeLimit); if(!largeCorrection.ok)throw new Error(largeCorrection.message);
      // Money changed to PNC asks which day's PNC report it goes on (owner, 19 Dec 2026); that answer saves it.
      if (selected.kind === "safe-drop" && body.category === "PNC Safe" && selected.record.category !== "PNC Safe") { setPncQuestion({ record: { ...selected.record, ...body, category: selected.record.category }, body }); return; }
      const plural=selected.kind==="payout"?"payouts":"safe-drops",key=selected.kind==="payout"?"payout-correction":"safe-drop-correction"; const result=await apiSend<ApiRecord>(`${endpoint}/${plural}/${String(selected.record.id)}/corrections`,"POST",body,idempotencyKey(key), undefined, undefined, intentAt('operations.correction', locationId)); correctionKept.saved(); if(g!==detailGeneration.current)return;const updated=(selected.kind==="payout"?result.payout:result.safe_drop) as ApiRecord;
      if (selected.kind === "safe-drop") {
        const recordId = String(selected.record.id);
        // The command projection confirms the save; only a fresh read confers actions.
        setSelection({ kind: "safe-drop", record: updated });
        setSafeDropRead({ recordId, phase: "loading" });
        setRevisions([]); setAttachment(null);
        await loadList("safe-drops", "replace");
        if (g !== detailGeneration.current) return;
        await refreshCorrectedSafeDrop(recordId, g);
        return;
      }
      await loadList(plural,"replace");if(g!==detailGeneration.current)return;setSelection({kind:selected.kind,record:updated});const history=(await apiGet<PageResult>(`${endpoint}/${plural}/${String(selected.record.id)}/revisions?limit=50`)).items??[];if(g!==detailGeneration.current)return;setRevisions(history);setAttachment(null);setStatus({tone:"success",message:`${selected.kind==="payout"?"Payout":"Safe Drop"} correction saved and prior revisions retained.`}); } catch(error){if(g!==detailGeneration.current)return;deny(error);setStatus({tone:"error",message:error instanceof Error?error.message:"Correction was not saved. Refresh if the record changed."});await recoverConflict(error,selected,g);}finally{setBusy(false);} }
  /** Saves the correction with the PNC day the person chose; the reason when it was refused. */
  async function savePncAnswer(day: string): Promise<string | null> {
    if (pncQuestion === null || selection === null) return "This entry was closed. Open it again.";
    const g = detailGeneration.current, recordId = String(selection.record.id);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/safe-drops/${recordId}/corrections`, "POST", { ...pncQuestion.body, pnc_day: day }, idempotencyKey("safe-drop-correction"), undefined, undefined, intentAt("operations.correction", locationId));
      correctionKept.saved(); setPncQuestion(null);
      if (g !== detailGeneration.current) return null;
      setSelection({ kind: "safe-drop", record: result.safe_drop as ApiRecord }); setSafeDropRead({ recordId, phase: "loading" }); setRevisions([]);
      await loadList("safe-drops", "replace");
      if (g === detailGeneration.current) await refreshCorrectedSafeDrop(recordId, g);
      return null;
    } catch (error) {
      if (g !== detailGeneration.current) return null;
      if (deny(error)) { setPncQuestion(null); return null; }
      if (error instanceof ApiRequestError && error.status === 409) await recoverConflict(error, selection, g);
      return error instanceof Error ? error.message : "The change was not saved. Try again.";
    }
  }
  /** The entry as it is, sent as PNC: the question adds the day. */
  function askPncDay(record: ApiRecord) {
    setPncQuestion({ record, body: { expected_version: asVersion(record), occurred_at: record.occurred_at, category: "PNC Safe", amount: record.amount, pnc_machine_id: null, notes: String(record.notes ?? ""), evidence_ids: attachments(record) } });
  }
  async function cancel(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if(!selection||busy)return;const g=detailGeneration.current,selected=selection,label=selected.kind==="payout"?"Payout":"Safe Drop";const reason=String(new FormData(event.currentTarget).get("reason")??"").trim();if(!reason)return setStatus({tone:"error",message:"A cancellation reason is required."});if(!(await confirm({title:`Cancel this ${label}?`,message:"Its history and evidence will be retained.",confirmLabel:`Cancel ${label}`,cancelLabel:"Keep it",tone:"danger"})).confirmed)return;setBusy(true);try{const recordId=String(selected.record.id),plural=selected.kind==="payout"?"payouts":"safe-drops",key=selected.kind==="payout"?"payout-cancellation":"safe-drop-cancellation",result=await apiSend<ApiRecord>(`${endpoint}/${plural}/${recordId}/cancellation`,"POST",{expected_version:asVersion(selected.record),cancellation_reason:reason},idempotencyKey(key), undefined, undefined, intentAt('operations.cancellation', locationId));await loadList(plural,"replace");if(g!==detailGeneration.current)return;const updated=(selected.kind==="payout"?result.payout:result.safe_drop) as ApiRecord;setSelection({kind:selected.kind,record:updated});const history=(await apiGet<PageResult>(`${endpoint}/${plural}/${recordId}/revisions?limit=50`)).items??[];if(g!==detailGeneration.current)return;setRevisions(history);setStatus({tone:"success",message:`${label} cancelled and retained in history. Use the Cancelled or All filter to reopen it later.`});}catch(error){if(g!==detailGeneration.current)return;deny(error);setStatus({tone:"error",message:error instanceof Error?error.message:`${label} was not cancelled.`});await recoverConflict(error,selected,g);}finally{setBusy(false);} }

  const detailActions = (selected: Selection) => {
    if (selected.kind === "safe-drop" && safeDropRead?.recordId === String(selected.record.id)) {
      return safeDropRead.phase === "loading"
        ? <p role="status">Safe Drop correction saved. Refreshing current details and action permissions…</p>
        : <div><p role="alert">Safe Drop correction saved. Current details and action permissions are unavailable.</p><button className="module-button module-button--secondary" type="button" onClick={() => void refreshCorrectedSafeDrop(String(selected.record.id), ++detailGeneration.current)}>Retry Safe Drop detail</button></div>;
    }
    if (selected.kind === "payout" && selected.record.projection === "restricted") {
      return <p className="module-message module-message--idle">Employee payment details are Private for this account.</p>;
    }
    const ownRecord=String(selected.record.original_author_id??"")===membershipId;
    const deadline=selected.record.correction_deadline_at ?? selected.record.editable_until;
    const stillEditable=typeof deadline==="string" && Date.parse(deadline)>clock;
    const mayCorrect=selected.kind==="safe-drop"?capability(selected.record,"can_correct"):
      canEdit&&(!isEmployee||ownRecord&&stillEditable)&&selected.record.status!=="cancelled";
    const mayCancel=selected.kind==="safe-drop"?capability(selected.record,"can_cancel"):
      canCancel&&(!isEmployee||ownRecord&&stillEditable)&&selected.record.status!=="cancelled";
    const label=selected.kind==="safe-drop"?"Safe Drop":"Payout";
    const askable = selected.kind === "safe-drop" && mayCorrect && pncSafe;
    return <>{askable ? selected.record.category === "PNC Safe"
      ? <div className="pnc-prompt pnc-prompt--quiet"><p>This money is on the PNC report for <strong>{typeof selected.record.pnc_day === "string" ? dayLabel(selected.record.pnc_day) : "the day it was dropped"}</strong>.</p><button type="button" className="module-button module-button--secondary" onClick={() => askPncDay(selected.record)}>Change PNC day</button></div>
      : <div className="pnc-prompt"><div><strong>Did this money go in the PNC safe?</strong><p>Change it to PNC and choose which day’s PNC report it goes on.</p></div><button type="button" className="module-button" onClick={() => askPncDay(selected.record)}>Change to PNC</button></div> : null}
    <div className="module-grid module-grid--two detail-actions"><div>
      {mayCorrect?<form ref={correctionRef} key={String(selected.record.id)} className="module-form" onSubmit={(event)=>void correct(event)}><h3>Correct {label}</h3><KeptNotice session={correctionKept.session} />{selected.kind==="safe-drop"?<SafeDropInputs labels={labels} errors={correctionErrors} pncSafe={pncSafe} record={selected.record} occurrenceValue={workInstantInput(selected.record.occurred_at,timezone)}/>:<PayoutInputs errors={correctionErrors} record={selected.record} occurrenceValue={workInstantInput(selected.record.occurred_at,timezone)} vendors={vendors} vendorPage={vendorPage} onLoadMoreVendors={()=>void loadList("vendors","append")} onRefreshVendors={()=>void loadList("vendors","replace")} people={people} peopleDiscovery={peopleDiscovery} canUsePayroll={canUsePayroll}/>}<button className="module-button" disabled={busy||selected.record.status==="cancelled"}>Save Correction</button><p className="field-note">The original author and server save time remain unchanged. The 36-hour deadline never resets.</p></form>:<p className="module-message module-message--idle">Correction is not available under your current authority or for this record state.</p>}
    </div><div>{mayCancel?<KeptForm kind="operations.cancel-reason" locationId={locationId} record={String(selected.record.id)} label="Cancellation reason" className="module-form" onSubmit={(event)=>void cancel(event)}><h3>Cancel {label}</h3><Field label="Reason"><textarea name="reason" required rows={4}/></Field><button className="module-button module-button--danger" disabled={busy||selected.record.status==="cancelled"}>Cancel {label}</button></KeptForm>:<p className="module-message module-message--idle">Cancellation requires separate current permission and an active record.</p>}<div className="revision-list"><h3>Revision History</h3>{revisions.map((item)=><div className="revision-item" key={String(item.revision_id)}><strong>Revision {String(item.revision_number)} · {asText(item,"transition")}</strong><span>{displayDateTime(item.committed_at)}</span></div>)}</div></div></div></>;
  };

  const records = (title: string, kind: Selection["kind"], items: readonly ApiRecord[], page: PageState, listKind: ListKind, filter: RecordStatus, setFilter: (value: RecordStatus) => void) => {
    const filtered = items.filter(item => (!ownOnly || String(item.original_author_id) === membershipId) && [item.category, typeof item.category === 'string' ? categoryName(labels, item.category) : '', item.purpose, item.status, item.occurred_at, authorLabel(item)].join(' ').toLowerCase().includes(search.toLowerCase()));
    const select = (event: React.MouseEvent<HTMLButtonElement>, item: ApiRecord) => { detailTrigger.current = event.currentTarget; void open(kind, item); };
    return <section className="record-panel"><div className="section-heading-row"><h3>{title}</h3><Field label={title + ' status'}><select value={filter} onChange={event => setFilter(event.target.value as RecordStatus)}><option value="active">Active</option><option value="cancelled">Cancelled</option><option value="all">All</option></select></Field></div>
      {filtered.length ? isEmployee ? <table className="employee-transaction-table"><caption className="sr-only">{title} for {businessDate}</caption><thead><tr><th scope="col">Type / detail</th><th scope="col">Amount</th><th scope="col">Recorded by</th><th scope="col">Occurred</th><th scope="col">Photo</th><th scope="col">Status</th></tr></thead><tbody>{filtered.map(item => <tr key={String(item.id)}><td data-label="Type"><button className="employee-record-open" type="button" onClick={event => select(event, item)}>{kind === 'safe-drop' ? categoryName(labels, asText(item, 'category')) : purposeText(asText(item, 'purpose'))} <span aria-hidden="true">→</span></button></td><td data-label="Amount"><PrivateAmount amount={item.amount} restricted={item.projection === 'restricted'} /></td><td data-label="Recorded by">{authorLabel(item)}</td><td data-label="Occurred">{displayDateTime(item.occurred_at)}</td><td data-label="Photo"><EntryPhotoGallery compact evidenceIds={attachments(item)} canView /></td><td data-label="Status"><span className={'status-pill status-pill--' + (item.status === 'cancelled' ? 'danger' : 'ok')}>{asText(item, 'status', 'active')}</span></td></tr>)}</tbody></table>
        : <div className="record-list">{filtered.map(item => <button className="record-row" type="button" key={String(item.id)} onClick={event => select(event, item)}><span><strong>{kind === 'safe-drop' ? categoryName(labels, asText(item, 'category')) : purposeText(asText(item, 'purpose'))}</strong><small><span className={'status-pill status-pill--' + (item.status === 'cancelled' ? 'danger' : 'ok')}>{asText(item, 'status', 'active')}</span> · {displayDateTime(item.occurred_at)} · {attachments(item).length ? <span className="status-pill status-pill--ok">Photo</span> : <span className="status-pill status-pill--warn">No photo</span>}</small></span><span><PrivateAmount amount={item.amount} restricted={item.projection === 'restricted'} /></span><small className="employee-record-author">{authorLabel(item)}</small></button>)}</div>
        : <p className="empty-inline">{page.loading ? 'Loading records…' : page.error ? 'Records are unavailable. Refresh to retry.' : items.length ? 'No loaded transactions match your search.' : 'No ' + filter + ' records for this date.'}</p>}
      <PaginationControls label={title.toLowerCase()} state={page} onLoadMore={() => void loadList(listKind, 'append')} onRefresh={() => void loadList(listKind, 'replace')} />
    </section>;
  };

  return <div className="module-stack">
    {!dailyBusinessDate && <section className="module-hero"><p className="module-eyebrow">{locationName}</p><h1>Operations</h1><p>Record Safe Drops and payouts, attach source evidence, and review retained payout history. Approval and receipt do not mean reconciliation or payment.</p></section>}
    <div className="module-toolbar">{!dailyBusinessDate && <Field label="Business date"><input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} /></Field>}<button className="module-button module-button--secondary" type="button" ref={refreshTrigger} onClick={() => void load(true)}>Refresh</button></div><Notice state={status} />{accessMessage?<p className="module-message module-message--idle">{accessMessage}</p>:null}{canCreate?<p className="field-note">{isEmployee ? "" : "Published schedules describe working hours and are optional for Operations access. Assignment and permission revocation take effect on the next request."}</p>:null}
    {!dailyBusinessDate&&canView&&lotteryAvailable?<LotteryDays key={locationId+":"+businessDate} locationId={locationId} businessDate={businessDate} timezone={timezone} enabled={lotterySettings.enabled} settingsVersion={lotterySettings.version} canSettings={canLotterySettings} onSettings={setLotterySettings} onDate={setBusinessDate}/>:null}
    {!dailyBusinessDate&&ebtEnabled&&canView?<EbtShifts locationId={locationId} businessDate={businessDate} timezone={timezone}/>:null}{dailyBusinessDate&&ebtEnabled&&canView?<EbtInPayouts locationId={locationId} businessDate={businessDate}/>:null}
    {canCreate?<div className="module-grid module-grid--two"><form id="cash-entry" ref={safeDropForm} className="module-card module-form" onSubmit={(event) => void createSafeDrop(event)}><h2>New Safe Drop</h2><KeptNotice session={safeDropSession} /><p className="field-note">{labels.reg_safe} and {labels.pnc_safe} record separate safe deposits. {labels.liquid_cash} is cash retained outside the safes. Times use {timezone}.</p><Field label="Category"><select name="category"><option value="Reg Safe">{labels.reg_safe}</option><option value="Liquid Cash">{labels.liquid_cash}</option>{pncSafe?<option value="PNC Safe">{labels.pnc_safe}</option>:null}</select></Field><Field label="Amount" error={safeDropErrors.amount}><input name="amount" inputMode="decimal" required/></Field><Field label="Occurred at" error={safeDropErrors.occurred_at}><input name="occurred_at" type="datetime-local" required defaultValue={defaultOccurrence}/></Field><Field label="Notes"><textarea name="notes" rows={3}/></Field><EntryPhotoField label="Photo of the drop slip" required={photoRequired} error={safeDropErrors.photo} photo={safePhoto.photo} onChoose={(file) => { setSafeDropErrors((current) => ({ ...current, photo: "" })); void safePhoto.choose(file); }} onClear={safePhoto.clear} /><button className="module-button" disabled={busy}>Save Safe Drop</button></form><form id="new-payout" ref={payoutForm} className="module-card module-form" onSubmit={(event) => void createPayout(event)}><h2>New Payout</h2><KeptNotice session={payoutSession} /><PayoutInputs key={newPayoutVersion} endpoint={endpoint} errors={payoutErrors} occurrenceValue={defaultOccurrence} vendors={vendors} vendorPage={vendorPage} onLoadMoreVendors={() => void loadList("vendors", "append")} onRefreshVendors={() => void loadList("vendors", "replace")} people={people} peopleDiscovery={peopleDiscovery} canUsePayroll={canUsePayroll}/><EntryPhotoField label="Photo of the receipt" required={photoRequired} error={payoutErrors.photo} photo={payoutPhoto.photo} onChoose={(file) => { setPayoutErrors((current) => ({ ...current, photo: "" })); void payoutPhoto.choose(file); }} onClear={payoutPhoto.clear} /><button className="module-button" disabled={busy}>Save Payout</button></form></div>:null}
    <div className="module-grid module-grid--two">{canView?<section className="module-card"><h2>Safe Drop Totals</h2>{safeTotals ? <dl className="metric-list"><div><dt>{labels.pnc_safe}</dt><dd>{displayMoney(safeTotals.pnc_safe)}</dd></div><div><dt>{labels.reg_safe}</dt><dd>{displayMoney(safeTotals.reg_safe)}</dd></div><div><dt>{labels.liquid_cash}</dt><dd>{displayMoney(safeTotals.liquid_cash)}</dd></div><div><dt>Total</dt><dd>{displayMoney(safeTotals.total)}</dd></div></dl> : <p className="empty-inline">{safeDropPage.loading ? "Loading totals…" : safeDropPage.error ? "Safe Drop totals are unavailable." : "No active Safe Drop totals for this date."}</p>}</section>:null}{!isEmployee?<CashSettingsCard locationId={locationId} locationName={locationName}/>:null}</div>

    {canView?<><div className="module-toolbar"><Field label="Search loaded transactions"><input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Type, date or status" /></Field><label className="employee-checkbox"><input type="checkbox" checked={ownOnly} onChange={event => setOwnOnly(event.target.checked)} />Only my entries</label><p className="field-note">Search and own-entry selection filter the loaded rows. Load more to include the next page.</p></div><div className="module-grid module-grid--two employee-transactions">{records("Safe Drops", "safe-drop", safeDrops, safeDropPage, "safe-drops",safeDropStatus,setSafeDropStatus)}{records("Payouts", "payout", payouts, payoutPage, "payouts",payoutStatus,setPayoutStatus)}</div></>:null}
    {selection&&canView ? <section ref={detailPanel} tabIndex={-1} aria-label="Transaction detail" className="module-card record-detail"><div className="section-heading-row"><div><p className="module-eyebrow">Record detail</p><h2>{selection.kind === "payout" ? "Payout" : "Safe Drop"}</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => {detailGeneration.current++;setSelection(null);if(detailTrigger.current?.isConnected)detailTrigger.current.focus();else refreshTrigger.current?.focus();}}>Close</button></div><Detail selection={selection} authorLabel={authorLabel(selection.record)} labels={labels}/>{detailActions(selection)}
      {pncQuestion !== null && selection.kind === "safe-drop" ? <PncDayQuestion locationId={locationId} timezone={timezone} pncName={labels.pnc_safe}
        entry={questionEntry(pncQuestion.record, categoryName(labels, asText(pncQuestion.record, "category")), authorLabel(selection.record))} onChoose={savePncAnswer} onClose={() => setPncQuestion(null)} /> : null}</section> : null}
  </div>;
}
