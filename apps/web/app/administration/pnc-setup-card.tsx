"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { LastChanged } from './last-changed';
import { apiGet, apiSend, idempotencyKey } from "../module-client-utils";
import { KeptNotice, useKeptState } from "../form-session";

/**
 * PNC setup (owner, 14 Nov 2026): the Site Name and safe serial printed at the top of the PNC closing receipt, and
 * which person each cashier name on the receipt is. Owners and partners change it; managers see it.
 */
interface Setup {
  readonly site_name: string | null; readonly safe_serial: string | null; readonly owner: boolean; readonly version: number;
  readonly cashiers: readonly { readonly name: string; readonly membership_id: string | null }[];
  readonly people: readonly { readonly membership_id: string; readonly name: string }[];
}
const errorText = (error: unknown) => error instanceof Error && error.message ? error.message : "Something went wrong. Try again.";

export function PncSetupCard({ locationId }: { readonly locationId: string }) {
  const url = `/api/v1/locations/${locationId}/pnc-setup`;
  const [setup, setSetup] = useState<Setup | null>(null), [failed, setFailed] = useState<string | null>(null);
  const [site, setSite] = useState(""), [serial, setSerial] = useState(""), [links, setLinks] = useState<Record<string, string>>({});
  const [extra, setExtra] = useState(""), [busy, setBusy] = useState(false), [message, setMessage] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      const value = await apiGet<Setup>(url);
      setSetup(value); setSite(value.site_name ?? ""); setSerial(value.safe_serial ?? "");
      setLinks(Object.fromEntries(value.cashiers.map((c) => [c.name, c.membership_id ?? ""])));
      setFailed(null);
    } catch (error) { setFailed(errorText(error)); }
  }, [url]);
  useEffect(() => { const first = window.setTimeout(() => void load(), 0); return () => window.clearTimeout(first); }, [load]);
  // FX-06: site, serial, cashier links and an added name are kept per location in this app session until a confirmed save.
  const kept = useKeptState({ kind: "pnc.setup", path: url, label: "PNC safe setup", ready: setup?.owner === true,
    value: { site, serial, links, extra }, initial: setup === null ? { site, serial, links, extra } : { site: setup.site_name ?? "", serial: setup.safe_serial ?? "",
      links: Object.fromEntries(setup.cashiers.map((c) => [c.name, c.membership_id ?? ""])), extra: "" },
    restore: (value) => { setSite(value.site); setSerial(value.serial); setLinks(value.links); setExtra(value.extra); } });
  if (failed) return <section className="module-card" id="pnc-setup"><h2>PNC safe</h2><p className="module-message module-message--error" role="alert">{failed}</p></section>;
  if (setup === null) return <section className="module-card" id="pnc-setup"><h2>PNC safe</h2><p className="field-note">Loading…</p></section>;
  const names = Object.keys(links).sort();
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (setup === null) return;
    setBusy(true); setMessage(null); kept.markSubmitted();
    try {
      await apiSend(url, "PUT", { expected_version: setup.version, site_name: site.trim(), safe_serial: serial.trim(),
        cashiers: names.filter((name) => links[name]).map((name) => ({ name, membership_id: links[name] })) }, idempotencyKey("pnc-setup"));
      kept.confirmSaved(); setMessage("PNC setup saved."); await load();
    } catch (error) { setMessage(errorText(error)); }
    finally { setBusy(false); }
  }
  function addName() {
    const name = extra.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9 ._-]{0,39}$/u.test(name) || name in links) return;
    setLinks({ ...links, [name]: "" }); setExtra("");
  }
  const edit = setup.owner;
  return <section className="module-card pnc-setup" id="pnc-setup" aria-labelledby="pnc-setup-h">
    <h2 id="pnc-setup-h">PNC safe</h2>
    <p className="field-note">Copy these from the top of any PNC closing receipt.{edit ? "" : " Only owners and managers can change them."}</p>
    <form className="module-stack" onSubmit={(event) => void save(event)}>
      <KeptNotice session={kept} />
      <div className="pnc-setup__fields">
        <label className="form-field"><span>Site Name</span><input value={site} readOnly={!edit} required maxLength={200} autoCapitalize="characters" onChange={(event) => setSite(event.target.value)} placeholder="BELC2" /></label>
        <label className="form-field"><span>Safe Serial Number (optional)</span><input value={serial} readOnly={!edit} maxLength={200} autoCapitalize="characters" onChange={(event) => setSerial(event.target.value)} placeholder="UG27867" /></label>
      </div>
      <fieldset className="pnc-setup__cashiers">
        <legend>Cashier names on the receipt</legend>
        <p className="field-note">Link each name printed on the receipt to a person, so the PNC details compare each person&apos;s drops with what the safe counted. Names show here after the first receipt that has them.</p>
        {names.length === 0 && <p className="field-note">No cashier names yet.</p>}
        {names.map((name) => <label key={name} className="pnc-setup__cashier"><span>{name}</span>
          <select value={links[name] ?? ""} disabled={!edit} onChange={(event) => setLinks({ ...links, [name]: event.target.value })}>
            <option value="">Not linked</option>
            {setup.people.map((person) => <option key={person.membership_id} value={person.membership_id}>{person.name}</option>)}
          </select></label>)}
        {edit && <div className="pnc-setup__add">
          <label className="form-field"><span>Add a name as printed</span><input value={extra} maxLength={40} autoCapitalize="characters" onChange={(event) => setExtra(event.target.value)} placeholder="AHMED" /></label>
          <button type="button" className="module-button module-button--secondary" onClick={addName}>Add name</button>
        </div>}
      </fieldset>
      <p className="field-note">Who can add the receipt: owners and managers any time; employees during a shift with “Sends the PNC report” ticked in the shift pattern.</p>
      {edit && <div className="fuel-ledger__actions"><button type="submit" className="module-button" disabled={busy || site.trim() === ""}>Save PNC setup</button></div>}
      {message && <p className="module-message" role="status">{message}</p>}
    </form>
    <LastChanged locationId={locationId} box="pnc_setup" />
  </section>;
}
