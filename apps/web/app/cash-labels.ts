'use client';

import { useEffect, useState } from 'react';
import { apiGet } from './module-client-utils';

/** A category the store added (owner, 31 Dec 2026): entries keep its key, "cat:<id>". */
export interface AddedLabel { readonly key: string; readonly kind: 'safe_drop' | 'payout'; readonly name: string; readonly removed: boolean }
/** The names a location gives its categories. Display only: saved values never change. */
export interface CashLabels { readonly pnc_safe: string; readonly reg_safe: string; readonly liquid_cash: string;
  readonly vendor?: string; readonly payroll?: string; readonly owner_expense?: string; readonly added?: readonly AddedLabel[] }
export const defaultCashLabels: CashLabels = { pnc_safe: 'PNC Safe', reg_safe: 'Weekend Safe Drop', liquid_cash: "1's and 5's" };
export const cashSettingsChanged = 'bm:cash-settings-changed';

/** The categories a store added for one kind, in the order they were added; `saved` keeps a removed one an entry already has. */
export const addedFor = (labels: CashLabels, kind: AddedLabel['kind'], saved = ''): readonly AddedLabel[] => (labels.added ?? []).filter(item => item.kind === kind && (!item.removed || item.key === saved));
/** The name to show for a stored category value. */
export function categoryName(labels: CashLabels, value: string): string {
  return value === 'PNC Safe' ? labels.pnc_safe : value === 'Reg Safe' ? labels.reg_safe : value === 'Liquid Cash' ? labels.liquid_cash
    : value === 'Vendor' ? labels.vendor ?? 'Vendor' : value === 'Payroll' ? labels.payroll ?? 'Employee payment' : value === 'Owner Expense' ? labels.owner_expense ?? 'Owner expense'
    : labels.added?.find(item => item.key === value)?.name ?? (value.startsWith('cat:') ? 'Added category' : value);
}

/** Category names for a location; the defaults until (or if) they cannot be read. Refreshes after settings are saved. */
// PR 5: several parts of one page show these names; they share one read (kept 60 s, read again after a change).
const shared = new Map<string, { at: number; labels: Promise<CashLabels | undefined> }>();
function labelsFor(locationId: string, fresh: boolean): Promise<CashLabels | undefined> {
  const hit = shared.get(locationId);
  if (!fresh && hit !== undefined && Date.now() - hit.at < 60_000) return hit.labels;
  const labels = apiGet<{ labels?: CashLabels }>(`/api/v1/locations/${locationId}/cash-settings`).then(result => result.labels);
  shared.set(locationId, { at: Date.now(), labels });
  labels.catch(() => { if (shared.get(locationId)?.labels === labels) shared.delete(locationId); });
  return labels;
}

export function useCashLabels(locationId: string | undefined): CashLabels {
  const [state, setState] = useState<{ locationId: string; labels: CashLabels } | null>(null);
  useEffect(() => {
    if (!locationId) return;
    let alive = true;
    const load = (fresh: boolean) => labelsFor(locationId, fresh)
      .then(labels => { if (alive && labels) setState({ locationId, labels }); })
      .catch(() => undefined);
    const timer = window.setTimeout(() => load(false), 0);
    const changed = () => load(true);
    window.addEventListener(cashSettingsChanged, changed);
    return () => { alive = false; window.clearTimeout(timer); window.removeEventListener(cashSettingsChanged, changed); };
  }, [locationId]);
  return state !== null && state.locationId === locationId ? state.labels : defaultCashLabels;
}
