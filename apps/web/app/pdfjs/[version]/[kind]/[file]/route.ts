import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Owner, 16 Dec 2026: documents opened as empty pages. pdf.js draws scanned pages (JPEG 2000 and JBIG2 pictures, as
 * scanners and many government forms save them) with small decoder programs it loads at run time; without them every
 * picture fails and the page stays blank. It also loads font and colour data for PDFs that do not embed theirs.
 * This route serves those files from the installed pdfjs-dist, under its version so phones can keep them.
 * They are the library's own public files: nothing private is read here.
 */

const KINDS: Readonly<Record<string, string>> = { wasm: "wasm", fonts: "standard_fonts", cmaps: "cmaps", iccs: "iccs" };
const TYPES: Readonly<Record<string, string>> = { wasm: "application/wasm", js: "text/javascript; charset=utf-8", icc: "application/vnd.iccprofile" };
// The web app runs from apps/web (server and `next start`) or from the repository root (some tests). The files are
// included in the server build by outputFileTracingIncludes in next.config.ts.
let found: Promise<{ readonly root: string; readonly version: string } | null> | null = null;
function library() {
  found ??= (async () => {
    for (const root of [join(process.cwd(), "node_modules/pdfjs-dist"), join(process.cwd(), "apps/web/node_modules/pdfjs-dist")]) {
      if (!existsSync(join(/*turbopackIgnore: true*/ root, "package.json"))) continue;
      const parsed = JSON.parse(await readFile(join(/*turbopackIgnore: true*/ root, "package.json"), "utf8")) as { version?: unknown };
      if (typeof parsed.version === "string") return { root, version: parsed.version };
    }
    return null;
  })();
  return found;
}

export async function GET(_request: Request, context: { params: Promise<{ version: string; kind: string; file: string }> }): Promise<Response> {
  const { version: asked, kind, file } = await context.params;
  const folder = KINDS[kind], pdfjs = await library();
  if (pdfjs === null || asked !== pdfjs.version || folder === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/u.test(file) || file.startsWith("LICENSE")) return new Response("Not found", { status: 404 });
  let body: Buffer;
  try { body = await readFile(join(/*turbopackIgnore: true*/ pdfjs.root, folder, file)); } catch { return new Response("Not found", { status: 404 }); }
  const extension = file.slice(file.lastIndexOf(".") + 1).toLowerCase();
  return new Response(new Uint8Array(body), { headers: {
    "content-type": TYPES[extension] ?? "application/octet-stream",
    "cache-control": "public, max-age=31536000, immutable",
    "x-content-type-options": "nosniff"
  } });
}
