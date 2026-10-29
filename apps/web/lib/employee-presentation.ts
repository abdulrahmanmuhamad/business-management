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
  const precise = [shift.starts_at, shift.ends_at].some(value => !/:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value));
  const format = (value: string) => {
    const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1]?.replace(/0+$/u, '');
    return new Intl.DateTimeFormat('en-US', { timeZone: shift.timezone, hour: 'numeric', minute: '2-digit', ...(precise ? { second: '2-digit' } : {}), timeZoneName: 'short' })
      .formatToParts(new Date(value)).map(part => part.type === 'second' && fraction ? `${part.value}.${fraction}` : part.value).join('').replace(/\u202f/gu, ' ');
  };
  const overnight = localDate(shift.ends_at, shift.timezone) !== localDate(shift.starts_at, shift.timezone);
  return `${format(shift.starts_at)} – ${format(shift.ends_at)}${overnight ? ` (${calendarLabel(localDate(shift.ends_at, shift.timezone))})` : ''}`;
}
// Include continuations in their local calendar day; the exclusive endpoint never
// creates a phantom next-day shift at midnight. No fixed 24-hour DST arithmetic.
export function shiftsOnDate(shifts: readonly PersonalShift[], date: string): readonly PersonalShift[] {
  return shifts.filter(shift => shift.state === 'published' && localDate(shift.starts_at, shift.timezone) <= date &&
    (localDate(shift.ends_at, shift.timezone) > date || (localDate(shift.ends_at, shift.timezone) === date && localMinute(shift.ends_at, shift.timezone) > 0)))
    .sort((a, b) => a.starts_at.localeCompare(b.starts_at) || a.id.localeCompare(b.id));
}
export function locationColor(id: string): number {
  return [...id].reduce((hash, char) => (hash * 31 + char.charCodeAt(0)) >>> 0, 0) % 4;
}

// Preserve source fractional seconds: Date alone truncates valid microsecond overrides.
function localMinute(value: string, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
  const part = (name: string) => Number(parts.find(item => item.type === name)?.value ?? 0);
  const fraction = Number(`0.${value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1] ?? '0'}`);
  return part('hour') * 60 + part('minute') + (part('second') + fraction) / 60;
}

export function calendarTimeLabel(minute: number): string {
  const micros = Math.round(minute * 60_000_000), hour = Math.floor(micros / 3_600_000_000);
  const minutes = Math.floor(micros / 60_000_000) % 60, seconds = Math.floor(micros / 1_000_000) % 60;
  const fraction = String(micros % 1_000_000).padStart(6, '0').replace(/0+$/u, '');
  return `${hour % 12 || 12}:${String(minutes).padStart(2, '0')}${seconds || fraction ? `:${String(seconds).padStart(2, '0')}${fraction ? `.${fraction}` : ''}` : ''} ${hour < 12 || hour === 24 ? 'AM' : 'PM'}`;
}

export function daySegments(shifts: readonly PersonalShift[], date: string) {
  const laneEnds: number[] = [];
  const segments = shiftsOnDate(shifts, date).map(shift => {
    const start = localDate(shift.starts_at, shift.timezone) < date ? 0 : localMinute(shift.starts_at, shift.timezone);
    const end = localDate(shift.ends_at, shift.timezone) > date ? 1440 : localMinute(shift.ends_at, shift.timezone);
    // Repeated fall-back wall time is explicitly identified in the calendar.
    const repeated = end <= start;
    const visualEnd = repeated ? Math.min(1440, start + (Date.parse(shift.ends_at) - Date.parse(shift.starts_at)) / 60_000) : end;
    return { shift, start, end: visualEnd, repeated };
  }).sort((a, b) => a.start - b.start || a.end - b.end || a.shift.id.localeCompare(b.shift.id));
  return segments.map(segment => {
    let lane = laneEnds.findIndex(laneEnd => laneEnd <= segment.start);
    if (lane < 0) lane = laneEnds.length;
    laneEnds[lane] = segment.end;
    return { ...segment, lane };
  }).map(segment => ({ ...segment, lanes: laneEnds.length }));
}

// Shared row boundaries align every day. Content may enlarge a row without
// painting across another interval; labels, rather than pixel height, give time.
export function calendarBoundaries(days: readonly { readonly segments: ReturnType<typeof daySegments> }[]) {
  const segments = days.flatMap(day => day.segments);
  const first = Math.min(6, ...segments.map(segment => Math.floor(segment.start / 60)));
  const last = Math.max(22, ...segments.map(segment => Math.ceil(segment.end / 60)));
  return [...new Set([...Array.from({ length: last - first + 1 }, (_, index) => (first + index) * 60), ...segments.flatMap(segment => [segment.start, segment.end])])].sort((a, b) => a - b);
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
