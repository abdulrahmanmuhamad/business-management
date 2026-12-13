// Prints the WireGuard [Peer] blocks for the server side of the tank gauge secure tunnel (owner, 12 Dec 2026;
// migration 265): one per station whose tank gauge connection uses the tunnel and is not off. An operator appends
// them to the server's wg0.conf (or runs `wg syncconf`). Read-only: it changes nothing in the database.
//   MIGRATION_DATABASE_URL=postgresql://... node scripts/tank-tunnel-peers.mjs
// See docs/runbooks/tank-gauge.md.
import { createDatabasePool } from "../packages/database/dist/index.js";

const url = process.env.MIGRATION_DATABASE_URL;
if (!url) { console.error("Set MIGRATION_DATABASE_URL."); process.exit(1); }
const pool = createDatabasePool(url), client = await pool.connect();
try {
  await client.query("SET ROLE bm_queue_executor");
  const { rows } = await client.query(`SELECT host(c.tunnel_address) AS address, c.settings->>'router_public_key' AS key, l.name AS location
      FROM bm.tank_gauge_connections c JOIN bm.locations l ON l.tenant_id = c.tenant_id AND l.id = c.location_id
     WHERE c.method = 'tunnel' AND c.state <> 'off' AND c.tunnel_address IS NOT NULL ORDER BY c.tunnel_address`);
  for (const r of rows) {
    if (!/^[A-Za-z0-9+/]{43}=$/.test(r.key ?? "")) { console.error(`# Skipped ${r.address} (${r.location}): no valid router key yet.`); continue; }
    console.log(`[Peer]\n# ${String(r.location).replace(/[\r\n]/g, " ")}\nPublicKey = ${r.key}\nAllowedIPs = ${r.address}/32\n`);
  }
  if (rows.length === 0) console.error("# No tunnel connections.");
} finally { client.release(); await pool.end(); }
