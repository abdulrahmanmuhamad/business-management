import test from "node:test";
import assert from "node:assert/strict";
import { emitMonitorSignal } from "../../infra/staging/ops/monitor-signal.mjs";
import { probeOperationalReadiness } from "../../infra/staging/ops/operational-monitor.mjs";
test("independent collector failure hook is held until configured and needs no database", async () => {
  assert.deepEqual(await emitMonitorSignal({ kind: "failed", fetcher: () => { throw Error("must not send"); } }), { signal: "held", kind: "failed" });
  let request;
  const result = await emitMonitorSignal({ enabled: true, endpoint: "https://synthetic-monitor.example.invalid/private-token", kind: "failed",
    fetcher: async (_, init) => { request = init; return new Response(null, { status: 202 }); } });
  assert.equal(result.signal, "provider_accepted");
  const body = JSON.parse(request.body); assert.equal(body.kind, "failed");
  assert.deepEqual(Object.keys(body).sort(), ["format", "kind", "observedAt"]);
  assert.equal((await emitMonitorSignal({ enabled: true, endpoint: "https://synthetic.invalid", kind: "failed", fetcher: async () => { throw Error("private response"); } })).signal, "failed_or_unknown");
  await assert.rejects(emitMonitorSignal({ enabled: true, endpoint: "http://synthetic.invalid", kind: "failed" }), /HTTPS_MONITOR_DESTINATION_REQUIRED/u);
});
test("web and worker readiness probes survive absent database collection", async () => {
  assert.deepEqual(await probeOperationalReadiness(async url => new Response(null, { status: url.includes("worker") ? 503 : 200 })), { webReady: true, workerReady: false });
});
