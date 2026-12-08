import pg from "pg";
import { collectOperationalFacts, deliverOperationalAlert, probeOperationalReadiness } from "./operational-monitor.mjs";
import { emitMonitorSignal } from "./monitor-signal.mjs";

if (!process.env.POSTGRES_ADMIN_DATABASE_URL) throw new Error("MONITOR_CONNECTION_REQUIRED");
const client = new pg.Client({ connectionString: process.env.POSTGRES_ADMIN_DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 5000, query_timeout: 6000 });
try {
  const readiness = await probeOperationalReadiness();
  console.log(JSON.stringify({ format: "bm-independent-readiness-v1", observedAt: new Date().toISOString(), ...readiness }));
  await client.connect();
  const facts = await collectOperationalFacts({ client, readiness, evidenceRoot: "/evidence", backupReceiptFile: "/offhost/accepted-status.json" });
  const result = await deliverOperationalAlert({ enabled: process.env.MONITOR_ALERT_SEND_ENABLED === "true", client,
    ownerBinding: { ownerUserId: process.env.MONITOR_OWNER_USER_ID, tenantId: process.env.MONITOR_OWNER_TENANT_ID },
    from: process.env.MONITOR_ALERT_FROM, apiKey: process.env.RESEND_API_KEY, facts });
  console.log(JSON.stringify({ format: "bm-operational-monitor-result-v1", observedAt: facts.observedAt, ...result }));
  if (result.codes.length > 0) process.exitCode = 1;
} catch {
  console.error("OPERATIONAL_MONITOR_FAILED: collection or alert delivery requires operator attention.");
  process.exitCode = 1;
} finally {
  const signal = await emitMonitorSignal({ enabled: process.env.MONITOR_SIGNAL_ENABLED === "true", endpoint: process.env.MONITOR_SIGNAL_URL, kind: process.exitCode === 1 ? "failed" : "healthy" })
    .catch(() => ({ signal: "failed_or_unknown" }));
  console.log(JSON.stringify(signal));
  if (signal.signal === "failed_or_unknown") process.exitCode = 1;
  await client.end();
}
