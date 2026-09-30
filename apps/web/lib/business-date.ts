const BUSINESS_DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** Selects the server-projected location business date; it does not recalculate the cutoff in the browser. */
export function selectAuthoritativeBusinessDate(authoritative: string, browserUtcFallback: string): string {
  return BUSINESS_DATE.test(authoritative) ? authoritative : browserUtcFallback;
}
