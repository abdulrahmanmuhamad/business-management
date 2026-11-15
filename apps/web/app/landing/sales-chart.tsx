'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '../module-client-utils';
import type { Grade, Grain, SalesBucket, SalesChart as SalesData } from '../../lib/landing-sales';

/**
 * Sales chart (owner, 15 Nov 2026): Inside sales or Gas sales; gas in $ or gallons; gallons as one total or by grade;
 * days of the month, months of the year, or every year; one location can be compared with last year.
 * Inside sales $ and gas $ come with the POS report rebuild: until then those views say "Coming soon".
 */
const STATION = ['var(--ld-c1)', 'var(--ld-c2)', 'var(--ld-c3)', 'var(--ld-c4)'];
const GRADES: { key: Grade; label: string }[] = [{ key: 'regular', label: 'Regular' }, { key: 'mid', label: 'Mid' }, { key: 'premium', label: 'Premium' }, { key: 'diesel', label: 'Diesel' }];
const gal = (value: number) => `${Math.round(value).toLocaleString('en-US')} gal`;
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
interface Line { readonly name: string; readonly color: string; readonly values: readonly (number | null)[]; readonly last: boolean }

function Segment<T extends string>({ value, options, onChange, outline = false, label }: { readonly value: T; readonly options: readonly [T, string][]; readonly onChange: (value: T) => void; readonly outline?: boolean; readonly label: string }) {
  return <div className={`ld-seg${outline ? ' ld-seg--outline' : ''}`} role="group" aria-label={label}>
    {options.map(([key, text]) => <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}
function Pills<T extends string>({ value, options, onChange, label }: { readonly value: T; readonly options: readonly [T, string][]; readonly onChange: (value: T) => void; readonly label: string }) {
  return <>{options.map(([key, text]) => <button key={key} type="button" aria-label={`${label}: ${text}`} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}</>;
}

function LineChart({ lines, labels, tall, title }: { readonly lines: readonly Line[]; readonly labels: readonly string[]; readonly tall: boolean; readonly title: string }) {
  const width = tall ? 760 : 340, height = tall ? 260 : 150, left = tall ? 44 : 0, bottom = tall ? 20 : 10, top = 10;
  const max = Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)));
  const step = labels.length > 1 ? (width - left - 4) / (labels.length - 1) : 0;
  const y = (value: number) => top + (height - bottom - top) * (1 - value / max);
  const segments = (values: readonly (number | null)[]) => {
    const parts: string[][] = []; let current: string[] = [];
    values.forEach((value, index) => { if (value === null) { if (current.length) parts.push(current); current = []; } else current.push(`${(left + index * step).toFixed(1)},${y(value).toFixed(1)}`); });
    if (current.length) parts.push(current);
    return parts.map((part) => part.length === 1 ? [...part, part[0] ?? ''] : part);
  };
  return <svg className={tall ? 'ld-chart ld-chart--tall' : 'ld-chart'} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio={tall ? undefined : 'none'} role="img" aria-label={title}>
    <line x1={left} x2={width} y1={height - bottom} y2={height - bottom} stroke="var(--ld-border)" />
    <line x1={left} x2={width} y1={y(max / 2)} y2={y(max / 2)} stroke="var(--ld-line)" />
    <line x1={left} x2={width} y1={y(max)} y2={y(max)} stroke="var(--ld-line)" />
    {tall && <>
      <text x="0" y={height - bottom + 4} fontSize="11" fill="var(--ld-muted)">0</text>
      <text x="0" y={y(max / 2) + 4} fontSize="11" fill="var(--ld-muted)">{Math.round(max / 2).toLocaleString('en-US')}</text>
      <text x="0" y={y(max) + 4} fontSize="11" fill="var(--ld-muted)">{Math.round(max).toLocaleString('en-US')}</text>
      <text x={left} y={height - 2} fontSize="11" fill="var(--ld-muted)">{labels[0]}</text>
      <text x={width - 4} y={height - 2} fontSize="11" fill="var(--ld-muted)" textAnchor="end">{labels.at(-1)}</text>
    </>}
    {lines.map((line) => line.values.map((value, index) => value !== null && (line.values[index - 1] ?? null) === null && (line.values[index + 1] ?? null) === null
      ? <circle key={`${line.name}-dot-${index}`} cx={left + index * step} cy={y(value)} r={tall ? 4 : 3.5} fill={line.color} fillOpacity={line.last ? 0.45 : 1} /> : null))}
    {lines.map((line) => segments(line.values).filter((points) => points.length > 1 && points[0] !== points[1]).map((points, index) => <polyline key={`${line.name}-${index}`} fill="none" stroke={line.color}
      strokeWidth={line.last ? 2 : tall ? 3 : 2.5} strokeOpacity={line.last ? 0.45 : 1} strokeDasharray={line.last ? '5 4' : undefined} points={points.join(' ')} vectorEffect="non-scaling-stroke" />))}
  </svg>;
}

