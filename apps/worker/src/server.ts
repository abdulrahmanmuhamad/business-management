import { parseWorkerConfig } from "./config.js";
import { createWorkerRuntime } from "./runtime.js";

// Invalid enabled configuration fails before opening a health listener.
const config = parseWorkerConfig(process.env);
const runtime = createWorkerRuntime(config);
runtime.server.listen(config.port, "127.0.0.1", () => {
  console.log(`BM worker ${config.enabled ? "enabled" : "explicitly disabled"} on http://127.0.0.1:${config.port}`);
});
function requestShutdown(): void {
  void runtime.close().finally(() => process.exit(0));
}
process.once("SIGINT", requestShutdown);
process.once("SIGTERM", requestShutdown);
