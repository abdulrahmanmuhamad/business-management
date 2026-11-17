import { bankAccountsGET, bankAccountsPOST } from "../../../../../lib/cash-routes";

export const runtime = "nodejs";
export const GET = bankAccountsGET;
export const POST = bankAccountsPOST;
