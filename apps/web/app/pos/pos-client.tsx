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

interface PosClientProps {
  readonly locationId: string;
  readonly locationName: string;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function PosClient({ locationId, locationName }: PosClientProps) {
  const [assignments, setAssignments] = useState<readonly ApiRecord[]>([]);
  const [evidence, setEvidence] = useState<ApiRecord | null>(null);
  const [report, setReport] = useState<ApiRecord | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);
  const endpoint = useMemo(() => `/api/v1/locations/${locationId}`, [locationId]);

  async function loadAssignments() {
    try {
      const page = await apiGet<PageResult>(`${endpoint}/assignments?limit=100`);
      setAssignments(page.items ?? []);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Assignments could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void loadAssignments(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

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
      setEvidence(intake);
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
      setEvidence(metadata);
      setStatus({ tone: "success", message: `Evidence status is ${String(metadata.status ?? "available")}.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Evidence status is not available yet." });
    }
  }

  async function submitReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(`${endpoint}/pos-reports`, "POST", {
        business_date: String(form.get("business_date") ?? today()),
        shift_assignment_id: String(form.get("shift_assignment_id") || "") || null,
        evidence_id: String(form.get("evidence_id") || evidence?.id || ""),
        evidence_version: Number(form.get("evidence_version") || evidence?.version || 0),
        replaces_report_id: String(form.get("replaces_report_id") || "") || null,
        override_note: String(form.get("override_note") || "") || undefined,
        ...(String(form.get("expected_replaced_version") || "") === "" ? {} : {
          expected_replaced_version: Number(form.get("expected_replaced_version"))
        })
      }, idempotencyKey("pos-report"));
      setReport(result);
      setStatus({ tone: "success", message: `POS report receipt received for ${shortId(result.id)}. This is not reconciliation or operational completion.` });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "POS report was not submitted." });
    } finally {
      setBusy(false);
    }
  }

  async function findReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = String(new FormData(event.currentTarget).get("report_id") ?? "").trim();
    if (id === "") return;
    try {
      setReport(await apiGet<ApiRecord>(`${endpoint}/pos-reports/${id}`));
      setStatus({ tone: "success", message: "POS report loaded by exact ID." });
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "POS report was not found." });
    }
  }

  async function recordSales(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const gross = moneyMinorUnits(String(form.get("gross_sales") ?? ""));
    const voidAmount = String(form.get("void_total") ?? "").trim() === "" ? "0" : moneyMinorUnits(String(form.get("void_total") ?? ""));
    if (gross === null || voidAmount === null) return setStatus({ tone: "error", message: "Enter valid gross and void amounts." });
    setBusy(true);
    try {
      await apiSend(`${endpoint}/sales`, "POST", {
        business_date: String(form.get("business_date") ?? today()),
        report_id: String(form.get("report_id") || report?.id || ""),
        report_version: Number(form.get("report_version") || report?.version || 0),
        gross_sales: { currency: "USD", minor_units: gross },
        void_total: { currency: "USD", minor_units: voidAmount },
        categories: [],
        evidence_id: String(form.get("evidence_id") || evidence?.id || "")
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

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void uploadEvidence(event)}>
          <h2>Evidence Upload</h2>
          <Field label="POS report file"><input name="file" type="file" accept="application/pdf,image/jpeg,image/png,text/csv" /></Field>
          <button className="module-button" disabled={busy} type="submit">Upload Evidence</button>
          <button className="module-button module-button--secondary" disabled={busy || evidence === null} type="button" onClick={() => void refreshEvidence()}>Refresh Evidence Status</button>
          {evidence === null ? null : <p className="field-note">Evidence {shortId(evidence.id)} · version {String(evidence.version ?? "")} · {String(evidence.status ?? evidence.state ?? "queued")}</p>}
        </form>

        <form className="module-card module-form" onSubmit={(event) => void submitReport(event)}>
          <h2>Submit POS Report</h2>
          <Field label="Business date"><input name="business_date" type="date" defaultValue={today()} /></Field>
          <Field label="Responsible assignment"><select name="shift_assignment_id"><option value="">Authorized override or no assignment</option>{assignments.map((item) => <option key={String(item.id)} value={String(item.id)}>{String(item.local_date ?? "")} {displayDateTime(item.starts_at)}</option>)}</select></Field>
          <Field label="Evidence ID"><input name="evidence_id" defaultValue={String(evidence?.id ?? "")} /></Field>
          <Field label="Evidence version"><input name="evidence_version" inputMode="numeric" defaultValue={String(evidence?.version ?? "")} /></Field>
          <Field label="Replaces report ID"><input name="replaces_report_id" /></Field>
          <Field label="Expected replaced version"><input name="expected_replaced_version" inputMode="numeric" /></Field>
          <Field label="Override note"><textarea name="override_note" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Submit Receipt</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void findReport(event)}>
          <h2>Find Report</h2>
          <Field label="Report ID"><input name="report_id" /></Field>
          <button className="module-button module-button--secondary" type="submit">Open Report</button>
          <p className="field-note">The backend currently exposes exact-ID POS report reads, but no usable report list/search API.</p>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void recordSales(event)}>
          <h2>Evidenced Sales</h2>
          <Field label="Business date"><input name="business_date" type="date" defaultValue={today()} /></Field>
          <Field label="Report ID"><input name="report_id" defaultValue={String(report?.id ?? "")} /></Field>
          <Field label="Report version"><input name="report_version" inputMode="numeric" defaultValue={String(report?.version ?? "")} /></Field>
          <Field label="Gross sales"><input name="gross_sales" inputMode="decimal" placeholder="1500.00" /></Field>
          <Field label="Void total"><input name="void_total" inputMode="decimal" placeholder="0.00" /></Field>
          <Field label="Evidence ID"><input name="evidence_id" defaultValue={String(evidence?.id ?? "")} /></Field>
          <button className="module-button" disabled={busy} type="submit">Record Sales</button>
        </form>
      </div>

      {report === null ? null : (
        <section className="module-card record-detail">
          <h2>Current POS Report</h2>
          <p className="field-note">Receipt: {String(report.receipt ?? "unknown")} · Review: {String(report.review ?? "unknown")}</p>
          <pre>{JSON.stringify(report, null, 2)}</pre>
        </section>
      )}
    </div>
  );
}
