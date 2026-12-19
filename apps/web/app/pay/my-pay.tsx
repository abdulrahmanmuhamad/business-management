"use client";

import type { MyPayItem, PayRow } from "@bm/database";
import { useAuthorizedRead } from "../use-authorized-read";
import { useLiveNow } from "../refresh-signal";
import "../hours-pay.css";
import { dollars, hoursText, periodText, rateText, scheduleText, shortDate, statusText, statusTone } from "./pay-format";

function PeriodLine({ row }: { readonly row: PayRow }) {
  return <div className="my-pay__past-row">
    <span>{periodText(row.period_start, row.period_end)}<small>{hoursText(row.paid_seconds)} · {paydayText(row.period_end)}</small></span>
    <span><strong>{dollars(row.earned_minor)}</strong><small className={`hours-badge hours-badge--${statusTone[row.status] ?? "quiet"}`}>{statusText[row.status] ?? row.status}</small></span>
  </div>;
}

/**
 * UX-01 / FX-01: a pay period's heading names its payday. It never says "paid" on its own, because the period end is the
 * scheduled payday, not proof that money changed hands; actual payments are listed with their own dates.
 */
export function paydayText(periodEnd: string): string {
  return `Payday ${shortDate(periodEnd, true)}`;
}

/** The "paid" figure: an honest label when nothing has been recorded yet, never "Paid $0.00" under a paid heading. */
export function paidSoFar(paidMinor: string): { readonly label: string; readonly value: string } {
  return BigInt(paidMinor) === 0n ? { label: "Paid so far", value: "Nothing yet" } : { label: "Paid so far", value: dollars(paidMinor) };
}

const worked = (row: PayRow) => row.paid_seconds !== "0" || row.paid_minor !== "0";

/** Base days + overtime extra + rounding = the total, in whole cents (post-#227 audit F16). */
export function payAddsUp(earnedMinor: string, dayMinors: readonly string[], premiumMinor: string | undefined): { readonly premium: bigint; readonly rounding: bigint } {
  const base = dayMinors.reduce((sum, value) => sum + BigInt(value), 0n), total = BigInt(earnedMinor);
  // Older answers have no premium of their own: everything over the days is the overtime extra.
  const premium = premiumMinor === undefined ? total - base : BigInt(premiumMinor);
  return { premium, rounding: total - base - premium };
}

