// POS SalesCreate permits nonnegative gross, Void and category amounts.
// Keep the existing form's 16-digit whole-unit limit and exact USD cents grammar.
// Other modules' positive-only moneyMinorUnits semantics are deliberately separate.
export function posMoneyMinorUnits(decimal: string): string | null {
  const match = /^(0|[1-9]\d{0,15})(?:\.(\d{0,2}))?$/u.exec(decimal.trim());
  if (match === null) return null;
  return `${match[1]}${(match[2] ?? "").padEnd(2, "0")}`.replace(/^0+(?=\d)/u, "");
}
