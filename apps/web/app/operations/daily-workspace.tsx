"use client";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { dailyDate, dailyModule, type DailyModule } from "../../lib/daily-context";
import { dayLabel } from "../../lib/pnc-day";
import { businessDayText } from "../../lib/transactions-day";
import { OperationsClient, type OperationsProps, type TxPanel } from "./operations-client";
import { TxIcon } from "./tx-parts";
import { PosReports } from "../pos/pos-reports";
import { PncDayPage, PncDays } from "./pnc-days";
import { storeToday } from "./pnc-not-used";
import { EbtShifts } from "./ebt-shifts";
import { LotteryDays } from "./lottery-days";
import { FuelLedger } from "./fuel-ledger";

type Props = { readonly operations: Omit<OperationsProps, "dailyBusinessDate" | "pncSafe">; readonly initialDate: string;
  readonly initialModule: DailyModule; readonly restaurant: boolean;
  /** Employees only: report pages their published shifts give them. Others see every module they may view. */
  readonly reportDuties?: { readonly pos: boolean; readonly pnc: boolean } | undefined;
  readonly canApprove: boolean; readonly fuelCreate: boolean; readonly fuelShift: string | null;
  readonly actorId:string; readonly fuelLateCorrection:boolean; readonly ebtAvailable: boolean;
  /** One PNC day opened as a page (module=pnc&day=). */ readonly initialPncDay?: string;
  /** Employees on a shift-only location: until when they can enter. */ readonly notice?: ReactNode };

