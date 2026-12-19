/**
 * FX-02 / UX-07: what a failed request means for the person and what they can do next. Pure; no network.
 *
 * Families: invalid fields, conflict, closed period, expired sign-in, forbidden/unavailable, pending evidence, rate limit,
 * server failure and transport uncertainty. A save whose outcome is unknown (a lost response or a 5xx) is kept separate
 * from a definitive refusal: the same submission must be retried with its original key, never as a new one.
 * Messages never contain SQL, provider or stack text (the server owns safe wording; this only adds the next step).
 */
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

export interface Guidance {
  readonly family: ErrorFamily;
  /** The next step, in plain words. Empty when the server message already says it (invalid fields). */
  readonly nextStep: string;
  /** A link the person can follow, only when the destination exists for everyone who can see this error. */
  readonly action?: { readonly label: string; readonly href: string };
  readonly retryAfterSeconds?: number;
}

export function guidanceFor(facts: ErrorFacts): Guidance {
  const family = errorFamily(facts);
  const outcome = saveOutcome(facts);
  switch (family) {
    case "transport":
      return { family, nextStep: outcome === "unknown"
        ? "The connection dropped before the app heard back, so this may already be saved. Check your connection and try again: the app sends the same entry again, so it will not be saved twice."
        : "The connection dropped. Check your connection and try again." };
    case "server":
      return { family, nextStep: outcome === "unknown"
        ? "The server could not confirm this save. Try again: the app sends the same entry again, so it will not be saved twice."
        : "Something went wrong on our side. Try again in a moment." };
    case "signed_out":
      return { family, nextStep: "Your sign-in ended. Sign in again to continue.", action: { label: "Sign in", href: "/sign-in" } };
    case "rate_limited": {
      const seconds = facts.retryAfterSeconds !== undefined && facts.retryAfterSeconds > 0 ? Math.ceil(facts.retryAfterSeconds) : undefined;
      return { family, nextStep: seconds === undefined ? "Too many requests at once. Wait a moment, then try again." : `Too many requests at once. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
        ...(seconds === undefined ? {} : { retryAfterSeconds: seconds }) };
    }
    case "conflict":
      return { family, nextStep: "Someone changed this while you were working. Your entry is still here: review the current values, then save again." };
    case "closed_period":
      return { family, nextStep: "That period is closed. An owner can reopen the month (Reports → Months) or record a correction in an open period." };
    case "pending_evidence":
      return { family, nextStep: "A photo or file is still being checked. Wait for it to finish, then save." };
    case "forbidden":
      return { family, nextStep: "This is not available to you. If you think you should have access, ask the owner or your manager." };
    case "invalid":
      return { family, nextStep: "" };
    default:
      return { family, nextStep: "Try again. If it keeps happening, use Report a problem and include the reference." };
  }
}

/** The short reference a person can read out: the first 8 characters of the attempt reference, upper-cased. */
export function shortReference(requestId: string | undefined): string | undefined {
  return requestId === undefined || requestId.length < 8 ? undefined : requestId.slice(0, 8).toUpperCase();
}

/** Retry-After as seconds (delta-seconds or an HTTP date), or undefined. */
export function retryAfterSeconds(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  if (/^\d+$/u.test(header.trim())) return Number(header.trim());
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, Math.ceil((at - now) / 1000)) : undefined;
}

/**
 * The message shown in existing forms: the server's own safe message, followed by the next step for the families
 * where the server's wording cannot know it (connection, server failure, sign-in, rate limit), and the reference
 * only for connection and server failures, where support may need it. Field, conflict and permission messages are left exactly as the server wrote them,
 * so existing wording and its tests are unchanged.
 */
export function composeMessage(serverMessage: string, facts: ErrorFacts, requestId: string | undefined): string {
  const guidance = guidanceFor(facts);
  const reference = shortReference(requestId);
  const addStep = ["transport", "server", "signed_out", "rate_limited", "closed_period", "pending_evidence"].includes(guidance.family) && guidance.nextStep !== "";
  // Owner, 18 Dec 2026: a reference is only for failures support has to look into (connection, server). Messages a
  // person can act on (a conflict, a closed month, a refusal) stay plain.
  const addReference = reference !== undefined && ["transport", "server"].includes(guidance.family);
  return [serverMessage.trim(), addStep ? guidance.nextStep : "", addReference ? `Reference ${reference}.` : ""].filter(part => part !== "").join(" ");
}
