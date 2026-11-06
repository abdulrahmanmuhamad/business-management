import { uuidString } from "./api-security";
import { fuelDate } from "./fuel-api";

export function lotteryMinorUnits(value: string, precision: number): string | null {
  if (!Number.isInteger(precision) || precision < 0 || precision > 9) return null;
  // Accept "$1,250.00" as typed by people.
  const match = /^(0|[1-9][0-9]{0,18})(?:\.([0-9]+))?$/u.exec(value.trim().replace(/^\$\s*/u, "").replace(/,(?=\d{3}(?:\D|$))/gu, ""));
  if (match === null || (match[2]?.length ?? 0) > precision) return null;
  const units = BigInt(match[1] ?? "0") * 10n ** BigInt(precision) + BigInt((match[2] ?? "").padEnd(precision,"0") || "0");
  return units > 9223372036854775807n ? null : units.toString();
}
export function parseLotteryCommand(value: unknown, action: "create" | "correct" | "cancel"): Record<string,unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string,unknown>;
  const fields = action === "create" ? ["business_date","component","field","amount"] :
    action === "correct" ? ["expected_version","amount","reason"] : ["expected_version","reason"];
  if (Object.keys(p).some(k=>!fields.includes(k) && !(action==="create" && k==="shift_assignment_id")) || fields.some(k=>!(k in p))) return null;
  if (action === "create") {
    if (!fuelDate(p.business_date) || !["Lottery Sales","Lottery Payouts","Scratch-Off Sales"].includes(String(p.component)) || !["Actual","Registered"].includes(String(p.field)) ||
      p.shift_assignment_id !== undefined && p.shift_assignment_id !== null && uuidString(typeof p.shift_assignment_id === "string" ? p.shift_assignment_id : null) === null) return null;
  } else if (!Number.isSafeInteger(p.expected_version) || Number(p.expected_version)<1 ||
    typeof p.reason !== "string" || !p.reason.trim() || p.reason.length>4000) return null;
  if (action !== "cancel") {
    if (p.amount === null || typeof p.amount !== "object" || Array.isArray(p.amount)) return null;
    const amount = p.amount as Record<string,unknown>;
    if (Object.keys(amount).length!==2 || Object.keys(amount).some(k=>!["currency","minor_units"].includes(k)) ||
      typeof amount.currency!=="string" || !/^[A-Z]{3}$/u.test(amount.currency) || typeof amount.minor_units!=="string" ||
      !/^(0|[1-9][0-9]{0,18})$/u.test(amount.minor_units) || BigInt(amount.minor_units)>9223372036854775807n) return null;
  }
  return p;
}
