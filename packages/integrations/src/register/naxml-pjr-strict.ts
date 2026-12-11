import type { ReadResult, RegisterLine, RegisterTender, RegisterTransaction, TenderType } from "./naxml-pjr.js";
import { parseXml, type XmlElement } from "./xml.js";

/**
 * A deliberately narrow synthetic NAXML subset. This is not vendor/version certification.
 * An unrepresented field or incomplete event quarantines the ENTIRE document. No fallback
 * amount, timestamp, quantity, identity or financial/prepay semantics are inferred.
 * Refunds use positive source magnitudes with an explicit Refunded grand direction;
 * total/tax become negative once, while source line magnitudes remain positive.
 */
class StrictReadError extends Error {}
function fail(reason: string): never { throw new StrictReadError(`strict-v1: ${reason}`); }
const MAX_EVENTS = 5000, MAX_LINES = 300, MAX_TENDERS = 30, MAX_MINOR = 100_000_000_000n;
const invalidText = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

function distinctAttributes(content: string): void {
  // The shared reader drops namespace prefixes and uses a plain attribute map.
  // Validate raw names before aliases or prototype setters can hide a source field.
  // Context-specific attribute/value validation still applies after parsing.
  const allowed = new Set(["version", "xmlns", "status", "direction", "format"]);
  let cursor = 0;
  while (cursor < content.length) {
    const start = content.indexOf("<", cursor);
    if (start < 0) break;
    const section = content.startsWith("<!--", start) ? ["-->", 4] as const
      : content.startsWith("<![CDATA[", start) ? ["]]>", 9] as const
      : content.startsWith("<?", start) ? ["?>", 2] as const : null;
    if (section) {
      const end = content.indexOf(section[0], start + section[1]);
      if (end < 0) fail("A lexical section is incomplete.");
      cursor = end + section[0].length; continue;
    }
    const end = content.indexOf(">", start + 1);
    if (end < 0) fail("A tag is incomplete.");
    const tag = content.slice(start + 1, end);
    // Inspect every markup opener. A filtering regex could otherwise skip an
    // entire malformed tag and let the shared parser erase alias attributes.
    if (tag.includes("<")) fail("Literal markup is not accepted inside a tag.");
    cursor = end + 1;
    if (tag.startsWith("/")) {
      if (!/^\/[A-Za-z_][\w.-]*\s*$/u.test(tag)) fail("A closing tag is malformed or prefixed.");
      continue;
    }
    const name = /^[A-Za-z_][\w.-]*/u.exec(tag);
    if (!name) fail("A tag is malformed or unsupported.");
    const raw = tag.slice(name[0].length).replace(/\/$/u, ""), names = new Set<string>();
    const pattern = /\s+([A-Za-z_][\w.:-]*)\s*=\s*("[^"<>]*"|'[^'<>]*')/gy;
    let at = 0;
    while (at < raw.length && !/^\s*$/u.test(raw.slice(at))) {
      pattern.lastIndex = at;
      const attribute = pattern.exec(raw);
      if (!attribute || !allowed.has(attribute[1] as string) || names.has(attribute[1] as string)) fail("An attribute is malformed, unsupported or repeated.");
      names.add(attribute[1] as string); at = pattern.lastIndex;
    }
  }
}

