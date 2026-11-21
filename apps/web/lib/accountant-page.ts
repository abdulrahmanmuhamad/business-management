import { redirect } from "next/navigation";
import { readAccountantMe, readAccountantUnseen, recordAccountantActivity, type AccountantArea, type AccountantMe } from "@bm/database";
import { authenticatedContext, policyPool } from "./server-context";
import { periodOf, placeOf, todayIn, type Choice, type Period } from "./accountant-view";

export interface AccountantParams { readonly where?: string; readonly when?: string; readonly from?: string; readonly through?: string; readonly [key: string]: string | string[] | undefined }
export interface AccountantPageContext {
  readonly sessionId: string; readonly me: AccountantMe; readonly unseen: number; readonly today: string;
  readonly place: Choice; readonly period: Period;
}

const one = (v: string | string[] | undefined) => typeof v === "string" ? v : undefined;

/**
 * Every accountant page: signed in as an accountant (anyone else goes home), the area switched on, and the view noted
 * for the owner's "What he looked at" list.
 */
export async function accountantPage(params: AccountantParams, subject: string, area: AccountantArea | null): Promise<AccountantPageContext> {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (!current.policy.pending) redirect("/");
  const sessionId = current.session.session.id;
  const me = await readAccountantMe(policyPool(), sessionId).catch(() => ({ accountant: false as const }));
  if (!me.accountant) redirect("/pending");
  if (area !== null && !(me.areas ?? []).includes(area)) redirect("/accountant");
  const timezone = me.legal_entities?.[0]?.locations[0]?.timezone;
  const today = todayIn(timezone);
  const place = placeOf(one(params.where), me), period = periodOf(one(params.when), one(params.from), one(params.through), today);
  await recordAccountantActivity(policyPool(), sessionId, "view", `${subject} · ${period.label} · ${place.label}`).catch(() => undefined);
  const unseen = await readAccountantUnseen(policyPool(), sessionId).catch(() => 0);
  return { sessionId, me, unseen, today, place, period };
}
