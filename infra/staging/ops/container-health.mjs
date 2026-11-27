// Audit OPS-01: reads `docker compose ps --all --format json` from stdin (one JSON array, or one object per line,
// depending on the Compose version) and exits 0 only when every named service has a container whose State is exactly
// "running" and Health exactly "healthy". "unhealthy", "starting", exited, missing, empty or malformed output all fail.
import { readFileSync } from "node:fs";
const services = process.argv.slice(2);
const text = readFileSync(0, "utf8").trim();
let rows = [];
try {
  if (text.startsWith("[")) rows = JSON.parse(text);
  else if (text !== "") rows = text.split(/\r?\n/u).filter((line) => line.trim() !== "").map((line) => JSON.parse(line));
} catch { console.error("Container status was not valid JSON."); process.exit(1); }
if (!Array.isArray(rows) || services.length === 0) process.exit(1);
const bad = services.filter((service) => {
  const mine = rows.filter((row) => row && typeof row === "object" && row.Service === service);
  return mine.length === 0 || mine.some((row) => row.State !== "running" || row.Health !== "healthy");
});
if (bad.length > 0) { console.error(`Not running and healthy: ${bad.join(", ")}`); process.exit(1); }