function Place({ item }: { readonly item: MyPayItem }) {
  const row = item.current, overtime = Number(row.overtime_seconds) > 0;
  const adds = payAddsUp(row.earned_minor, item.days.map((day) => day.earned_minor), row.overtime_premium_minor);
  if (!row.is_period) return <section className="my-pay__card my-pay__card--quiet" aria-label={`Pay at ${row.location_name}`}>
    <h2>{row.location_name}</h2>
    <p>Your pay schedule isn&apos;t set yet, so there is no pay day to show. This week so far: <strong>{hoursText(row.paid_seconds)}</strong>{row.rate ? <> at {rateText(row.rate)} an hour</> : null}.</p>
  </section>;
  return <>
    <section className="my-pay__hero" aria-label={`Pay at ${row.location_name}`}>
      <h2>{row.location_name} · {paydayText(row.period_end)}</h2>
      <strong className="my-pay__big">{dollars(row.earned_minor)}</strong>
      <span>{periodText(row.period_start, row.period_end)} · {hoursText(row.paid_seconds)} × {rateText(row.rate)}{overtime ? ` + overtime ${hoursText(row.overtime_seconds)}` : ""}</span>
      <div className="my-pay__pair"><div><span>{paidSoFar(row.paid_minor).label}</span><strong>{paidSoFar(row.paid_minor).value}</strong></div><div className="my-pay__due"><span>Still due</span><strong>{dollars(row.due_minor)}</strong></div></div>
    </section>
    <section className="my-pay__card" aria-label="How it adds up">
      <h2>How it adds up</h2>
      {item.days.length === 0 ? <p className="field-note">No hours yet in this pay period.</p> : <ul className="my-pay__days">{item.days.map((day) =>
        <li key={day.date}><span>{shortDate(day.date, true)}</span><span>{hoursText(day.paid_seconds)}</span><strong>{dollars(day.earned_minor)}</strong></li>)}
        {/* Post-#227 audit F16: the days are base pay; the overtime extra is worked out per Monday-to-Sunday week, and any
            rounding cent is shown, so these lines add up to the total above exactly. */}
        {adds.premium !== 0n && <li className="my-pay__extra"><span>Overtime extra</span><span>{hoursText(row.overtime_seconds)}</span><strong>{dollars(adds.premium.toString())}</strong></li>}
        {adds.rounding !== 0n && <li className="my-pay__extra"><span>Rounding</span><span /><strong>{dollars(adds.rounding.toString())}</strong></li>}
        <li className="my-pay__total"><span>Total</span><span /><strong>{dollars(row.earned_minor)}</strong></li></ul>}
      {(item.payments ?? []).filter((payment) => payment.period_end === row.period_end).map((payment) =>
        <div key={payment.at} className="my-pay__payment"><span>Payment recorded {shortDate(payment.at.slice(0, 10), true)} · {payment.method.toLowerCase()}</span><span>−{dollars(payment.amount_minor)}</span></div>)}
      <p className="field-note">Your rate: {rateText(row.rate)} an hour at {row.location_name}. {scheduleText(row.schedule)}. Approved extra time is added to the pay period it falls in.</p>
    </section>
    {item.previous && <section className="my-pay__card" aria-label="Last pay"><h2>Last pay</h2><PeriodLine row={item.previous} /></section>}
    {item.past.some(worked) && <section className="my-pay__card" aria-label="Past pay"><h2>Past pay</h2>{item.past.filter(worked).map((past) => <PeriodLine key={past.period_end} row={past} />)}</section>}
  </>;
}

/** How long ago the last successful check was, for the stale-data notice. */
export function checkedText(checkedAt: number, now: number): string {
  if (checkedAt <= 0) return "not yet";
  const minutes = Math.floor(Math.max(0, now - checkedAt) / 60_000);
  return minutes < 1 ? "less than a minute ago" : minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
}

/**
 * The employee's own pay (owner, 14 Nov 2026): this pay period, how it adds up, what was paid, earlier periods.
 * UX-01 / FX-01: the read follows the page's shared refresh signal (a save here or in another tab, coming back to the
 * screen, back/forward and the existing 30 s check) instead of reading once on mount. A failed check keeps the last
 * successful figures but labels them stale; a confirmed loss of access clears them. The caller keys this component by
 * signed-in user and business, so a late answer for another workspace can never repaint it.
 */
export function MyPay() {
  const read = useAuthorizedRead<{ items: MyPayItem[] }>("/api/v1/me/pay-periods", undefined, { refreshOnSave: true });
  const items = read.data?.items ?? null;
  const liveNow = useLiveNow("");
  const now = liveNow === "" ? read.checkedAt : Date.parse(liveNow);
  return <div className="my-pay module-stack" aria-busy={read.loading}>
    {read.error !== "" && <div role="alert" className="my-pay__notice">
      <p>{read.denied ? "Your pay can no longer be shown. Access was removed or your sign-in ended." : items === null ? "Your pay could not be loaded." : `Showing pay as last checked ${checkedText(read.checkedAt, now)}. It may be out of date.`}</p>
      {!read.denied && <button type="button" className="module-button module-button--secondary" onClick={() => { void read.refresh(); }}>Retry</button>}
    </div>}
    {items === null && read.error === "" && <p role="status">Loading your pay…</p>}
    {items !== null && items.length === 0 && <p className="field-note">You don&apos;t have a work location yet.</p>}
    {items?.map((item) => <Place key={item.current.employee_location_id} item={item} />)}
    {items !== null && read.error === "" && <p className="field-note my-pay__checked">
      Checked {checkedText(read.checkedAt, now)}. <button type="button" className="text-link" onClick={() => { void read.refresh(); }}>Check again</button>
    </p>}
  </div>;
}
