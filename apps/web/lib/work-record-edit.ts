import { formatInstantForLocationInput, locationLocalDateTimeToInstant } from './location-local-time';

export interface WorkBreak { readonly starts_at: string; readonly ends_at: string }
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;

/** Location wall time is presentation; the original offset-bearing value remains authoritative. */
export function workInstantInput(value: unknown, timezone: string): string {
  if (typeof value !== 'string' || !INSTANT.test(value)) throw new Error('The complete work timestamp is unavailable. Refresh the record.');
  const minute = formatInstantForLocationInput(value, timezone);
  if (!minute) throw new Error('The work location timezone is unavailable.');
  const seconds = String(new Date(value).getUTCSeconds()).padStart(2, '0');
  // Native datetime-local supports milliseconds. Preserve finer server precision
  // in the original value, returning it verbatim whenever this presentation is untouched.
  return `${minute}:${seconds}${(INSTANT.exec(value)?.[1] ?? '').slice(0, 4)}`;
}

export function editedWorkInstant(value: string, original: unknown, timezone: string): string {
  const normalize = (input: string) => {
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?$/u.exec(input);
    return match ? `${match[1]}:${match[2] ?? '00'}.${(match[3] ?? '').replace(/0+$/u, '')}` : input;
  };
  if (typeof original === 'string' && normalize(value) === normalize(workInstantInput(original, timezone))) return original;
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::([0-5]\d)(\.\d{1,6})?)?$/u.exec(value);
  if (!match) throw new Error('Enter a valid location date and time.');
  const converted = locationLocalDateTimeToInstant(match[1] ?? '', timezone);
  if (!converted.ok) throw new Error(`Location time is ${converted.reason}. Choose an unambiguous, existing local time.`);
  return `${converted.instant.slice(0, 17)}${match[2] ?? '00'}${match[3] ?? ''}Z`;
}

export function authorizedWorkBreaks(value: unknown): readonly WorkBreak[] {
  if (!Array.isArray(value) || value.length > 30 || value.some(item => !item ||
    typeof item.starts_at !== 'string' || !INSTANT.test(item.starts_at) ||
    typeof item.ends_at !== 'string' || !INSTANT.test(item.ends_at))) {
    throw new Error('The complete authorized break list is unavailable. Refresh before correcting this record.');
  }
  return value as WorkBreak[];
}