/** The date one day before or after a YYYY-MM-DD business date. */
function shiftDate(value: string, days: number): string {
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return value;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** Previous day, the day as a button that opens the calendar, next day. */
function DateBar({ date, today, max, onDate }: { readonly date: string; readonly today: string; /** Latest day that can be picked. */ readonly max?: string; readonly onDate: (date: string) => void }) {
  const id = useId(), input = useRef<HTMLInputElement>(null);
  const word = date === today ? "Today" : date === shiftDate(today, -1) ? "Yesterday" : date === shiftDate(today, 1) ? "Tomorrow" : "";
  return <div className="tx-date">
    <button type="button" className="tx-square" aria-label="Previous day" onClick={() => onDate(shiftDate(date, -1))}><TxIcon name="left" /></button>
    <div className="tx-date__day"><TxIcon name="calendar" size={17} /><span aria-hidden="true">{word === "" ? "" : `${word} · `}{dayLabel(date)}{date.slice(0, 4) === today.slice(0, 4) ? "" : `, ${date.slice(0, 4)}`}</span>
      <label className="visually-hidden" htmlFor={id}>Business date</label>
      <input id={id} ref={input} type="date" value={date} max={max} onClick={() => { try { input.current?.showPicker(); } catch { /* the browser opens its own */ } }} onChange={(event) => { const next = dailyDate(event.target.value, ""); if (next && (max === undefined || next <= max)) onDate(next); }} /></div>
    <button type="button" className="tx-square" aria-label="Next day" disabled={max !== undefined && date >= max} onClick={() => onDate(shiftDate(date, 1))}><TxIcon name="right" /></button>
  </div>;
}

export function DailyWorkspace({ operations, initialDate, initialModule, restaurant, reportDuties, ebtAvailable, initialPncDay = "", notice }: Props) {
  const [date, setDate] = useState(initialDate), [module, setModule] = useState(initialModule), [pncDay, setPncDay] = useState(dailyDate(initialPncDay, "")), [receiptDay, setReceiptDay] = useState(""), [pick, setPick] = useState(0);
  const [panel, setPanel] = useState<TxPanel>(""), [pncTag, setPncTag] = useState<ReactNode>(null), [allowed, setAllowed] = useState(true), [pncCutoff, setPncCutoff] = useState<string | null>(null);
  const openPanel = useCallback((next: TxPanel) => setPanel(next), []), showTag = useCallback((tag: ReactNode) => setPncTag(tag), []), access = useCallback((value: boolean) => setAllowed(value), []), learnCutoff = useCallback((value: string) => setPncCutoff(value), []);
  const [lottery, setLottery] = useState({ enabled: operations.lotteryEnabled, version: operations.lotterySettingsVersion });
  const employee = operations.isEmployee;
  // Without the report duty (or POS till at the store) the POS and PNC tabs leave the employee's page; a page opened by its own address still works.
  const modules: { id: DailyModule; label: string }[] = [{ id: "cash", label: "Transactions" },
    ...(!employee || reportDuties?.pos !== false || initialModule === "pos" ? [{ id: "pos" as const, label: "POS" }] : []),
    ...(!restaurant ? [{ id: "fuel" as const, label: "Fuel" }] : []),
    ...(ebtAvailable && operations.ebtEnabled ? [{ id: "ebt" as const, label: "EBT" }] : []),
    // Lottery shows only where it is switched on (Operational setup → Available modules). Someone who may switch it
    // still reaches the card by its own address (module=lottery) to switch it on or off; employees never can.
    ...(operations.lotteryAvailable && (lottery.enabled || operations.canLotterySettings && module === "lottery") ? [{ id: "lottery" as const, label: "Lottery" }] : []),
    ...(!restaurant && (!employee || reportDuties?.pnc !== false || initialModule === "pnc") ? [{ id: "pnc" as const, label: "PNC" }] : [])];
  const selected = modules.some(item => item.id === module) ? module : "cash";
  function navigate(nextDate: string, nextModule: DailyModule, nextPncDay = "") {
    const url = new URL(window.location.href);
    url.searchParams.set("date", nextDate); url.searchParams.set("module", nextModule);
    for (const name of ["day", "open", "receipt"]) url.searchParams.delete(name);
    if (nextPncDay !== "") url.searchParams.set("day", nextPncDay);
    window.history.pushState(null, "", url); setDate(nextDate); setModule(nextModule); setPncDay(nextPncDay); setPanel(""); setReceiptDay("");
  }
  useEffect(() => {
    const back = () => { const q = new URLSearchParams(window.location.search); setDate(dailyDate(q.get("date"), initialDate)); setModule(dailyModule(q.get("module"))); setPncDay(dailyDate(q.get("day"), "")); setPanel(""); };
    window.addEventListener("popstate", back); return () => window.removeEventListener("popstate", back);
  }, [initialDate]);
  const pncToday = storeToday(operations.timezone);
  const cash = selected === "cash", pncPage = selected === "pnc" && pncDay !== "" && !employee;
  const title = cash ? employee ? "Transactions" : "Daily transactions" : pncPage ? `PNC report · ${dayLabel(pncDay)}` : employee ? "Transactions" : "Daily operations";
  return <div className="module-stack tx-workspace">
    <header className="tx-head">
      <div className={`tx-head__title${pncPage ? " tx-head__title--pnc" : ""}`}><h1>{title}</h1>{pncPage ? pncTag : null}{!employee && !pncPage && <p>{businessDayText(operations.businessDayCutoff, restaurant ? null : pncCutoff)}</p>}</div>
      {selected !== "pnc" && <DateBar date={date} today={operations.defaultBusinessDate} onDate={(next) => navigate(next, selected)} />}
      {/* PNC: a manager's pick opens that day's PNC report; an employee's opens the receipt form for that day. */}
      {selected === "pnc" && <DateBar date={pncPage ? pncDay : date > pncToday ? pncToday : date} today={pncToday} max={pncToday}
        onDate={(next) => { if (employee) { navigate(next, "pnc"); setReceiptDay(next); setPick((n) => n + 1); } else navigate(next, "pnc", next); }} />}
      {cash && !employee && operations.canView && allowed && <button type="button" className="module-button module-button--secondary tx-head__settings" aria-label="Names and alerts" onClick={() => setPanel("settings")}><TxIcon name="settings" size={20} /><span>Names and alerts</span></button>}
      <nav className="tx-tabs" aria-label="Daily modules" data-keeps-forms="">{modules.map(item => <a key={item.id}
        aria-current={selected === item.id ? "page" : undefined} href={`?location=${operations.locationId}&date=${date}&module=${item.id}`}
        onClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey) { event.preventDefault(); navigate(date, item.id); } }}>{item.label}</a>)}</nav>
      {cash && notice ? <div className="tx-head__notice">{notice}</div> : null}
      {cash && operations.canView && operations.canCreate && allowed && <div className="tx-head__actions">
        <button type="button" className="module-button" onClick={() => setPanel("safe-drop")}><TxIcon name="plus" />Safe drop</button>
        <button type="button" className="module-button module-button--secondary" onClick={() => setPanel("payout")}><TxIcon name="plus" />Payout</button></div>}
    </header>
    {!employee && !operations.ebtEnabled && ebtAvailable && <p className="field-note">EBT is disabled for this location.</p>}
    {!ebtAvailable && <p role="alert">EBT configuration is unavailable. Reload to retry.</p>}
    {!operations.lotteryAvailable && <p role="alert">Lottery configuration is unavailable. Reload to retry.</p>}
    {!operations.canView ? <p role="alert">Daily Operations access is unavailable. Personal history remains a separate path.</p> : <div key={`${operations.locationId}:${selected}:${selected === "pnc" ? `periods:${receiptDay}:${pick}` : date}`}>
      {selected === "cash" && <OperationsClient {...operations} pncSafe={!restaurant} dailyBusinessDate={date} panel={panel} onPanel={openPanel} onOpenPnc={(day) => navigate(date, "pnc", day)} onAccess={access} onCutoff={learnCutoff} />}
      {selected === "pos" && <PosReports locationId={operations.locationId} locationName={operations.locationName} date={date} />}
      {selected === "fuel" && <FuelLedger locationId={operations.locationId} businessDate={date} onDate={(next) => navigate(next, "fuel")} />}
      {selected === "ebt" && <EbtShifts locationId={operations.locationId} businessDate={date} timezone={operations.timezone} />}
      {selected === "lottery" && <LotteryDays locationId={operations.locationId} businessDate={date} timezone={operations.timezone} enabled={lottery.enabled} settingsVersion={lottery.version} canSettings={operations.canLotterySettings} onSettings={setLottery} onDate={(next) => navigate(next, "lottery")} />}
      {pncPage && <PncDayPage key={pncDay} locationId={operations.locationId} date={pncDay} timezone={operations.timezone} onStatus={showTag} onAll={() => navigate(date, "pnc")} onAddReceipt={() => { navigate(date, "pnc"); setReceiptDay(pncDay); }} />}
      {selected === "pnc" && !pncPage && <PncDays locationId={operations.locationId} timezone={operations.timezone} receiptDay={receiptDay} />}
    </div>}
  </div>;
}
