/**
 * Gas readings table: exact gallon arithmetic (6 decimal places, no floating point), the automatic
 * Sales row and the tank fill level. Sales = |closing − (opening + delivery)|, as the owner asked.
 */
const SCALE = 1_000_000n;

/** Gallons text ("1,234.5", "1234.500000") to millionths of a gallon; null when empty or invalid. */
export function toMicro(value: unknown): bigint | null {
  if (typeof value !== "string") return null;
  const text = value.trim().replaceAll(",", "");
  const match = /^(\d{1,9})(?:\.(\d{0,6}))?$/u.exec(text);
  if (match === null) return null;
  return BigInt(match[1] ?? "0") * SCALE + BigInt((match[2] ?? "").padEnd(6, "0") || "0");
}

/** Millionths of a gallon to plain text the API accepts ("1234.5"). */
export function microToApi(value: bigint): string {
  const negative = value < 0n, abs = negative ? -value : value;
  const whole = abs / SCALE, fraction = (abs % SCALE).toString().padStart(6, "0").replace(/0+$/u, "");
  return `${negative ? "-" : ""}${whole.toString()}${fraction ? `.${fraction}` : ""}`;
}

/** Millionths of a gallon to readable text with thousands separators and up to 2 decimals ("1,234.5"). */
export function displayGallons(value: bigint | null): string {
  if (value === null) return "—";
  const rounded = (value < 0n ? value - 5_000n : value + 5_000n) / 10_000n; // hundredths, half away from zero
  const negative = rounded < 0n, abs = negative ? -rounded : rounded;
  const whole = (abs / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/gu, ","), cents = (abs % 100n).toString().padStart(2, "0").replace(/0+$/u, "");
  return `${negative ? "−" : ""}${whole}${cents ? `.${cents}` : ""}`;
}

export interface FuelReadingRecord {
  readonly id: string; readonly version: number; readonly kind: string; readonly gallons: bigint;
  readonly authorId: string; readonly editableUntil: string;
}
export interface TankReadings {
  readonly opening: FuelReadingRecord | null;
  readonly deliveries: readonly FuelReadingRecord[];
  readonly closing: FuelReadingRecord | null;
  readonly sold: FuelReadingRecord | null;
}

/** Active readings of one tank and day, from the contributions list. */
export function summarize(items: readonly Record<string, unknown>[]): TankReadings {
  const active = items.flatMap((item) => {
    const gallons = toMicro(item.gallons);
    return item.status === "active" && typeof item.id === "string" && gallons !== null ? [{
      id: item.id, version: Number(item.version), kind: String(item.kind), gallons,
      authorId: String(item.author_id ?? ""), editableUntil: String(item.editable_until ?? "")
    }] : [];
  });
  const one = (kind: string) => active.find((item) => item.kind === kind) ?? null;
  return { opening: one("opening"), deliveries: active.filter((item) => item.kind === "delivery"), closing: one("closing"), sold: one("sold") };
}

export const deliveryTotal = (readings: TankReadings): bigint => readings.deliveries.reduce((sum, item) => sum + item.gallons, 0n);

/** Sales for the day: |closing − (opening + delivery)|; null until opening and closing are both in. */
export function sales(opening: bigint | null, delivery: bigint, closing: bigint | null): bigint | null {
  if (opening === null || closing === null) return null;
  const value = closing - (opening + delivery);
  return value < 0n ? -value : value;
}

/** Closing above opening + delivery usually means a reading was typed wrong. */
export function closingAboveSupply(opening: bigint | null, delivery: bigint, closing: bigint | null): boolean {
  return opening !== null && closing !== null && closing > opening + delivery;
}

/** What the tank holds by the last reading entered: closing, else opening + delivery, else nothing. */
export function lastKnownAmount(opening: bigint | null, delivery: bigint, closing: bigint | null): bigint | null {
  if (closing !== null) return closing;
  if (opening !== null) return opening + delivery;
  return null;
}

/** Fill level as a whole percent between 0 and 100; null without both numbers. */
export function fillPercent(amount: bigint | null, capacity: bigint | null): number | null {
  if (amount === null || capacity === null || capacity <= 0n) return null;
  const percent = Number((amount * 100n) / capacity);
  return Math.max(0, Math.min(100, percent));
}
