import { accountantApi } from "../../../../../../lib/quickbooks";
import { fail, reply, sessionOf, uuidPattern } from "../_shared";

export const runtime = "nodejs";

/** GET ?location=…: his chart of accounts in that location's QuickBooks company, for matching our lines. */
export async function GET(request: Request) {
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const location = new URL(request.url).searchParams.get("location") ?? "";
  if (!uuidPattern.test(location)) return reply(400, { message: "Pick a location." });
  try {
    const { api } = await accountantApi(sessionId, location);
    const rows = await api.accounts();
    return reply(200, { accounts: rows.filter(r => r.active).map(r => ({ id: r.id, name: r.fullName, type: r.type })) });
  } catch (error) { return fail(error); }
}
