/** Portable error facts; no UI, browser, provider or database authority. */
export type ErrorFamily = "invalid" | "conflict" | "closed_period" | "signed_out" | "forbidden" | "pending_evidence" | "rate_limited" | "server" | "transport" | "other";
export type SaveOutcome = "refused" | "unknown" | "not_a_save";

export interface ErrorFacts {
  readonly status: number;
  readonly code?: string | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly method?: string | undefined;
}

export function errorFamily(facts: ErrorFacts): ErrorFamily {
  const { status, code } = facts;
  if (status === 0) return "transport";
  if (code === "MONTH_CLOSED" || code === "PERIOD_CLOSED" || code === "CORRECTION_WINDOW_CLOSED") return "closed_period";
  if (code === "EVIDENCE_PENDING" || code === "UPLOAD_PENDING") return "pending_evidence";
  if (status === 401 || code === "UNAUTHENTICATED") return "signed_out";
  if (status === 403 || status === 404) return "forbidden";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "invalid";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "other";
}

/** A send that got no answer, or a 5xx, may have been saved. Anything else from the server is definitive. */
export function saveOutcome(facts: ErrorFacts): SaveOutcome {
  const method = (facts.method ?? "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") return "not_a_save";
  return facts.status === 0 || facts.status >= 500 ? "unknown" : "refused";
}


export function retryAfterSeconds(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  if (/^\d+$/u.test(header.trim())) return Number(header.trim());
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}
