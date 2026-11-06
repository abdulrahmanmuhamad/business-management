import { describe, expect, it } from 'vitest';
import { dashboardModules, summaryLabels, type Dashboard } from '../../apps/web/app/dashboard-model';
import { displayMoney } from '../../apps/web/app/module-client-utils';
describe('BM-025B operational presentation', () => {
  const item: Dashboard = { location_id: 'synthetic', name: 'Synthetic', type: 'gas_station', business_date: '2026-10-21', pnc_local_start_date: '2026-10-21', as_of: '', completeness: 'incomplete', pos: { state: 'complete' }, pnc: { state: 'missing' }, fuel: { state: 'stale' }, ebt: { state: 'disabled' }, lottery: { state: 'incomplete' } };
  it('prioritizes missing, stale and review work before completed or disabled sources', () => {
    expect(dashboardModules(item).map(module => module.key)).toEqual(['pnc', 'fuel', 'lottery', 'pos', 'ebt']);
  });
  it('omits gas-only sources for restaurants even when the backend has source states', () => {
    expect(dashboardModules({ ...item, type: 'restaurant' }).map(module => module.key)).toEqual(['pos', 'ebt']);
  });
  it('preserves seven distinct operational states and exact signed values beyond Number precision', () => {
    expect(new Set(Object.values(summaryLabels)).size).toBe(7);
    expect(displayMoney({ currency: 'USD', minor_units: '-9007199254740993' })).toBe('-USD 90,071,992,547,409.93');
    expect(displayMoney({ currency: 'USD', minor_units: '0' })).toBe('USD 0.00');
  });
});
