"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

type ApiState<T> = { status: "loading" } | { status: "error"; message: string } | { status: "ready"; value: T };
type Money = { currency: string; minor_units: string };
type SafeDrop = { id: string; category: string; amount: Money; occurred_at: string; notes: string };
type SafeDropPage = { items: SafeDrop[]; next_cursor: string | null; safe_drop_totals: { pnc_safe: Money; reg_safe: Money; liquid_cash: Money; total: Money } };
type Vendor = { id: string; name: string; location_bindings: { location_id: string }[] };
type VendorPage = { items: Vendor[]; next_cursor: string | null };
type Payout = { id: string; projection: "authorized" | "creator_amount" | "restricted"; purpose: string; method?: string; amount?: Money; invoice_number?: string; other_name?: string; notes?: string; business_date: string };
type PayoutPage = { items: Payout[]; next_cursor: string | null };
type Evidence = { id: string; status: string; media_type: string; byte_size: number; created_at: string };

function dollars(money: Money | undefined): string {
  if (money === undefined) return "Amount private";
  const digits = money.minor_units.padStart(3, "0");
  return new Intl.NumberFormat("en-US", { style: "currency", currency: money.currency }).format(Number(`${digits.slice(0, -2)}.${digits.slice(-2)}`));
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
  if (!response.ok) throw new Error(body?.message ?? body?.error?.replaceAll("_", " ") ?? `Request failed (${response.status})`);
  return body as T;
}

function key(): string { return crypto.randomUUID(); }

