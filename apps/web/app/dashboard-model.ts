export type Money = { currency: string; minor_units: string };
export type SummaryState = 'complete' | 'incomplete' | 'missing' | 'disabled' | 'not_applicable' | 'stale' | 'unavailable';
export type SummaryComponent = { state: SummaryState; subtotal?: Money; difference?: Money | null; receipt?: string; review?: string; starts_at?: string; ends_at?: string; updated_at?: string; rows?: Record<string, { state: string; difference?: Money | null }>; items?: readonly FuelCardItem[]; date?: string; reason?: string };
export type FuelCardItem = { product: string; label: string; date: string; closing_entered: boolean; daily: number | null; k: number; l: number; check: 'ok' | 'over_limit' | 'shortage_run' };
export type Dashboard = { location_id: string; name: string; type: 'restaurant' | 'gas_station'; business_date: string; pnc_local_start_date: string; as_of: string; completeness: SummaryState; pos: SummaryComponent; pnc: SummaryComponent; fuel: SummaryComponent; ebt: SummaryComponent; lottery: SummaryComponent };
export const summaryLabels: Record<SummaryState, string> = { complete: 'Complete', incomplete: 'Needs attention', missing: 'Missing work', disabled: 'Disabled', not_applicable: 'Not applicable', stale: 'Stale — refresh source', unavailable: 'Temporarily unavailable' };
export function dashboardModules(item: Dashboard) {
  const modules: { key: 'pos' | 'pnc' | 'fuel' | 'ebt' | 'lottery'; label: string; module: string }[] = [{ key: 'pos', label: 'POS report', module: 'pos' }];
  if (item.type !== 'restaurant') modules.push({ key: 'pnc', label: 'PNC comparison', module: 'pnc' }, { key: 'fuel', label: 'Fuel', module: 'fuel' });
  modules.push({ key: 'ebt', label: 'EBT tender', module: 'ebt' });
  if (item.type !== 'restaurant') modules.push({ key: 'lottery', label: 'Lottery', module: 'lottery' });
  const priority = (state: SummaryState) => ['missing', 'incomplete', 'stale', 'unavailable'].includes(state) ? 0 : 1;
  return [...modules].sort((a, b) => priority(item[a.key].state) - priority(item[b.key].state));
}
