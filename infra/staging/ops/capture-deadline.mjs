/** Abort child/file work and terminate the capture's dedicated PostgreSQL
 * connection together. A live query must not outlast the overall deadline.
 */
export function createCaptureDeadline(milliseconds = 240_000) {
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 240_000) throw new Error("INVALID_CAPTURE_DEADLINE");
  const controller = new AbortController();
  let client, shutdown;
  const closeClient = () => {
    if (!client) return Promise.resolve();
    shutdown ??= Promise.resolve().then(() => client.end());
    return shutdown;
  };
  const timer = setTimeout(() => {
    controller.abort(new Error("CAPTURE_DEADLINE_EXCEEDED"));
    // The caller awaits this same promise in finally; suppress only an
    // unhandled timer callback rejection, never the cleanup result.
    void closeClient().catch(() => {});
  }, milliseconds);
  return {
    signal: controller.signal,
    attachClient(value) {
      if (client || typeof value?.end !== "function") throw new Error("INVALID_CAPTURE_CLIENT");
      client = value;
      if (controller.signal.aborted) {
        void closeClient().catch(() => {});
        throw new Error("CAPTURE_DEADLINE_EXCEEDED");
      }
    },
    async close() { clearTimeout(timer); await closeClient(); }
  };
}