export function OperationsWorkspace({ locationId, businessDate, pncMachineId, evidenceId, payrollSubjectId, canMutate,
  canViewEvidence, canMutateEvidence, availableLocations }: {
  readonly locationId: string; readonly businessDate: string; readonly pncMachineId: string | null;
  readonly evidenceId: string | null; readonly payrollSubjectId: string | null; readonly canMutate: boolean;
  readonly canViewEvidence: boolean; readonly canMutateEvidence: boolean;
  readonly availableLocations: readonly { readonly id: string; readonly name: string }[];
}) {
  const [drops, setDrops] = useState<ApiState<SafeDropPage>>({ status: "loading" });
  const [vendors, setVendors] = useState<ApiState<VendorPage>>({ status: "loading" });
  const [payouts, setPayouts] = useState<ApiState<PayoutPage>>({ status: "loading" });
  const [evidence, setEvidence] = useState<ApiState<Evidence> | null>(evidenceId === null ? null : { status: "loading" });
  const [activeEvidenceId, setActiveEvidenceId] = useState(evidenceId);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const base = `/api/v1/locations/${locationId}`;
  const queryDate = encodeURIComponent(businessDate);
  const loadDrops = useCallback(async (cursor?: string) => {
    try { setDrops({ status: "ready", value: await api(`${base}/safe-drops?business_date=${queryDate}&limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) }); }
    catch (error) { setDrops({ status: "error", message: error instanceof Error ? error.message : "Safe Drops are unavailable." }); }
  }, [base, queryDate]);
  const loadVendors = useCallback(async (cursor?: string) => {
    try { setVendors({ status: "ready", value: await api(`${base}/vendors?limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) }); }
    catch (error) { setVendors({ status: "error", message: error instanceof Error ? error.message : "Vendors are unavailable." }); }
  }, [base]);
  const loadPayouts = useCallback(async (cursor?: string) => {
    try { setPayouts({ status: "ready", value: await api(`${base}/payouts?business_date=${queryDate}&limit=5${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`) }); }
    catch (error) { setPayouts({ status: "error", message: error instanceof Error ? error.message : "Payouts are unavailable." }); }
  }, [base, queryDate]);
  const loadEvidence = useCallback(async (id = activeEvidenceId) => {
    if (id === null) { setEvidence(null); return; }
    try { setEvidence({ status: "ready", value: await api(`/api/v1/evidence/${id}`) }); }
    catch (error) { setEvidence({ status: "error", message: error instanceof Error ? error.message : "Evidence is unavailable." }); }
  }, [activeEvidenceId]);
  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      api<SafeDropPage>(`${base}/safe-drops?business_date=${queryDate}&limit=5`),
      api<VendorPage>(`${base}/vendors?limit=5`),
      api<PayoutPage>(`${base}/payouts?business_date=${queryDate}&limit=5`)
    ]).then(([dropResult, vendorResult, payoutResult]) => {
      if (!active) return;
      setDrops(dropResult.status === "fulfilled" ? { status: "ready", value: dropResult.value } : { status: "error", message: dropResult.reason instanceof Error ? dropResult.reason.message : "Safe Drops are unavailable." });
      setVendors(vendorResult.status === "fulfilled" ? { status: "ready", value: vendorResult.value } : { status: "error", message: vendorResult.reason instanceof Error ? vendorResult.reason.message : "Vendors are unavailable." });
      setPayouts(payoutResult.status === "fulfilled" ? { status: "ready", value: payoutResult.value } : { status: "error", message: payoutResult.reason instanceof Error ? payoutResult.reason.message : "Payouts are unavailable." });
    });
    if (evidenceId !== null) void api<Evidence>(`/api/v1/evidence/${evidenceId}`).then(
      (value) => { if (active) setEvidence({ status: "ready", value }); },
      (error: unknown) => { if (active) setEvidence({ status: "error", message: error instanceof Error ? error.message : "Evidence is unavailable." }); }
    );
    return () => { active = false; };
  }, [base, evidenceId, queryDate]);
  const vendorOptions = useMemo(() => vendors.status === "ready" ? vendors.value.items : [], [vendors]);

  async function submit(event: FormEvent<HTMLFormElement>, endpoint: string, payload: Record<string, unknown>, reload: () => Promise<void>) {
    event.preventDefault(); const form = event.currentTarget; setBusy(true); setMessage("");
    try {
      await api(`${base}/${endpoint}`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key() }, body: JSON.stringify(payload) });
      setMessage("Saved successfully."); await reload(); form.reset();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Unable to save. Try again."); }
    finally { setBusy(false); }
  }

  async function uploadEvidence(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); const form = event.currentTarget; setBusy(true); setMessage(""); const data = new FormData(form);
    try {
      const bytes = new TextEncoder().encode(String(data.get("contents")));
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const sha256 = [...digest].map((value) => value.toString(16).padStart(2, "0")).join("");
      const slot = await api<{ id: string }>(`${base}/evidence`, { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key() },
        body: JSON.stringify({ filename: String(data.get("filename")), media_type: "text/csv", byte_size: bytes.byteLength, sha256, purpose: "entry_attachment" }) });
      await api(`/api/v1/evidence/${slot.id}/content`, { method: "PUT", headers: { "content-type": "application/octet-stream", "idempotency-key": key() }, body: bytes });
      setActiveEvidenceId(slot.id); setEvidence({ status: "error", message: "Verification is queued. Try metadata again in a moment." });
      setMessage("Private Evidence uploaded and queued for verification."); form.reset();
    } catch (error) { setMessage(error instanceof Error ? error.message : "Evidence could not be uploaded."); }
    finally { setBusy(false); }
  }

  return <div className="workspace-stack">
    <div className="metric-grid">
      <section className="metric-card"><span>Business date</span><strong>{businessDate}</strong><small>Location-local operational day</small></section>
      <section className="metric-card"><span>Safe Drops</span><strong>{drops.status === "ready" ? dollars(drops.value.safe_drop_totals.total) : "—"}</strong><small>Authoritative authorized total</small></section>
      <section className="metric-card"><span>Access</span><strong>{canMutate ? "Create + view" : "View only"}</strong><small>Checked again by every request</small></section>
    </div>
    <p className="action-message" role="status" aria-live="polite">{message}</p>

    <section className="workspace-panel" id="safe-drops"><div className="workspace-panel__heading"><div><p className="eyebrow">Daily operations</p><h2>Safe Drops</h2></div><span className="status-chip">PNC / Reg / Liquid</span></div>
      {drops.status === "loading" ? <div className="skeleton" role="status">Loading Safe Drops…</div> : drops.status === "error" ? <ErrorState message={drops.message} retry={loadDrops} /> : <>
        <div className="totals-row"><span>PNC <strong>{dollars(drops.value.safe_drop_totals.pnc_safe)}</strong></span><span>Reg <strong>{dollars(drops.value.safe_drop_totals.reg_safe)}</strong></span><span>Liquid <strong>{dollars(drops.value.safe_drop_totals.liquid_cash)}</strong></span></div>
        {drops.value.items.length === 0 ? <div className="demo-empty">No Safe Drops on this business date.</div> : <div className="record-list">{drops.value.items.map((item) => <article key={item.id}><div><strong>{item.category}</strong><span>{new Date(item.occurred_at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</span></div><b>{dollars(item.amount)}</b><p>{item.notes || "No note"}</p></article>)}</div>}
        {drops.value.next_cursor ? <button className="secondary-button" onClick={() => void loadDrops(drops.value.next_cursor ?? undefined)}>Next 5 Safe Drops</button> : null}
      </>}
      {canMutate ? <form className="compact-form" onSubmit={(event) => { const data = new FormData(event.currentTarget); const category = String(data.get("category")); void submit(event, "safe-drops", {
        occurred_at: new Date().toISOString(), shift_assignment_id: null, notes: String(data.get("notes") ?? ""), category,
        amount: { currency: "USD", minor_units: String(data.get("amount")) }, pnc_machine_id: category === "PNC Safe" ? pncMachineId : null
      }, loadDrops); }}><h3>Add a Safe Drop</h3><label>Category<select name="category" required><option>PNC Safe</option><option>Reg Safe</option><option>Liquid Cash</option></select></label>
        <label>Amount in cents<input name="amount" inputMode="numeric" pattern="[1-9][0-9]*" placeholder="90000" required /></label><label>Note<input name="notes" maxLength={4000} /></label><button disabled={busy || pncMachineId === null}>Save Safe Drop</button></form> : <ReadOnlyNote />}
    </section>

    <section className="workspace-panel" id="vendors"><div className="workspace-panel__heading"><div><p className="eyebrow">Reusable payees</p><h2>Permanent vendors</h2></div></div>
      {vendors.status === "loading" ? <div className="skeleton" role="status">Loading vendors…</div> : vendors.status === "error" ? <ErrorState message={vendors.message} retry={loadVendors} /> : <>
        <div className="record-list compact">{vendors.value.items.map((vendor) => <article key={vendor.id}><div><strong>{vendor.name}</strong><span>{vendor.location_bindings.length === 1 ? "One location" : `${vendor.location_bindings.length} locations`}</span></div></article>)}</div>
        {vendors.value.next_cursor ? <button className="secondary-button" onClick={() => void loadVendors(vendors.value.next_cursor ?? undefined)}>Next 5 vendors</button> : null}
      </>}
      {canMutate ? <form className="compact-form" onSubmit={(event) => { const data = new FormData(event.currentTarget); void submit(event, "vendors", { name: String(data.get("name")), location_ids: data.getAll("locations").map(String) }, loadVendors); }}><h3>Add a permanent vendor</h3><label>Display name<input name="name" required maxLength={200} /></label><fieldset><legend>Available locations</legend>{availableLocations.map((location) => <label className="check-label" key={location.id}><input type="checkbox" name="locations" value={location.id} defaultChecked={location.id === locationId} required={location.id === locationId} />{location.name}</label>)}</fieldset><button disabled={busy}>Create vendor</button></form> : <ReadOnlyNote />}
    </section>

    <section className="workspace-panel" id="payouts"><div className="workspace-panel__heading"><div><p className="eyebrow">Cash and checks</p><h2>Payouts</h2></div><span className="status-chip">Privacy projected by server</span></div>
      {payouts.status === "loading" ? <div className="skeleton" role="status">Loading payouts…</div> : payouts.status === "error" ? <ErrorState message={payouts.message} retry={loadPayouts} /> : <>
        <div className="record-list">{payouts.value.items.map((item) => <article key={item.id}><div><strong>{item.purpose}</strong><span>{item.projection === "authorized" ? `${item.method} · ${item.invoice_number ?? item.other_name ?? "No invoice"}` : item.projection === "creator_amount" ? "Your submitted amount" : "Details restricted"}</span></div><b>{dollars(item.amount)}</b>{item.notes ? <p>{item.notes}</p> : null}</article>)}</div>
        {payouts.value.next_cursor ? <button className="secondary-button" onClick={() => void loadPayouts(payouts.value.next_cursor ?? undefined)}>Next 5 payouts</button> : null}
      </>}
      {canMutate ? <PayoutForm busy={busy} vendors={vendorOptions} evidenceId={activeEvidenceId} payrollSubjectId={payrollSubjectId} onSubmit={(event, payload) => submit(event, "payouts", payload, loadPayouts)} /> : <ReadOnlyNote />}
    </section>

    {canViewEvidence ? <section className="workspace-panel" id="evidence"><div className="workspace-panel__heading"><div><p className="eyebrow">Private supporting file</p><h2>Evidence</h2></div><span className="status-chip">Private · authorized requests only</span></div>
      {evidence === null ? <div className="demo-empty">No Evidence is attached to this demo location yet.</div> : evidence.status === "loading" ? <div className="skeleton">Loading Evidence metadata…</div> : evidence.status === "error" ? <ErrorState message={evidence.message} retry={loadEvidence} /> : <article className="evidence-summary"><div><strong>{evidence.value.status === "clean" ? "Verified Evidence" : "Evidence pending verification"}</strong><span>{evidence.value.media_type} · {evidence.value.byte_size.toLocaleString()} bytes</span></div>{evidence.value.status === "clean" ? <a className="secondary-button" href={`/api/v1/evidence/${evidence.value.id}/download`}>Download authorized file</a> : null}</article>}
      {canMutateEvidence ? <form className="compact-form" onSubmit={(event) => void uploadEvidence(event)}><h3>Upload a fictional invoice</h3><label>Filename<input name="filename" defaultValue="owner-demo-invoice.csv" required pattern="[^/\\]+" /></label><label>CSV contents<textarea name="contents" defaultValue={"invoice,amount\nDEMO-001,125.00\n"} required rows={3} /></label><button disabled={busy}>Start and upload Evidence</button></form> : <ReadOnlyNote />}
    </section> : null}
  </div>;
}

function ErrorState({ message, retry }: { readonly message: string; readonly retry: () => Promise<void> }) {
  return <div className="error-state" role="alert"><strong>Couldn’t load this section.</strong><p>{message}</p><button onClick={() => void retry()}>Try again</button></div>;
}
function ReadOnlyNote() { return <p className="read-only-note">You can review this information. Your current role or support mode does not allow changes.</p>; }

function PayoutForm({ busy, vendors, evidenceId, payrollSubjectId, onSubmit }: { readonly busy: boolean; readonly vendors: readonly Vendor[];
  readonly evidenceId: string | null; readonly payrollSubjectId: string | null;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>, payload: Record<string, unknown>) => Promise<void> }) {
  const [purpose, setPurpose] = useState("Vendor"); const [method, setMethod] = useState("Check");
  return <form className="compact-form" onSubmit={(event) => { const data = new FormData(event.currentTarget); const payload: Record<string, unknown> = {
    occurred_at: new Date().toISOString(), shift_assignment_id: null, method, purpose,
    amount: { currency: "USD", minor_units: String(data.get("amount")) }, notes: String(data.get("notes") ?? ""),
    ...(data.get("attach") === "yes" && evidenceId ? { evidence_ids: [evidenceId] } : {})
  }; if (method === "Check" && String(data.get("check_number") ?? "").trim()) payload.check_number = String(data.get("check_number"));
    if (purpose === "Vendor") { payload.invoice_number = String(data.get("invoice_number")); const vendorId = String(data.get("vendor_id") ?? ""); if (vendorId) payload.vendor_id = vendorId; else payload.other_name = String(data.get("other_name")); }
    if (purpose === "Payroll") payload.pay_subject_id = payrollSubjectId; void onSubmit(event, payload);
  }}><h3>Add a payout</h3><label>Purpose<select name="purpose" value={purpose} onChange={(event) => setPurpose(event.target.value)}><option>Vendor</option><option>Payroll</option><option>Owner Expense</option></select></label>
    <label>Method<select name="method" value={method} onChange={(event) => setMethod(event.target.value)}><option>Cash</option><option>Check</option></select></label>
    <label>Amount in cents<input name="amount" inputMode="numeric" pattern="[1-9][0-9]*" required /></label>
    {method === "Check" ? <label>Check number <span>(optional for this location)</span><input name="check_number" maxLength={80} /></label> : null}
    {purpose === "Vendor" ? <><label>Permanent vendor<select name="vendor_id"><option value="">Other vendor</option>{vendors.map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.name}</option>)}</select></label><label>Other vendor name<input name="other_name" maxLength={200} /></label><label>Invoice number<input name="invoice_number" maxLength={120} required /></label></> : null}
    {purpose === "Payroll" && payrollSubjectId === null ? <p className="field-help">No eligible employee assignment is available.</p> : null}
    <label>Note<input name="notes" maxLength={4000} /></label>{evidenceId ? <label className="check-label"><input type="checkbox" name="attach" value="yes" /> Attach verified fictional invoice evidence</label> : null}
    <button disabled={busy || purpose === "Payroll" && payrollSubjectId === null}>Save payout</button></form>;
}
