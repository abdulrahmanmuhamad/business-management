'use client';

import { useEffect, useState } from 'react';
import { apiGet } from '../module-client-utils';
import { authorityLost } from '../use-authorized-read';
import type { Grade, Grain, SalesBucket, SalesChart as SalesData } from '../../lib/landing-sales';

/**
 * Sales chart (owner, 15 Nov 2026; POS numbers 18 Nov 2026): Total sales, Inside sales or Gas sales; gas in $ or
 * gallons; gallons as one total or by grade; days of the month, months of the year, or every year; one location can be
 * compared with last year. Dollars come from the checked POS day reports, gallons from the Fuel page. The scale is on
 * the left; tap a day (or point at it on a computer) to see every station's number for that day.
 */
const STATION = ['var(--ld-c1)', 'var(--ld-c2)', 'var(--ld-c3)', 'var(--ld-c4)'];
const GRADES: { key: Grade; label: string }[] = [{ key: 'regular', label: 'Regular' }, { key: 'mid', label: 'Mid' }, { key: 'premium', label: 'Premium' }, { key: 'diesel', label: 'Diesel' }];
const gal = (value: number) => `${Math.round(value).toLocaleString('en-US')} gal`;
const usd = (cents: number) => `$${(cents / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
type Kind = 'total' | 'inside' | 'gas';
interface Line { readonly name: string; readonly color: string; readonly values: readonly (number | null)[]; readonly last: boolean }
interface Scale { readonly full: (value: number) => string; readonly short: (value: number) => string }
const GALLONS: Scale = { full: gal, short: (value) => value >= 10_000 ? `${Math.round(value / 1000)}k` : Math.round(value).toLocaleString('en-US') };
const DOLLARS: Scale = { full: usd, short: (cents) => { const dollars = cents / 100; return dollars >= 1000 ? `$${(dollars / 1000).toFixed(dollars >= 10_000 ? 0 : 1)}k` : `$${Math.round(dollars)}`; } };

function Segment<T extends string>({ value, options, onChange, outline = false, label }: { readonly value: T; readonly options: readonly [T, string][]; readonly onChange: (value: T) => void; readonly outline?: boolean; readonly label: string }) {
  return <div className={`ld-seg${outline ? ' ld-seg--outline' : ''}`} role="group" aria-label={label}>
    {options.map(([key, text]) => <button key={key} type="button" aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}
  </div>;
}
function Pills<T extends string>({ value, options, onChange, label }: { readonly value: T; readonly options: readonly [T, string][]; readonly onChange: (value: T) => void; readonly label: string }) {
  return <>{options.map(([key, text]) => <button key={key} type="button" aria-label={`${label}: ${text}`} aria-pressed={value === key} onClick={() => onChange(key)}>{text}</button>)}</>;
}

/** A round top for the scale: 1, 2, 2.5 or 5 times a power of ten. */
function niceMax(value: number): number {
  const power = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
  for (const step of [1, 2, 2.5, 5, 10]) if (value <= step * power) return step * power;
  return 10 * power;
}

/** The numbers of the chosen day, one per line. */
function Readout({ lines, labels, index, scale, onClose }: { readonly lines: readonly Line[]; readonly labels: readonly string[]; readonly index: number; readonly scale: Scale; readonly onClose: () => void }) {
  return <div className="ld-readout" role="status">
    <div className="ld-readout__head"><strong>{labels[index]}</strong><button type="button" aria-label="Close the numbers" onClick={onClose}>×</button></div>
    {lines.map((line) => { const value = line.values[index] ?? null;
      return <div key={line.name} className="ld-readout__row"><i style={{ background: line.color, opacity: line.last ? 0.45 : 1 }} /><span>{line.name}</span><b>{value === null ? '—' : scale.full(value)}</b></div>; })}
  </div>;
}

function LineChart({ lines, labels, longLabels, tall, title, scale }: { readonly lines: readonly Line[]; readonly labels: readonly string[]; readonly longLabels: readonly string[]; readonly tall: boolean; readonly title: string; readonly scale: Scale }) {
  const [active, setActive] = useState<number | null>(null);
  const width = tall ? 760 : 360, height = tall ? 260 : 170, left = 46, right = 6, bottom = 18, top = 10;
  const max = niceMax(Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null))));
  const step = labels.length > 1 ? (width - left - right) / (labels.length - 1) : 0;
  const x = (index: number) => left + index * step;
  const y = (value: number) => top + (height - bottom - top) * (1 - value / max);
  const segments = (values: readonly (number | null)[]) => {
    const parts: string[][] = []; let current: string[] = [];
    values.forEach((value, index) => { if (value === null) { if (current.length) parts.push(current); current = []; } else current.push(`${x(index).toFixed(1)},${y(value).toFixed(1)}`); });
    if (current.length) parts.push(current);
    return parts;
  };
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((part) => max * part);
  return <div className="ld-plot">
    <svg className={tall ? 'ld-chart ld-chart--tall' : 'ld-chart'} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title} onPointerLeave={() => setActive(null)}>
      {ticks.map((tick) => <g key={tick}>
        <line x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} stroke={tick === 0 ? 'var(--ld-border)' : 'var(--ld-line)'} />
        <text x={left - 6} y={y(tick) + 4} fontSize="11" fill="var(--ld-muted)" textAnchor="end">{scale.short(tick)}</text>
      </g>)}
      <text x={left} y={height - 2} fontSize="11" fill="var(--ld-muted)">{labels[0]}</text>
      <text x={width - right} y={height - 2} fontSize="11" fill="var(--ld-muted)" textAnchor="end">{labels.at(-1)}</text>
      {active !== null && <line x1={x(active)} x2={x(active)} y1={top} y2={height - bottom} stroke="var(--ld-text, #10243a)" strokeDasharray="3 3" />}
      {lines.map((line) => segments(line.values).map((points, index) => points.length === 1
        ? <circle key={`${line.name}-dot-${index}`} cx={Number(points[0]?.split(',')[0])} cy={Number(points[0]?.split(',')[1])} r={3.5} fill={line.color} fillOpacity={line.last ? 0.45 : 1} />
        : <polyline key={`${line.name}-${index}`} fill="none" stroke={line.color} strokeWidth={line.last ? 2 : 2.5} strokeOpacity={line.last ? 0.45 : 1}
          strokeDasharray={line.last ? '5 4' : undefined} points={points.join(' ')} />))}
      {active !== null && lines.map((line) => { const value = line.values[active] ?? null;
        return value === null ? null : <circle key={`${line.name}-active`} cx={x(active)} cy={y(value)} r={5} fill={line.color} fillOpacity={line.last ? 0.45 : 1} />; })}
      {labels.map((label, index) => <rect key={`${label}-${index}`} x={x(index) - Math.max(step, 8) / 2} y={top} width={Math.max(step, 8)} height={height - bottom - top}
        fill="transparent" onPointerEnter={(event) => { if (event.pointerType === 'mouse') setActive(index); }} onClick={() => setActive(index)}>
        <title>{longLabels[index]}</title></rect>)}
    </svg>
    {active !== null && <Readout lines={lines} labels={longLabels} index={active} scale={scale} onClose={() => setActive(null)} />}
  </div>;
}

function BarChart({ lines, labels, longLabels, title, scale }: { readonly lines: readonly Line[]; readonly labels: readonly string[]; readonly longLabels: readonly string[]; readonly title: string; readonly scale: Scale }) {
  const [active, setActive] = useState<number | null>(null);
  const max = niceMax(Math.max(1, ...lines.flatMap((line) => line.values.filter((value): value is number => value !== null))));
  const width = labels.length === 1 ? 40 : Math.max(3, Math.floor(16 / Math.max(lines.length, 1)));
  return <>
    <div className="ld-bars-wrap">
      <div className="ld-bars__axis" aria-hidden="true">{[1, 0.75, 0.5, 0.25, 0].map((part) => <span key={part}>{scale.short(max * part)}</span>)}</div>
      <div className="ld-bars" role="img" aria-label={title}>
        {labels.map((label, index) => <button type="button" key={label + index} className={`ld-bars__group${active === index ? ' ld-bars__group--on' : ''}`}
          aria-label={`${longLabels[index]}: show the numbers`} onPointerEnter={(event) => { if (event.pointerType === 'mouse') setActive(index); }} onClick={() => setActive(index)}>
          {lines.map((line) => { const value = line.values[index] ?? null;
            return <div key={line.name} className={line.last ? 'ld-bars__last' : undefined} title={`${line.name} · ${longLabels[index]}: ${value === null ? 'no number' : scale.full(value)}`}
              style={{ width, height: value === null ? 0 : Math.max(3, Math.round((value / max) * 170)), background: line.color, color: line.color }} />; })}
        </button>)}
      </div>
    </div>
    <div className="ld-bars__labels" aria-hidden="true">{labels.map((label, index) => <span key={label + index}>{label}</span>)}</div>
    {active !== null && <Readout lines={lines} labels={longLabels} index={active} scale={scale} onClose={() => setActive(null)} />}
  </>;
}

/**
 * PR 8: Home starts the chart's first read together with the overview, so the chart no longer waits for the overview
 * to arrive before asking. The chart takes that read when it appears (once, within 30 s); later changes read as before.
 */
const early = new Map<string, { readonly at: number; readonly value: Promise<SalesData> }>();
const salesPath = (location: string, grain: Grain, anchor: string, compare: boolean) =>
  `/api/v1/landing/sales?${new URLSearchParams({ location, grain, anchor, compare: compare ? '1' : '0' })}`;
export function prefetchSales(location: string, anchor: string, single: boolean) {
  const path = salesPath(location, 'day', anchor, single), value = apiGet<SalesData>(path);
  value.catch(() => undefined);
  early.set(path, { at: Date.now(), value });
}
function takeEarly(path: string): Promise<SalesData> | null {
  const hit = early.get(path); early.delete(path);
  return hit !== undefined && Date.now() - hit.at < 30_000 ? hit.value : null;
}

export function SalesChart({ location, anchor, single, full, heading, version = 0 }: { readonly location: string; readonly anchor: string; readonly single: boolean; readonly full: boolean; readonly heading: string;
  /** Home's overview load count: the chart reloads with every overview reload (audit UXN-03). */
  readonly version?: number }) {
  const [kind, setKind] = useState<Kind>('total'), [unit, setUnit] = useState<'usd' | 'gal'>('usd');
  const [split, setSplit] = useState<'total' | 'grade'>('total'), [grain, setGrain] = useState<Grain>('day'), [compare, setCompare] = useState(true);
  const [data, setData] = useState<SalesData | null>(null), [problem, setProblem] = useState<string | null>(null);
  const gallonsView = kind === 'gas' && unit === 'gal', wantCompare = single && compare && (!gallonsView || split === 'total') && grain !== 'year';
  useEffect(() => {
    let live = true;
    const path = salesPath(location, grain, anchor, wantCompare);
    // The first load may use the early request made with the overview; later reloads ask again.
    void ((version <= 1 ? takeEarly(path) : undefined) ?? apiGet<SalesData>(path)).then((value) => { if (live) { setData(value); setProblem(null); } })
      // Post-#227 audit F10: access removed (401/403/404) clears the figures instead of keeping the last ones on screen.
      .catch((error: unknown) => { if (!live) return; if (authorityLost(error)) { setData(null); setProblem('Access changed. Sales are no longer shown.'); } else setProblem('Sales are unavailable right now.'); });
    return () => { live = false; };
  }, [location, grain, anchor, wantCompare, version]);

  // Gas views are for gas stations; total and inside sales are for every store.
  const shown = (data?.series ?? []).filter((item) => kind !== 'gas' || item.type === 'gas_station');
  const labels = shown[0]?.buckets.map((bucket) => bucket.label) ?? [];
  const pick = (bucket: SalesBucket | undefined): number | null => bucket === undefined ? null
    : gallonsView ? bucket.gallons.total : kind === 'total' ? bucket.total_cents : kind === 'inside' ? bucket.inside_cents : bucket.gas_cents;
  let lines: Line[] = [];
  if (gallonsView && split === 'grade') lines = GRADES.map((grade, index) => ({ name: grade.label, color: STATION[index] ?? 'var(--ld-c1)', last: false,
    values: labels.map((_, i) => { const values = shown.map((item) => item.buckets[i]?.gallons[grade.key] ?? null).filter((value): value is number => value !== null); return values.length ? values.reduce((a, b) => a + b, 0) : null; }) }))
    .filter((line) => line.values.some((value) => value !== null));
  else {
    lines = shown.map((item, index) => ({ name: item.name, color: STATION[index % STATION.length] ?? 'var(--ld-c1)', values: labels.map((_, i) => pick(item.buckets[i])), last: false }));
    const first = shown[0];
    if (single && first?.compare) lines.push({ name: 'Last year', color: STATION[0] ?? 'var(--ld-c1)', values: labels.map((_, i) => pick(first.compare?.[i])), last: true });
  }
  const scale = gallonsView ? GALLONS : DOLLARS;
  const sum = (line: Line) => line.values.reduce<number>((a, b) => a + (b ?? 0), 0);
  const monthName = MONTH[Number(anchor.slice(5, 7)) - 1] ?? '';
  const period = grain === 'day' ? `${monthName} ${anchor.slice(0, 4)}` : grain === 'month' ? anchor.slice(0, 4) : 'every year';
  const word = { day: 'per day', month: 'per month', year: 'per year' }[grain];
  const what = gallonsView ? 'Gallons sold' : kind === 'total' ? 'Total sales' : kind === 'inside' ? 'Inside sales' : 'Gas sales';
  const title = `${what} ${word}, ${period}${lines.length ? `, for ${lines.map((line) => line.name).join(', ')}` : ''}`;
  const longLabels = labels.map((label) => grain === 'day' ? `${monthName.slice(0, 3)} ${label}` : grain === 'month' ? `${label} ${anchor.slice(0, 4)}` : label);
  const lastYearLabel = grain === 'day' ? `Compare with ${monthName} last year` : 'Compare with last year';
  const empty = lines.every((line) => line.values.every((value) => value === null));

  return <section className="ld-card" aria-label={heading} id="sales">
    <div className="ld-card__head"><h2>{heading}</h2>{!full && <a href={`/sales?location=${location}`}>Full chart ›</a>}</div>
    <Segment label="Sales kind" value={kind} onChange={setKind} options={[['total', 'Total sales'], ['inside', 'Inside sales'], ['gas', 'Gas sales']]} />
    {kind === 'gas' && <div className="ld-pills">
      <Pills label="Show" value={unit} onChange={setUnit} options={[['usd', '$'], ['gal', 'Gallons']]} />
      {full && unit === 'gal' && <><span className="ld-pills__gap" aria-hidden="true" /><Pills label="Gallons" value={split} onChange={setSplit} options={[['total', 'Total'], ['grade', 'By grade']]} /></>}
      {!full && <span className="ld-pills__right">This month</span>}
    </div>}
    {full && <Segment label="Zoom" outline value={grain} onChange={setGrain} options={[['day', 'Days'], ['month', 'Months'], ['year', 'Years']]} />}
    {single && (!gallonsView || split === 'total') && grain !== 'year' && <label className="ld-check"><input type="checkbox" checked={compare} onChange={(event) => setCompare(event.target.checked)} />{lastYearLabel}</label>}
    {problem !== null ? <p role="alert" className="ld-note">{problem}</p>
      : data === null ? <p role="status" className="ld-note">Loading sales…</p>
      : shown.length === 0 ? <p className="ld-empty">No gas station here. Gas sales show for gas stations.</p>
      : <>
        {full ? <BarChart lines={lines} labels={labels} longLabels={longLabels} title={title} scale={scale} />
          : <LineChart lines={lines} labels={labels.map((label) => grain === 'day' ? `${monthName.slice(0, 3)} ${label}` : label)} longLabels={longLabels} tall={false} title={title} scale={scale} />}
        <div className="ld-legend">{lines.map((line) => <span key={line.name}><i className={full ? 'ld-legend__box' : undefined} style={{ background: line.color, opacity: line.last ? 0.45 : 1 }} />{line.name} · <strong>{line.values.some((value) => value !== null) ? scale.full(sum(line)) : '—'}</strong></span>)}</div>
        {empty && !gallonsView && <p className="ld-note">No checked day reports in this period yet.</p>}
      </>}
    <p className="ld-note">{gallonsView ? `Gallons ${word}, ${period}, from the Fuel page.` : `${what} ${word}, ${period}, from the checked POS day reports.`} Scale on the left. Tap a {grain === 'day' ? 'day' : grain === 'month' ? 'month' : 'year'} (or point at it on a computer) to see every station’s number.{wantCompare ? ' Faded = last year (empty until there is a year of data, or upload past sales).' : ''}</p>
  </section>;
}
