export type CurrencyPrecision = Readonly<Record<string, number>>;

export interface ExactMoneyInput {
  readonly currency: string;
  readonly source: string;
}

export interface ExactMoney {
  readonly currency: string;
  readonly source: string;
  readonly amount: string;
  readonly precision: number;
  readonly rounding: "half_away_from_zero_v1";
}

const decimalPattern = /^([+-]?)(\d+)(?:\.(\d+))?$/u;

export function roundDecimalHalfAwayFromZero(source: string, precision: number): string {
  if (typeof source !== "string") {
    throw new TypeError("Amount must be a plain base-10 decimal string.");
  }
  if (!Number.isSafeInteger(precision) || precision < 0 || precision > 18) {
    throw new RangeError("Decimal precision must be an integer between 0 and 18.");
  }

  const match = decimalPattern.exec(source);
  if (match === null) throw new TypeError("Amount must be a plain base-10 decimal string.");

  const sign = match[1] === "-" ? "-" : "";
  const integer = match[2] ?? "0";
  const fraction = match[3] ?? "";
  const padded = fraction.padEnd(precision + 1, "0");
  const retained = padded.slice(0, precision);
  const roundUp = padded[precision] !== undefined && padded[precision] >= "5";
  const magnitude = BigInt(`${integer}${retained}` || "0") + (roundUp ? 1n : 0n);
  const allDigits = magnitude.toString().padStart(precision + 1, "0");
  const isZero = magnitude === 0n;

  if (precision === 0) return `${isZero ? "" : sign}${allDigits}`;
  const split = allDigits.length - precision;
  return `${isZero ? "" : sign}${allDigits.slice(0, split)}.${allDigits.slice(split)}`;
}

export function roundMoney(
  input: ExactMoneyInput,
  currencyPrecisions: CurrencyPrecision
): ExactMoney {
  // Read once so a JavaScript accessor cannot substitute a different source
  // between validation and the returned provenance field.
  const source = input.source;
  const precision = currencyPrecisions[input.currency];
  if (precision === undefined) {
    throw new RangeError(`No precision configured for currency ${input.currency}.`);
  }
  return {
    currency: input.currency,
    source,
    amount: roundDecimalHalfAwayFromZero(source, precision),
    precision,
    rounding: "half_away_from_zero_v1"
  };
}

export const roundDecimalHalfUp = roundDecimalHalfAwayFromZero;
