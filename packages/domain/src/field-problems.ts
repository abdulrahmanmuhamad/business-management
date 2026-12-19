import { isNotFutureInstant, isSafeDropBusinessDate, isSafeDropInstant, safeDropCategoryValues } from "./operations.js";

/**
 * FX-02 (UX-07): which request fields need attention, and why, in words the person who sent the request can act on.
 *
 * Acceptance is unchanged: the strict parsers in operations.ts still decide what is valid. These functions run only
 * after a parser has refused a body, to say which of the person's own fields caused it. A body that is malformed in a
 * way no field explains (unknown keys, wrong JSON shape) gets an empty result and the route keeps its general answer.
 * Messages never mention permissions, other people, payroll amounts or internal names.
 */
export type FieldProblems = Readonly<Record<string, string>>;

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function amountProblem(value: unknown): string | null {
  if (value === undefined) return "Enter an amount.";
  if (!isRecord(value) || typeof value.minor_units !== "string" || typeof value.currency !== "string" || !/^[A-Z]{3}$/u.test(value.currency)) return "Enter the amount in dollars and cents, for example 125.50.";
  if (!/^[0-9]+$/u.test(value.minor_units)) return "Enter the amount in dollars and cents, for example 125.50.";
  if (/^0+$/u.test(value.minor_units)) return "Enter an amount greater than 0.";
  if (!/^[1-9][0-9]{0,18}$/u.test(value.minor_units) || (value.minor_units.length === 19 && value.minor_units > "9223372036854775807")) return "This amount is too large. Check the number.";
  return null;
}
function occurredProblem(value: unknown, now: number): string | null {
  if (value === undefined || value === null || value === "") return "Enter the date and time.";
  if (!isSafeDropInstant(value)) return "Enter a valid date and time.";
  if (!isNotFutureInstant(value, now)) return "The time cannot be in the future.";
  return null;
}
function textProblem(value: unknown, max: number, label: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string") return `Enter ${label} as text.`;
  if (value.length > max) return `Keep ${label} to ${String(max)} characters or fewer.`;
  return null;
}
function evidenceProblem(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || !uuidPattern.test(id))) return "Attach the photo again.";
  if (value.length > 20) return "Attach at most 20 photos.";
  if (new Set(value).size !== value.length) return "The same photo is attached twice. Remove one.";
  return null;
}
function collect(entries: readonly (readonly [string, string | null])[]): FieldProblems {
  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null));
}

/** Safe Drop create and correction bodies (the person's own fields; version fields are not theirs to fix). */
export function safeDropFieldProblems(value: unknown, now: number = Date.now()): FieldProblems {
  if (!isRecord(value)) return {};
  const category = value.category;
  return collect([
    ["amount", Object.hasOwn(value, "amount") || !Object.hasOwn(value, "expected_version") ? amountProblem(value.amount) : null],
    ["occurred_at", Object.hasOwn(value, "occurred_at") || !Object.hasOwn(value, "expected_version") ? occurredProblem(value.occurred_at, now) : null],
    ["category", category === undefined && Object.hasOwn(value, "expected_version") ? null
      : safeDropCategoryValues.includes(category as (typeof safeDropCategoryValues)[number]) ? null : "Choose where the money went."],
    ["notes", textProblem(value.notes, 4000, "the notes")],
    ["evidence_ids", evidenceProblem(value.evidence_ids)],
    ["pnc_machine_id", value.pnc_machine_id !== undefined && value.pnc_machine_id !== null && category !== "PNC Safe" ? "A PNC machine applies only to the PNC safe." : null],
    ["pnc_day", value.pnc_day === undefined || value.pnc_day === null ? null : category !== "PNC Safe" ? "A PNC day applies only to the PNC safe."
      : isSafeDropBusinessDate(value.pnc_day) ? null : "Choose a PNC day."]
  ]);
}

/** Payout create and correction bodies. */
export function payoutFieldProblems(value: unknown, now: number = Date.now()): FieldProblems {
  if (!isRecord(value)) return {};
  const correcting = Object.hasOwn(value, "expected_version") || Object.hasOwn(value, "expected_revision_id");
  const purpose = value.purpose, method = value.method;
  const present = (key: string) => value[key] !== undefined && value[key] !== null && value[key] !== "";
  const vendorChosen = present("vendor_id"), otherNamed = present("other_name");
  return collect([
    ["amount", Object.hasOwn(value, "amount") || !correcting ? amountProblem(value.amount) : null],
    ["occurred_at", Object.hasOwn(value, "occurred_at") || !correcting ? occurredProblem(value.occurred_at, now) : null],
    ["method", method === undefined && correcting ? null : ["Cash", "Check"].includes(method as string) ? null : "Choose Cash or Check."],
    ["purpose", purpose === undefined && correcting ? null : ["Vendor", "Payroll", "Owner Expense"].includes(purpose as string) ? null : "Choose what the payout is for."],
    ["vendor_id", purpose === "Vendor" && !vendorChosen && !otherNamed ? "Choose a vendor or enter another payee's name."
      : purpose === "Vendor" && vendorChosen && otherNamed ? "Choose a vendor or enter a name, not both." : null],
    ["invoice_number", purpose === "Vendor" && !present("invoice_number") && !correcting ? "Enter the invoice number."
      : textProblem(value.invoice_number, 120, "the invoice number")],
    ["check_number", method === "Cash" && present("check_number") ? "A check number applies only to a check payout." : textProblem(value.check_number, 80, "the check number")],
    ["other_name", textProblem(value.other_name, 200, "the payee name")],
    ["pay_subject_id", purpose === "Payroll" && !present("pay_subject_id") && !correcting ? "Choose who was paid." : null],
    ["notes", textProblem(value.notes, 4000, "the notes")],
    ["evidence_ids", evidenceProblem(value.evidence_ids)]
  ]);
}
