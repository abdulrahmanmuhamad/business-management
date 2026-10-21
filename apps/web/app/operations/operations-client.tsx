"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ApiRequestError, apiGet, apiSend, displayDateTime, displayMoney, idleState, idempotencyKey, moneyMinorUnits, sha256Hex, today, uploadEvidenceContent, type ApiRecord, type ApiState, type PageResult } from "../module-client-utils";
import { DiscoveryControls, useDiscovery, type DiscoveryController } from "../discovery-client";
import { selectAuthoritativeBusinessDate } from "../../lib/business-date";
import { businessDateForLocationLocal, formatInstantForLocationInput, locationLocalDateTimeToInstant } from "../../lib/location-local-time";

import { LotteryCard } from "./lottery-card";
import { EbtCard } from "./ebt-card";

interface Props { readonly dailyBusinessDate?:string; readonly lotteryAvailable:boolean; readonly lotteryEnabled:boolean; readonly lotterySettingsVersion:number; readonly canLotterySettings:boolean; readonly ebtEnabled:boolean; readonly locationId: string; readonly locationName: string; readonly timezone:string;readonly businessDayCutoff:string;readonly defaultBusinessDate:string;readonly evaluatedAt:string;readonly canView:boolean;readonly canCreate:boolean; readonly canEdit:boolean; readonly canCancel:boolean; readonly canViewEvidence:boolean;readonly canUsePayroll:boolean;readonly isEmployee:boolean;readonly membershipId:string;readonly accessMessage:string }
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

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) { return <label className="form-field"><span>{label}</span>{children}</label>; }
function Notice({ state }: { readonly state: ApiState }) { return state.message ? <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p> : null; }
function Detail({ selection,authorLabel,canViewEvidence }: { readonly selection: Selection;readonly authorLabel:string;readonly canViewEvidence:boolean }) {
  const { kind, record } = selection;
  return <dl className="detail-grid">
    <div><dt>Type</dt><dd>{kind === "safe-drop" ? asText(record, "category") : asText(record, "purpose")}</dd></div>
    <div><dt>Status</dt><dd><span className={`status-pill status-pill--${record.status === "cancelled" ? "danger" : "ok"}`}>{asText(record, "status", "active")}</span></dd></div>
    <div><dt>Amount</dt><dd>{displayMoney(record.amount)}</dd></div>
    <div><dt>Business date</dt><dd>{asText(record, "business_date")}</dd></div>
    <div><dt>Occurred</dt><dd>{displayDateTime(record.occurred_at)}</dd></div>
    <div><dt>Original saved</dt><dd>{displayDateTime(record.created_at)}</dd></div>
    <div><dt>Current revision</dt><dd>{asVersion(record)}</dd></div>
    <div><dt>Recorded by</dt><dd>{authorLabel}</dd></div>
    <div><dt>Method</dt><dd>{kind === "payout" ? asText(record, "method") : "Safe deposit"}</dd></div>
    {record.invoice_number ? <div><dt>Invoice</dt><dd>{asText(record, "invoice_number")}</dd></div> : null}
    {record.check_number ? <div><dt>Check</dt><dd>{asText(record, "check_number")}</dd></div> : null}
    {record.other_name ? <div><dt>Vendor</dt><dd>{asText(record, "other_name")}</dd></div> : null}
    <div className="detail-grid__wide"><dt>Notes</dt><dd>{asText(record, "notes", "None")}</dd></div>
    <div className="detail-grid__wide"><dt>Evidence</dt><dd>{attachments(record).length ? canViewEvidence?attachments(record).map((id,index)=><span key={id}><a className="text-link" href={`/api/v1/evidence/${id}/download`}>Download attachment {index+1}</a>{index<attachments(record).length-1?" · ":null}</span>):`${attachments(record).length} attachment(s) — download not permitted` : "None attached"}</dd></div>
  </dl>;
}
function PayoutInputs({ record, occurrenceValue, vendors, vendorPage, onLoadMoreVendors, onRefreshVendors, people, peopleDiscovery,canUsePayroll }: { readonly record?: ApiRecord; readonly occurrenceValue:string;readonly vendors: readonly ApiRecord[]; readonly vendorPage: PageState; readonly onLoadMoreVendors: () => void; readonly onRefreshVendors: () => void; readonly people: readonly ApiRecord[]; readonly peopleDiscovery: DiscoveryController;readonly canUsePayroll:boolean }) {
  return <>
    <div className="segmented-fields"><Field label="Purpose"><select name="purpose" defaultValue={asText(record ?? {}, "purpose", "Vendor")}><option>Vendor</option>{canUsePayroll?<option disabled={people.length===0}>Payroll</option>:null}<option>Owner Expense</option></select></Field><Field label="Method"><select name="method" defaultValue={asText(record ?? {}, "method", "Cash")}><option>Cash</option><option>Check</option></select></Field></div>
    {canUsePayroll?<><DiscoveryControls controller={peopleDiscovery} label="Search payroll employees" />
    <Field label="Payroll employee"><select name="pay_subject_id" defaultValue={asText(record ?? {}, "pay_subject_id", "")}><option value="">Choose for Payroll</option>{people.map((person)=><option key={String(person.id)} value={String(person.employee_location_id)}>{asText(person,"label")}</option>)}</select></Field></>:null}
    <Field label="Amount"><input name="amount" inputMode="decimal" required defaultValue={record ? displayMoney(record.amount).replace(/[^0-9.]/gu, "") : ""} /></Field>
    <Field label="Occurred at"><input name="occurred_at" type="datetime-local" required defaultValue={occurrenceValue} /></Field>
    <Field label="Permanent vendor"><select name="vendor_id" defaultValue={asText(record ?? {}, "vendor_id", "")}><option value="">Choose a vendor or enter Other</option>{vendors.map((vendor) => <option key={String(vendor.id)} value={String(vendor.id)}>{asText(vendor, "name")}</option>)}</select></Field>
    <PaginationControls label="vendors" state={vendorPage} onLoadMore={onLoadMoreVendors} onRefresh={onRefreshVendors} />
    <Field label="Other vendor name"><input name="other_name" defaultValue={asText(record ?? {}, "other_name", "")} /></Field>
    <Field label="Invoice number"><input name="invoice_number" defaultValue={asText(record ?? {}, "invoice_number", "")} /></Field>
    <Field label="Check number"><input name="check_number" defaultValue={asText(record ?? {}, "check_number", "")} /></Field>
    <Field label="Notes"><textarea name="notes" rows={3} defaultValue={asText(record ?? {}, "notes", "")} /></Field>
  </>;
}

