"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  apiGet,
  apiSend,
  displayDateTime,
  idleState,
  idempotencyKey,
  moneyMinorUnits,
  sha256Hex,
  shortId,
  today,
  uploadEvidenceContent,
  type ApiRecord,
  type ApiState,
  type PageResult
} from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";

interface PosClientProps {
  readonly locationId: string;
  readonly locationName: string;
  readonly capabilities: PosCapabilities;
}

export interface PosCapabilities {
  readonly canUploadEvidence: boolean;
  readonly canSubmitResponsible: boolean;
  readonly canOverrideReport: boolean;
  readonly canReplaceReport: boolean;
  readonly canDiscoverReports: boolean;
  readonly canRecordSales: boolean;
  readonly canDiscoverCategories: boolean;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function PosClient({ locationId, locationName, capabilities }: PosClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [evidence, setEvidence] = useState<ApiRecord | null>(null);
  const [report, setReport] = useState<ApiRecord | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const reportDiscovery=useDiscovery(`${endpoint}/discovery`,"pos_report",25,capabilities.canDiscoverReports);
  const categoryDiscovery=useDiscovery(`${endpoint}/discovery`,"sales_category",25,capabilities.canDiscoverCategories);
  const reports=reportDiscovery.items,categories=categoryDiscovery.items;

  async function loadAssignments() {
    setReport(null);setEvidence(null);
    try {
      const page = capabilities.canSubmitResponsible
        ? await apiGet<PageResult>(`${endpoint}/assignments?limit=100`)
        : { items: [] };
      setAssignments(page.items ?? []);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Assignments could not be loaded." });
    }
  }

  async function openReport(item:ApiRecord){setBusy(true);try{const detail=await apiGet<ApiRecord>(`${endpoint}/pos-reports/${String(item.id)}`);setReport(detail);setEvidence({id:detail.evidence_id,object_version:detail.evidence_version,status:"linked"});setStatus({tone:"success",message:`POS report for ${String(detail.business_date)} reopened.`});}catch(error){setStatus({tone:"error",message:error instanceof Error?error.message:"Report could not be reopened."});}finally{setBusy(false);}}

  useEffect(() => {
    const handle = window.setTimeout(() => { void loadAssignments(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, capabilities.canSubmitResponsible]);

  async function uploadEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const file = form.get("file");
    if (!(file instanceof File) || file.size < 1) return setStatus({ tone: "error", message: "Choose a POS evidence file." });
    setBusy(true);
    try {
      const intake = await apiSend<ApiRecord>(`${endpoint}/evidence`, "POST", {
        filename: file.name,
        media_type: file.type === "" ? "application/pdf" : file.type,
        byte_size: file.size,
        sha256: await sha256Hex(file),
        purpose: "pos_report"
      }, idempotencyKey("pos-evidence-intake"));
      await uploadEvidenceContent(`/api/v1/evidence/${String(intake.id)}/content`, file, idempotencyKey("pos-evidence-content"));
      setEvidence({ ...intake, object_version: 1 });
      setStatus({ tone: "success", message: "Evidence content uploaded and queued for verification. Submit only after it is clean." });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Evidence upload failed." });
    } finally {
      setBusy(false);
    }
  }

  async function refreshEvidence() {
    if (evidence === null) return;
    try {
      const metadata = await apiGet<ApiRecord>(`/api/v1/evidence/${String(evidence.id)}`);
      setEvidence({ ...metadata, object_version: evidence.object_version });
      setStatus({ tone: "success", message: `Evidence status is ${String(metadata.status ?? "available")}.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Evidence status is not available yet." });
    }
  }

  async function submitReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const assignmentId = String(form.get("shift_assignment_id") || "") || null;
    if (assignmentId === null && !capabilities.canOverrideReport) {
      return setStatus({ tone: "error", message: "Choose a responsible assignment. The current policy does not authorize a POS override." });
    }
    if (assignmentId !== null && !capabilities.canSubmitResponsible) {
      return setStatus({ tone: "error", message: "Responsible-employee submission is not authorized." });
    }
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/pos-reports`, "POST", {
        business_date: String(form.get("business_date") ?? today()),
        shift_assignment_id: assignmentId,
        evidence_id: String(evidence?.id || ""),
        evidence_version: Number(evidence?.object_version || 0),
        replaces_report_id: capabilities.canReplaceReport && form.get("replace_current") === "on" ? String(report?.id ?? "") : null,
        override_note: String(form.get("override_note") || "") || undefined,
        ...(capabilities.canReplaceReport && form.get("replace_current") === "on" ? { expected_replaced_version: Number(report?.version ?? 0) } : {})
      }, idempotencyKey("pos-report"));
      setReport(result);
      reportDiscovery.refresh();
      setStatus({ tone: "success", message: `POS report receipt received for ${shortId(result.id)}. This is not reconciliation or operational completion.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "POS report was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function recordSales(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const gross = moneyMinorUnits(String(form.get("gross_sales") ?? ""));
    const voidAmount = String(form.get("void_total") ?? "").trim() === "" ? "0" : moneyMinorUnits(String(form.get("void_total") ?? ""));
    if (gross === null || voidAmount === null) return setStatus({ tone: "error", message: "Enter valid gross and void amounts." });
    const categoryAmounts:ApiRecord[]=[];
    for(const category of categories){const raw=String(form.get(`category_${String(category.id)}`)??"").trim();if(raw==="")continue;const amount=moneyMinorUnits(raw);if(amount===null)return setStatus({tone:"error",message:`Enter a valid amount for ${String(category.label)}.`});categoryAmounts.push({category_id:category.id,amount:{currency:"USD",minor_units:amount}});}
    setBusy(true);
    try {
      await apiSend(`${endpoint}/sales`, "POST", {
        business_date: String(form.get("business_date") ?? today()),
        report_id: String(report?.id || ""),
        report_version: Number(report?.version || 0),
        gross_sales: { currency: "USD", minor_units: gross },
        void_total: { currency: "USD", minor_units: voidAmount },
        categories: categoryAmounts,
        evidence_id: String(evidence?.id || "")
      }, idempotencyKey("evidenced-sales"));
      setStatus({ tone: "success", message: "Evidenced sales accepted. Receipt received does not imply reconciliation." });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Sales were not recorded." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="pos-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pos-heading">POS Reports And Evidenced Sales</h1>
        <p>Upload POS evidence, submit a receipt record and enter exact gross and void sales. Report receipt is separate from reconciliation.</p>
      </section>
      <Notice state={status} />
      {!capabilities.canUploadEvidence && !capabilities.canSubmitResponsible &&
       !capabilities.canOverrideReport && !capabilities.canRecordSales ? (
        <section className="module-card"><h2>Read-only POS access</h2><p className="field-note">The current server policy and responsibility context do not authorize POS evidence, report submission, override, or sales-entry controls.</p></section>
      ) : null}

      <div className="module-grid module-grid--two">
        {capabilities.canUploadEvidence ? <form className="module-card module-form" onSubmit={(event) => void uploadEvidence(event)}>
          <h2>Evidence Upload</h2>
          <Field label="POS report file"><input name="file" type="file" accept="application/pdf,image/jpeg,image/png,text/csv" /></Field>
          <button className="module-button" disabled={busy} type="submit">Upload Evidence</button>
          <button className="module-button module-button--secondary" disabled={busy || evidence === null} type="button" onClick={() => void refreshEvidence()}>Refresh Evidence Status</button>
          {evidence === null ? null : <p className="field-note">Evidence {shortId(evidence.id)} · version {String(evidence.version ?? "")} · {String(evidence.status ?? evidence.state ?? "queued")}</p>}
        </form> : null}

        {capabilities.canUploadEvidence && (capabilities.canSubmitResponsible || capabilities.canOverrideReport) ? <form className="module-card module-form" onSubmit={(event) => void submitReport(event)}>
          <h2>Submit POS Report</h2>
          <Field label="Business date"><input name="business_date" type="date" defaultValue={today()} /></Field>
          {capabilities.canSubmitResponsible ? <Field label="Responsible assignment"><select name="shift_assignment_id"><option value="">{capabilities.canOverrideReport ? "Authorized override" : "Choose your responsible assignment"}</option>{assignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.local_date ?? "")} {displayDateTime(item.starts_at)}</option>)}</select></Field> : <input name="shift_assignment_id" type="hidden" value="" />}
          <p className="field-note">{evidence === null ? "Upload and verify POS evidence first." : `Uploaded evidence version ${String(evidence.version ?? 1)} is selected.`}</p>
          {report === null || !capabilities.canReplaceReport ? null : <label className="toggle-field"><input name="replace_current" type="checkbox" /> <span>Replace the currently open report</span></label>}
          {capabilities.canOverrideReport ? <Field label="Override note"><textarea name="override_note" rows={3} /></Field> : null}
          <button className="module-button" disabled={busy} type="submit">Submit Receipt</button>
        </form> : null}
      </div>

      <div className="module-grid module-grid--two">
        {capabilities.canDiscoverReports ? <section className="module-card"><h2>Report Recovery</h2><DiscoveryControls controller={reportDiscovery} label="Search report dates" />{reports.length===0?<p className="empty-inline">No reports are available for this location.</p>:<div className="record-list">{reports.map((item)=><button className="record-row" type="button" key={String(item.id)} onClick={()=>void openReport(item)}><span><strong>{String(item.business_date)}</strong><small>Version {String(item.version)} · {item.is_current?"Current":"Replaced"}</small></span><span>Open</span></button>)}</div>}</section> : null}

        {capabilities.canRecordSales ? <form className="module-card module-form" onSubmit={(event) => void recordSales(event)}>
          <h2>Evidenced Sales</h2>
          <DiscoveryControls controller={categoryDiscovery} label="Search sales categories" />
          <Field label="Business date"><input name="business_date" type="date" defaultValue={today()} /></Field>
          <p className="field-note">{report === null ? "Submit or replace a POS report first." : `Current report version ${String(report.version ?? 1)} is selected.`}</p>
          <Field label="Gross sales"><input name="gross_sales" inputMode="decimal" placeholder="1500.00" /></Field>
          <Field label="Void total"><input name="void_total" inputMode="decimal" placeholder="0.00" /></Field>
          {categories.map((category)=><Field key={String(category.id)} label={String(category.label)}><input name={`category_${String(category.id)}`} inputMode="decimal" placeholder="Optional"/></Field>)}
          {categories.length===0?<p className="field-note">No supported sales categories are configured. Gross and void totals remain available.</p>:null}
          <button className="module-button" disabled={busy} type="submit">Record Sales</button>
        </form> : null}
      </div>

      {report === null ? null : (
        <section className="module-card record-detail">
          <h2>Current POS Report</h2>
          <dl className="detail-grid"><div><dt>Business date</dt><dd>{String(report.business_date ?? "Not provided")}</dd></div><div><dt>Version</dt><dd>{String(report.version ?? 1)}</dd></div><div><dt>Receipt state</dt><dd>{String(report.receipt ?? report.state ?? "received")}</dd></div><div><dt>Review state</dt><dd>{String(report.review ?? "not reviewed")}</dd></div><div><dt>Submitted</dt><dd>{displayDateTime(report.created_at)}</dd></div><div><dt>Evidence</dt><dd>{evidence === null ? "Unavailable" : String(evidence.status ?? evidence.state ?? "processing")}</dd></div></dl>
        </section>
      )}
    </div>
  );
}
