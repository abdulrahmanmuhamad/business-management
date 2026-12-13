import { child, children, find, parseXml, textAt, XmlError, type XmlElement } from "./xml.js";

/**
 * NACS XML (NAXML) POS Journal ("PJR", transaction level detail) files, as written by Gilbarco Passport ("Generate
 * Transaction Level Detail (PJR)") and other NAXML registers. Built from the NAXML POS Journal structure (3.x); vendor
 * extensions are ignored. Only the sale is kept: time, register, cashier number, kind, lines and tender types. Card
 * numbers, authorizations, customer and loyalty identifiers are never read.
 *
 * Validation status (6 Dec 2026): checked against synthetic files that follow the standard. Confirm against real files
 * from each register model before relying on the totals (docs/register-connector.md, "First live day").
 */

export type RegisterKind = "sale" | "refund" | "void" | "no_sale" | "pay_in" | "pay_out" | "safe_drop" | "other" | "day_close";
export type TenderType = "cash" | "credit" | "debit" | "ebt" | "check" | "gift" | "fleet" | "mobile" | "coupon" | "other";
export interface RegisterLine {
  readonly type: "item" | "fuel" | "prepay" | "department";
  readonly description?: string;
  readonly code?: string;
  readonly department?: string;
  readonly grade?: string;
  readonly pump?: string;
  readonly qty: string;
  readonly amount_minor: number;
  readonly voided?: true;
}
export interface RegisterTender { readonly type: TenderType; readonly amount_minor: number; readonly change?: true }
export interface RegisterTransaction {
  readonly source_key: string;
  /** Store-local time, "YYYY-MM-DDTHH:MM:SS". */
  readonly occurred_local: string;
  readonly kind: RegisterKind;
  readonly register_id: string | null;
  readonly cashier_id: string | null;
  readonly total_minor: number;
  readonly tax_minor: number;
  readonly lines: readonly RegisterLine[];
  readonly tenders: readonly RegisterTender[];
}
export interface ReadResult { readonly transactions: readonly RegisterTransaction[]; readonly problem: string | null }

const MAX_TRANSACTIONS = 5000, MAX_LINES = 300, MAX_TENDERS = 30;

/** Exact decimal money to minor units (cents), rounding half away from zero beyond two decimals. */
export function moneyMinor(value: string): number | null {
  const m = /^\s*([+-])?(\d{1,12})(?:\.(\d{1,6}))?\s*$/u.exec(value);
  if (m === null) return null;
  const frac = (m[3] ?? "").padEnd(3, "0");
  let cents = BigInt(m[2] as string) * 100n + BigInt(frac.slice(0, 2));
  if (Number(frac[2]) >= 5) cents += 1n;
  const n = Number(cents);
  return m[1] === "-" ? -n : n;
}
/** A quantity as an exact decimal string with at most 4 decimals ("" when missing). */
export function quantity(value: string): string | null {
  const m = /^\s*([+-])?(\d{1,7})(?:\.(\d{1,8}))?\s*$/u.exec(value);
  if (m === null) return null;
  const frac = (m[3] ?? "").slice(0, 4).replace(/0+$/u, "");
  const whole = String(Number(m[2]));
  const out = frac === "" ? whole : `${whole}.${frac}`;
  return m[1] === "-" && out !== "0" ? `-${out}` : out;
}
const short = (s: string, max: number): string | undefined => { const t = s.replace(/\s+/gu, " ").trim(); return t === "" ? undefined : t.slice(0, max); };

function tenderType(code: string, sub: string): TenderType {
  const c = `${code} ${sub}`.toLowerCase();
  if (/food ?stamp|ebt|snap|wic/u.test(c)) return "ebt";
  if (/^cash|\bcash\b/u.test(c)) return "cash";
  if (/debit/u.test(c)) return "debit";
  if (/fleet/u.test(c)) return "fleet";
  if (/credit|card/u.test(c)) return /gift|stored ?value|prepaid/u.test(c) ? "gift" : "credit";
  if (/gift|stored ?value|prepaid/u.test(c)) return "gift";
  if (/check|cheque/u.test(c)) return "check";
  if (/mobile|wallet|app|pay/u.test(c)) return "mobile";
  if (/coupon|voucher/u.test(c)) return "coupon";
  return "other";
}

