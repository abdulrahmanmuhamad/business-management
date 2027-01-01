import type { AccountantFuel, AccountantPayouts } from "@bm/database";
import { zipSafe } from "./zip-stream";

/**
 * The accountant's month package (owner, 21 Nov 2026; canvas "Exports" and "Payouts"): every Excel file plus the receipt
 * and invoice photos in folders by location and date: "Receipts and invoices/<Location>/<YYYY-MM-DD>/<what>.jpg".
 */
export interface PlannedPhoto { readonly id: string; readonly folder: string; readonly stem: string; readonly location: string; readonly date: string }

const money = (cents: number) => `$${(cents / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/gu, ",")}`;
export const photosFolder = "Receipts and invoices";

/** Which photos go in the package, each once, in date order. */
export function photoPlan(payouts: AccountantPayouts | null, fuel: AccountantFuel | null): PlannedPhoto[] {
  const out: PlannedPhoto[] = [], seen = new Set<string>();
  const add = (id: string, locationId: string, names: Map<string, string>, date: string, what: string) => {
    if (seen.has(id)) return;
    seen.add(id);
    const location = names.get(locationId) ?? "Location";
    out.push({ id, location, date, folder: `${photosFolder}/${zipSafe(location, 60)}/${date}`, stem: zipSafe(what, 90) });
  };
  if (payouts?.photos_allowed) {
    const names = new Map(payouts.locations.map(l => [l.id, l.name]));
    for (const p of payouts.items) for (const id of p.photos) {
      add(id, p.location_id, names, p.date, [`${p.purpose === "Payroll" ? "Employee pay" : p.category_name ?? p.purpose} payout`, p.paid_to, money(p.amount_cents),
        p.invoice_number ? `invoice ${p.invoice_number}` : null, p.check_number ? `check ${p.check_number}` : null].filter(Boolean).join(" - "));
    }
  }
  if (fuel?.photos_allowed) {
    const names = new Map(fuel.locations.map(l => [l.id, l.name]));
    for (const d of fuel.deliveries) for (const id of d.photos) {
      add(id, d.location_id, names, d.date, ["Fuel delivery", d.supplier, d.invoice_number ? `invoice ${d.invoice_number}` : null,
        d.total_cents === null ? null : money(d.total_cents)].filter(Boolean).join(" - "));
    }
  }
  return out.sort((a, b) => a.location.localeCompare(b.location) || a.date.localeCompare(b.date) || a.stem.localeCompare(b.stem));
}

const extensions: Readonly<Record<string, string>> = { "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/heic": ".heic",
  "image/heif": ".heif", "image/gif": ".gif", "image/tiff": ".tif", "application/pdf": ".pdf" };

/** The file ending: from the original name when it is a plain one, otherwise from the file type. */
export function photoExtension(filename: string | null, mediaType: string | null): string {
  const m = /\.([A-Za-z0-9]{1,5})$/u.exec(filename ?? "");
  if (m?.[1]) return `.${m[1].toLowerCase()}`;
  return (mediaType && extensions[mediaType]) ?? "";
}

/** "Read me.txt": what is inside, and any photo that could not be added. */
export function readMe(o: { readonly title: string; readonly place: string; readonly period: string; readonly made: string;
  readonly files: readonly string[]; readonly photos: number; readonly photosAllowed: boolean;
  readonly skipped: readonly { readonly what: string; readonly why: string }[] }): string {
  const lines = [o.title, "", `Where: ${o.place}`, `When: ${o.period}`, `Made: ${o.made}`, "", "Excel files:", ...o.files.map(f => `  ${f}`), ""];
  if (!o.photosAllowed) lines.push("Receipt and invoice photos are not switched on for you, so none are included.");
  else {
    lines.push(`Receipt and invoice photos: ${o.photos}, in "${photosFolder}", one folder per location and date.`);
    if (o.skipped.length > 0) lines.push("", "Photos that could not be added:", ...o.skipped.map(s => `  ${s.what}: ${s.why}`));
  }
  lines.push("", "Money is in dollars. Lottery over/short is Actual minus Register. EBT is a way of paying, not extra sales.");
  return `${lines.join("\r\n")}\r\n`;
}

/**
 * Post-#240 audit CP05: a photo's bytes are passed on only while the accountant may still see it. `recheck` (the same
 * check that let the photo into the package) runs before the first chunk, again whenever `everyMs` has passed between
 * chunks, and once after the last; when it says no, the download stops with an error instead of finishing the photo.
 */
export async function* guardedChunks(body: AsyncIterable<Uint8Array>, recheck: () => Promise<boolean>, everyMs = 200, now = () => Date.now()): AsyncGenerator<Uint8Array> {
  let checked = now();
  if (!(await recheck())) throw new Error("Accountant access to this photo ended.");
  for await (const chunk of body) {
    if (now() - checked >= everyMs) {
      if (!(await recheck())) throw new Error("Accountant access to this photo ended.");
      checked = now();
    }
    yield chunk;
  }
  if (!(await recheck())) throw new Error("Accountant access to this photo ended.");
}

/** What the Read me says about a skipped photo: no name (it can carry a person, amount or supplier) when it is no longer the accountant's to see. */
export function skippedLabel(photo: Pick<PlannedPhoto, "location" | "date" | "stem">, stillAllowed: boolean): string {
  return stillAllowed ? `${photo.location}, ${photo.date}, ${photo.stem}` : `${photo.location}, ${photo.date}, a photo`;
}

/**
 * Post-#252 audit CP05: everything an accountant's download may contain depends on the whole access, not only on area
 * names: a Payouts workbook carries employee pay when Pay is on, rates show only with "show pay rates", rows and photos
 * only for the access's locations. This key is that whole access; a download is prepared for one key and stops when the
 * key changes (or access ends). A fresh download is then made for the new access.
 */
export function accountantScopeKey(me: { readonly accountant: boolean; readonly access_id?: string; readonly areas?: readonly string[]; readonly show_pay_rates?: boolean;
  readonly ends_on?: string | null; readonly legal_entities?: readonly { readonly id: string; readonly locations: readonly { readonly id: string }[] }[] }): string | null {
  if (!me.accountant || me.access_id === undefined) return null;
  return JSON.stringify({ access: me.access_id, areas: [...(me.areas ?? [])].sort(), rates: me.show_pay_rates === true, ends: me.ends_on ?? null,
    locations: (me.legal_entities ?? []).flatMap((e) => e.locations.map((l) => `${e.id}/${l.id}`)).sort() });
}

/**
 * Post-#252 audit CP05: the one way a ZIP leaves the server. Each chunk the ZIP writer makes (entry headers, workbook
 * and photo bytes, the Read me, the central directory) is passed on only after `allowed()` says yes, checked after the
 * chunk is made and right before it is handed to the response. When it says no, the writer and its sources are stopped
 * and the response ends with an error: the person keeps an incomplete file, never bytes made for access they no longer
 * have. Bytes already sent cannot be recalled.
 */
export function guardedZipBody(chunks: AsyncGenerator<Uint8Array>, allowed: () => Promise<boolean>): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await chunks.next();
        if (next.done) { controller.close(); return; }
        if (!(await allowed().catch(() => false))) {
          await chunks.return(undefined).catch(() => undefined);
          controller.error(new Error("Access changed during the download."));
          return;
        }
        controller.enqueue(next.value);
      } catch (error) { controller.error(error); }
    },
    async cancel() { await chunks.return(undefined); }
  });
}
