"use client";

import type { MyPayItem, PayRow } from "@bm/database";
import { useEffect, useState } from "react";
import { apiGet } from "../module-client-utils";
import { dollars, hoursText, periodText, rateText, scheduleText, shortDate, statusText, statusTone } from "./pay-format";

function PeriodLine({ row }: { readonly row: PayRow }) {
  return <div className="my-pay__past-row">
    <span>{periodText(row.period_start, row.period_end)}<small>{hoursText(row.paid_seconds)} · paid {shortDate(row.period_end, true)}</small></span>
    <span><strong>{dollars(row.earned_minor)}</strong><small className={`hours-badge hours-badge--${statusTone[row.status] ?? "quiet"}`}>{statusText[row.status] ?? row.status}</small></span>
  </div>;
}

const worked = (row: PayRow) => row.paid_seconds !== "0" || row.paid_minor !== "0";

function Place({ item }: { readonly item: MyPayItem }) {
  const row = item.current, overtime = Number(row.overtime_seconds) > 0;
  if (!row.is_period) return <section className="my-pay__card my-pay__card--quiet" aria-label={`Pay at ${row.location_name}`}>
    <h2>{row.location_name}</h2>
    <p>Your pay schedule isn&apos;t set yet, so there is no pay day to show. This week so far: <strong>{hoursText(row.paid_seconds)}</strong>{row.rate ? <> at {rateText(row.rate)} an hour</> : null}.</p>
  </section>;
  return <>
    <section className="my-pay__hero" aria-label={`Pay at ${row.location_name}`}>
      <h2>{row.location_name} · paid {shortDate(row.period_end, true)}</h2>
      <strong className="my-pay__big">{dollars(row.earned_minor)}</strong>
      <span>{periodText(row.period_start, row.period_end)} · {hoursText(row.paid_seconds)} × {rateText(row.rate)}{overtime ? ` + overtime ${hoursText(row.overtime_seconds)}` : ""}</span>
      <div className="my-pay__pair"><div><span>Paid</span><strong>{dollars(row.paid_minor)}</strong></div><div className="my-pay__due"><span>Still due</span><strong>{dollars(row.due_minor)}</strong></div></div>
    </section>
    <section className="my-pay__card" aria-label="How it adds up">
      <h2>How it adds up</h2>
      {item.days.length === 0 ? <p className="field-note">No hours yet in this pay period.</p> : <ul className="my-pay__days">{item.days.map((day) =>
        <li key={day.date}><span>{shortDate(day.date, true)}</span><span>{hoursText(day.paid_seconds)}</span><strong>{dollars(day.earned_minor)}</strong></li>)}</ul>}
      {(item.payments ?? []).filter((payment) => payment.period_end === row.period_end).map((payment) =>
        <div key={payment.at} className="my-pay__payment"><span>Paid {shortDate(payment.at.slice(0, 10), true)} · {payment.method.toLowerCase()}</span><span>−{dollars(payment.amount_minor)}</span></div>)}
      <p className="field-note">Your rate: {rateText(row.rate)} an hour at {row.location_name}. {scheduleText(row.schedule)}. Approved extra time is added to the pay period it falls in.</p>
    </section>
    {item.previous && <section className="my-pay__card" aria-label="Last pay"><h2>Last pay</h2><PeriodLine row={item.previous} /></section>}
    {item.past.some(worked) && <section className="my-pay__card" aria-label="Past pay"><h2>Past pay</h2>{item.past.filter(worked).map((past) => <PeriodLine key={past.period_end} row={past} />)}</section>}
  </>;
}

/** The employee's own pay (owner, 14 Nov 2026): this pay period, how it adds up, what was paid, earlier periods. */
export function MyPay() {
  const [items, setItems] = useState<readonly MyPayItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    apiGet<{ items: MyPayItem[] }>("/api/v1/me/pay-periods").then((value) => { if (live) setItems(value.items); })
      .catch((problem: unknown) => { if (live) setError(problem instanceof Error ? problem.message : "Your pay could not be loaded."); });
    return () => { live = false; };
  }, []);
  return <div className="my-pay module-stack">
    {error && <p role="alert">{error}</p>}
    {items === null && error === null && <p role="status">Loading your pay…</p>}
    {items !== null && items.length === 0 && <p className="field-note">You don&apos;t have a work location yet.</p>}
    {items?.map((item) => <Place key={item.current.employee_location_id} item={item} />)}
  </div>;
}
