// Presentation only: dates are calendar dates, never payroll/business-day cutoffs.
export interface PersonalShift {
  readonly id: string;
  readonly location_id: string;
  readonly location_label: string;
  readonly timezone: string;
  readonly local_date: string;
  readonly starts_at: string;
  readonly ends_at: string;
  readonly state: string;
  readonly version: number;
  readonly schedule_version_id: string;
  readonly responsibilities: readonly string[];
}

export function localDate(instant: string | Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(instant));
  const part = (key: string) => parts.find(item => item.type === key)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}
export function moveDate(value: string, days: number): string {
  const date = new Date(`${value}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
export function monday(value: string): string {
  const weekday = new Date(`${value}T12:00:00Z`).getUTCDay();
  return moveDate(value, -(weekday === 0 ? 6 : weekday - 1));
}
export function calendarLabel(value: string, weekday = false): string {
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...(weekday ? { weekday: 'short' } : {}), month: 'short', day: 'numeric' }).format(new Date(`${value}T12:00:00Z`));
}
export function shiftTime(shift: PersonalShift): string {
  const format = (value: string) => new Intl.DateTimeFormat('en-US', { timeZone: shift.timezone, hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(value));
  const overnight = localDate(shift.ends_at, shift.timezone) !== localDate(shift.starts_at, shift.timezone);
  return `${format(shift.starts_at)} – ${format(shift.ends_at)}${overnight ? ` (${calendarLabel(localDate(shift.ends_at, shift.timezone))})` : ''}`;
}
// Include continuations in their local calendar day; the exclusive endpoint never
// creates a phantom next-day shift at midnight. No fixed 24-hour DST arithmetic.
export function shiftsOnDate(shifts: readonly PersonalShift[], date: string): readonly PersonalShift[] {
  return shifts.filter(shift => shift.state === 'published' && localDate(shift.starts_at, shift.timezone) <= date &&
    localDate(new Date(Date.parse(shift.ends_at) - 1), shift.timezone) >= date)
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at) || a.id.localeCompare(b.id));
}
export function locationColor(id: string): number {
  return [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % 4;
}

export function daySegments(shifts: readonly PersonalShift[], date: string) {
  const minute = (value: string, timezone: string) => {
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
    return Number(parts.find(part => part.type === 'hour')?.value ?? 0) * 60 + Number(parts.find(part => part.type === 'minute')?.value ?? 0);
  };
  const laneEnds: number[] = [];
  const segments = shiftsOnDate(shifts, date).map(shift => {
    const start = localDate(shift.starts_at, shift.timezone) < date ? 0 : minute(shift.starts_at, shift.timezone);
    const end = localDate(shift.ends_at, shift.timezone) > date ? 1440 : minute(shift.ends_at, shift.timezone);
    // A fall-back clock can repeat wall time; keep the actual interval readable.
    const visualEnd = Math.max(end, start + 60);
    let lane = laneEnds.findIndex(laneEnd => laneEnd <= start);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = visualEnd;
    return { shift, start, end: visualEnd, lane };
  });
  return segments.map(segment => ({ ...segment, lanes: laneEnds.length }));
}

export function applicablePayoutFields(values: { get(name: string): unknown }): Record<string, string> {
  const get = (name: string) => String(values.get(name) ?? '').trim();
  const method = get('method'), purpose = get('purpose');
  const fields: Record<string, string> = { method, purpose };
  if (method === 'Check' && get('check_number')) fields.check_number = get('check_number');
  if (purpose === 'Vendor') {
    fields.invoice_number = get('invoice_number');
    if (get('vendor_id')) fields.vendor_id = get('vendor_id');
    else fields.other_name = get('other_name');
  }
  if (purpose === 'Payroll') fields.pay_subject_id = get('pay_subject_id');
  return fields;
}
