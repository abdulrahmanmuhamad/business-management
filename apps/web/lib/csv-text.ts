/**
 * One rule for text that people typed, in every CSV a person downloads (audit SEC209-01). The cell is always quoted,
 * and text that a spreadsheet would run as a formula (starting with = + - @, also after spaces or control
 * characters) gets a leading apostrophe, the same rule as the report exports (safeCsvCell). Use it for names,
 * reasons, notes and labels; write numbers as numbers so a negative amount stays a number.
 */
export function csvText(value: string): string {
  const safe = value.startsWith("'") || /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(value) || /^[\p{Cc}\p{Cf}]/u.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}
/** A number or date cell: quoted only when it has to be. */
export function csvPlain(value: string): string {
  return /[",\r\n]/u.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}
