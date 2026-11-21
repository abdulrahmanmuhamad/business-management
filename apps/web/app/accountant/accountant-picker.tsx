"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

interface Choice { readonly value: string; readonly label: string; readonly short: string }

/**
 * Where and When (canvas: the two selects beside the page title). Changing one opens the same page for the new
 * choice; "Custom dates…" asks for the first and last day.
 */
export function AccountantPicker({ path, where, when, from, through, whereChoices, whenChoices, labels = true, extra = {} }: {
  readonly path: string; readonly where: string; readonly when: string; readonly from: string; readonly through: string;
  readonly whereChoices: readonly Choice[]; readonly whenChoices: readonly Choice[]; readonly labels?: boolean;
  readonly extra?: Readonly<Record<string, string>>;
}) {
  const router = useRouter();
  const [custom, setCustom] = useState(when === "custom");
  const [start, setStart] = useState(from), [end, setEnd] = useState(through);
  const go = (next: { where?: string; when?: string; from?: string; through?: string }) => {
    const w = next.when ?? when;
    const p = new URLSearchParams({ ...extra, where: next.where ?? where, when: w, ...(w === "custom" ? { from: next.from ?? start, through: next.through ?? end } : {}) });
    router.push(`${path}?${p.toString()}`);
  };
  const whereSelect = <select aria-label={labels ? undefined : "Where"} value={where} onChange={event => go({ where: event.target.value })}>
    {whereChoices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}
  </select>;
  const whenSelect = <select aria-label={labels ? undefined : "When"} value={custom ? "custom" : when} onChange={event => {
    if (event.target.value === "custom") { setCustom(true); return; }
    setCustom(false); go({ when: event.target.value });
  }}>{whenChoices.map(c => <option key={c.value} value={c.value}>{c.label}</option>)}</select>;
  return <>
    {labels ? <label className="acct-field">Where{whereSelect}</label> : whereSelect}
    {labels ? <label className="acct-field">When{whenSelect}</label> : whenSelect}
    {custom ? <form className="acct-custom" onSubmit={event => { event.preventDefault(); if (start && end && start <= end) go({ when: "custom", from: start, through: end }); }}>
      <label className="acct-field">First day<input type="date" value={start} onChange={event => setStart(event.target.value)} required /></label>
      <label className="acct-field">Last day<input type="date" value={end} min={start} onChange={event => setEnd(event.target.value)} required /></label>
      <button type="submit" className="acct-button acct-button--outline">Show</button>
    </form> : null}
  </>;
}
