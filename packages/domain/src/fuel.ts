/** Fuel inputs use numeric(24,6): 18 whole digits and six fractional digits.
 * PostgreSQL remains authoritative; this arithmetic is also used by contract tests.
 */
export const FUEL_QUANTITY_PATTERN = /^(0|[1-9][0-9]{0,17})(\.[0-9]{1,6})?$/u;
const SCALE = 1_000_000n;

export function fuelQuantityUnits(value: string): bigint {
  if (!FUEL_QUANTITY_PATTERN.test(value)) throw new TypeError("Invalid Fuel quantity.");
  const [whole = "", fraction = ""] = value.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(6, "0"));
}

export function fuelDecimalString(units: bigint): string {
  const negative = units < 0n;
  const absolute = negative ? -units : units;
  const fraction = (absolute % SCALE).toString().padStart(6, "0").replace(/0+$/u, "");
  return `${negative ? "-" : ""}${absolute / SCALE}${fraction.length ? `.${fraction}` : ""}`;
}

export function canonicalFuelQuantity(value: string): string {
  return fuelDecimalString(fuelQuantityUnits(value));
}

export function calculateFuel(input: {
  readonly opening: string | null;
  readonly deliveries: readonly string[];
  readonly sold: string | null;
  readonly measuredClosing: string | null;
  readonly deliveryCoverage: "unconfirmed" | "confirmed" | "stale";
}) {
  const opening = input.opening === null ? null : fuelQuantityUnits(input.opening);
  const sold = input.sold === null ? null : fuelQuantityUnits(input.sold);
  const closing = input.measuredClosing === null ? null : fuelQuantityUnits(input.measuredClosing);
  const delivered = input.deliveries.reduce((sum, value) => sum + fuelQuantityUnits(value), 0n);
  const expected = opening === null || sold === null || input.deliveryCoverage !== "confirmed"
    ? null : opening + delivered - sold;
  return {
    delivery_total: input.deliveryCoverage === "confirmed" ? fuelDecimalString(delivered) : null,
    expected_closing: expected === null ? null : fuelDecimalString(expected),
    over_short: closing === null || expected === null ? null : fuelDecimalString(closing - expected),
    status: closing !== null && expected !== null ? "complete" as const : "incomplete" as const
  };
}
