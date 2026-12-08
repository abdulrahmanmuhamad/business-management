"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { apiGet, apiSend, idempotencyKey } from "../module-client-utils";
import { KeptNotice, useKeptState } from "../form-session";
import { useConfirm } from "../confirm-dialog";
import { useToast } from "../toast";

type Area = "sales" | "fuel" | "payouts" | "receipts" | "pay" | "cash" | "lottery_ebt";
interface Entity { readonly id: string; readonly name: string; readonly locations: readonly { readonly id: string; readonly name: string }[] }
interface Accountant {
  readonly id: string; readonly version: number; readonly status: "invited" | "active"; readonly email: string; readonly name: string | null;
  readonly areas: readonly Area[]; readonly show_pay_rates: boolean; readonly ends_on: string | null; readonly activated_at: string | null;
  readonly invitation: { readonly state: "pending" | "redeemed" | "expired" | "revoked"; readonly expires_at: string };
  readonly legal_entities: readonly string[]; readonly locations: readonly string[]; readonly sees: readonly string[]; readonly expired: boolean;
}
interface Draft { legalEntities: string[]; locations: string[]; areas: Area[]; showPayRates: boolean; endsOn: string | null }

const areaRows: readonly { readonly area: Area; readonly name: string; readonly note: string; readonly under?: Area }[] = [
  { area: "sales", name: "Sales", note: "Inside sales, gas sales, sales tax (POS day report)" },
  { area: "fuel", name: "Fuel", note: "Gallons by grade, deliveries, tank over/short" },
  { area: "payouts", name: "Payouts", note: "Vendors, maintenance and owner expenses, with invoice numbers" },
  { area: "receipts", name: "Receipts and invoice photos", note: "Photos behind each payout", under: "payouts" },
  { area: "pay", name: "Employee pay", note: "Pay totals per person and period" },
  { area: "cash", name: "Cash & bank", note: "Safe drops, deposits, over/short, transfers" },
  { area: "lottery_ebt", name: "Lottery & EBT", note: "Lottery sales and payouts, EBT" }
];
const allAreas: Area[] = areaRows.map(row => row.area);
const emptyDraft = (): Draft => ({ legalEntities: [], locations: [], areas: [...allAreas], showPayRates: false, endsOn: null });
const draftOf = (item: Accountant): Draft => ({ legalEntities: [...item.legal_entities], locations: [...item.locations], areas: [...item.areas], showPayRates: item.show_pay_rates, endsOn: item.ends_on });
const dateText = (value: string) => new Date(`${value}T12:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric" });
const when = (value: string) => new Date(value).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

interface DeliveryCounts { readonly sent: number; readonly failed: number; readonly unsure: number; readonly waiting: number; readonly oldest_waiting_at: string | null }
interface DeliveryStatus {
  readonly channels: { readonly email: boolean; readonly push: boolean; readonly accountant_email: boolean; readonly reported_at: string | null };
  readonly accountant: DeliveryCounts & { readonly held: number }; readonly notices: DeliveryCounts & { readonly not_sent: number };
}
const waited = (at: string | null) => {
  if (at === null) return "";
  const minutes = Math.max(0, Math.round((Date.now() - new Date(at).getTime()) / 60_000));
  return minutes < 60 ? ` · oldest ${minutes} min` : minutes < 2880 ? ` · oldest ${Math.round(minutes / 60)} h` : ` · oldest ${Math.round(minutes / 1440)} days`;
};

/**
 * Email delivery (owner, 23 Nov 2026; Codex NTF-04): what happened to the emails to the accountant and to notice
 * push/email in the last 30 days, and what is waiting now. Counts only, no addresses or contents.
 */
function DeliveryCard() {
  const [status, setStatus] = useState<DeliveryStatus | null | "error">(null);
  const load = useCallback(() => { apiGet<DeliveryStatus>("/api/v1/delivery-status").then(setStatus, () => setStatus("error")); }, []);
  useEffect(() => { load(); }, [load]);
  return <section className="section-card" aria-labelledby="delivery-heading">
    <div className="accountants-item__head"><h2 id="delivery-heading">Email delivery</h2>
      <button className="module-button module-button--secondary" type="button" onClick={load}>Refresh</button></div>
    {status === null ? <p className="muted">Loading…</p> : status === "error" ? <p role="alert">Delivery status couldn’t be loaded. Try Refresh.</p> : <dl className="accountants-summary">
      <dt>Emails to your accountant</dt>
      <dd>{status.channels.accountant_email ? "Set up" : "Not set up: changes in closed months show in the app only"} · last 30 days: {status.accountant.sent} sent, {status.accountant.held} held back
        (access or the changes went away), {status.accountant.failed} failed, {status.accountant.unsure} not sure · {status.accountant.waiting} waiting{waited(status.accountant.oldest_waiting_at)}</dd>
      <dt>Notices by push and email</dt>
      <dd>Push {status.channels.push ? "set up" : "not set up"}, email {status.channels.email ? "set up" : "not set up"} · last 30 days: {status.notices.sent} sent, {status.notices.not_sent} not sent
        (turned off, no access or older than 12 hours), {status.notices.failed} failed, {status.notices.unsure} not sure · {status.notices.waiting} waiting{waited(status.notices.oldest_waiting_at)}</dd>
    </dl>}
  </section>;
}

/** Where he can look (LLCs and single locations) and what he can open. Shared by the invite and edit forms. */
function AccessFields({ entities, draft, setDraft }: { readonly entities: readonly Entity[]; readonly draft: Draft; readonly setDraft: (next: Draft) => void }) {
  const toggle = <T,>(list: readonly T[], value: T, on: boolean) => on ? [...list.filter(item => item !== value), value] : list.filter(item => item !== value);
  const setArea = (area: Area, on: boolean) => {
    let areas = toggle(draft.areas, area, on);
    if (area === "payouts" && !on) areas = areas.filter(item => item !== "receipts");
    if (area === "receipts" && on) areas = toggle(areas, "payouts", true);
    setDraft({ ...draft, areas, showPayRates: areas.includes("pay") && draft.showPayRates });
  };
  return <div className="accountants-fields">
    <fieldset className="accountants-group">
      <legend>Where he can look</legend>
      <p className="field-note">Ticking an LLC includes its locations, and any location you add to it later. Ticking a single location gives only that one.</p>
      {entities.map(entity => {
        const whole = draft.legalEntities.includes(entity.id);
        const picked = entity.locations.filter(location => draft.locations.includes(location.id)).length;
        return <div className="accountants-entity" key={entity.id}>
          <label className="toggle-field accountants-entity__name"><input type="checkbox" checked={whole}
            onChange={event => setDraft({ ...draft, legalEntities: toggle(draft.legalEntities, entity.id, event.target.checked),
              locations: event.target.checked ? draft.locations.filter(id => !entity.locations.some(location => location.id === id)) : draft.locations })} />
            <strong>{entity.name}</strong> <small>{whole ? "all locations, including new ones" : `${picked} of ${entity.locations.length} locations`}</small></label>
          <div className="accountants-entity__locations">{entity.locations.map(location => <label className="toggle-field" key={location.id}>
            <input type="checkbox" disabled={whole} checked={whole || draft.locations.includes(location.id)}
              onChange={event => setDraft({ ...draft, locations: toggle(draft.locations, location.id, event.target.checked) })} />{location.name}</label>)}</div>
        </div>;
      })}
      <p className="field-note">Money moved between a location he sees and one he doesn&rsquo;t shows only as &ldquo;Transfer to another location&rdquo; and the amount.</p>
    </fieldset>
    <fieldset className="accountants-group">
      <legend>What he can open</legend>
      <p className="field-note">He can only look and download. He can never add, change or cancel anything.</p>
      {areaRows.map(row => <label className={`toggle-field accountants-area${row.under ? " accountants-area--under" : ""}`} key={row.area}>
        <input type="checkbox" checked={draft.areas.includes(row.area)} onChange={event => setArea(row.area, event.target.checked)} />
        <span><strong>{row.name}</strong><small>{row.note}</small></span></label>)}
      <label className="toggle-field accountants-area accountants-area--under">
        <input type="checkbox" disabled={!draft.areas.includes("pay")} checked={draft.showPayRates} onChange={event => setDraft({ ...draft, showPayRates: event.target.checked })} />
        <span><strong>Show pay rates</strong><small>Also show each person&rsquo;s pay rate</small></span></label>
    </fieldset>
    <fieldset className="accountants-group">
      <legend>Access ends</legend>
      <label className="toggle-field"><input type="radio" name="ends" checked={draft.endsOn === null} onChange={() => setDraft({ ...draft, endsOn: null })} />Never, until I remove it</label>
      <label className="toggle-field"><input type="radio" name="ends" checked={draft.endsOn !== null} onChange={() => setDraft({ ...draft, endsOn: draft.endsOn ?? new Date().toISOString().slice(0, 10) })} />After this day
        <input type="date" aria-label="Last day of access" value={draft.endsOn ?? ""} disabled={draft.endsOn === null}
          onChange={event => setDraft({ ...draft, endsOn: event.target.value || null })} /></label>
    </fieldset>
  </div>;
}

function ready(draft: Draft): string | null {
  if (draft.legalEntities.length + draft.locations.length === 0) return "Pick at least one LLC or location.";
  if (draft.areas.length === 0) return "Pick at least one thing he can open.";
  return null;
}

export function AccountantsClient() {
  const [items, setItems] = useState<readonly Accountant[] | null>(null), [entities, setEntities] = useState<readonly Entity[]>([]);
  const [error, setError] = useState(""), [busy, setBusy] = useState(false), [link, setLink] = useState("");
  const [inviting, setInviting] = useState(false), [draft, setDraft] = useState<Draft>(emptyDraft()), [email, setEmail] = useState("");
  const [editing, setEditing] = useState<string | null>(null), [editDraft, setEditDraft] = useState<Draft>(emptyDraft());
  const [activity, setActivity] = useState<Record<string, readonly { action: string; subject: string; at: string }[]>>({});
  const confirm = useConfirm(), toast = useToast();
  // FX-06: the invitation (email and access) and an open access change are kept in this app session until a confirmed save;
  // Cancel or Discard clears them. Nothing here is a password or a token (the private link is never kept).
  const keptInvite = useKeptState({ kind: "accountants.invite", path: "", label: "Accountant invitation", value: { inviting, email, draft }, initial: { inviting, email: "", draft: emptyDraft() },
    restore: (value) => { setInviting(value.inviting); setEmail(value.email); setDraft(value.draft); } });
  const editedItem = items?.find(item => item.id === editing);
  const keptEdit = useKeptState({ kind: "accountants.access", path: "", label: "Accountant access change", value: { editing, editDraft },
    initial: { editing, editDraft: editedItem ? draftOf(editedItem) : editDraft }, ready: items !== null,
    restore: (value) => { setEditing(value.editing); setEditDraft(value.editDraft); } });

  const load = useCallback(async () => {
    try {
      const data = await apiGet<{ items: Accountant[]; legal_entities: Entity[] }>("/api/v1/accountants");
      setItems(data.items); setEntities(data.legal_entities); setError("");
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Accountants could not be loaded."); }
  }, []);
  useEffect(() => { const handle = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(handle); }, [load]);

  async function invite(event: FormEvent) {
    event.preventDefault();
    const problem = ready(draft);
    if (problem) { toast.error(problem); return; }
    setBusy(true); setLink(""); keptInvite.markSubmitted();
    try {
      const result = await apiSend<{ redeem_url: string; email_sent: boolean }>("/api/v1/accountants", "POST",
        { email, expiresInHours: 72, ...draft }, idempotencyKey("accountant-invite"));
      if (result.email_sent) toast.success("Invitation emailed. The link works for 3 days.");
      else { setLink(`${window.location.origin}${result.redeem_url}`); toast.info("The email could not be sent. Copy the link below and send it yourself."); }
      keptInvite.confirmSaved(); setInviting(false); setDraft(emptyDraft()); setEmail(""); await load();
    } catch (caught) { toast.error(caught instanceof Error ? caught.message : "The invitation could not be sent."); }
    finally { setBusy(false); }
  }
  async function save(item: Accountant) {
    const problem = ready(editDraft);
    if (problem) { toast.error(problem); return; }
    setBusy(true); keptEdit.markSubmitted();
    try {
      await apiSend(`/api/v1/accountants/${item.id}`, "PATCH", { version: item.version, ...editDraft }, idempotencyKey("accountant-update"));
      keptEdit.confirmSaved(); toast.success("Access saved."); setEditing(null); await load();
    } catch (caught) { toast.error(caught instanceof Error ? caught.message : "Access could not be saved."); }
    finally { setBusy(false); }
  }
  async function remove(item: Accountant) {
    const answer = await confirm({ title: item.status === "active" ? "Remove this accountant?" : "Withdraw this invitation?",
      message: item.status === "active" ? `${item.name ?? item.email} loses access right away. What he already downloaded stays with him.` : "The emailed link stops working.",
      confirmLabel: item.status === "active" ? "Remove access" : "Withdraw", tone: "danger" });
    if (!answer.confirmed) return;
    setBusy(true);
    try { await apiSend(`/api/v1/accountants/${item.id}?version=${item.version}`, "DELETE", {}, idempotencyKey("accountant-remove")); toast.success(item.status === "active" ? "Access removed." : "Invitation withdrawn."); await load(); }
    catch (caught) { toast.error(caught instanceof Error ? caught.message : "This could not be done."); }
    finally { setBusy(false); }
  }
  async function showActivity(item: Accountant) {
    try { const data = await apiGet<{ items: { action: string; subject: string; at: string }[] }>(`/api/v1/accountants/${item.id}/activity`); setActivity(now => ({ ...now, [item.id]: data.items })); }
    catch (caught) { toast.error(caught instanceof Error ? caught.message : "The list could not be loaded."); }
  }

  return <div className="accountants-page">
    <a className="text-link" href="/administration?view=people">‹ Back to People</a>
    <header className="owner-heading"><h1>Accountants</h1><p>Your accountant can look at and download the numbers you choose. He can never add, change or cancel anything.</p></header>
    {error ? <p className="module-message module-message--error" role="alert">{error}</p> : null}
    {link ? <div className="module-message module-message--warning" role="status"><p>Private link (shown once):</p><input readOnly value={link} aria-label="Private invitation link" onFocus={event => event.target.select()} /></div> : null}
    {!inviting ? <button className="module-button" type="button" onClick={() => setInviting(true)} disabled={items === null}>Invite an accountant</button>
      : <form className="section-card accountants-form" onSubmit={event => void invite(event)}>
        <h2>Invite an accountant</h2>
        <KeptNotice session={keptInvite} />
        <label className="form-field"><span>His email</span><input type="email" required maxLength={254} autoComplete="off" value={email} onChange={event => setEmail(event.target.value)} /></label>
        <AccessFields entities={entities} draft={draft} setDraft={setDraft} />
        <div className="button-cluster"><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { keptInvite.cancel(); setInviting(false); setDraft(emptyDraft()); setEmail(""); }}>Cancel</button>
          <button className="module-button" disabled={busy}>Send invitation</button></div>
      </form>}
    {items === null ? <p className="muted">Loading…</p> : items.length === 0 ? <p className="muted">No accountants yet.</p> : items.map(item => <section className="section-card accountants-item" key={item.id} aria-label={item.name ?? item.email}>
      <div className="accountants-item__head">
        <div><h2>{item.name ?? item.email}</h2><p className="muted">{item.name ? `${item.email} · ` : ""}{item.status === "active"
          ? item.expired ? `Access ended after ${dateText(item.ends_on ?? "")}` : `Active${item.ends_on ? ` until ${dateText(item.ends_on)}` : ""}`
          : item.invitation.state === "expired" ? "Invitation expired: withdraw it and invite again" : `Invitation sent · link works until ${when(item.invitation.expires_at)}`}</p></div>
        <div className="button-cluster">
          {editing !== item.id ? <button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { setEditing(item.id); setEditDraft(draftOf(item)); }}>Change access</button> : null}
          <button className="module-button module-button--danger" type="button" disabled={busy} onClick={() => void remove(item)}>{item.status === "active" ? "Remove access" : "Withdraw invitation"}</button>
        </div>
      </div>
      {editing === item.id ? <>
        <KeptNotice session={keptEdit} />
        <AccessFields entities={entities} draft={editDraft} setDraft={setEditDraft} />
        <div className="button-cluster"><button className="module-button module-button--secondary" type="button" disabled={busy} onClick={() => { keptEdit.cancel(); setEditing(null); }}>Cancel</button>
          <button className="module-button" type="button" disabled={busy} onClick={() => void save(item)}>Save changes</button></div>
      </> : <dl className="accountants-summary">
        <dt>Sees</dt><dd>{item.sees.join(", ") || "No locations"}</dd>
        <dt>Can open</dt><dd>{areaRows.filter(row => item.areas.includes(row.area)).map(row => row.name).join(", ")}{item.areas.includes("pay") ? item.show_pay_rates ? " (with pay rates)" : " (pay totals only)" : ""}</dd>
      </dl>}
      {item.status === "active" ? <details onToggle={event => { if ((event.target as HTMLDetailsElement).open) void showActivity(item); }}>
        <summary>What he looked at</summary>
        {(activity[item.id] ?? []).length === 0 ? <p className="muted">Nothing yet.</p> : <ul className="accountants-activity">{(activity[item.id] ?? []).map((entry, index) =>
          <li key={index}><span>{entry.action === "download" ? "Downloaded" : "Opened"} {entry.subject}</span><small>{when(entry.at)}</small></li>)}</ul>}
      </details> : null}
    </section>)}
    <DeliveryCard />
  </div>;
}
