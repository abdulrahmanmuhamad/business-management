"use client";
import { useEffect, useState, type ComponentProps } from "react";
import { dailyDate, dailyModule, type DailyModule } from "../../lib/daily-context";
import { OperationsClient } from "./operations-client";
import { PosClient, type PosCapabilities } from "../pos/pos-client";
import { PncClient } from "./pnc-client";
import { PncReconciliationClient } from "./pnc-reconciliation-client";
import { EbtCard } from "./ebt-card";
import { LotteryCard } from "./lottery-card";
import { FuelReadings } from "./fuel-readings";

type Props = { readonly operations: ComponentProps<typeof OperationsClient>; readonly initialDate: string;
  readonly initialModule: DailyModule; readonly restaurant: boolean; readonly pos: PosCapabilities;
  /** Employees only: report pages their published shifts give them. Others see every module they may view. */
  readonly reportDuties?: { readonly pos: boolean; readonly pnc: boolean } | undefined;
  readonly canApprove: boolean; readonly fuelCreate: boolean; readonly fuelShift: string | null;
  readonly actorId:string; readonly posAuthorityContext: string; readonly fuelLateCorrection:boolean; readonly ebtAvailable: boolean };

/** The date one day before or after a YYYY-MM-DD business date. */
function shiftDate(value: string, days: number): string {
  const parsed = new Date(`${value}T12:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return value;
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** Says when the business day starts, so entries after midnight are not missed. */
export function businessDayNote(cutoff: string): string {
  const [hours = 0, minutes = 0] = cutoff.split(":").map(Number);
  const label = new Date(Date.UTC(2000, 0, 1, hours, minutes)).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
  return hours === 0 && minutes === 0
    ? "The business day runs midnight to midnight. Entries made after midnight show on the next day, even during a night shift."
    : `The business day starts at ${label}. Entries made before ${label} count for the previous day.`;
}

export function DailyWorkspace({ operations, initialDate, initialModule, restaurant, pos, reportDuties, canApprove, fuelCreate, fuelShift, actorId, posAuthorityContext, fuelLateCorrection, ebtAvailable }: Props) {
  const [date, setDate] = useState(initialDate), [module, setModule] = useState(initialModule);
  const [lottery, setLottery] = useState({ enabled: operations.lotteryEnabled, version: operations.lotterySettingsVersion });
  const employee = operations.isEmployee;
  // Without the report duty the POS and PNC tabs leave the employee's page; a page opened by its own address still works.
  const modules: { id: DailyModule; label: string }[] = [{ id: "cash", label: "Safe Drops & Payouts" },
    ...(!employee || reportDuties?.pos !== false || initialModule === "pos" ? [{ id: "pos" as const, label: employee ? "POS report" : "POS & Sales" }] : []),
    ...(!restaurant ? [{ id: "fuel" as const, label: "Fuel" }] : []),
    ...(ebtAvailable && operations.ebtEnabled ? [{ id: "ebt" as const, label: "EBT" }] : []),
    // Lottery shows only where it is switched on (Operational setup → Available modules). Someone who may switch it
    // still reaches the card by its own address (module=lottery) to switch it on or off; employees never can.
    ...(operations.lotteryAvailable && (lottery.enabled || operations.canLotterySettings && module === "lottery") ? [{ id: "lottery" as const, label: "Lottery" }] : []),
    ...(!restaurant && (!employee || reportDuties?.pnc !== false || initialModule === "pnc") ? [{ id: "pnc" as const, label: employee ? "PNC report" : "PNC Reports & Comparison" }] : [])];
  const selected = modules.some(item => item.id === module) ? module : "cash";
  function navigate(nextDate: string, nextModule: DailyModule) {
    const url = new URL(window.location.href);
    url.searchParams.set("date", nextDate); url.searchParams.set("module", nextModule);
    window.history.pushState(null, "", url); setDate(nextDate); setModule(nextModule);
  }
  useEffect(() => {
    const back = () => { const q = new URLSearchParams(window.location.search); setDate(dailyDate(q.get("date"), initialDate)); setModule(dailyModule(q.get("module"))); };
    window.addEventListener("popstate", back); return () => window.removeEventListener("popstate", back);
  }, [initialDate]);
  return <div className="module-stack">
    <section className="module-hero"><p className="module-eyebrow">Your day, simplified</p><h1>{employee ? "Transactions" : "Daily Operations"}</h1>
      <p>{operations.locationName}{employee ? "" : " · Each module is reviewed separately."}</p>
      <a className="text-link" href="/my-entries">My entries and corrections</a>{employee ? null : <>{" · "}<a className="text-link" href={`/workforce?location=${operations.locationId}`}>Weekly workforce</a></>}
    </section>
    <div className="business-date-control">
      <label className="form-field">Business date<input type="date" value={date} onChange={event => { const next = dailyDate(event.target.value, ""); if (next) navigate(next, selected); }} /></label>
      <div className="business-date-control__steps">
        <button type="button" className="module-button module-button--secondary" onClick={() => navigate(shiftDate(date, -1), selected)}>← Previous day</button>
        <button type="button" className="module-button module-button--secondary" onClick={() => navigate(shiftDate(date, 1), selected)}>Next day →</button>
      </div>
      <p className="field-note">{businessDayNote(operations.businessDayCutoff)}</p>
    </div>
    <nav className="daily-navigation" aria-label="Daily modules">{modules.map(item => <a key={item.id} className="module-button module-button--secondary"
      aria-current={selected === item.id ? "page" : undefined} href={`?location=${operations.locationId}&date=${date}&module=${item.id}`}
      onClick={event => { if (!event.ctrlKey && !event.metaKey && !event.shiftKey) { event.preventDefault(); navigate(date, item.id); } }}>{item.label}</a>)}</nav>
    {!employee && !operations.ebtEnabled && ebtAvailable && <p className="field-note">EBT is disabled for this location.</p>}
    
    {!ebtAvailable && <p role="alert">EBT configuration is unavailable. Reload to retry.</p>}
    {!operations.lotteryAvailable && <p role="alert">Lottery configuration is unavailable. Reload to retry.</p>}
    {!operations.canView ? <p role="alert">Daily Operations access is unavailable. Personal history remains a separate path.</p> : <div key={`${operations.locationId}:${selected}:${selected === "pnc" ? "periods" : date}`}>
      {selected === "cash" && <OperationsClient {...operations} pncSafe={!restaurant} dailyBusinessDate={date} />}
      {selected === "pos" && <PosClient authorityContext={posAuthorityContext} locationId={operations.locationId} locationName={operations.locationName} capabilities={pos} businessDate={date} />}
      {selected === "fuel" && <FuelReadings locationId={operations.locationId} businessDate={date} timezone={operations.timezone} canCreate={fuelCreate} shiftId={fuelShift} canEdit={operations.canEdit} canCancel={operations.canCancel} actorId={actorId} employee={operations.isEmployee} lateCorrection={fuelLateCorrection} evaluatedAt={operations.evaluatedAt} />}
      {selected === "ebt" && <EbtCard canConfirmLarge={!operations.isEmployee} locationId={operations.locationId} businessDate={date} />}
      {selected === "lottery" && <LotteryCard canConfirmLarge={!operations.isEmployee} locationId={operations.locationId} businessDate={date} enabled={lottery.enabled} settingsVersion={lottery.version} canSettings={operations.canLotterySettings} onSettings={setLottery} />}
      {selected === "pnc" && <div className="module-stack">{employee ? null : <p role="note">PNC periods follow the start and end printed on the report. The selected daily business date does not filter or change period membership. It is compared only with PNC Safe drops, no other category.</p>}
        <PncClient locationId={operations.locationId} locationName={operations.locationName} timezone={operations.timezone} canCreate={pos.canUploadPnc} canReview={canApprove} employee={employee} membershipId={employee ? operations.membershipId : undefined} />
        {employee ? <details className="module-card pnc-comparison-disclosure"><summary>PNC comparison</summary><PncReconciliationClient locationId={operations.locationId} /></details>
          : <PncReconciliationClient locationId={operations.locationId} />}</div>}
    </div>}
  </div>;
}
