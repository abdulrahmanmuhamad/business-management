"use client";

import { useState, type ReactNode } from "react";

/** The files to download (canvas "Exports"), with "One sheet per location". */
export function DownloadList({ base, label, month, places, files, children }: {
  readonly base: string; readonly label: string; readonly month: boolean; readonly places: boolean;
  readonly files: readonly { readonly file: string | null; readonly name: string; readonly what: string }[]; readonly children: ReactNode;
}) {
  const [split, setSplit] = useState(true);
  const href = (file: string) => `/api/v1/accountant/download?${base}&file=${file}${places && split ? "&sheets=location" : ""}`;
  return <>
    <div className="acct-filters">
      {children}
      {places ? <label className="acct-check"><input type="checkbox" checked={split} onChange={e => setSplit(e.target.checked)} /> One sheet per location</label> : null}
    </div>
    <section className="acct-package">
      <div>
        <h2>{month ? "Month package" : "All files"} · {label}</h2>
        <p>Every file below in one Excel download, one sheet each. The .zip with every receipt and invoice photo in folders by location and date comes in the next update.</p>
      </div>
      <a className="acct-button" href={href("month")}>Download all (Excel)</a>
    </section>
    <div className="acct-files">{files.map(f => <div key={f.name} className="acct-file">
      <div><div className="acct-file__name">{f.name}</div><div className="acct-file__what">{f.what}</div></div>
      {f.file === null ? <span className="acct-small">Soon</span>
        : <a className="acct-button acct-button--outline" aria-label={`Download ${f.name}`} href={href(f.file)}>Excel</a>}
    </div>)}</div>
  </>;
}
