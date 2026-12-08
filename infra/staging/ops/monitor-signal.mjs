/** Independent technical heartbeat/failure hook. No DB, customer identity,
 * financial data or provider response body is needed. Explicitly held by default.
 * Install an owner-approved independent HTTPS monitoring destination securely.
 */
export async function emitMonitorSignal({ enabled = false, endpoint, kind, fetcher = fetch, now = Date.now() }) {
  if (!["healthy", "failed"].includes(kind)) throw new Error("INVALID_MONITOR_SIGNAL");
  if (!enabled) return { signal: "held", kind };
  let url; try { url = new URL(endpoint); } catch { throw new Error("HTTPS_MONITOR_DESTINATION_REQUIRED"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new Error("HTTPS_MONITOR_DESTINATION_REQUIRED");
  try {
    const result = await fetcher(url.toString(), { method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ format: "bm-independent-monitor-signal-v1", kind, observedAt: new Date(now).toISOString() }) });
    return { signal: result.ok ? "provider_accepted" : "failed_or_unknown", kind };
  } catch { return { signal: "failed_or_unknown", kind }; }
}
