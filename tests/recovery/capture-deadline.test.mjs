import test from "node:test";
import assert from "node:assert/strict";
import { createCaptureDeadline } from "../../infra/staging/ops/capture-deadline.mjs";

test("deadline terminates a dedicated connection while its query is still active", { timeout: 2000 }, async () => {
  const deadline = createCaptureDeadline(1);
  let ended = 0, finishQuery;
  const pendingQuery = new Promise(resolve => { finishQuery = resolve; });
  deadline.attachClient({ async end() { ended += 1; finishQuery(); } });
  await pendingQuery;
  assert.equal(deadline.signal.aborted, true);
  await deadline.close(); await deadline.close();
  assert.equal(ended, 1);
});

test("normal completion closes once and preserves a failed cleanup result", async () => {
  const normal = createCaptureDeadline(); let ends = 0;
  normal.attachClient({ async end() { ends += 1; } });
  await normal.close(); await normal.close();
  assert.equal(ends, 1); assert.equal(normal.signal.aborted, false);
  const failed = createCaptureDeadline();
  failed.attachClient({ async end() { throw new Error("synthetic shutdown refusal"); } });
  await assert.rejects(failed.close(), /synthetic shutdown refusal/u);
  await assert.rejects(failed.close(), /synthetic shutdown refusal/u);
});
