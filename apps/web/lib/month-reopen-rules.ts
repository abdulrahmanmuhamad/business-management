/**
 * What a month-reopen request must look like (post-#240 audit CP14). docs/m0/contracts/request-rules.json states the
 * same rules for the contract; tests/unit/request-rules.test.ts fails when the two differ.
 */
export const MONTH_REOPEN_RULES = {
  /** The first day of a month. */
  monthPattern: "^\\d{4}-\\d{2}-01$",
  reasonMaxLength: 500,
  /** Post-#252 audit CP14: a station id in either letter case (the contract's uuid format does too); kept in lower case. */
  locationPattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
} as const;
export const monthReopenMonth = new RegExp(MONTH_REOPEN_RULES.monthPattern, "u");
export const monthReopenLocation = new RegExp(MONTH_REOPEN_RULES.locationPattern, "u");