function SafeDropInputs({ record, occurrenceValue }: {
  readonly record?: ApiRecord;
  readonly occurrenceValue: string;
}) {
  return <>
    <Field label="Category"><select name="category" defaultValue={asText(record ?? {}, "category", "Reg Safe")}><option>Reg Safe</option><option>Liquid Cash</option><option>PNC Safe</option></select></Field>

    <Field label="Amount"><input name="amount" inputMode="decimal" required defaultValue={record ? displayMoney(record.amount).replace(/[^0-9.]/gu, "") : ""} /></Field>
    <Field label="Occurred at"><input name="occurred_at" type="datetime-local" required defaultValue={occurrenceValue} /></Field>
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

export function OperationsClient({ dailyBusinessDate,lotteryAvailable,lotteryEnabled,lotterySettingsVersion,canLotterySettings,ebtEnabled, locationId, locationName,timezone,businessDayCutoff,defaultBusinessDate,evaluatedAt,canView:initialCanView,canCreate:initialCanCreate,canEdit:initialCanEdit,canCancel:initialCanCancel,canViewEvidence,canUsePayroll,isEmployee,membershipId,accessMessage }: Props) {
  const [denied, setDenied] = useState(false);
  const canView=initialCanView&&!denied, canCreate=initialCanCreate&&!denied, canEdit=initialCanEdit&&!denied, canCancel=initialCanCancel&&!denied;
  const detailGeneration=useRef(0);
  const detailTrigger=useRef<HTMLButtonElement|null>(null), refreshTrigger=useRef<HTMLButtonElement|null>(null);
  function deny(error:unknown) {
    if (!(error instanceof ApiRequestError) || ![401,403,404].includes(error.status)) return false;
    generation.current++; detailGeneration.current++;
    for (const kind of ["safe-drops","payouts","vendors"] as const) listGeneration.current[kind]++;
    setDenied(true);setSelection(null);setAttachment(null);setRevisions([]);setSafeDrops([]);setPayouts([]);setVendors([]);setSafeTotals(null);
    return true;
  }
  const [lotterySettings,setLotterySettings]=useState({enabled:lotteryEnabled,version:lotterySettingsVersion});
  const [localDate, setBusinessDate] = useState(selectAuthoritativeBusinessDate(defaultBusinessDate,today()));
  const businessDate = dailyBusinessDate ?? localDate;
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
  const [revisions, setRevisions] = useState<readonly ApiRecord[]>([]), [status, setStatus] = useState<ApiState>(idleState), [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const listGeneration = useRef<Record<ListKind, number>>({ "safe-drops": 0, payouts: 0, vendors: 0 });
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const peopleDiscovery=useDiscovery(`${endpoint}/discovery`,"person",25,canUsePayroll);
  const people=peopleDiscovery.items;
  const defaultOccurrence=formatInstantForLocationInput(evaluatedAt,timezone);
  const authorLabel=(record:ApiRecord)=>people.find(person=>String(person.membership_id)===String(record.original_author_id))?.label?.toString()??(record.original_author_id?"Authorized member":"Not available");

  function occurrenceInstant(value:string):string {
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
  async function load() {
    detailGeneration.current++;
    setSelection(null);
    setRevisions([]);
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

  async function upload(event: FormEvent<HTMLFormElement>) {
    const g=generation.current;
    event.preventDefault(); const file = new FormData(event.currentTarget).get("file"); if (!(file instanceof File) || !file.size) return setStatus({ tone: "error", message: "Choose a supporting file." }); setBusy(true);
    try { const item = await apiSend<ApiRecord>(`${endpoint}/evidence`, "POST", { filename: file.name, media_type: file.type || "application/pdf", byte_size: file.size, sha256: await sha256Hex(file), purpose: "entry_attachment" }, idempotencyKey("operations-evidence")); await uploadEvidenceContent(`/api/v1/evidence/${String(item.id)}/content`, file, idempotencyKey("operations-evidence-content")); if(g!==generation.current)return;setAttachment(item); setStatus({ tone: "success", message: "Attachment uploaded. Check verification before linking it to a record." }); }
    catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Attachment upload failed." }); } finally { setBusy(false); }
  }
  async function refreshAttachment() {
    if(!attachment)return;const g=generation.current;
    try{const verified=await apiGet<ApiRecord>(`/api/v1/evidence/${String(attachment.id)}`);if(g===generation.current)setAttachment(verified);}
    catch(error){deny(error);setStatus({tone:"error",message:"Attachment verification is unavailable. Retry explicitly before saving."});}
  }
  async function createSafeDrop(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const formElement = event.currentTarget, form = new FormData(formElement), amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    let occurred:string;
    try{occurred=occurrenceInstant(String(form.get("occurred_at")??""));}catch(error){return setStatus({tone:"error",message:error instanceof Error?error.message:"Enter a valid occurrence date and time."});}
    if (!amount) return setStatus({ tone: "error", message: "Enter a valid amount." });
    const category=String(form.get("category"));
    setBusy(true);
    try { await apiSend(`${endpoint}/safe-drops`, "POST", { occurred_at: occurred, shift_assignment_id: null, category, amount: { currency: "USD", minor_units: amount }, pnc_machine_id: null, notes: String(form.get("notes") ?? ""), evidence_ids: attachment ? [String(attachment.id)] : [] }, idempotencyKey("safe-drop")); formElement.reset(); setAttachment(null); await loadList("safe-drops", "replace"); setStatus({ tone: "success", message: "Safe Drop saved." }); }
    catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Safe Drop was not saved. Your entries remain in the form." }); } finally { setBusy(false); }
  }
  function safeDropBody(form: FormData, record?: ApiRecord) {
    const amount=moneyMinorUnits(String(form.get("amount")??"")),occurred=occurrenceInstant(String(form.get("occurred_at")??""));
    if(!amount||!occurred)throw new Error("Enter a valid amount and occurrence time.");
    const category=String(form.get("category"));
    return { occurred_at:occurred,category,amount:{currency:"USD",minor_units:amount},
      pnc_machine_id:null,notes:String(form.get("notes")??""),
      evidence_ids:attachment?[String(attachment.id)]:attachments(record??{}) };
  }
  function payoutBody(form: FormData, record?: ApiRecord) {
    const purpose = String(form.get("purpose")), method = String(form.get("method")), amount = moneyMinorUnits(String(form.get("amount") ?? "")), occurred = occurrenceInstant(String(form.get("occurred_at") ?? "")); if (!amount) throw new Error("Enter a valid amount.");
    const body: ApiRecord = { occurred_at: occurred, method, purpose, amount: { currency: "USD", minor_units: amount }, notes: String(form.get("notes") ?? ""), evidence_ids: attachment ? [String(attachment.id)] : attachments(record ?? {}) }; if (!record) body.shift_assignment_id = null;
    if (method === "Check") body.check_number = String(form.get("check_number") ?? "").trim() || undefined;
    if (purpose === "Vendor") { body.invoice_number = String(form.get("invoice_number") ?? "").trim(); const vendor = String(form.get("vendor_id") ?? ""), other = String(form.get("other_name") ?? "").trim(); if (vendor) body.vendor_id = vendor; else body.other_name = other; }
    if (purpose === "Payroll") body.pay_subject_id=String(form.get("pay_subject_id")??"");
    return body;
  }
  async function createPayout(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const form = event.currentTarget; setBusy(true); try { await apiSend(`${endpoint}/payouts`, "POST", payoutBody(new FormData(form)), idempotencyKey("payout")); form.reset(); setAttachment(null); await loadList("payouts", "replace"); setStatus({ tone: "success", message: "Payout saved." }); } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payout was not saved. Your entries remain in the form." }); } finally { setBusy(false); } }
  async function createVendor(event: FormEvent<HTMLFormElement>) { event.preventDefault(); const form = event.currentTarget, name = String(new FormData(form).get("name") ?? "").trim(); if (!name) return setStatus({ tone: "error", message: "Vendor name is required." }); setBusy(true); try { await apiSend(`${endpoint}/vendors`, "POST", { name, location_ids: [locationId] }, idempotencyKey("vendor")); form.reset(); await load(); setStatus({ tone: "success", message: "Vendor saved." }); } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Vendor was not saved." }); } finally { setBusy(false); } }
  async function open(kind: Selection["kind"], item: ApiRecord) { const g=++detailGeneration.current; setStatus({ tone: "idle", message: "Loading record detail..." }); try { const base = `${endpoint}/${kind === "payout" ? "payouts" : "safe-drops"}/${String(item.id)}`, record = await apiGet<ApiRecord>(base); const history=record.projection !== "restricted" ? (await apiGet<PageResult>(`${base}/revisions?limit=50`)).items ?? [] : []; if(g!==detailGeneration.current)return;setSelection({ kind, record });setRevisions(history); setStatus(idleState); } catch (error) { deny(error); setStatus({ tone: "error", message: error instanceof Error ? error.message : "Record detail could not be loaded." }); } }
  async function recoverConflict(error:unknown,selected:Selection,g:number) {
    if(!(error instanceof ApiRequestError)||error.status!==409||g!==detailGeneration.current)return;
    const plural=selected.kind==="payout"?"payouts":"safe-drops";
    try{const fresh=await apiGet<ApiRecord>(`${endpoint}/${plural}/${String(selected.record.id)}`);
      const history=fresh.projection!=="restricted"?(await apiGet<PageResult>(`${endpoint}/${plural}/${String(selected.record.id)}/revisions?limit=50`)).items??[]:[];
      await loadList(plural,"replace");
      if(g!==detailGeneration.current)return;setSelection({kind:selected.kind,record:fresh});setRevisions(history);
      setStatus({tone:"error",message:"This record changed. Your editable proposal is retained. Review the current details and capabilities before saving again."});
    }catch(failure){deny(failure);setStatus({tone:"error",message:"Current record access is unavailable. Reload before continuing."});}
  }
  async function correct(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if (!selection||busy) return; const g=detailGeneration.current,selected=selection; setBusy(true); try { const body:ApiRecord = selected.kind==="payout"?payoutBody(new FormData(event.currentTarget),selected.record):safeDropBody(new FormData(event.currentTarget),selected.record); body.expected_version=asVersion(selected.record); const plural=selected.kind==="payout"?"payouts":"safe-drops",key=selected.kind==="payout"?"payout-correction":"safe-drop-correction"; const result=await apiSend<ApiRecord>(`${endpoint}/${plural}/${String(selected.record.id)}/corrections`,"POST",body,idempotencyKey(key)); if(g!==detailGeneration.current)return;const updated=(selected.kind==="payout"?result.payout:result.safe_drop) as ApiRecord; await loadList(plural,"replace");if(g!==detailGeneration.current)return;setSelection({kind:selected.kind,record:updated});const history=(await apiGet<PageResult>(`${endpoint}/${plural}/${String(selected.record.id)}/revisions?limit=50`)).items??[];if(g!==detailGeneration.current)return;setRevisions(history);setAttachment(null);setStatus({tone:"success",message:`${selected.kind==="payout"?"Payout":"Safe Drop"} correction saved and prior revisions retained.`}); } catch(error){deny(error);setStatus({tone:"error",message:error instanceof Error?error.message:"Correction was not saved. Refresh if the record changed."});await recoverConflict(error,selected,g);}finally{setBusy(false);} }
  async function cancel(event: FormEvent<HTMLFormElement>) { event.preventDefault(); if(!selection||busy)return;const g=detailGeneration.current,selected=selection,label=selected.kind==="payout"?"Payout":"Safe Drop";if(!window.confirm(`Cancel this ${label}? Its history and evidence will be retained.`))return;const reason=String(new FormData(event.currentTarget).get("reason")??"").trim();if(!reason)return setStatus({tone:"error",message:"A cancellation reason is required."});setBusy(true);try{const recordId=String(selected.record.id),plural=selected.kind==="payout"?"payouts":"safe-drops",key=selected.kind==="payout"?"payout-cancellation":"safe-drop-cancellation",result=await apiSend<ApiRecord>(`${endpoint}/${plural}/${recordId}/cancellation`,"POST",{expected_version:asVersion(selected.record),cancellation_reason:reason},idempotencyKey(key));await loadList(plural,"replace");if(g!==detailGeneration.current)return;const updated=(selected.kind==="payout"?result.payout:result.safe_drop) as ApiRecord;setSelection({kind:selected.kind,record:updated});const history=(await apiGet<PageResult>(`${endpoint}/${plural}/${recordId}/revisions?limit=50`)).items??[];if(g!==detailGeneration.current)return;setRevisions(history);setStatus({tone:"success",message:`${label} cancelled and retained in history. Use the Cancelled or All filter to reopen it later.`});}catch(error){deny(error);setStatus({tone:"error",message:error instanceof Error?error.message:`${label} was not cancelled.`});await recoverConflict(error,selected,g);}finally{setBusy(false);} }

  const detailActions = (selected: Selection) => {
    if (selected.kind === "payout" && selected.record.projection === "restricted") {
      return <p className="module-message module-message--idle">Payroll details are restricted for this account.</p>;
    }
    const ownRecord=String(selected.record.original_author_id??"")===membershipId;
    const stillEditable=typeof selected.record.editable_until!=="string"||Date.parse(selected.record.editable_until)>Date.parse(evaluatedAt);
    const mayCorrect=selected.kind==="safe-drop"?capability(selected.record,"can_correct"):
      canEdit&&(!isEmployee||ownRecord&&stillEditable)&&selected.record.status!=="cancelled";
    const mayCancel=selected.kind==="safe-drop"?capability(selected.record,"can_cancel"):
      canCancel&&(!isEmployee||ownRecord)&&selected.record.status!=="cancelled";
    const label=selected.kind==="safe-drop"?"Safe Drop":"Payout";
    return <div className="module-grid module-grid--two detail-actions"><div>
      {mayCorrect?<form className="module-form" onSubmit={(event)=>void correct(event)}><h3>Correct {label}</h3>{selected.kind==="safe-drop"?<SafeDropInputs record={selected.record} occurrenceValue={formatInstantForLocationInput(asText(selected.record,"occurred_at",""),timezone)}/>:<PayoutInputs record={selected.record} occurrenceValue={formatInstantForLocationInput(asText(selected.record,"occurred_at",""),timezone)} vendors={vendors} vendorPage={vendorPage} onLoadMoreVendors={()=>void loadList("vendors","append")} onRefreshVendors={()=>void loadList("vendors","replace")} people={people} peopleDiscovery={peopleDiscovery} canUsePayroll={canUsePayroll}/>}<button className="module-button" disabled={busy||selected.record.status==="cancelled"}>Save Correction</button><p className="field-note">The original author and server save time remain unchanged. The 36-hour deadline never resets.</p></form>:<p className="module-message module-message--idle">Correction is not available under your current authority or for this record state.</p>}
    </div><div>{mayCancel?<form className="module-form" onSubmit={(event)=>void cancel(event)}><h3>Cancel {label}</h3><Field label="Reason"><textarea name="reason" required rows={4}/></Field><button className="module-button module-button--danger" disabled={busy||selected.record.status==="cancelled"}>Cancel {label}</button></form>:<p className="module-message module-message--idle">Cancellation requires separate current permission and an active record.</p>}<div className="revision-list"><h3>Revision History</h3>{revisions.map((item)=><div className="revision-item" key={String(item.revision_id)}><strong>Revision {String(item.revision_number)} · {asText(item,"transition")}</strong><span>{displayDateTime(item.committed_at)}</span></div>)}</div></div></div>;
  };

  const records = (title: string, kind: Selection["kind"], items: readonly ApiRecord[], page: PageState, listKind: ListKind,filter:RecordStatus,setFilter:(value:RecordStatus)=>void) => <section className="record-panel"><div className="section-heading-row"><h3>{title}</h3><Field label={`${title} status`}><select value={filter} onChange={(event)=>setFilter(event.target.value as RecordStatus)}><option value="active">Active</option><option value="cancelled">Cancelled</option><option value="all">All</option></select></Field></div>{items.length ? <div className="record-list">{items.map((item) => <button className="record-row" type="button" key={String(item.id)} onClick={event => {detailTrigger.current=event.currentTarget;void open(kind, item);}}><span><strong>{asText(item, kind === "safe-drop" ? "category" : "purpose")}</strong><small><span className={`status-pill status-pill--${item.status === "cancelled" ? "danger" : "ok"}`}>{asText(item,"status","active")}</span> · {displayDateTime(item.occurred_at)}</small></span><span>{displayMoney(item.amount)}</span></button>)}</div> : <p className="empty-inline">{page.loading ? "Loading records…" : page.error ? "Records are unavailable. Refresh to retry." : `No ${filter} records for this date.`}</p>}<PaginationControls label={title.toLowerCase()} state={page} onLoadMore={() => void loadList(listKind, "append")} onRefresh={() => void loadList(listKind, "replace")} /></section>;
  return <div className="module-stack">
    {!dailyBusinessDate && <section className="module-hero"><p className="module-eyebrow">{locationName}</p><h1>Operations</h1><p>Record Safe Drops and payouts, attach source evidence, and review retained payout history. Approval and receipt do not mean reconciliation or payment.</p></section>}
    <div className="module-toolbar">{!dailyBusinessDate && <Field label="Business date"><input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} /></Field>}<button className="module-button module-button--secondary" type="button" ref={refreshTrigger} onClick={() => void load()}>Refresh</button></div><Notice state={status} />{accessMessage?<p className="module-message module-message--idle">{accessMessage}</p>:null}{canCreate?<p className="field-note">Published schedules describe working hours and are optional for Operations access. Assignment and permission revocation take effect on the next request.</p>:null}
    {!dailyBusinessDate&&canView&&lotteryAvailable?<LotteryCard key={locationId+":"+businessDate} locationId={locationId} businessDate={businessDate} enabled={lotterySettings.enabled} settingsVersion={lotterySettings.version} canSettings={canLotterySettings} onSettings={setLotterySettings}/>:null}
    {!dailyBusinessDate&&ebtEnabled&&canView?<EbtCard locationId={locationId} businessDate={businessDate}/>:null}
    {canViewEvidence&&canCreate?<form className="module-card module-form module-form--inline" onSubmit={(event) => void upload(event)}><h2>Supporting Evidence</h2><Field label="Receipt, invoice, or supporting file"><input name="file" type="file" accept="application/pdf,image/jpeg,image/png,text/csv" /></Field><button className="module-button module-button--secondary" disabled={busy}>Upload</button>{attachment ? <p className="field-note">Attachment status: {String(attachment.status ?? "processing")}. <button type="button" className="module-button module-button--secondary" onClick={() => void refreshAttachment()}>Check attachment verification</button></p> : null}</form>:null}
    {canCreate?<div className="module-grid module-grid--two"><form className="module-card module-form" onSubmit={(event) => void createSafeDrop(event)}><h2>New Safe Drop</h2><Field label="Category"><select name="category"><option>Reg Safe</option><option>Liquid Cash</option><option>PNC Safe</option></select></Field><Field label="Amount"><input name="amount" inputMode="decimal" required/></Field><Field label="Occurred at"><input name="occurred_at" type="datetime-local" required defaultValue={defaultOccurrence}/></Field><Field label="Notes"><textarea name="notes" rows={3}/></Field><button className="module-button" disabled={busy || !!attachment && attachment.status !== "clean"}>Save Safe Drop</button></form><form className="module-card module-form" onSubmit={(event) => void createPayout(event)}><h2>New Payout</h2><PayoutInputs occurrenceValue={defaultOccurrence} vendors={vendors} vendorPage={vendorPage} onLoadMoreVendors={() => void loadList("vendors", "append")} onRefreshVendors={() => void loadList("vendors", "replace")} people={people} peopleDiscovery={peopleDiscovery} canUsePayroll={canUsePayroll}/><button className="module-button" disabled={busy || !!attachment && attachment.status !== "clean"}>Save Payout</button></form></div>:null}
    <div className="module-grid module-grid--two">{canCreate?<form className="module-card module-form" onSubmit={(event) => void createVendor(event)}><h2>New Vendor</h2><Field label="Vendor name"><input name="name" required/></Field><button className="module-button module-button--secondary" disabled={busy}>Add Vendor</button></form>:null}{canView?<section className="module-card"><h2>Safe Drop Totals</h2>{safeTotals ? <dl className="metric-list"><div><dt>PNC Safe</dt><dd>{displayMoney(safeTotals.pnc_safe)}</dd></div><div><dt>Reg Safe</dt><dd>{displayMoney(safeTotals.reg_safe)}</dd></div><div><dt>Liquid Cash</dt><dd>{displayMoney(safeTotals.liquid_cash)}</dd></div><div><dt>Total</dt><dd>{displayMoney(safeTotals.total)}</dd></div></dl> : <p className="empty-inline">{safeDropPage.loading ? "Loading totals…" : safeDropPage.error ? "Safe Drop totals are unavailable." : "No active Safe Drop totals for this date."}</p>}</section>:null}</div>
    {canView?<div className="module-grid module-grid--two">{records("Safe Drops", "safe-drop", safeDrops, safeDropPage, "safe-drops",safeDropStatus,setSafeDropStatus)}{records("Payouts", "payout", payouts, payoutPage, "payouts",payoutStatus,setPayoutStatus)}</div>:null}
    {selection&&canView ? <section className="module-card record-detail"><div className="section-heading-row"><div><p className="module-eyebrow">Record detail</p><h2>{selection.kind === "payout" ? "Payout" : "Safe Drop"}</h2></div><button className="module-button module-button--secondary" type="button" onClick={() => {detailGeneration.current++;setSelection(null);if(detailTrigger.current?.isConnected)detailTrigger.current.focus();else refreshTrigger.current?.focus();}}>Close</button></div><Detail selection={selection} authorLabel={authorLabel(selection.record)} canViewEvidence={canViewEvidence}/>{detailActions(selection)}</section> : null}
  </div>;
}
