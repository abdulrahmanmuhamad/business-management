"use client";

import { useCallback, useEffect, useState } from "react";
import { apiGet } from "../module-client-utils";
import { storeTimeText } from "../../lib/pnc-review-form";

interface ClockedIn {
  readonly id: string;
  readonly person: string;
  readonly started_at: string;
  readonly on_break: boolean;
  readonly stopped: boolean;
  readonly shift_ends_at: string;
  readonly kind: "shift" | "coverage";
}

/** Who is clocked in at the location right now (owners, partners, managers). Work records, not proof of attendance. */
export function ClockedInNow({ locationId, timezone }: { readonly locationId: string; readonly timezone: string }) {
  const [items, setItems] = useState<readonly ClockedIn[] | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    try { setItems((await apiGet<{ items: readonly ClockedIn[] }>(`/api/v1/locations/${locationId}/clocked-in`)).items); setFailed(false); }
    catch { setFailed(true); }
  }, [locationId]);
  useEffect(() => {
    const first = window.setTimeout(() => void load(), 0);
    const every = window.setInterval(() => void load(), 60_000);
    return () => { window.clearTimeout(first); window.clearInterval(every); };
  }, [load]);
  if (failed && items === null) return null;
  return <section className="module-card clocked-in-now" aria-labelledby="clocked-in-heading">
    <div className="section-heading-row"><h2 id="clocked-in-heading">Clocked in now</h2>
      <button type="button" className="module-button module-button--secondary" onClick={() => void load()}>Refresh</button></div>
    {items === null ? <p className="field-note">Loading…</p> : items.length === 0 ? <p className="field-note">Nobody is clocked in right now.</p> :
      <ul className="clocked-in-list">{items.map(item => <li key={item.id}><strong>{item.person}</strong>
        <span>{item.stopped ? "Clocked out, time not saved yet" : item.on_break ? "On break" : "Working"} · since {storeTimeText(item.started_at, timezone)} · shift ends {storeTimeText(item.shift_ends_at, timezone)}</span></li>)}</ul>}
  </section>;
}
