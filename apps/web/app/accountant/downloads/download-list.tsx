"use client";

import { useState, type ReactNode } from "react";

/** The files to download (canvas "Exports"), with "One sheet per location". */
export function DownloadList({ base, label, month, closed, receipts, places, files, copies = [], children }: {
  readonly copies?: readonly { readonly key: string; readonly place: string; readonly version: number; readonly provisional: boolean; readonly captured?: string | null; readonly href: string }[];
  readonly base: string; readonly label: string; readonly month: boolean; readonly closed: boolean; readonly receipts: boolean; readonly places: boolean;
  readonly files: readonly { readonly file: string | null; readonly name: string; readonly what: string }[]; readonly children: ReactNode;
}) {
  const [split, setSplit] = useState(true);
  const sheets = places && split ? "&sheets=location" : "";
  const href = (file: string) => `/api/v1/accountant/download?${base}&file=${file}${sheets}`;
  return <>
    <div className="acct-filters">
      {children}
      {places ? <label className="acct-check"><input type="checkbox" checked={split} onChange={e => setSplit(e.target.checked)} /> One sheet per location</label> : null}
    </div>
    <section className="acct-package">
      <div>
        <h2>{month ? "Month package" : "All files"} · {label}</h2>
        <p>{receipts ? "Every file below in one download, plus all receipt and invoice photos in folders by location and date." : "Every file below in one download."}
          {month && closed ? ` ${label.split(" ")[0]} is closed, so these numbers are final unless a change is emailed to you.` : ""}</p>
      </div>
      <a className="acct-button" href={`/api/v1/accountant/package?${base}${sheets}`}>Download package (.zip)</a>
    </section>
    {copies.length > 0 ? <section className="acct-package" aria-label="As closed">
      <div>
        <h2>As closed · {label}</h2>
        <p>The files exactly as they were when the month closed, and again each time it closed after a fix. They never change.</p>
      </div>
      <div className="acct-copies">{copies.map(c => <a key={c.key} className="acct-button acct-button--outline" href={c.href}>
        {places ? `${c.place} · ` : ""}Version {c.version}{c.provisional ? " (provisional)" : ""}{c.captured ? ` (captured ${c.captured}, after it closed)` : ""}</a>)}</div>
    </section> : null}
    <div className="acct-files">{files.map(f => <div key={f.name} className="acct-file">
      <div><div className="acct-file__name">{f.name}</div><div className="acct-file__what">{f.what}</div></div>
      {f.file === null ? <span className="acct-small">Soon</span>
        : <a className="acct-button acct-button--outline" aria-label={`Download ${f.name}`} href={href(f.file)}>Excel</a>}
    </div>)}</div>
  </>;
}
