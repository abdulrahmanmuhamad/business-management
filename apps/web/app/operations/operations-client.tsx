"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  apiGet,
  apiSend,
  displayDateTime,
  displayMoney,
  idleState,
  idempotencyKey,
  moneyMinorUnits,
  shortId,
  today,
  toInstant,
  valueOf,
  type ApiRecord,
  type ApiState,
  type PageResult
} from "../module-client-utils";

interface OperationsClientProps {
  readonly locationId: string;
  readonly locationName: string;
}

function Field({ label, children }: { readonly label: string; readonly children: React.ReactNode }) {
  return (
    <label className="form-field">
      <span>{label}</span>
      {children}
    </label>
  );
}

function Notice({ state }: { readonly state: ApiState }) {
  if (state.message === "") return null;
  return <p className={`module-message module-message--${state.tone}`} role={state.tone === "error" ? "alert" : "status"}>{state.message}</p>;
}

function RecordList({
  title,
  items,
  onSelect,
  empty
}: {
  readonly title: string;
  readonly items: readonly ApiRecord[];
  readonly onSelect?: (item: ApiRecord) => void;
  readonly empty: string;
}) {
  return (
    <section className="record-panel" aria-labelledby={`${title.replace(/\s+/gu, "-").toLowerCase()}-heading`}>
      <h3 id={`${title.replace(/\s+/gu, "-").toLowerCase()}-heading`}>{title}</h3>
      {items.length === 0 ? <p className="empty-inline">{empty}</p> : (
        <div className="record-list">
          {items.map((item) => (
            <button className="record-row" type="button" key={String(item.id)} onClick={() => onSelect?.(item)}>
              <span>
                <strong>{valueOf(item, "category") || valueOf(item, "purpose") || valueOf(item, "name") || shortId(item.id)}</strong>
                <small>{displayDateTime(item.occurred_at) || valueOf(item, "business_date") || valueOf(item, "status")}</small>
              </span>
              <span>{displayMoney(item.amount)}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function OperationsClient({ locationId, locationName }: OperationsClientProps) {
  const [businessDate, setBusinessDate] = useState(today());
  const [safeDrops, setSafeDrops] = useState<readonly ApiRecord[]>([]);
  const [safeTotals, setSafeTotals] = useState<ApiRecord | null>(null);
  const [payouts, setPayouts] = useState<readonly ApiRecord[]>([]);
  const [vendors, setVendors] = useState<readonly ApiRecord[]>([]);
  const [employeeLocations, setEmployeeLocations] = useState<readonly ApiRecord[]>([]);
  const [selected, setSelected] = useState<ApiRecord | null>(null);
  const [status, setStatus] = useState<ApiState>(idleState);
  const [busy, setBusy] = useState(false);

  const endpoints = useMemo(() => ({
    safeDrops: `/api/v1/locations/${locationId}/safe-drops`,
    payouts: `/api/v1/locations/${locationId}/payouts`,
    vendors: `/api/v1/locations/${locationId}/vendors`,
    employeeLocations: `/api/v1/locations/${locationId}/employee-locations`
  }), [locationId]);

  async function load() {
    setStatus({ tone: "idle", message: "Loading operations records..." });
    try {
      const [safePage, payoutPage, vendorPage, employeePage] = await Promise.all([
        apiGet<PageResult>(`${endpoints.safeDrops}?business_date=${businessDate}&limit=25`),
        apiGet<PageResult>(`${endpoints.payouts}?business_date=${businessDate}&limit=25`),
        apiGet<PageResult>(`${endpoints.vendors}?limit=100`),
        apiGet<PageResult>(`${endpoints.employeeLocations}?limit=100`)
      ]);
      setSafeDrops(safePage.items ?? []);
      setSafeTotals((safePage.safe_drop_totals as ApiRecord | undefined) ?? null);
      setPayouts(payoutPage.items ?? []);
      setVendors(vendorPage.items ?? []);
      setEmployeeLocations(employeePage.items ?? []);
      setStatus(idleState);
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Operations records could not be loaded." });
    }
  }

  useEffect(() => {
    const handle = window.setTimeout(() => { void load(); }, 0);
    return () => window.clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessDate, endpoints.safeDrops, endpoints.payouts, endpoints.vendors, endpoints.employeeLocations]);

  async function createSafeDrop(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const category = String(form.get("category") ?? "");
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    const occurred = toInstant(String(form.get("occurred_at") ?? ""));
    if (amount === null || occurred === null) {
      setStatus({ tone: "error", message: "Enter a valid amount and occurrence time." });
      return;
    }
    if (category === "PNC Safe") {
      setStatus({ tone: "error", message: "PNC Safe requires a machine selector API before this can be a finished business action." });
      return;
    }
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(endpoints.safeDrops, "POST", {
        occurred_at: occurred,
        shift_assignment_id: null,
        category,
        amount: { currency: "USD", minor_units: amount },
        pnc_machine_id: null,
        notes: String(form.get("notes") ?? "")
      }, idempotencyKey("safe-drop"));
      setStatus({ tone: "success", message: `Safe Drop saved. Record ${shortId(result.id)} is available in the list.` });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Safe Drop was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function createVendor(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "").trim();
    if (name === "") return setStatus({ tone: "error", message: "Vendor name is required." });
    setBusy(true);
    try {
      await apiSend<ApiRecord>(endpoints.vendors, "POST", { name, location_ids: [locationId] }, idempotencyKey("vendor"));
      setStatus({ tone: "success", message: "Vendor saved and available for payout selection." });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Vendor was not saved." });
    } finally {
      setBusy(false);
    }
  }

  async function createPayout(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const purpose = String(form.get("purpose") ?? "");
    const method = String(form.get("method") ?? "");
    const amount = moneyMinorUnits(String(form.get("amount") ?? ""));
    const occurred = toInstant(String(form.get("occurred_at") ?? ""));
    if (amount === null || occurred === null) return setStatus({ tone: "error", message: "Enter a valid amount and occurrence time." });
    const body: ApiRecord = {
      occurred_at: occurred,
      shift_assignment_id: null,
      method,
      purpose,
      amount: { currency: "USD", minor_units: amount },
      notes: String(form.get("notes") ?? "")
    };
    if (method === "Check") body.check_number = String(form.get("check_number") ?? "").trim() || undefined;
    if (purpose === "Vendor") {
      const vendorMode = String(form.get("vendor_mode") ?? "permanent");
      body.invoice_number = String(form.get("invoice_number") ?? "").trim();
      if (vendorMode === "other") body.other_name = String(form.get("other_name") ?? "").trim();
      else body.vendor_id = String(form.get("vendor_id") ?? "");
    }
    if (purpose === "Payroll") body.pay_subject_id = String(form.get("pay_subject_id") ?? "");
    setBusy(true);
    try {
      const result = await apiSend<ApiRecord>(endpoints.payouts, "POST", body, idempotencyKey("payout"));
      const record = "payout" in result && typeof result.payout === "object" && result.payout !== null
        ? result.payout as ApiRecord : result;
      setStatus({ tone: "success", message: `Payout saved. Record ${shortId(record.id)} can be reopened from the list.` });
      event.currentTarget.reset();
      await load();
    } catch (error) {
      setStatus({ tone: "error", message: error instanceof Error ? error.message : "Payout was not saved." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="module-stack">
      <section className="module-hero" aria-labelledby="operations-heading">
        <p className="module-eyebrow">{locationName}</p>
        <h1 id="operations-heading">Operations Records</h1>
        <p>Record and recover Safe Drops, payouts, vendors and payroll-subject payout selections using the authenticated location APIs.</p>
      </section>

      <div className="module-toolbar">
        <Field label="Business date">
          <input type="date" value={businessDate} onChange={(event) => setBusinessDate(event.target.value)} />
        </Field>
        <button className="module-button module-button--secondary" type="button" onClick={() => void load()}>Refresh</button>
      </div>
      <Notice state={status} />

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void createSafeDrop(event)}>
          <h2>New Safe Drop</h2>
          <Field label="Category">
            <select name="category" defaultValue="Reg Safe">
              <option>Reg Safe</option>
              <option>Liquid Cash</option>
              <option>PNC Safe</option>
            </select>
          </Field>
          <Field label="Amount">
            <input name="amount" inputMode="decimal" placeholder="125.00" />
          </Field>
          <Field label="Occurred at">
            <input name="occurred_at" type="datetime-local" />
          </Field>
          <Field label="Notes">
            <textarea name="notes" rows={3} />
          </Field>
          <p className="field-note">PNC Safe is shown but blocked until the backend exposes authorized PNC machine discovery.</p>
          <button className="module-button" disabled={busy} type="submit">Save Safe Drop</button>
        </form>

        <form className="module-card module-form" onSubmit={(event) => void createPayout(event)}>
          <h2>New Payout</h2>
          <div className="segmented-fields">
            <Field label="Purpose">
              <select name="purpose" defaultValue="Vendor">
                <option>Vendor</option>
                <option>Payroll</option>
                <option>Owner Expense</option>
              </select>
            </Field>
            <Field label="Method">
              <select name="method" defaultValue="Cash">
                <option>Cash</option>
                <option>Check</option>
              </select>
            </Field>
          </div>
          <Field label="Amount"><input name="amount" inputMode="decimal" placeholder="80.00" /></Field>
          <Field label="Occurred at"><input name="occurred_at" type="datetime-local" /></Field>
          <Field label="Vendor selector"><select name="vendor_id">{vendors.map((vendor) => <option key={String(vendor.id)} value={String(vendor.id)}>{valueOf(vendor, "name")}</option>)}</select></Field>
          <Field label="Vendor mode"><select name="vendor_mode"><option value="permanent">Permanent vendor</option><option value="other">Other vendor</option></select></Field>
          <Field label="Other vendor"><input name="other_name" /></Field>
          <Field label="Invoice number"><input name="invoice_number" /></Field>
          <Field label="Payroll subject"><select name="pay_subject_id">{employeeLocations.map((item) => <option key={String(item.id)} value={String(item.id)}>{shortId(item.id)} {valueOf(item, "payroll_state")}</option>)}</select></Field>
          <Field label="Check number"><input name="check_number" /></Field>
          <Field label="Notes"><textarea name="notes" rows={3} /></Field>
          <button className="module-button" disabled={busy} type="submit">Save Payout</button>
        </form>
      </div>

      <div className="module-grid module-grid--two">
        <form className="module-card module-form" onSubmit={(event) => void createVendor(event)}>
          <h2>New Vendor</h2>
          <Field label="Vendor name"><input name="name" /></Field>
          <button className="module-button module-button--secondary" disabled={busy} type="submit">Add Vendor</button>
        </form>

        <section className="module-card">
          <h2>Safe Drop Totals</h2>
          {safeTotals === null ? <p className="empty-inline">No totals loaded.</p> : (
            <dl className="metric-list">
              <div><dt>PNC Safe</dt><dd>{displayMoney(safeTotals.pnc_safe)}</dd></div>
              <div><dt>Reg Safe</dt><dd>{displayMoney(safeTotals.reg_safe)}</dd></div>
              <div><dt>Liquid Cash</dt><dd>{displayMoney(safeTotals.liquid_cash)}</dd></div>
              <div><dt>Total</dt><dd>{displayMoney(safeTotals.total)}</dd></div>
            </dl>
          )}
        </section>
      </div>

      <div className="module-grid module-grid--two">
        <RecordList title="Safe Drops" items={safeDrops} empty="No Safe Drops for this date." onSelect={setSelected} />
        <RecordList title="Payouts" items={payouts} empty="No payouts for this date." onSelect={setSelected} />
      </div>

      {selected === null ? null : (
        <section className="module-card record-detail" aria-labelledby="selected-record-heading">
          <h2 id="selected-record-heading">Selected Record</h2>
          <pre>{JSON.stringify(selected, null, 2)}</pre>
          <button className="module-button module-button--secondary" type="button" onClick={() => setSelected(null)}>Close detail</button>
        </section>
      )}
    </div>
  );
}
