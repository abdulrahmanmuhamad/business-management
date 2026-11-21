import { readQuickbooksPage } from "@bm/database";
import { failureText, fileForAccountant, monthName } from "../../../../../../lib/quickbooks";
import { policyPool } from "../../../../../../lib/server-context";
import { uniqueNames, zipChunks, zipSafe, type ZipEntry } from "../../../../../../lib/zip-stream";
import { fail, monthPattern, noStore, reply, sessionOf, uuidPattern } from "../_shared";

export const runtime = "nodejs";

const fileName = (location: string, month: string, change: boolean) =>
  `QuickBooks ${zipSafe(location, 60)} ${monthName(month)}${change ? " change" : ""}.csv`;

/**
 * GET ?location=…&month=YYYY-MM-01[&change=1]: the journal-entry file to import in QuickBooks Online
 * (Settings → Import data → Journal entries). ?all=1 gives every location's file in one .zip.
 */
export async function GET(request: Request) {
  const sessionId = await sessionOf();
  if (sessionId === null) return reply(401, { message: "Sign in first." });
  const p = new URL(request.url).searchParams, month = p.get("month") ?? "", change = p.get("change") === "1";
  if (!monthPattern.test(month)) return reply(400, { message: "Pick a month." });
  if (p.get("all") === "1") {
    let page;
    try { page = await readQuickbooksPage(policyPool(), sessionId, month); } catch (error) { return fail(error); }
    const files: ZipEntry[] = [], skipped: string[] = [], unique = uniqueNames();
    for (const l of page.locations) {
      try {
        const f = await fileForAccountant(sessionId, l.id, month, false);
        files.push({ name: unique(fileName(f.location, month, false)), data: new TextEncoder().encode(f.csv) });
      } catch (error) { skipped.push(`${l.name}: ${failureText(error)}`); }
    }
    const readMe = [`QuickBooks files · ${monthName(month)}`, "", "Import each file in that location's QuickBooks Online company:",
      "Settings → Import data → Journal entries.", "", ...(skipped.length > 0 ? ["Not included:", ...skipped.map(s => `  ${s}`)] : [])].join("\r\n");
    files.push({ name: "Read me.txt", data: new TextEncoder().encode(`${readMe}\r\n`) });
    const chunks = zipChunks(files);
    const body = new ReadableStream<Uint8Array>({ async pull(c) { const n = await chunks.next(); if (n.done) c.close(); else c.enqueue(n.value); } });
    return new Response(body, { headers: { ...noStore, "content-type": "application/zip",
      "content-disposition": `attachment; filename="QuickBooks-files-${month.slice(0, 7)}.zip"` } });
  }
  const location = p.get("location") ?? "";
  if (!uuidPattern.test(location)) return reply(400, { message: "Pick a location." });
  try {
    const f = await fileForAccountant(sessionId, location, month, change);
    const name = fileName(f.location, month, change).replace(/[^A-Za-z0-9 #._-]+/gu, " ").replace(/\s+/gu, "-");
    return new Response(f.csv, { headers: { ...noStore, "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"` } });
  } catch (error) { return fail(error); }
}
