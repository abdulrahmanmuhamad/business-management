import {
  readAccountantCash, readAccountantFuel, readAccountantLottery, readAccountantPay, readAccountantPayouts, readAccountantSales, readAccountantSummary,
  type AccountantArea, type AccountantFile, type AccountantFuel, type AccountantPayouts, type DatabasePool
} from "@bm/database";
import { cashSheets, fuelSheets, lotterySheets, paySheets, payoutsSheet, salesSheet, summarySheet, vendorsSheet, type Sheet } from "./accountant-export";

/** The accountant's files (owner, 20–21 Nov 2026; canvas "Exports"), shared by the Excel download and the month package. */
export const fileNames: Readonly<Record<AccountantFile, string>> = { month: "All files", summary: "Summary", sales: "Daily sales", fuel: "Fuel",
  payouts: "Payouts", vendors: "Paid per vendor", pay: "Employee pay", cash: "Cash and bank", lottery: "Lottery and EBT" };

/** The switch each file needs (null: any accountant). */
export const fileAreas: Readonly<Record<AccountantFile, AccountantArea | null>> = { month: null, summary: null, sales: "sales", fuel: "fuel",
  payouts: "payouts", vendors: "payouts", pay: "pay", cash: "cash", lottery: "lottery_ebt" };

/** Every single file, in the order of the Downloads page. */
export const singleFiles: readonly Exclude<AccountantFile, "month">[] = ["summary", "sales", "fuel", "payouts", "vendors", "pay", "cash", "lottery"];

export interface FileInput { readonly sessionId: string; readonly place: string; readonly from: string; readonly through: string }

/** Where each area's numbers come from: the live accountant reads, or a month's frozen copy. */
interface AreaReads {
  summary(): Promise<Parameters<typeof summarySheet>[0]>; sales(): Promise<Parameters<typeof salesSheet>[0]>; fuel(): Promise<AccountantFuel>;
  payouts(): Promise<AccountantPayouts>; pay(): Promise<Parameters<typeof paySheets>[0]>; cash(): Promise<Parameters<typeof cashSheets>[0]>;
  lottery(): Promise<Parameters<typeof lotterySheets>[0]>;
}

function filesFrom(reads: AreaReads, label: string) {
  let payouts: Promise<AccountantPayouts> | null = null, fuel: Promise<AccountantFuel> | null = null;
  const readPayouts = () => (payouts ??= reads.payouts());
  const readFuel = () => (fuel ??= reads.fuel());
  const sheets = async (file: Exclude<AccountantFile, "month">): Promise<Sheet[]> => {
    switch (file) {
      case "summary": return [summarySheet(await reads.summary(), label)];
      case "sales": return [salesSheet(await reads.sales(), label)];
      case "fuel": return fuelSheets(await readFuel(), label);
      case "payouts": return [payoutsSheet(await readPayouts(), label)];
      case "vendors": return [vendorsSheet(await readPayouts())];
      case "pay": return paySheets(await reads.pay(), label);
      case "cash": return cashSheets(await reads.cash(), label);
      case "lottery": return lotterySheets(await reads.lottery(), label);
    }
  };
  return { sheets, payouts: readPayouts, fuel: readFuel };
}

/** Reads each area once, however many files need it. */
export function accountantFiles(pool: DatabasePool, input: FileInput, label: string) {
  return filesFrom({ summary: () => readAccountantSummary(pool, input), sales: () => readAccountantSales(pool, input), fuel: () => readAccountantFuel(pool, input),
    payouts: () => readAccountantPayouts(pool, input), pay: () => readAccountantPay(pool, input), cash: () => readAccountantCash(pool, input),
    lottery: () => readAccountantLottery(pool, input) }, label);
}

/** The keys a frozen copy keeps (migration 194) and the files each one makes. */
export const copyFiles: Readonly<Record<string, readonly Exclude<AccountantFile, "month">[]>> = {
  summary: ["summary"], sales: ["sales"], fuel: ["fuel"], payouts: ["payouts", "vendors"], pay: ["pay"], cash: ["cash"], lottery: ["lottery"] };

/** The same files, from the numbers a month's frozen copy kept when it closed. */
export function frozenFiles(kept: Readonly<Record<string, unknown>>, label: string) {
  const take = <T,>(key: string) => async (): Promise<T> => {
    if (!(key in kept)) throw Object.assign(new Error("Not in this copy."), { code: "BM403" });
    return kept[key] as T;
  };
  return filesFrom({ summary: take("summary"), sales: take("sales"), fuel: take("fuel"), payouts: take("payouts"), pay: take("pay"),
    cash: take("cash"), lottery: take("lottery") }, label);
}

/** The error message for a failed accountant read. */
export function accountantFailure(error: unknown): { status: number; message: string } {
  const code = (error as { code?: string }).code;
  return code === "BM403" ? { status: 403, message: "Accountant access is unavailable." }
    : code === "BM404" ? { status: 404, message: "That place is not yours to see." }
      : code === "BM422" ? { status: 422, message: "Pick a period of at most 400 days." }
        : { status: 503, message: "The file could not be made. Try again in a moment." };
}