function localTime(date: string, time: string): string | null {
  const d = /^(\d{4})-?(\d{2})-?(\d{2})/u.exec(date.trim());
  if (d === null) return null;
  const t = /^(\d{2}):?(\d{2})(?::?(\d{2}))?/u.exec(time.trim()) ?? ["", "00", "00", "00"];
  const out = `${d[1]}-${d[2]}-${d[3]}T${t[1]}:${t[2]}:${t[3] ?? "00"}`;
  const check = new Date(`${out}Z`);
  return Number.isNaN(check.getTime()) || check.toISOString().slice(0, 19) !== out ? null : out;
}

function eventKind(e: XmlElement): RegisterKind | null {
  const n = e.name.toLowerCase();
  if (n === "saleevent") return "sale";
  if (n === "refundevent") return "refund";
  if (n === "voidevent") return "void";
  if (n === "nosaleevent") return "no_sale";
  if (n === "financialevent") {
    const detail = find(e, "FinancialEventDetail") ?? e;
    const names = detail.children.map((c) => c.name.toLowerCase()).join(" ");
    if (/payin/u.test(names)) return "pay_in";
    if (/payout/u.test(names)) return "pay_out";
    if (/safedrop/u.test(names)) return "safe_drop";
    return "other";
  }
  // Owner, 13 Dec 2026: the register's end of the business day (store / period / day close), used to fill the fuel table.
  // Matched by name, since registers spell it differently; confirm with real files.
  if (n.endsWith("event") && DAY_CLOSE.test([n, ...e.children.map((c) => c.name.toLowerCase())].join(" "))) return "day_close";
  if (n.endsWith("event")) return "other";
  return null;
}
const DAY_CLOSE = /(store|period|day|business ?day)[-_ ]?(close|end)|endof(day|period|businessday)|closeperiod|dayend/u;

function readLine(line: XmlElement, voided: boolean): RegisterLine | null {
  const name = line.name.toLowerCase();
  const amount = moneyMinor(textAt(line, "SalesAmount"));
  if (amount === null) return null;
  const qty = quantity(textAt(line, "SalesQuantity")) ?? "1";
  const description = short(textAt(line, "Description"), 60);
  const extra = voided ? { voided: true as const } : {};
  if (name === "itemline") {
    const code = short(textAt(line, "ItemCode", "POSCode"), 30);
    const department = short(textAt(line, "MerchandiseCode"), 30);
    return { type: "item", qty, amount_minor: amount, ...(description ? { description } : {}), ...(code ? { code } : {}), ...(department ? { department } : {}), ...extra };
  }
  if (name === "fuelline") {
    const grade = short(textAt(line, "FuelGradeID"), 20), pump = short(textAt(line, "FuelPositionID"), 10);
    return { type: "fuel", qty, amount_minor: amount, ...(description ? { description } : {}), ...(grade ? { grade } : {}), ...(pump ? { pump } : {}), ...extra };
  }
  if (name === "fuelprepayline") {
    const pump = short(textAt(line, "FuelPositionID"), 10);
    return { type: "prepay", qty: "1", amount_minor: amount, ...(pump ? { pump } : {}), ...extra };
  }
  if (name === "merchandisecodeline") {
    const department = short(textAt(line, "MerchandiseCode"), 30);
    return { type: "department", qty, amount_minor: amount, ...(description ? { description } : {}), ...(department ? { department } : {}), ...extra };
  }
  return null;
}

