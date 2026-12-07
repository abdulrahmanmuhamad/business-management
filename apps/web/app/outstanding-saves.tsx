"use client";
import { useCallback, useEffect, useState } from "react";
import { attemptId, intentOpenedEvent, resolveIntent } from "./module-client-utils";
import { announceChange, useRefreshSignal } from "./refresh-signal";
import { shortReference } from "./api-errors";

/**
 * FX-07 / UX-02: saves whose answer never arrived. Each is resolved with its ORIGINAL command: the same method, path,
 * body and idempotency key are sent again, so the canonical writer either performs it once or returns the receipt it
 * already stored, after rechecking the person's current authority, closed periods and correction limits. This panel
 * never makes a new key, never edits the entry, and never replays anything by itself.
 */
interface OpenIntent {
  readonly id: string; readonly location_name: string; readonly form_kind: string; readonly method: string; readonly path: string;
  readonly body: unknown; readonly idempotency_key: string; readonly confirm_large: boolean; readonly created_at: string;
}
const kindLabel: Record<string, string> = {
  "operations.safe-drop": "Safe Drop", "operations.payout": "Payout", "operations.correction": "correction", "operations.cancellation": "cancellation",
  "cash.pickup": "cash pickup", "cash.conversion": "conversion to PNC", "cash.start": "starting cash balance", "cash.undo": "cash cancellation",
  "cash.transfer": "transfer", "lottery.day": "lottery entry", "fuel.ledger": "fuel entry", "ebt.entry": "EBT entry", "pnc.receipt": "PNC receipt",
  "pos.report": "POS report", "pay.record": "pay record", "pay.advance": "advance", "pay.advance-decision": "advance decision", "hours.unscheduled": "hours entry", "hours.time-log": "time log", "hours.clock-out": "clock-out"
};
const headline = (label: string | undefined) => label === undefined ? undefined : `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
type Outcome = { readonly tone: "ok" | "wait" | "bad"; readonly text: string };

export function OutstandingSaves() {
  const [items, setItems] = useState<readonly OpenIntent[]>([]);
  const [outcomes, setOutcomes] = useState<Readonly<Record<string, Outcome>>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const signal = useRefreshSignal();
  // An intent a few seconds old is usually a save still on its way (its outcome is recorded just after its answer).
  // It is listed at once only when this tab saw that save's answer lost; otherwise from 15 s on.
  const load = useCallback(async (includeRecent = false) => {
    try {
      const response = await fetch("/api/v1/me/submission-intents", { cache: "no-store", headers: { "x-bm-request-id": attemptId() } });
      if (response.status === 401 || response.status === 403 || response.status === 404) { setItems([]); return; }
      if (!response.ok) return;
      const payload = await response.json() as { items?: OpenIntent[] };
      setItems((payload.items ?? []).filter(item => includeRecent || Date.now() - Date.parse(item.created_at) > 15_000));
    } catch { /* checked again on the next return or save */ }
  }, []);
  useEffect(() => { const timer = window.setTimeout(() => { void load(); }, 0); return () => window.clearTimeout(timer); }, [load, signal.tick]);
  useEffect(() => { const again = () => { void load(true); }; window.addEventListener(intentOpenedEvent, again); return () => window.removeEventListener(intentOpenedEvent, again); }, [load]);

  async function check(item: OpenIntent) {
    setBusy(item.id);
    const requestId = attemptId();
    try {
      const response = await fetch(item.path, { method: item.method, headers: { "content-type": "application/json; charset=utf-8", "idempotency-key": item.idempotency_key, "x-bm-request-id": requestId,
        ...(item.confirm_large ? { "x-bm-confirm-large-amount": "yes" } : {}) }, body: JSON.stringify(item.body) });
      const payload = await response.json().catch(() => ({})) as { message?: unknown; code?: unknown };
      const reference = shortReference(response.headers.get("x-bm-request-id") ?? requestId);
      if (response.ok) {
        await resolveIntent(item.id, "confirmed", response.status);
        setOutcomes(current => ({ ...current, [item.id]: { tone: "ok", text: `Confirmed: this ${kindLabel[item.form_kind] ?? "entry"} is saved, once.` } }));
        setItems(current => current.filter(other => other.id !== item.id));
        announceChange();
      } else if (response.status === 409) {
        // Still being processed, or the stored command differs: never invent a new key; ask for a look.
        setOutcomes(current => ({ ...current, [item.id]: { tone: "wait", text: `Not confirmed yet: the earlier save is still being processed or needs a look. Try again in a minute; if it stays, use Report a problem with reference ${reference ?? ""}.` } }));
      } else if (response.status >= 500 || response.status === 429) {
        setOutcomes(current => ({ ...current, [item.id]: { tone: "wait", text: `Still no confirmation. Try again shortly. Reference ${reference ?? ""}.` } }));
      } else if (response.status === 401) {
        setOutcomes(current => ({ ...current, [item.id]: { tone: "wait", text: "Your sign-in ended. Sign in again, then check this save." } }));
      } else {
        await resolveIntent(item.id, "refused", response.status);
        setOutcomes(current => ({ ...current, [item.id]: { tone: "bad", text: `Not saved: ${typeof payload.message === "string" ? payload.message : "the server refused it."}` } }));
        setItems(current => current.filter(other => other.id !== item.id));
      }
    } catch {
      setOutcomes(current => ({ ...current, [item.id]: { tone: "wait", text: "Still no connection. Nothing new was sent; try again when you are back online." } }));
    } finally { setBusy(null); }
  }

  const shown = Object.entries(outcomes).filter(([id]) => !items.some(item => item.id === id));
  if (items.length === 0 && shown.length === 0) return null;
  return <section className="outstanding-saves" aria-label="Saves to check">
    {items.map(item => <div key={item.id} className="outstanding-saves__item" role="alert">
      <p><strong>{headline(kindLabel[item.form_kind]) ?? "A save"} at {item.location_name}</strong> from {new Date(item.created_at).toLocaleString()} may not have finished. Check it before entering it again.</p>
      {outcomes[item.id] ? <p className={`outstanding-saves__note outstanding-saves__note--${outcomes[item.id]?.tone ?? "wait"}`}>{outcomes[item.id]?.text}</p> : null}
      <button type="button" className="module-button" disabled={busy !== null} onClick={() => { void check(item); }}>{busy === item.id ? "Checking…" : "Check and finish"}</button>
    </div>)}
    {shown.map(([id, outcome]) => <p key={id} className={`outstanding-saves__note outstanding-saves__note--${outcome.tone}`} role="status">{outcome.text}</p>)}
  </section>;
}
