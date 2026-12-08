"use client";
import { KeptForm, KeptNotice, useKeptForm } from '../form-session';
import { preparePhotoForUpload } from "../photo-upload";
import { EntryPhotoGallery } from "../operations/entry-photo-field";
import { editedWorkInstant, workInstantInput } from "../../lib/work-record-edit";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  apiGet, apiSend, intentAt, displayDateTime, groupThousands, idempotencyKey, moneyMinorUnits, sha256Hex,
  uploadEvidenceContent, type ApiRecord, type ApiState
} from "../module-client-utils";

import { authorityLost } from '../use-authorized-read';

interface EntryPage { readonly items: readonly ApiRecord[]; readonly next_cursor: string | null }
interface RevisionPage { readonly items: readonly ApiRecord[]; readonly next_cursor: string | null }
const idle: ApiState = { tone: "idle", message: "" };

function text(value: unknown): string { return typeof value === "string" ? value : ""; }
function record(entry: ApiRecord | null): ApiRecord { return entry?.record as ApiRecord ?? {}; }
function capability(entry: ApiRecord | null, name: "can_correct" | "can_cancel"): boolean {
  const capabilities = entry?.capabilities as ApiRecord | undefined;
  return capabilities?.[name] === true;
}
function money(entry: ApiRecord): string {
  const amount = entry.amount as ApiRecord | undefined;
  const units = text(amount?.minorUnits ?? amount?.minor_units);
  const currency = text(amount?.currency);
  if (!/^\d+$/u.test(units)) return "Amount unavailable";
  const padded = units.padStart(3, "0");
  return `${currency} ${groupThousands(padded.slice(0, -2))}.${padded.slice(-2)}`;
}
function localInput(instant: unknown): string {
  try { return workInstantInput(instant, Intl.DateTimeFormat().resolvedOptions().timeZone); }
  catch { return ''; }
}
function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return <label className="form-field"><span>{label}</span>{children}</label>;
}
function Notice({ state }: { readonly state: ApiState }) {
  return state.message === "" ? null : <p className={`module-message module-message--${state.tone}`}
    role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

export function MyEntriesClient() {
  const [items, setItems] = useState<readonly ApiRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<ApiRecord | null>(null);
  // FX-06: a correction's unsent typing is kept per entry in this app session; a confirmed save forgets it.
  const correctionRef = useRef<HTMLFormElement>(null);
  const selectedLocation = selected === null ? "" : text((selected.location as ApiRecord | undefined)?.id);
  const correctionKept = useKeptForm(correctionRef, { kind: "operations.correction", path: `/api/v1/locations/${selectedLocation}`, record: selected === null ? "none" : text(selected.id), label: "Correction" });
  const [revisions, setRevisions] = useState<readonly ApiRecord[]>([]);
  const [revisionCursor, setRevisionCursor] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [pendingEvidence, setPendingEvidence] = useState<ApiRecord | null>(null);
  const [readyEvidenceIds, setReadyEvidenceIds] = useState<readonly string[]>([]);
  const [state, setState] = useState<ApiState>({ tone: "idle", message: "Loading your entries…" });
  const [busy, setBusy] = useState(false);

  const listEpoch = useRef(0), detailEpoch = useRef(0);
  const detailPanel = useRef<HTMLElement | null>(null), detailTrigger = useRef<HTMLButtonElement | null>(null);
  function deny(error: unknown) {
    if (!authorityLost(error)) return;
    listEpoch.current++; detailEpoch.current++; setItems([]); setNextCursor(null); setSelected(null); setRevisions([]); setRevisionCursor(null); setPendingEvidence(null); setReadyEvidenceIds([]);
  }
  const load = useCallback(async (append = false, cursor: string | null = null) => {
    const g = ++listEpoch.current;
    setBusy(true);
    try {
      const query = new URLSearchParams({ status: statusFilter, type: typeFilter, limit: "25" });
      if (cursor !== null) query.set("cursor", cursor);
      const page = await apiGet<EntryPage>(`/api/v1/me/entries?${query.toString()}`);
      if (g !== listEpoch.current) return;
      setItems((current) => append ? [...current, ...(page.items ?? [])] : page.items ?? []);
      setNextCursor(page.next_cursor ?? null);
      if (!append) { detailEpoch.current++; setSelected(null); setRevisions([]); setRevisionCursor(null); }
      setState(idle);
    } catch (error) {
      if (g !== listEpoch.current) return;
      deny(error); setState({ tone: "error", message: error instanceof Error ? error.message : "Your entries could not be loaded." });
    } finally { setBusy(false); }
  }, [statusFilter, typeFilter]);

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    const list = listEpoch, detail = detailEpoch;
    return () => { window.clearTimeout(handle); list.current++; detail.current++; };
  }, [load]);

  async function openEntry(id: string) {
    const g = ++detailEpoch.current;
    setBusy(true);
    try {
      const [detail, history] = await Promise.all([
        apiGet<ApiRecord>(`/api/v1/me/entries/${id}`),
        apiGet<RevisionPage>(`/api/v1/me/entries/${id}/revisions?limit=25`)
      ]);
      if (g !== detailEpoch.current) return;
      setSelected(detail); window.requestAnimationFrame(() => detailPanel.current?.focus()); setRevisions(history.items ?? []); setRevisionCursor(history.next_cursor ?? null);
      setPendingEvidence(null); setReadyEvidenceIds([]);
      setState(idle);
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error); setState({ tone: "error", message: error instanceof Error ? error.message : "Entry details could not be loaded." });
    } finally { setBusy(false); }
  }
  async function refreshSelected() {
    if (selected === null) return;
    await openEntry(text(selected.id));
    setState({ tone: "success", message: "The current entry and revision history were refreshed." });
  }
  async function moreRevisions() {
    if (selected === null || revisionCursor === null) return;
    const g = detailEpoch.current;
    setBusy(true);
    try {
      const page = await apiGet<RevisionPage>(`/api/v1/me/entries/${text(selected.id)}/revisions?limit=25&cursor=${encodeURIComponent(revisionCursor)}`);
      if (g !== detailEpoch.current) return;
      setRevisions((current) => [...current, ...(page.items ?? [])]);
      setRevisionCursor(page.next_cursor ?? null);
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error);
      setState({ tone: "error", message: error instanceof Error ? error.message : "More history could not be loaded." });
    } finally { setBusy(false); }
  }

  async function correct(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null) return;
    const data = new FormData(event.currentTarget), current = record(selected);
    let occurredAt: string;
    try { occurredAt = editedWorkInstant(String(data.get('occurred_at') ?? ''), current.occurred_at, Intl.DateTimeFormat().resolvedOptions().timeZone); }
    catch (error) { return setState({ tone: 'error', message: error instanceof Error ? error.message : 'Enter a valid occurrence time.' }); }
    const amount = moneyMinorUnits(String(data.get("amount") ?? ""));
    if (amount === null || BigInt(amount) < 1n) {
      return setState({ tone: "error", message: "Enter a positive amount with two decimal places." });
    }
    const existingEvidence = Array.isArray(current.evidence_ids)
      ? current.evidence_ids.filter((value): value is string => typeof value === "string") : [];
    const expected = { expected_version: Number(current.version), occurred_at: occurredAt,
      notes: String(data.get("notes") ?? ""), amount: { currency: text((current.amount as ApiRecord)?.currency), minor_units: amount },
      evidence_ids: [...new Set([...existingEvidence, ...readyEvidenceIds])].sort() };
    let body: ApiRecord;
    if (selected.entry_type === "safe_drop") {
      body = { ...expected, category: current.category, pnc_machine_id: current.pnc_machine_id ?? null };
    } else {
      body = { ...expected, method: current.method, purpose: current.purpose,
        ...(current.vendor_id ? { vendor_id: current.vendor_id } : {}),
        ...(current.other_name ? { other_name: current.other_name } : {}),
        ...(current.invoice_number ? { invoice_number: current.invoice_number } : {}),
        ...(current.check_number ? { check_number: current.check_number } : {}),
        ...(current.pay_subject_id ? { pay_subject_id: current.pay_subject_id } : {}) };
    }
    const g = detailEpoch.current;
    setBusy(true);
    try {
      const result = await apiSend<{ entry: ApiRecord }>(`/api/v1/me/entries/${text(selected.id)}/corrections`, "POST", body, idempotencyKey("own-entry-correct"), undefined, undefined, intentAt('operations.correction', (selected.location as ApiRecord | undefined)?.id));
      correctionKept.saved();
      if (g !== detailEpoch.current) return;
      setSelected(result.entry); setPendingEvidence(null); setReadyEvidenceIds([]);
      setItems(previous => previous.map(item => item.id === result.entry.id ? result.entry : item));
      const history = await apiGet<RevisionPage>(`/api/v1/me/entries/${text(selected.id)}/revisions?limit=25`);
      if (g !== detailEpoch.current) return;
      setRevisions(history.items ?? []); setRevisionCursor(history.next_cursor ?? null);
      setState({ tone: "success", message: "Correction saved. The original revision remains in history." });
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error);
      const message = error instanceof Error ? error.message : "Correction was not saved.";
      setState({ tone: "error", message: `${message} Your form values are preserved. Refresh and review if the version changed.` });
    } finally { setBusy(false); }
  }

  async function uploadEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null) return;
    const chosen = new FormData(event.currentTarget).get("file");
    if (!(chosen instanceof File) || chosen.size < 1) {
      return setState({ tone: "error", message: "Choose a non-empty PDF, JPEG, PNG or CSV attachment." });
    }
    const file = await preparePhotoForUpload(chosen);
    const g = detailEpoch.current;
    setBusy(true);
    try {
      const intake = await apiSend<ApiRecord>(`/api/v1/me/entries/${text(selected.id)}/evidence`, "POST", {
        filename: file.name, media_type: file.type || "application/pdf", byte_size: file.size,
        sha256: await sha256Hex(file), purpose: "entry_attachment"
      }, idempotencyKey("own-entry-evidence"));
      await uploadEvidenceContent(`/api/v1/evidence/${text(intake.id)}/content`, file,
        idempotencyKey("own-entry-evidence-content"));
      if (g !== detailEpoch.current) return;
      setPendingEvidence({ ...intake, status: "quarantined" });
      setState({ tone: "success", message: "Attachment uploaded for private verification. Check its status before saving the correction." });
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error);
      setState({ tone: "error", message: error instanceof Error ? error.message : "Attachment upload failed." });
    } finally { setBusy(false); }
  }

  async function checkEvidence() {
    if (pendingEvidence === null) return;
    const g = detailEpoch.current;
    setBusy(true);
    try {
      const evidence = await apiGet<ApiRecord>(`/api/v1/evidence/${text(pendingEvidence.id)}`);
      if (g !== detailEpoch.current) return;
      setPendingEvidence(evidence);
      if (evidence.status === "clean") {
        setReadyEvidenceIds((currentIds) => [...new Set([...currentIds, text(evidence.id)])]);
        setState({ tone: "success", message: "Attachment verified and ready to link with the next correction." });
      } else {
        setState({ tone: "success", message: `Attachment status: ${text(evidence.status)}. Check again after verification finishes.` });
      }
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error);
      setState({ tone: "error", message: error instanceof Error ? error.message : "Attachment status could not be loaded." });
    } finally { setBusy(false); }
  }

  async function cancel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (selected === null) return;
    const reason = String(new FormData(event.currentTarget).get("reason") ?? "").trim();
    if (reason === "") return setState({ tone: "error", message: "Enter a cancellation reason." });
    const g = detailEpoch.current;
    setBusy(true);
    try {
      const result = await apiSend<{ entry: ApiRecord }>(`/api/v1/me/entries/${text(selected.id)}/cancellation`, "POST",
        { expected_version: Number(record(selected).version), cancellation_reason: reason }, idempotencyKey("own-entry-cancel"), undefined, undefined, intentAt('operations.cancellation', (selected.location as ApiRecord | undefined)?.id));
      if (g !== detailEpoch.current) return;
      setSelected(result.entry); setItems(previous => previous.map(item => item.id === result.entry.id ? result.entry : item));
      const history = await apiGet<RevisionPage>(`/api/v1/me/entries/${text(selected.id)}/revisions?limit=25`);
      if (g !== detailEpoch.current) return;
      setRevisions(history.items ?? []); setRevisionCursor(history.next_cursor ?? null);
      setState({ tone: "success", message: "Entry cancelled. Its revision and evidence links remain in history." });
    } catch (error) {
      if (g !== detailEpoch.current) return;
      deny(error);
      const message = error instanceof Error ? error.message : "Cancellation was not saved.";
      setState({ tone: "error", message: `${message} Your reason is preserved. Refresh and review if the version changed.` });
    } finally { setBusy(false); }
  }

  const current = record(selected);
  return <div className="module-stack">
    <section className="module-hero" aria-labelledby="my-entries-heading">
      <p className="module-eyebrow">Personal history</p>
      <h1 id="my-entries-heading">My Entries</h1>
      <p>Your own saved Safe Drops and payouts remain here when a former location is no longer available in Live operations. New entries still require current live access.</p>
    </section>
    <div className="module-toolbar">
      <label className="form-field"><span>Status</span><select value={statusFilter} onChange={(event) => { listEpoch.current++; detailEpoch.current++; setItems([]); setSelected(null); setStatusFilter(event.target.value); }}><option value="all">All</option><option value="active">Active</option><option value="cancelled">Cancelled</option></select></label>
      <label className="form-field"><span>Entry type</span><select value={typeFilter} onChange={(event) => { listEpoch.current++; detailEpoch.current++; setItems([]); setSelected(null); setTypeFilter(event.target.value); }}><option value="all">All</option><option value="safe_drop">Safe Drop</option><option value="payout">Payout</option></select></label>
      <button className="module-button module-button--secondary" disabled={busy} onClick={() => void load()} type="button">Refresh</button>
    </div>
    <Notice state={state} />
    <section className="module-card">
      <h2>Personal entries</h2>
      {busy && items.length === 0 ? <p className="empty-inline">Loading…</p> : items.length === 0 ? <p className="empty-inline">No personal entries match these filters.</p> : <div className="record-list">
        {items.map((entry) => <button className="record-row" type="button" key={text(entry.id)} onClick={event => { detailTrigger.current = event.currentTarget; void openEntry(text(entry.id)); }}>
          <span><strong>{entry.entry_type === "safe_drop" ? "Safe Drop" : "Payout"} · {money(entry)}</strong><small>{text((entry.location as ApiRecord)?.name)} · {text(entry.business_date)}</small></span>
          <span>{text(entry.status)}</span>
        </button>)}
      </div>}
      {nextCursor === null ? null : <button className="module-button module-button--secondary" disabled={busy} type="button" onClick={() => void load(true, nextCursor)}>Load more</button>}
    </section>

    {selected === null ? null : <section ref={detailPanel} tabIndex={-1} aria-label="Personal entry detail" className="module-card record-detail">
      <div className="section-heading-row"><div><p className="module-eyebrow">{text((selected.location as ApiRecord)?.name)}</p><h2>{selected.entry_type === "safe_drop" ? "Safe Drop" : "Payout"}</h2></div><div><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void refreshSelected()}>Refresh current version</button><button className="module-button module-button--secondary" type="button" onClick={() => { detailEpoch.current++; setSelected(null); setPendingEvidence(null); setReadyEvidenceIds([]); detailTrigger.current?.focus(); }}>Close</button></div></div>
      <dl className="detail-grid"><div><dt>Amount</dt><dd>{money(selected)}</dd></div><div><dt>Business date</dt><dd>{text(selected.business_date)}</dd></div><div><dt>Status</dt><dd>{text(selected.status)}</dd></div><div><dt>Original save</dt><dd>{displayDateTime(selected.original_saved_at)}</dd></div><div><dt>Correction deadline</dt><dd>{displayDateTime(selected.correction_deadline_at)}</dd></div><div><dt>Version</dt><dd>{String(current.version ?? "")}</dd></div></dl>
      {!capability(selected, "can_correct") && !capability(selected, "can_cancel") ? <p className="field-note">This entry can no longer be changed.</p> : null}
      <section className="record-panel"><h3>Attachments</h3>
        {Array.isArray(current.evidence_ids) && current.evidence_ids.length > 0 ? <EntryPhotoGallery evidenceIds={current.evidence_ids.map(String)} canView /> : <p className="empty-inline">No attachments are linked to this revision.</p>}
        {capability(selected, "can_correct") ? <form className="module-form" onSubmit={(event) => void uploadEvidence(event)}><Field label="Add attachment"><input name="file" type="file" accept="application/pdf,image/jpeg,image/png,text/csv" required /></Field><p className="field-note">Uploads are bound to this personal record and do not grant former-location evidence access.</p><button className="module-button module-button--secondary" disabled={busy}>Upload for verification</button></form> : null}
        {pendingEvidence === null ? null : <div><p className="field-note">Pending attachment {text(pendingEvidence.id).slice(0, 8)} · {text(pendingEvidence.status ?? pendingEvidence.state)}</p><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => void checkEvidence()}>Check attachment status</button></div>}
      </section>
      <div className="module-grid module-grid--two detail-actions">
        {capability(selected, "can_correct") ? <form ref={correctionRef} key={text(selected.id)} className="module-form" onSubmit={(event) => void correct(event)}>
          <KeptNotice session={correctionKept.session} />
          <h3>Correct entry</h3><p className="field-note">Occurrence time uses your browser timezone. Unchanged values preserve the original instant; changed ambiguous or nonexistent times must be replaced.</p><Field label="Occurred at"><input name="occurred_at" type="datetime-local" step="any" defaultValue={localInput(current.occurred_at)} required /></Field><Field label="Amount"><input name="amount" inputMode="decimal" defaultValue={money(selected).split(" ")[1]} required /></Field><Field label="Notes"><textarea name="notes" rows={3} defaultValue={text(current.notes)} /></Field><p className="field-note">Existing evidence links are always retained. Only clean uploads bound to this record can be added.</p><button className="module-button" disabled={busy}>Save correction</button>
        </form> : <div />}
        {capability(selected, "can_cancel") ? <KeptForm kind="entries.cancel-reason" locationId={text((selected.location as ApiRecord)?.id)} record={text(selected.id)} label="Cancellation reason" className="module-form consequential-action" onSubmit={(event) => void cancel(event)}><h3>Cancel entry</h3><Field label="Reason"><textarea name="reason" rows={3} required /></Field><button className="module-button module-button--danger" disabled={busy}>Cancel entry</button></KeptForm> : null}
      </div>
      <section className="record-panel"><h3>Revision history</h3>{revisions.length === 0 ? <p className="empty-inline">No revisions are available.</p> : <div className="record-list">{revisions.map((revision) => <div className="record-row" key={String(revision.revision_number)}><span><strong>Revision {String(revision.revision_number)}</strong><small>{displayDateTime(revision.committed_at)}</small></span><span>{text(revision.transition)}</span></div>)}</div>}{revisionCursor === null ? null : <button className="module-button module-button--secondary" disabled={busy} onClick={() => void moreRevisions()} type="button">Load more history</button>}</section>
    </section>}
  </div>;
}
