'use client';

import { useEffect, useState } from 'react';
import { apiGet } from './module-client-utils';

/** The names a location gives its three Safe Drop categories. Display only: saved values never change. */
export interface CashLabels { readonly pnc_safe: string; readonly reg_safe: string; readonly liquid_cash: string }
export const defaultCashLabels: CashLabels = { pnc_safe: 'PNC Safe', reg_safe: 'Weekend Safe Drop', liquid_cash: "1's and 5's" };
export const cashSettingsChanged = 'bm:cash-settings-changed';

/** The name to show for a stored category value ('PNC Safe', 'Reg Safe' or 'Liquid Cash'). */
export function categoryName(labels: CashLabels, value: string): string {
  return value === 'PNC Safe' ? labels.pnc_safe : value === 'Reg Safe' ? labels.reg_safe : value === 'Liquid Cash' ? labels.liquid_cash : value;
}

/** Category names for a location; the defaults until (or if) they cannot be read. Refreshes after settings are saved. */
export function useCashLabels(locationId: string | undefined): CashLabels {
  const [state, setState] = useState<{ locationId: string; labels: CashLabels } | null>(null);
  useEffect(() => {
    if (!locationId) return;
    let alive = true;
    const load = () => apiGet<{ labels?: CashLabels }>(`/api/v1/locations/${locationId}/cash-settings`)
      .then(result => { if (alive && result.labels) setState({ locationId, labels: result.labels }); })
      .catch(() => undefined);
    const timer = window.setTimeout(load, 0);
    window.addEventListener(cashSettingsChanged, load);
    return () => { alive = false; window.clearTimeout(timer); window.removeEventListener(cashSettingsChanged, load); };
  }, [locationId]);
  return state !== null && state.locationId === locationId ? state.labels : defaultCashLabels;
}
