'use client';
import { useEffect, useState } from 'react';
import type { ApiRecord } from '../module-client-utils';
const fieldLabels: Record<string,string> = { '*':'All approved public fields', 'operations.*':'Operational fields', 'payroll.*':'Private payroll fields', 'reports.*':'Report fields', 'locations.settings':'Location settings', schedule:'Schedule', evidence:'Evidence' };
export function SupportScopeSummary({ item }: { readonly item: ApiRecord }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 30_000); return () => window.clearInterval(timer); }, []);
  const list = (value: unknown) => Array.isArray(value) ? value.map(String) : [];
  const records = list(item.record_types), fields = list(item.fields);
  const expired = typeof item.ends_at === 'string' && Date.parse(item.ends_at) <= now;
  return <span className="support-scope-summary"><small>{item.mode === 'READ_ONLY' ? 'READ_ONLY' : 'FULL'} · {expired ? 'Expired window' : 'Time-bounded window'}</small><small>Records: {records.map(value => value.replaceAll('_',' ')).join(', ') || 'No record scope returned'}</small><small>Actions: {list(item.actions).map(value => value.replaceAll('_',' ')).join(', ') || 'No actions returned'}</small><small>Fields: {fields.map(value => fieldLabels[value] ?? 'Specific approved field').join(', ') || 'No field-specific access'}</small><small>Payroll and private advances are excluded unless explicitly covered by the approved record and field scope.</small></span>;
}