function readEvent(e: XmlElement, kind: RegisterKind, fallbackDate: string, docKey: string, index: number): RegisterTransaction | null {
  const occurred = localTime(textAt(e, "ReceiptDate") || textAt(e, "EventEndDate") || textAt(e, "EventStartDate") || fallbackDate,
    textAt(e, "ReceiptTime") || textAt(e, "EventEndTime") || textAt(e, "EventStartTime"));
  if (occurred === null) return null;
  const register = short(textAt(e, "RegisterID"), 20) ?? null, cashier = short(textAt(e, "CashierID"), 40) ?? null;
  const id = short(textAt(e, "TransactionID"), 60) ?? short(textAt(e, "EventSequenceID"), 60);
  const sourceKey = id === undefined ? `${docKey}#${index}` : `r${register ?? "-"}:${id}:${occurred.slice(0, 10)}:${kind}`;
  const lines: RegisterLine[] = [], tenders: RegisterTender[] = [];
  let tax = 0;
  const group = child(e, "TransactionDetailGroup");
  for (const tl of children(group, "TransactionLine")) {
    const voided = (tl.attrs.status ?? "").toLowerCase() === "cancel";
    for (const part of tl.children) {
      const p = part.name.toLowerCase();
      if (p === "tenderinfo") {
        if (voided) continue;
        const amount = moneyMinor(textAt(part, "TenderAmount"));
        if (amount === null) continue;
        const change = textAt(part, "ChangeFlag").toLowerCase() === "yes";
        tenders.push({ type: tenderType(textAt(part, "Tender", "TenderCode"), textAt(part, "Tender", "TenderSubCode")), amount_minor: amount, ...(change ? { change: true as const } : {}) });
      } else if (p === "transactiontax") {
        if (voided) continue;
        tax += moneyMinor(textAt(part, "TaxCollectedAmount")) ?? 0;
      } else {
        const line = readLine(part, voided);
        if (line !== null) lines.push(line);
      }
    }
  }
  // Financial events (pay in / out, safe drop) carry their amount in a tender or an *Amount element.
  const summary = child(e, "TransactionSummary");
  let total = moneyMinor(textAt(summary, "TransactionTotalGrandAmount"));
  if (total === null) {
    const sumLines = lines.filter((l) => l.voided === undefined).reduce((s, l) => s + l.amount_minor, 0);
    const paid = tenders.reduce((s, t) => s + (t.change ? -t.amount_minor : t.amount_minor), 0);
    total = lines.length > 0 ? sumLines + tax : paid !== 0 ? paid : (() => {
      const amount = find(e, "Amount") ?? find(e, "FinancialEventAmount");
      return amount === undefined ? 0 : moneyMinor(amount.text) ?? 0;
    })();
  } else {
    const direction = (find(summary, "TransactionTotalGrandAmount")?.attrs.direction ?? "").toLowerCase();
    if (kind === "refund" || direction === "refunded" || direction === "issued") total = -Math.abs(total);
  }
  if (summary !== undefined && tax === 0) tax = moneyMinor(textAt(summary, "TransactionTotalTaxNetAmount")) ?? 0;
  if (kind === "refund" && total > 0) total = -total;
  if (lines.length > MAX_LINES || tenders.length > MAX_TENDERS) return null;
  return { source_key: sourceKey.slice(0, 200), occurred_local: occurred, kind, register_id: register, cashier_id: cashier, total_minor: total, tax_minor: tax, lines, tenders };
}

/** Read one NAXML POS Journal file. A file that is not a journal, or cannot be read, returns its problem. */
export function readNaxmlJournal(content: string, docKey: string): ReadResult {
  let root: XmlElement;
  try { root = parseXml(content); } catch (e) { return { transactions: [], problem: e instanceof XmlError ? e.message : "The file could not be read." }; }
  if (!/posjournal/iu.test(root.name)) return { transactions: [], problem: `Not a transaction file (${root.name.slice(0, 40)}).` };
  const out: RegisterTransaction[] = [];
  let skipped = 0, index = 0;
  for (const report of children(root, "JournalReport").length > 0 ? children(root, "JournalReport") : [root]) {
    const header = child(report, "JournalHeader");
    const fallbackDate = textAt(header, "EndDate") || textAt(header, "BeginDate") || textAt(header, "BusinessDate");
    for (const e of report.children) {
      const kind = eventKind(e);
      if (kind === null) continue;
      const tx = readEvent(e, kind, fallbackDate, docKey, index++);
      if (tx === null) skipped++; else out.push(tx);
      if (out.length > MAX_TRANSACTIONS) return { transactions: [], problem: "The file has too many transactions." };
    }
  }
  return { transactions: out, problem: skipped > 0 ? `${skipped} event(s) could not be read.` : null };
}
