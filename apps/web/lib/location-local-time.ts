const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):([0-5]\d)$/u;
const CUTOFF = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/u;

export type LocationLocalTimeResult =
  | { readonly ok: true; readonly instant: string; readonly localDate: string }
  | { readonly ok: false; readonly reason: "malformed" | "nonexistent" | "ambiguous" | "timezone" };

function formatter(timezone: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      calendar: "gregory",
      numberingSystem: "latn",
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit"
    });
  } catch {
    return null;
  }
}

function partsAt(format: Intl.DateTimeFormat, milliseconds: number) {
  const parts = new Map(format.formatToParts(new Date(milliseconds)).map((part) => [part.type, part.value]));
  const values = {
    year: Number(parts.get("year")), month: Number(parts.get("month")), day: Number(parts.get("day")),
    hour: Number(parts.get("hour")), minute: Number(parts.get("minute")), second: Number(parts.get("second"))
  };
  return Object.values(values).every(Number.isInteger) ? values : null;
}

function sameMinute(left: ReturnType<typeof partsAt>, right: {
  readonly year: number; readonly month: number; readonly day: number;
  readonly hour: number; readonly minute: number;
}): boolean {
  return left !== null && left.year === right.year && left.month === right.month && left.day === right.day &&
    left.hour === right.hour && left.minute === right.minute && left.second === 0;
}

function validGregorian(values: {
  readonly year: number; readonly month: number; readonly day: number;
  readonly hour: number; readonly minute: number;
}): boolean {
  if (values.year < 1900 || values.year > 2200) return false;
  const date = new Date(0);
  date.setUTCFullYear(values.year, values.month - 1, values.day);
  date.setUTCHours(values.hour, values.minute, 0, 0);
  return date.getUTCFullYear() === values.year && date.getUTCMonth() === values.month - 1 &&
    date.getUTCDate() === values.day && date.getUTCHours() === values.hour &&
    date.getUTCMinutes() === values.minute;
}

export function locationLocalDateTimeToInstant(value: string, timezone: string): LocationLocalTimeResult {
  const match = LOCAL_DATE_TIME.exec(value);
  if (match === null) return { ok: false, reason: "malformed" };
  const values = {
    year: Number(match[1]), month: Number(match[2]), day: Number(match[3]),
    hour: Number(match[4]), minute: Number(match[5])
  };
  if (!validGregorian(values)) return { ok: false, reason: "malformed" };
  const format = formatter(timezone);
  if (format === null) return { ok: false, reason: "timezone" };
  const nominal = Date.UTC(values.year, values.month - 1, values.day, values.hour, values.minute, 0, 0);
  const offsets = new Set<number>();
  for (let delta = -36; delta <= 36; delta += 6) {
    const sampled = nominal + delta * 60 * 60 * 1000;
    const local = partsAt(format, sampled);
    if (local !== null) {
      offsets.add(Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second) - sampled);
    }
  }
  const candidates = [...offsets]
    .map((offset) => nominal - offset)
    .filter((candidate) => sameMinute(partsAt(format, candidate), values));
  const unique = [...new Set(candidates)].sort((left, right) => left - right);
  if (unique.length === 0) return { ok: false, reason: "nonexistent" };
  if (unique.length > 1) return { ok: false, reason: "ambiguous" };
  return { ok: true, instant: new Date(unique[0] as number).toISOString(), localDate: value.slice(0, 10) };
}

export function formatInstantForLocationInput(value: string, timezone: string): string {
  const milliseconds = Date.parse(value);
  const format = formatter(timezone);
  if (!Number.isFinite(milliseconds) || format === null) return "";
  const local = partsAt(format, milliseconds);
  if (local === null) return "";
  const pad = (number: number) => String(number).padStart(2, "0");
  return `${String(local.year).padStart(4, "0")}-${pad(local.month)}-${pad(local.day)}T${pad(local.hour)}:${pad(local.minute)}`;
}

export function businessDateForLocationLocal(localDateTime: string, businessDayCutoff: string): string | null {
  const local = LOCAL_DATE_TIME.exec(localDateTime), cutoff = CUTOFF.exec(businessDayCutoff);
  if (local === null || cutoff === null) return null;
  const values = {
    year: Number(local[1]), month: Number(local[2]), day: Number(local[3]),
    hour: Number(local[4]), minute: Number(local[5])
  };
  if (!validGregorian(values)) return null;
  const beforeCutoff = values.hour * 3600 + values.minute * 60 <
    Number(cutoff[1]) * 3600 + Number(cutoff[2]) * 60 + Number(cutoff[3] ?? 0);
  const date = new Date(Date.UTC(values.year, values.month - 1, values.day));
  if (beforeCutoff) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}
