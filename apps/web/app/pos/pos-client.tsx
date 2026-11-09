"use client";

import { preparePhotoForUpload } from "../photo-upload";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  apiGet,
  ApiRequestError,
  apiSend,
  displayDateTime,
  displayMoney,
  idleState,
  idempotencyKey,
  sha256Hex,
  today,
  uploadEvidenceContent,
  type ApiRecord,
  type ApiState,
  type PageResult
} from "../module-client-utils";
import { DiscoveryControls, useDiscovery } from "../discovery-client";
import { posMoneyMinorUnits } from "./pos-money";

interface PosClientProps {
  readonly businessDate?: string;
  readonly locationId: string;
  readonly locationName: string;
  readonly capabilities: PosCapabilities;
  readonly authorityContext: string;
  readonly timezone?: string;
}

export interface PosCapabilities {
  readonly canUploadEvidence: boolean;
  readonly canUploadPnc: boolean;
  readonly canSubmitResponsible: boolean;
  readonly canOverrideReport: boolean;
  readonly canReplaceReport: boolean;
  readonly canQuickSubmit: boolean;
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

export function PosClient(props: PosClientProps) {
  // Identity changes discard protected state and drafts before another context renders.
  return <PosWorkspace key={`${props.authorityContext}:${props.locationId}:${props.businessDate ?? "all"}:${Object.values(props.capabilities).join(":")}`} {...props} />;
}

function PosWorkspace({ businessDate, locationId, locationName, timezone, capabilities: initialCapabilities }: PosClientProps) {
  const [revoked, setRevoked] = useState(false);
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [evidence, setEvidence] = useState<ApiRecord | null>(null);
  const [report, setReport] = useState<ApiRecord | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const [versions, setVersions] = useState<readonly ApiRecord[]>([]);
  const [checking, setChecking] = useState(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const capabilities = revoked ? Object.fromEntries(Object.keys(initialCapabilities).map(key => [key, false])) as unknown as PosCapabilities : initialCapabilities;
  const generation = useRef(0);
  const active = useRef(true);
  const denied = useRef(false);
  const opening = useRef(false);
  const revoke = useCallback(() => {
    if (!active.current) return;
    denied.current = true;
    generation.current++; setRevoked(true); setReport(null); setEvidence(null); setAssignments([]);
    setBusy(false);
    setStatus({ tone: "error", message: "POS access was denied or the session ended. Reload to establish current access." });
  }, []);
  const discoveryFailure = useCallback((error: unknown) => {
    // Report discovery's 404 conceals an inaccessible LOCATION/read scope.
    if (error instanceof ApiRequestError && [401, 403, 404].includes(error.status)) revoke();
  }, [revoke]);
  const categoryFailure = useCallback((error: unknown) => {
    // Category scope may disappear independently of report read authority.
    if (error instanceof ApiRequestError && [401, 403].includes(error.status)) revoke();
  }, [revoke]);
  function fail(error: unknown, fallback: string, g: number, target: "report" | "evidence" | "operation" = "operation") {
    if (!active.current || denied.current || g !== generation.current) return;
    if (error instanceof ApiRequestError && [401,403].includes(error.status)) {
      revoke(); return;
    }
    if (error instanceof ApiRequestError && error.status === 404) {
      // An exact target 404 is ambiguous, not proof of global revocation.
      // Clear that target and revalidate location read scope before more writes.
      if (target === "report") { setReport(null); setEvidence(null); }
      if (target === "evidence") setEvidence(null);
      reportDiscovery.refresh();
    }
    setStatus({ tone: "error", message: error instanceof Error ? error.message : fallback });
  }
  useEffect(() => { active.current = true; const g = generation; return () => { active.current = false; g.current++; }; }, []);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);
  const reportDiscovery=useDiscovery(`${endpoint}/discovery`,"pos_report",25,capabilities.canDiscoverReports,discoveryFailure);
  const categoryDiscovery=useDiscovery(`${endpoint}/discovery`,"sales_category",25,capabilities.canDiscoverCategories,categoryFailure,true);
  const reports=reportDiscovery.items,categories=categoryDiscovery.items;
  const discoveryPending = capabilities.canDiscoverReports && ["loading", "failed", "stale"].includes(reportDiscovery.status);
  const categoriesPending = capabilities.canDiscoverCategories && ["loading", "failed", "stale"].includes(categoryDiscovery.status);
  const mutationsPaused = revoked || discoveryPending || categoriesPending;
  const discoveryUnavailable = capabilities.canDiscoverReports && ["failed", "stale"].includes(reportDiscovery.status) ||
    capabilities.canDiscoverCategories && ["failed", "stale"].includes(categoryDiscovery.status);

  async function loadAssignments() {
    try {
      let items: readonly ApiRecord[] = [];
      if (capabilities.canSubmitResponsible) {
        try {
          items = (await apiGet<PageResult>(`${endpoint}/assignments?limit=100`)).items ?? [];
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.status === 404)) throw error;
          // Employees cannot read the location's whole schedule; they choose from their own published shifts here.
          const own = await apiGet<PageResult>("/api/v1/me/schedule?limit=100");
          items = (own.items ?? []).filter((item) => item.location_id === locationId && item.state === "published");
        }
      }
      if (active.current && !denied.current) setAssignments(items);
    } catch (error) {
      fail(error, "Assignments could not be loaded.", generation.current);
    }
  }

  async function openReport(item: ApiRecord) {
    if (denied.current || busy && !opening.current) return;
    opening.current = true;
    const g = ++generation.current;
    setReport(null); setEvidence(null); setBusy(true);
    try {
      const detail = await apiGet<ApiRecord>(`${endpoint}/pos-reports/${String(item.id)}`);
      if (!active.current || denied.current || g !== generation.current) return;
      setReport(detail); setEvidence({ id: detail.evidence_id, object_version: detail.evidence_version, status: "linked" });
      setStatus({ tone: "success", message: `POS report for ${String(detail.business_date)} reopened.` });
    } catch (error) { fail(error, "Report could not be reopened.", g, "report"); }
    finally { if (active.current && g === generation.current) { opening.current = false; setBusy(false); } }
  }

  const dayOfInterest = businessDate ?? today(timezone);
  async function loadVersions() {
    const g = generation.current;
    try {
      const page = await apiGet<PageResult>(`${endpoint}/pos-reports/versions/${dayOfInterest}`);
      if (active.current && !denied.current && g === generation.current) setVersions(page.items ?? []);
    } catch (error) {
      if (error instanceof ApiRequestError && [401, 403].includes(error.status)) fail(error, "Report history could not be loaded.", g);
      else if (active.current && g === generation.current) setVersions([]);
    }
  }
  useEffect(() => {
    const handle = window.setTimeout(() => { void loadVersions(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, dayOfInterest]);
  const currentVersion = versions.find((item) => item.is_current === true) ?? null;
  // The shift to preselect for someone submitting as the responsible employee: today's, otherwise the first listed.
  // People who can override keep the blank choice, since the list is not limited to their own shifts.
  const preselectedAssignment = capabilities.canOverrideReport ? "" : String((assignments.find((item) => String(item.local_date ?? "") === dayOfInterest) ?? assignments[0])?.id ?? "");

  useEffect(() => {
    const handle = window.setTimeout(() => { void loadAssignments(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint, capabilities.canSubmitResponsible]);

  async function uploadEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const picked = form.get("file"), photo = form.get("photo");
    const chosen = picked instanceof File && picked.size > 0 ? picked : photo;
    if (!(chosen instanceof File) || chosen.size < 1) return setStatus({ tone: "error", message: "Choose a POS evidence file." });
    const file = await preparePhotoForUpload(chosen);
    if (busy || denied.current || mutationsPaused) return;
    const g = generation.current;
    setBusy(true);
    try {
      const intake = await apiSend<ApiRecord>(`${endpoint}/evidence`, "POST", {
        filename: file.name,
        media_type: file.type === "" ? "application/pdf" : file.type,
        byte_size: file.size,
        sha256: await sha256Hex(file),
        purpose: "pos_report"
      }, idempotencyKey("pos-evidence-intake"));
      if (!active.current || denied.current || g !== generation.current) return;
      await uploadEvidenceContent(`/api/v1/evidence/${String(intake.id)}/content`, file, idempotencyKey("pos-evidence-content"));
      if (!active.current || denied.current || g !== generation.current) return;
      setEvidence({ ...intake, object_version: 1 });
      setStatus({ tone: "success", message: capabilities.canQuickSubmit
        ? "File uploaded. Checking it now; the report is submitted automatically when the check passes."
        : "Evidence content uploaded and queued for verification. Submit only after it is clean." });
      setChecking(true);
    } catch (error) {
      fail(error, "Evidence upload failed.", g, "evidence");
    } finally {
      if (active.current && g === generation.current) setBusy(false);
    }
  }

  async function refreshEvidence() {
    if (evidence === null || revoked) return;
    const g = generation.current;
    try {
      const metadata = await apiGet<ApiRecord>(`/api/v1/evidence/${String(evidence.id)}`);
      if (!active.current || denied.current || g !== generation.current) return;
      setEvidence({ ...metadata, object_version: evidence.object_version });
      // A manual check that finds a final state ends the automatic check, so it cannot act later.
      if (["clean", "linked", "rejected", "infected", "quarantined", "failed"].includes(String(metadata.status ?? ""))) setChecking(false);
      setStatus({ tone: "success", message: `Evidence status is ${String(metadata.status ?? "available")}.` });
    } catch (error) {
      fail(error, "Evidence status is not available yet.", g, "evidence");
    }
  }

  // After an upload, check the file by itself every couple of seconds instead of asking for a refresh.
  useEffect(() => {
    if (!checking || evidence === null || revoked) return;
    let attempts = 0;
    const handle = window.setInterval(() => {
      attempts++;
      if (attempts > 45) { window.clearInterval(handle); setChecking(false); setStatus({ tone: "error", message: "The file check is taking longer than expected. Use Refresh Evidence Status in a moment." }); return; }
      void (async () => {
        const g = generation.current;
        try {
          const metadata = await apiGet<ApiRecord>(`/api/v1/evidence/${String(evidence.id)}`);
          if (!active.current || denied.current || g !== generation.current) return;
          const state = String(metadata.status ?? "");
          if (state === "linked") {
            // Already used by a submitted report: stop quietly, never submit again.
            window.clearInterval(handle); setChecking(false);
            setEvidence({ ...metadata, object_version: evidence.object_version });
          } else if (state === "clean") {
            window.clearInterval(handle); setChecking(false);
            setEvidence({ ...metadata, object_version: evidence.object_version });
            if (capabilities.canQuickSubmit && formRef.current !== null) formRef.current.requestSubmit();
            else setStatus({ tone: "success", message: "The file check passed. You can submit the report." });
          } else if (["rejected", "infected", "quarantined", "failed"].includes(state)) {
            window.clearInterval(handle); setChecking(false);
            setEvidence({ ...metadata, object_version: evidence.object_version });
            setStatus({ tone: "error", message: "The file did not pass the check. Upload a different file." });
          }
        } catch { /* keep trying until the attempt limit */ }
      })();
    }, 2000);
    return () => window.clearInterval(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checking, evidence?.id, revoked]);

  async function submitReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setChecking(false);
    const form = new FormData(event.currentTarget);
    const replacing = currentVersion !== null && capabilities.canReplaceReport &&
      (capabilities.canQuickSubmit || form.get("replace_current") === "on");
    const replacedId = replacing ? String(currentVersion?.id ?? report?.id ?? "") : (capabilities.canReplaceReport && form.get("replace_current") === "on" ? String(report?.id ?? "") : null);
    const replacedVersion = replacing ? Number(currentVersion?.version ?? report?.version ?? 0) : Number(report?.version ?? 0);
    const assignmentId = String(form.get("shift_assignment_id") || "") || null;
    if (assignmentId === null && !capabilities.canOverrideReport) {
      return setStatus({ tone: "error", message: "Choose a responsible assignment. The current policy does not authorize a POS override." });
    }
    if (assignmentId !== null && !capabilities.canSubmitResponsible) {
      return setStatus({ tone: "error", message: "Responsible-employee submission is not authorized." });
    }
    if (busy || denied.current || mutationsPaused) return;
    const g = generation.current;
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/pos-reports`, "POST", {
        business_date: String(form.get("business_date") ?? today(timezone)),
        shift_assignment_id: assignmentId,
        evidence_id: String(evidence?.id || ""),
        evidence_version: Number(evidence?.object_version || 0),
        replaces_report_id: replacedId,
        override_note: String(form.get("override_note") || "") || undefined,
        ...(replacedId !== null ? { expected_replaced_version: replacedVersion } : {})
      }, idempotencyKey("pos-report"));
      if (!active.current || denied.current || g !== generation.current) return;
      setReport(result);
      reportDiscovery.refresh();
      void loadVersions();
      setStatus({ tone: "success", message: replacedId !== null
        ? "POS report replaced. The person who uploaded the earlier one and your manager have been told."
        : "POS report receipt received. This is not reconciliation or operational completion." });
    } catch (error) {
      fail(error, "POS report was not submitted.", g);
    } finally {
      if (active.current && g === generation.current) setBusy(false);
    }
  }

  async function recordSales(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const gross = posMoneyMinorUnits(String(form.get("gross_sales") ?? ""));
    const voidAmount = String(form.get("void_total") ?? "").trim() === "" ? "0" : posMoneyMinorUnits(String(form.get("void_total") ?? ""));
    if (gross === null || voidAmount === null) return setStatus({ tone: "error", message: "Enter valid gross and void amounts." });
    const categoryAmounts:ApiRecord[]=[];
    for(const category of categories){const raw=String(form.get(`category_${String(category.id)}`)??"").trim();if(raw==="")continue;const amount=posMoneyMinorUnits(raw);if(amount===null)return setStatus({tone:"error",message:`Enter a valid amount for ${String(category.label)}.`});categoryAmounts.push({category_id:category.id,amount:{currency:"USD",minor_units:amount}});}
    if (busy || denied.current || mutationsPaused) return;
    const g = generation.current;
    setBusy(true);
    try {
      await apiSend(`${endpoint}/sales`, "POST", {
        business_date: String(form.get("business_date") ?? today(timezone)),
        report_id: String(report?.id || ""),
        report_version: Number(report?.version || 0),
        gross_sales: { currency: "USD", minor_units: gross },
        void_total: { currency: "USD", minor_units: voidAmount },
        categories: categoryAmounts,
        evidence_id: String(evidence?.id || "")
      }, idempotencyKey("evidenced-sales"));
      if (!active.current || denied.current || g !== generation.current) return;
      // Read authoritative persisted values; the mutation receipt has no money.
      const detail = await apiGet<ApiRecord>(`${endpoint}/pos-reports/${String(report?.id)}`);
      if (!active.current || denied.current || g !== generation.current) return;
      setReport(detail);
      setStatus({ tone: "success", message: "Evidenced sales accepted. Receipt received does not imply reconciliation." });
    } catch (error) {
      fail(error, "Sales were not recorded.", g);
    } finally {
      if (active.current && g === generation.current) setBusy(false);
    }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="pos-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="pos-heading">POS reports</h1>
        <p>Upload POS evidence, submit a receipt record and enter exact gross and void sales. Report receipt is separate from reconciliation.</p>
      </section>
      <Notice state={status} />
      {!capabilities.canUploadEvidence && <section id="upload-pos" className="module-card module-form" aria-labelledby="upload-pos-heading"><div className="section-heading-row"><h2 id="upload-pos-heading">Upload POS</h2><span className="status-pill">Not available</span></div><p id="upload-pos-reason">You can upload the POS report while you are on a shift that includes the POS report duty. If that is your shift, ask your manager to add the duty. This screen cannot upload or submit a report right now.</p><fieldset disabled aria-describedby="upload-pos-reason" className="employee-pos-unavailable"><Field label="Business date"><input type="date" defaultValue={businessDate ?? today(timezone)} /></Field><Field label="Responsible shift"><select><option>Current authorized responsibility required</option></select></Field><Field label="POS report file"><input type="file" accept="application/pdf,image/jpeg,image/png,text/csv" /></Field><p className="field-note">Photos or PDF of the end-of-day report. Receipt and reconciliation are separate.</p><button className="module-button" type="button" disabled>Upload POS · Not available</button></fieldset></section>}
      {!revoked && discoveryUnavailable && <p role="alert">POS discovery is unavailable. Last-known controls and unsaved input are retained; current access has not been reverified. Mutations are paused until discovery succeeds. Retry the affected search.</p>}
      {!revoked && !discoveryUnavailable && (discoveryPending || categoriesPending) && <p role="status">Checking POS discovery preconditions. Mutations are paused.</p>}
      {revoked && <a className="text-link" href={typeof window === "undefined" ? "" : window.location.href}>Reload POS access</a>}
      {!revoked && !capabilities.canUploadEvidence && !capabilities.canSubmitResponsible &&
       !capabilities.canOverrideReport && !capabilities.canRecordSales ? (
        <section className="module-card"><h2>Read-only POS access</h2><p className="field-note">The current server policy and responsibility context do not authorize POS evidence, report submission, override, or sales-entry controls.</p></section>
      ) : null}

      <div className="module-grid module-grid--two">
        {capabilities.canUploadEvidence ? <form id="upload-pos" className="module-card module-form" onSubmit={(event) => void uploadEvidence(event)}>
          <h2>Evidence Upload</h2>
          <Field label="POS report file"><input name="file" type="file" accept="application/pdf,image/jpeg,image/png,text/csv" /></Field>
          <Field label="Or take a photo"><input name="photo" type="file" accept="image/*" capture="environment" /></Field>
          <button className="module-button" disabled={busy || mutationsPaused} type="submit">Upload Evidence</button>
          <button className="module-button module-button--secondary" disabled={busy || mutationsPaused || evidence === null} type="button" onClick={() => void refreshEvidence()}>Refresh Evidence Status</button>
          {evidence === null ? null : <p className="field-note">Evidence version {String(evidence.version ?? "")} · {String(evidence.status ?? evidence.state ?? "queued")}{checking ? " · checking the file…" : ""}</p>}
        </form> : null}

        {capabilities.canUploadEvidence && (capabilities.canSubmitResponsible || capabilities.canOverrideReport) ? <form ref={formRef} className="module-card module-form" onSubmit={(event) => void submitReport(event)}>
          <h2>Submit POS Report</h2>
          {currentVersion === null ? null : <p className="field-note" data-testid="pos-current-version">The current report for this day is version {String(currentVersion.version)}, uploaded by {String((currentVersion.submitted_by as ApiRecord | undefined)?.name ?? "someone")} at {displayDateTime(currentVersion.submitted_at)}.{capabilities.canQuickSubmit && capabilities.canReplaceReport ? " Submitting a new file replaces it." : ""}</p>}
          <Field label="Business date"><input name="business_date" type="date" defaultValue={businessDate ?? today(timezone)} readOnly={businessDate !== undefined} /></Field>
          {capabilities.canSubmitResponsible ? <Field label="Responsible assignment"><select key={preselectedAssignment} name="shift_assignment_id" defaultValue={preselectedAssignment}><option value="">{capabilities.canOverrideReport ? "Authorized override" : "Choose your responsible assignment"}</option>{assignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.local_date ?? "")} {displayDateTime(item.starts_at)}</option>)}</select></Field> : <input name="shift_assignment_id" type="hidden" value="" />}
          <p className="field-note">{evidence === null ? "Upload and verify POS evidence first." : `Uploaded evidence version ${String(evidence.version ?? 1)} is selected.`}</p>
          {report === null || !capabilities.canReplaceReport ? null : <label className="toggle-field"><input name="replace_current" type="checkbox" /> <span>Replace the currently open report</span></label>}
          {capabilities.canOverrideReport ? <Field label="Override note"><textarea name="override_note" rows={3} /></Field> : null}
          <button className="module-button" disabled={busy || mutationsPaused || evidence === null || !["clean", "linked"].includes(String(evidence.status))} type="submit">Submit Receipt</button>
        </form> : null}
      </div>

      <div className="module-grid module-grid--two">
        {capabilities.canDiscoverReports ? <section className="module-card"><h2>Report Recovery</h2><p className="field-note">Retained report history spans authorized dates. Open the source for the selected business date before recording sales.</p><DiscoveryControls controller={reportDiscovery} label="Search report dates" />{reports.length===0?<p className="empty-inline">{reportDiscovery.status === "loading" ? "Loading reports…" : reportDiscovery.status === "failed" || reportDiscovery.status === "stale" ? "Report history is unavailable. Refresh to retry." : "No reports are available for this location."}</p>:<div className="record-list">{reports.map((item)=><button className="record-row" type="button" key={String(item.id)} onClick={()=>void openReport(item)}><span><strong>{String(item.business_date)}</strong><small>Version {String(item.version)} · {item.is_current?"Current":"Replaced"}</small></span><span>Open</span></button>)}</div>}</section> : null}

        {capabilities.canRecordSales ? <form key={String(report?.id ?? "new")} className="module-card module-form" onSubmit={(event) => void recordSales(event)}>
          <h2>Evidenced Sales</h2>
          <DiscoveryControls controller={categoryDiscovery} label="Search sales categories" />
          <Field label="Business date"><input name="business_date" type="date" defaultValue={businessDate ?? today(timezone)} readOnly={businessDate !== undefined} /></Field>
          <p className="field-note">{report === null ? "Submit or replace a POS report first." : `Current report version ${String(report.version ?? 1)} is selected.`}</p>
          <Field label="Gross sales"><input name="gross_sales" inputMode="decimal" placeholder="1500.00" /></Field>
          <Field label="Void total"><input name="void_total" inputMode="decimal" placeholder="0.00" /></Field>
          {categories.map((category)=><Field key={String(category.id)} label={String(category.label)}><input name={`category_${String(category.id)}`} inputMode="decimal" placeholder="Optional"/></Field>)}
          {categories.length === 0 && !categoriesPending ? <p className="field-note">No supported sales categories are configured. Gross and void totals remain available.</p> : null}
          <button className="module-button" disabled={busy || mutationsPaused || report === null || businessDate !== undefined && report.business_date !== businessDate} type="submit">Record Sales</button>
        </form> : null}
      </div>

      {versions.length === 0 ? null : <section className="module-card" aria-labelledby="pos-versions-heading">
        <h2 id="pos-versions-heading">Reports for {dayOfInterest}</h2>
        <div className="record-list">{versions.map((item) => <div className="record-row" key={String(item.id)}><span><strong>Version {String(item.version)}{item.is_current === true ? " · current" : " · replaced"}</strong><small>{String((item.submitted_by as ApiRecord | undefined)?.name ?? "Unknown")} · {displayDateTime(item.submitted_at)}{item.replaces_version == null ? "" : ` · replaced version ${String(item.replaces_version)}`}{item.sales_recorded === true ? " · sales recorded" : ""}</small></span></div>)}</div>
      </section>}

      {report === null ? null : (
        <section className="module-card record-detail">
          <h2>Current POS Report</h2>
          <p>Saved Void total: {report.saved_sales === undefined ? "Unavailable — reopen the report to refresh." :
            (report.saved_sales as ApiRecord).state === "recorded" ?
              (report.saved_sales as ApiRecord).void_total === null ? "Not provided" : displayMoney((report.saved_sales as ApiRecord).void_total) :
            (report.saved_sales as ApiRecord).state === "not_recorded" ? "Not recorded" : "Unavailable"}</p>
          <dl className="detail-grid"><div><dt>Business date</dt><dd>{String(report.business_date ?? "Not provided")}</dd></div><div><dt>Version</dt><dd>{String(report.version ?? 1)}</dd></div><div><dt>Receipt state</dt><dd>{String(report.receipt ?? report.state ?? "received")}</dd></div><div><dt>Review state</dt><dd>{String(report.review ?? "not reviewed")}</dd></div><div><dt>Submitted</dt><dd>{displayDateTime(report.submitted_at)}</dd></div><div><dt>Evidence</dt><dd>{evidence === null ? "Unavailable" : String(evidence.status ?? evidence.state ?? "processing")}</dd></div></dl>
        </section>
      )}
    </div>
  );
}
