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
      add(id, p.location_id, names, p.date, [`${p.purpose === "Payroll" ? "Employee pay" : p.purpose} payout`, p.paid_to, money(p.amount_cents),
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