function structure(e: XmlElement, names: readonly string[], attrs: readonly string[] = [], repeated: readonly string[] = []): void {
  if (e.text.trim() !== "" || Object.keys(e.attrs).some((key) => !attrs.includes(key))) fail("Unsupported structure or attributes.");
  const seen = new Set<string>();
  for (const c of e.children) {
    if (!names.includes(c.name) || (seen.has(c.name) && !repeated.includes(c.name))) fail("Unsupported or repeated fields.");
    seen.add(c.name);
  }
}
function one(e: XmlElement, name: string, required = true): XmlElement | undefined {
  const found = e.children.filter((c) => c.name === name);
  if (found.length > 1 || (required && found.length !== 1)) fail("A required field is missing or repeated.");
  return found[0];
}
function leaf(e: XmlElement | undefined, max: number, required = true): string {
  if (!e) { if (required) fail("A required field is missing."); return ""; }
  if (e.children.length || Object.keys(e.attrs).length || invalidText.test(e.text)) fail("A field is malformed.");
  const value = e.text.trim();
  if (value.length > max || (required && value.length === 0)) fail("A field is missing or exceeds its bound.");
  return value;
}
function amount(e: XmlElement | undefined, direction: "Collected" | "Refunded" | null = null): number {
  if (!e || e.children.length || invalidText.test(e.text) || Object.keys(e.attrs).some((k) => k !== "direction")) fail("A required monetary amount is missing or malformed.");
  if (e.attrs.direction !== undefined && e.attrs.direction !== direction) fail("An amount direction is unsupported.");
  const m = /^(\d{1,12})(?:\.(\d{1,2}))?$/u.exec(e.text.trim());
  if (!m) fail("An amount is not an exact nonnegative minor-unit value.");
  const minor = BigInt(m[1] as string) * 100n + BigInt((m[2] ?? "").padEnd(2, "0"));
  if (minor > MAX_MINOR) fail("An amount exceeds the supported storage range.");
  return Number(minor);
}
function exactQuantity(e: XmlElement | undefined): string {
  const value = leaf(e, 24);
  const m = /^(\d{1,7})(?:\.(\d{1,8}))?$/u.exec(value);
  if (!m) fail("A quantity is missing or cannot be represented exactly.");
  const whole = BigInt(m[1] as string).toString(), fraction = (m[2] ?? "").replace(/0+$/u, "");
  const result = fraction ? `${whole}.${fraction}` : whole;
  if (/^0(?:\.0*)?$/u.test(result)) fail("A line quantity must be positive.");
  return result;
}
function identity(e: XmlElement | undefined, max: number): string {
  const value = leaf(e, max);
  if (!/^[A-Za-z0-9_.-]+$/u.test(value)) fail("A native identity is missing or unsupported.");
  return value;
}
function optionalText(e: XmlElement, name: string, max: number): string | undefined {
  const node = one(e, name, false);
  return node ? leaf(node, max) : undefined;
}
function localTime(e: XmlElement): string {
  const receipt = one(e, "ReceiptDate", false), receiptTime = one(e, "ReceiptTime", false);
  const end = one(e, "EventEndDate", false), endTime = one(e, "EventEndTime", false);
  if ((receipt === undefined) !== (receiptTime === undefined) || (end === undefined) !== (endTime === undefined)) fail("A full source date and time are required.");
  const date = leaf(receipt ?? end, 10), time = leaf(receiptTime ?? endTime, 8);
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(date) || !/^\d{2}:\d{2}:\d{2}$/u.test(time)) fail("A full source date and time are required.");
  const out = `${date}T${time}`, check = new Date(`${out}Z`);
  if (!Number.isFinite(check.getTime()) || check.toISOString().slice(0, 19) !== out) fail("The source date or time is invalid.");
  // Other supplied clocks remain validated even though receipt/end determines this projection.
  for (const [d, t] of [["EventStartDate", "EventStartTime"], ["EventEndDate", "EventEndTime"]] as const) {
    const dn = one(e, d, false), tn = one(e, t, false);
    if ((dn === undefined) !== (tn === undefined)) fail("A supplied source clock is incomplete.");
    if (dn && tn) {
      const dv = leaf(dn, 10), tv = leaf(tn, 8), dt = `${dv}T${tv}`, parsed = new Date(`${dt}Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/u.test(dv) || !/^\d{2}:\d{2}:\d{2}$/u.test(tv) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== dt) fail("A supplied source clock is invalid.");
    }
  }
  return out;
}
const TENDERS: Readonly<Record<string, TenderType>> = {
  cash: "cash", credit: "credit", creditcards: "credit", debit: "debit", debitcards: "debit", ebt: "ebt", foodstamps: "ebt", snap: "ebt", wic: "ebt",
  check: "check", checks: "check", gift: "gift", giftcard: "gift", fleet: "fleet", mobile: "mobile", coupon: "coupon"
};
function readTender(e: XmlElement): RegisterTender {
  structure(e, ["Tender", "TenderAmount", "ChangeFlag", "Authorization"]);
  const source = one(e, "Tender") as XmlElement;
  structure(source, ["TenderCode", "TenderSubCode"]);
  const code = leaf(one(source, "TenderCode"), 40).toLowerCase(), type = TENDERS[code];
  if (!type) fail("The tender type is unsupported.");
  optionalText(source, "TenderSubCode", 40);
  const authorization = one(e, "Authorization", false);
  if (authorization) {
    // Old connector scrubbers may preserve these empty containers, but never raw card facts.
    structure(authorization, ["AccountNumber", "CardNumber", "CardHolderName", "AuthorizationCode", "ApprovalCode"]);
    for (const field of authorization.children) if (leaf(field, 0, false) !== "") fail("Sensitive authorization details are not accepted.");
  }
  const change = leaf(one(e, "ChangeFlag"), 3);
  if (change !== "yes" && change !== "no") fail("A tender change indicator is missing or unsupported.");
  return { type, amount_minor: amount(one(e, "TenderAmount")), ...(change === "yes" ? { change: true as const } : {}) };
}
function readLine(e: XmlElement, voided: boolean): RegisterLine {
  const type = e.name === "ItemLine" ? "item" : e.name === "FuelLine" ? "fuel" : e.name === "MerchandiseCodeLine" ? "department" : fail("The line type is unsupported.");
  // Price/discount extensions cannot be represented by the current public line contract: quarantine them.
  structure(e, ["ItemCode", "Description", "MerchandiseCode", "FuelGradeID", "FuelPositionID", "SalesQuantity", "SalesAmount"]);
  if ((type !== "item" && one(e, "ItemCode", false)) || (type !== "fuel" && (one(e, "FuelGradeID", false) || one(e, "FuelPositionID", false)))) fail("The line fields conflict with its type.");
  const description = optionalText(e, "Description", 60), department = optionalText(e, "MerchandiseCode", 30);
  const grade = type === "fuel" ? identity(one(e, "FuelGradeID"), 20) : undefined;
  const pump = type === "fuel" ? identity(one(e, "FuelPositionID"), 10) : undefined;
  let code: string | undefined;
  const itemCode = one(e, "ItemCode", false);
  if (itemCode) {
    structure(itemCode, ["POSCode", "POSCodeFormat"]);
    code = identity(one(itemCode, "POSCode"), 30);
    const format = one(itemCode, "POSCodeFormat", false);
    if (format) {
      structure(format, [], ["format"]);
      if (format.attrs.format !== undefined && !/^[A-Za-z0-9_.-]{1,30}$/u.test(format.attrs.format)) fail("The item code format is unsupported.");
    }
  }
  if (type === "department" && !department) fail("A department line needs a department identity.");
  return { type, qty: exactQuantity(one(e, "SalesQuantity")), amount_minor: amount(one(e, "SalesAmount")),
    ...(description ? { description } : {}), ...(department ? { department } : {}), ...(code ? { code } : {}), ...(grade ? { grade } : {}), ...(pump ? { pump } : {}), ...(voided ? { voided: true as const } : {}) };
}
function readEvent(e: XmlElement): RegisterTransaction {
  const kind = e.name === "SaleEvent" ? "sale" : e.name === "RefundEvent" ? "refund" : e.name === "NoSaleEvent" ? "no_sale" : fail("The event type or financial/prepay semantics are unsupported.");
  structure(e, ["EventSequenceID", "TransactionID", "CashierID", "RegisterID", "ReceiptDate", "ReceiptTime", "EventStartDate", "EventStartTime", "EventEndDate", "EventEndTime", "TransactionDetailGroup", "TransactionSummary"]);
  const register = identity(one(e, "RegisterID"), 20), transaction = one(e, "TransactionID", false), sequence = one(e, "EventSequenceID", false);
  if (!transaction && !sequence) fail("A stable native transaction identity is required.");
  const id = identity(transaction ?? sequence, 60);
  if (transaction && sequence) identity(sequence, 60);
  const cashier = one(e, "CashierID", false), occurred = localTime(e);
  const summary = one(e, "TransactionSummary") as XmlElement;
  structure(summary, ["TransactionTotalGrossAmount", "TransactionTotalNetAmount", "TransactionTotalTaxNetAmount", "TransactionTotalGrandAmount"]);
  const direction = kind === "refund" ? "Refunded" : "Collected";
  const grandNode = one(summary, "TransactionTotalGrandAmount") as XmlElement;
  if (kind === "refund" && grandNode.attrs.direction !== "Refunded") fail("Refund sign convention requires an explicit Refunded direction.");
  const grand = amount(grandNode, direction), tax = amount(one(summary, "TransactionTotalTaxNetAmount"), direction);
  const lines: RegisterLine[] = [], tenders: RegisterTender[] = [];
  const group = one(e, "TransactionDetailGroup", kind !== "no_sale");
  let detailedTax = 0, taxCount = 0;
  if (group) {
    structure(group, ["TransactionLine"], [], ["TransactionLine"]);
    if (group.children.length > MAX_LINES + MAX_TENDERS + MAX_LINES) fail("Too many transaction details.");
    for (const tl of group.children) {
      structure(tl, ["ItemLine", "FuelLine", "MerchandiseCodeLine", "TenderInfo", "TransactionTax"], ["status"]);
      if (tl.children.length !== 1 || (tl.attrs.status !== undefined && tl.attrs.status !== "normal" && tl.attrs.status !== "cancel")) fail("A transaction line state is unsupported.");
      const part = tl.children[0] as XmlElement, voided = tl.attrs.status === "cancel";
      if (part.name === "TenderInfo") {
        if (voided) fail("Canceled tender semantics are unsupported.");
        tenders.push(readTender(part));
      } else if (part.name === "TransactionTax") {
        if (voided) fail("Canceled tax semantics are unsupported.");
        structure(part, ["TaxLevelID", "TaxCollectedAmount"]);
        optionalText(part, "TaxLevelID", 30);
        detailedTax += amount(one(part, "TaxCollectedAmount")); taxCount++;
      } else lines.push(readLine(part, voided));
      if (lines.length > MAX_LINES || tenders.length > MAX_TENDERS || taxCount > MAX_LINES) fail("Too many lines or tenders.");
    }
  }
  const activeAmount = lines.filter((l) => !l.voided).reduce((sum, line) => sum + line.amount_minor, 0);
  const settled = tenders.reduce((sum, tender) => sum + (tender.change ? -tender.amount_minor : tender.amount_minor), 0);
  if (taxCount && detailedTax !== tax) fail("Tax detail does not match the explicit tax total.");
  for (const name of ["TransactionTotalGrossAmount", "TransactionTotalNetAmount"]) {
    const value = one(summary, name, false);
    if (value && amount(value, direction) !== activeAmount) fail("An unsupported discount or summary difference is present.");
  }
  if (kind === "no_sale") {
    if (grand !== 0 || tax !== 0 || lines.length || tenders.length) fail("A no-sale event contains unsupported monetary effects.");
  } else if (!lines.length || !tenders.length || activeAmount + tax !== grand || settled !== (kind === "refund" ? -grand : grand)) fail("Lines, tax, tenders and source total do not reconcile exactly.");
  return { source_key: `r${register}:${id}:${occurred.slice(0, 10)}:${kind}`, occurred_local: occurred, kind,
    register_id: register, cashier_id: cashier ? identity(cashier, 40) : null, total_minor: kind === "refund" && grand !== 0 ? -grand : grand,
    tax_minor: kind === "refund" && tax !== 0 ? -tax : tax, lines, tenders };
}

export function readStrictNaxmlJournal(content: string, docKey: string): ReadResult {
  void docKey; // File names never substitute for the native economic-event identity.
  try {
    if (Buffer.byteLength(content, "utf8") > 1_000_000 || /&(?!(?:amp|lt|gt|quot|apos|#[0-9]{1,7}|#x[0-9A-Fa-f]{1,6});)/u.test(content)) fail("The document is malformed or exceeds its size bound.");
    distinctAttributes(content);
    const root = parseXml(content);
    if (root.name !== "NAXML-POSJournal" || root.attrs.version !== "3.4") fail("The journal schema is unsupported.");
    structure(root, ["TransmissionHeader", "JournalReport"], ["version", "xmlns"], ["JournalReport"]);
    if (root.attrs.xmlns !== undefined && root.attrs.xmlns !== "http://www.naxml.org/POSBO/Vocabulary/2003-10-16") fail("The journal namespace is unsupported.");
    const transmission = one(root, "TransmissionHeader", false);
    if (transmission) {
      structure(transmission, ["StoreLocationID", "VendorName", "VendorModelVersion"]);
      for (const field of transmission.children) leaf(field, 100);
    }
    const reports = root.children.filter((r) => r.name === "JournalReport");
    if (!reports.length) fail("The journal has no report.");
    const out: RegisterTransaction[] = [], identities = new Set<string>();
    for (const report of reports) {
      structure(report, ["JournalHeader", "SaleEvent", "RefundEvent", "NoSaleEvent"], [], ["SaleEvent", "RefundEvent", "NoSaleEvent"]);
      const header = one(report, "JournalHeader", false);
      if (header) {
        structure(header, ["ReportSequenceNumber", "BeginDate", "EndDate", "BusinessDate"]);
        for (const field of header.children) leaf(field, 30);
      }
      for (const event of report.children.filter((c) => c.name !== "JournalHeader")) {
        if (out.length >= MAX_EVENTS) fail("The journal has too many events.");
        const transaction = readEvent(event);
        if (identities.has(transaction.source_key)) fail("The journal repeats or conflicts on a native transaction identity.");
        identities.add(transaction.source_key); out.push(transaction);
      }
    }
    if (!out.length) fail("The journal has no completed supported events.");
    return { transactions: out, problem: null };
  } catch (error) {
    return { transactions: [], problem: error instanceof StrictReadError ? error.message : "strict-v1: The document could not be parsed completely." };
  }
}