function BarChart({ lines, labels, title }: { readonly lines: readonly Line[]; readonly labels: readonly string[]; readonly title: string }) {
  const max = Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null)));
  const width = labels.length === 1 ? 40 : Math.max(3, Math.floor(16 / Math.max(lines.length, 1)));
  return <>
    <div className="ld-bars" role="img" aria-label={title}>
      {labels.map((label, index) => <div key={label + index} className="ld-bars__group">
        {lines.map((line) => { const value = line.values[index] ?? null;
          return <div key={line.name} className={line.last ? 'ld-bars__last' : undefined} title={`${line.name} · ${label}: ${value === null ? 'no number' : gal(value)}`}
            style={{ width, height: value === null ? 0 : Math.max(3, Math.round((value / max) * 170)), background: line.color, color: line.color }} />; })}
      </div>)}
    </div>
    <div className="ld-bars__labels" aria-hidden="true">{labels.map((label, index) => <span key={label + index}>{label}</span>)}</div>
  </>;
}

export function SalesChart({ location, anchor, single, full, heading }: { readonly location: string; readonly anchor: string; readonly single: boolean; readonly full: boolean; readonly heading: string }) {
  const [kind, setKind] = useState<'inside' | 'gas'>('gas'), [unit, setUnit] = useState<'usd' | 'gal'>('gal');
  const [split, setSplit] = useState<'total' | 'grade'>('total'), [grain, setGrain] = useState<Grain>('day'), [compare, setCompare] = useState(true);
  const [data, setData] = useState<SalesData | null>(null), [problem, setProblem] = useState<string | null>(null);
  const soon = kind === 'inside' || unit === 'usd', wantCompare = single && compare && split === 'total' && grain !== 'year';
  useEffect(() => {
    let live = true;
    const query = new URLSearchParams({ location, grain, anchor, compare: wantCompare ? '1' : '0' });
    void apiGet<SalesData>(`/api/v1/landing/sales?${query}`).then((value) => { if (live) { setData(value); setProblem(null); } })
      .catch(() => { if (live) setProblem('Sales are unavailable right now.'); });
    return () => { live = false; };
  }, [location, grain, anchor, wantCompare]);

  const gas = (data?.series ?? []).filter((item) => item.type === 'gas_station');
  const labels = gas[0]?.buckets.map((bucket) => bucket.label) ?? [];
  const total = (buckets: readonly SalesBucket[]) => buckets.map((bucket) => bucket.gallons.total);
  let lines: Line[] = [];
  if (split === 'grade') lines = GRADES.map((grade, index) => ({ name: grade.label, color: STATION[index] ?? 'var(--ld-c1)', last: false,
    values: labels.map((_, i) => { const values = gas.map((item) => item.buckets[i]?.gallons[grade.key] ?? null).filter((value): value is number => value !== null); return values.length ? values.reduce((a, b) => a + b, 0) : null; }) }))
    .filter((line) => line.values.some((value) => value !== null));
  else {
    lines = gas.map((item, index) => ({ name: item.name, color: STATION[index % STATION.length] ?? 'var(--ld-c1)', values: total(item.buckets), last: false }));
    const first = gas[0];
    if (single && first?.compare) lines.push({ name: 'Last year', color: STATION[0] ?? 'var(--ld-c1)', values: total(first.compare), last: true });
  }
  const sum = (line: Line) => line.values.reduce<number>((a, b) => a + (b ?? 0), 0);
  const period = grain === 'day' ? `${MONTH[Number(anchor.slice(5, 7)) - 1]} ${anchor.slice(0, 4)}` : grain === 'month' ? anchor.slice(0, 4) : 'every year';
  const word = { day: 'per day', month: 'per month', year: 'per year' }[grain];
  const title = `Gallons sold ${word}, ${period}${lines.length ? `, for ${lines.map((line) => line.name).join(', ')}` : ''}`;
  const lastYearLabel = grain === 'day' ? `Compare with ${MONTH[Number(anchor.slice(5, 7)) - 1]} last year` : 'Compare with last year';

  return <section className="ld-card" aria-label={heading} id="sales">
    <div className="ld-card__head"><h2>{heading}</h2>{!full && <a href={`/sales?location=${location}`}>Full chart ›</a>}</div>
    <Segment label="Sales kind" value={kind} onChange={setKind} options={[['inside', 'Inside sales'], ['gas', 'Gas sales']]} />
    {kind === 'gas' && <div className="ld-pills">
      <Pills label="Show" value={unit} onChange={setUnit} options={[['usd', '$'], ['gal', 'Gallons']]} />
      {full && unit === 'gal' && <><span className="ld-pills__gap" aria-hidden="true" /><Pills label="Gallons" value={split} onChange={setSplit} options={[['total', 'Total'], ['grade', 'By grade']]} /></>}
      {!full && <span className="ld-pills__right">This month</span>}
    </div>}
    {full && <Segment label="Zoom" outline value={grain} onChange={setGrain} options={[['day', 'Days'], ['month', 'Months'], ['year', 'Years']]} />}
    {single && !soon && split === 'total' && grain !== 'year' && <label className="ld-check"><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} />{lastYearLabel}</label>}
    {soon ? <div className="ld-soon" style={full ? undefined : { minHeight: 150 }}><strong>Coming soon</strong>
      <span>{kind === 'inside' ? 'Inside sales come from the POS report.' : 'Gas sales in dollars come from the POS report.'} The chart is ready and fills in once the POS report is rebuilt.</span></div>
      : problem !== null ? <p role="alert" className="ld-note">{problem}</p>
      : data === null ? <p role="status" className="ld-note">Loading sales…</p>
      : gas.length === 0 ? <p className="ld-empty">No gas station here. Gallons show for gas stations.</p>
      : <>
        {full ? <BarChart lines={lines} labels={labels} title={title} /> : <LineChart lines={lines} labels={labels.map((label) => `${MONTH[Number(anchor.slice(5, 7)) - 1]?.slice(0, 3)} ${label}`)} tall={false} title={title} />}
        <div className="ld-legend">{lines.map((line) => <span key={line.name}><i className={full ? 'ld-legend__box' : undefined} style={{ background: line.color, opacity: line.last ? 0.45 : 1 }} />{line.name} · <strong>{line.values.some((value) => value !== null) ? gal(sum(line)) : '—'}</strong></span>)}</div>
      </>}
    <p className="ld-note">{soon ? 'Gallons work today, from the Fuel page.'
      : `Gallons ${word}, ${period}, from the Fuel page${full ? '. Point at a bar to see its number' : ''}. Gas $ and Inside sales come with the POS report.${wantCompare ? ' Faded = last year (empty until there is a year of data, or upload past sales).' : ''}`}</p>
  </section>;
}
