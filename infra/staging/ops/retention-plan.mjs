import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? "");
if (!process.argv[2] || !(await stat(root)).isDirectory()) throw new Error("Backup root must be a directory.");

const required = ["manifest.json.age", "database.dump.age", "private-evidence.tar.gz.age"];
const sets = [];
for (const entry of await readdir(root, { withFileTypes: true })) {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z-([0-9a-f]{12})$/u.exec(entry.name);
  if (!entry.isDirectory() || !match) continue;
  const instant = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`);
  if (!Number.isFinite(instant.valueOf()) || instant.toISOString().replace(/[-:]/gu, "").replace(".000", "") !== `${match[1]}${match[2]}${match[3]}T${match[4]}${match[5]}${match[6]}Z`) continue;
  const complete = await Promise.all(required.map(async (name) => {
    try { return (await stat(join(root, entry.name, name))).isFile(); } catch { return false; }
  }));
  if (complete.every(Boolean)) sets.push({ name: entry.name, instant });
}
sets.sort((left, right) => right.instant - left.instant || right.name.localeCompare(left.name));

function isoWeek(date) {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  day.setUTCDate(day.getUTCDate() + 4 - (day.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(day.getUTCFullYear(), 0, 1));
  return `${day.getUTCFullYear()}-W${String(Math.ceil((((day - yearStart) / 86400000) + 1) / 7)).padStart(2, "0")}`;
}

function representatives(key, count) {
  const seen = new Set();
  const result = [];
  for (const set of sets) {
    const period = key(set.instant);
    if (seen.has(period)) continue;
    seen.add(period);
    result.push(set.name);
    if (result.length === count) break;
  }
  return result;
}

const daily = representatives((date) => date.toISOString().slice(0, 10), 14);
const weekly = representatives(isoWeek, 8);
const monthly = representatives((date) => date.toISOString().slice(0, 7), 12);
const keep = new Set([...daily, ...weekly, ...monthly]);
process.stdout.write(`${JSON.stringify({
  policy: { daily: 14, weekly: 8, monthly: 12 },
  complete_sets: sets.length,
  keep: sets.filter((set) => keep.has(set.name)).map((set) => set.name),
  eligible_for_deletion_review: sets.filter((set) => !keep.has(set.name)).map((set) => set.name),
  note: "Planning only: no files were changed. Delete nothing until off-host copy and newer verified restore prerequisites are independently proven."
}, null, 2)}\n`);
