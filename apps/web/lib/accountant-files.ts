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

/** Reads each area once, however many files need it. */
export function accountantFiles(pool: DatabasePool, input: FileInput, label: string) {
  let payouts: Promise<AccountantPayouts> | null = null, fuel: Promise<AccountantFuel> | null = null;
  const readPayouts = () => (payouts ??= readAccountantPayouts(pool, input));
  const readFuel = () => (fuel ??= readAccountantFuel(pool, input));
  const sheets = async (file: Exclude<AccountantFile, "month">): Promise<Sheet[]> => {
    switch (file) {
      case "summary": return [summarySheet(await readAccountantSummary(pool, input), label)];
      case "sales": return [salesSheet(await readAccountantSales(pool, input), label)];
      case "fuel": return fuelSheets(await readFuel(), label);
      case "payouts": return [payoutsSheet(await readPayouts(), label)];
      case "vendors": return [vendorsSheet(await readPayouts())];
      case "pay": return paySheets(await readAccountantPay(pool, input), label);
      case "cash": return cashSheets(await readAccountantCash(pool, input), label);
      case "lottery": return lotterySheets(await readAccountantLottery(pool, input), label);
    }
  };
  return { sheets, payouts: readPayouts, fuel: readFuel };
}

/** The error message for a failed accountant read. */
export function accountantFailure(error: unknown): { status: number; message: string } {
  const code = (error as { code?: string }).code;
  return code === "BM403" ? { status: 403, message: "Accountant access is unavailable." }
    : code === "BM404" ? { status: 404, message: "That place is not yours to see." }
      : code === "BM422" ? { status: 422, message: "Pick a period of at most 400 days." }
        : { status: 503, message: "The file could not be made. Try again in a moment." };
}
