import { emitMonitorSignal } from "./monitor-signal.mjs";
try {
  const result = await emitMonitorSignal({ enabled: process.env.MONITOR_SIGNAL_ENABLED === "true", endpoint: process.env.MONITOR_SIGNAL_URL, kind: process.argv[2] });
  console.log(JSON.stringify(result));
  if (result.signal === "failed_or_unknown") process.exitCode = 1;
} catch { console.error("INDEPENDENT_MONITOR_SIGNAL_FAILED"); process.exitCode = 1; }
