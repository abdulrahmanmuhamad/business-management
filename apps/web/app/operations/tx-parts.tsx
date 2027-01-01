"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { apiGet, type ApiRecord, type PageResult } from "../module-client-utils";

/** Small pieces of the Daily transactions screens (owner, 19 Dec 2026; canvas "Daily transactions redesign"). */
const paths = {
  down: "M12 4v13M6 12l6 6 6-6", up: "M12 20V7M6 12l6-6 6 6", left: "M15 6l-6 6 6 6", right: "M9 6l6 6-6 6", plus: "M12 5v14M5 12h14",
  camera: "M4 8h3l2-3h6l2 3h3v11H4zM12 10.5a3 3 0 100 6 3 3 0 000-6", search: "M11 5a6 6 0 100 12 6 6 0 000-12M16 16l4 4",
  settings: "M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4", calendar: "M4 6h16v14H4zM4 10h16M8 3v4M16 3v4"
} as const;
export function TxIcon({ name, size = 18 }: { readonly name: keyof typeof paths; readonly size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>;
}

export function TxPill({ tone = "quiet", children }: { readonly tone?: "quiet" | "ok" | "warn" | "bad" | "accent"; readonly children: ReactNode }) {
  return <span className={`tx-pill tx-pill--${tone}`}>{children}</span>;
}

/** Money in is an arrow down into the safe; money out is an arrow up. The words beside it say the same. */
export function TxBadge({ kind }: { readonly kind: "safe_drop" | "payout" }) {
  return <span className={`tx-badge tx-badge--${kind === "safe_drop" ? "in" : "out"}`}><TxIcon name={kind === "safe_drop" ? "down" : "up"} /></span>;
}

/** A question answered with one of a few buttons. They are radio buttons, so the keyboard and kept typing work. */
export function TxChoices<T extends string>({ label, name, value, options, onChange, disabled = false }: {
  readonly label: string; readonly name: string; readonly value: T; readonly disabled?: boolean;
  readonly options: readonly { readonly value: T; readonly label: string; readonly disabled?: boolean }[]; readonly onChange: (value: T) => void;
}) {
  return <fieldset className="tx-choices" disabled={disabled}><legend>{label}</legend>
    <div style={{ gridTemplateColumns: `repeat(${Math.min(options.length, 3)}, minmax(0, 1fr))` }}>{options.map((option) => <label key={option.value} className={value === option.value ? "tx-choices__on" : undefined}>
      <input type="radio" name={name} value={option.value} checked={value === option.value} disabled={option.disabled === true} onChange={() => onChange(option.value)} />
      <span>{option.label}</span></label>)}</div>
  </fieldset>;
}

export const TxNote = ({ tone = "quiet", children }: { readonly tone?: "quiet" | "warn"; readonly children: ReactNode }) => <p className={`tx-note tx-note--${tone}`}>{children}</p>;

/** The page is a table where there is room for one, and a list on a phone or tablet. */
const wide = "(min-width: 70rem)";
export function useWide(): boolean {
  return useSyncExternalStore((changed) => { const query = window.matchMedia(wide); query.addEventListener("change", changed); return () => query.removeEventListener("change", changed); },
    () => window.matchMedia(wide).matches, () => false);
}

/** Every page of a list; the pay and vendor choices need all of them at once. */
export async function allPages(path: string): Promise<readonly ApiRecord[]> {
  const items: ApiRecord[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 40; page++) {
    const result: PageResult = await apiGet<PageResult>(cursor === null ? path : `${path}${path.includes("?") ? "&" : "?"}cursor=${encodeURIComponent(cursor)}`);
    items.push(...(result.items ?? []));
    cursor = typeof result.next_cursor === "string" && result.next_cursor !== "" ? result.next_cursor : null;
    if (cursor === null) break;
  }
  return items;
}
