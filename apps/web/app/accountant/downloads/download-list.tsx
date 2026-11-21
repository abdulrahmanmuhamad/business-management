"use client";

import { useState, type ReactNode } from "react";

/** The files to download (canvas "Exports"), with "One sheet per location". */
export function DownloadList({ base, label, month, closed, receipts, places, files, children }: {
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
    <div className="acct-files">{files.map(f => <div key={f.name} className="acct-file">
      <div><div className="acct-file__name">{f.name}</div><div className="acct-file__what">{f.what}</div></div>
      {f.file === null ? <span className="acct-small">Soon</span>
        : <a className="acct-button acct-button--outline" aria-label={`Download ${f.name}`} href={href(f.file)}>Excel</a>}
    </div>)}</div>
  </>;
}
