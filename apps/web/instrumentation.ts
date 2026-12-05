/** Next.js instrumentation: runs once when the Node.js server starts (FX-02 request context; see lib/request-trace.ts). */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const [{ installRequestTracing, logLine }, { recordRequestTrace }] = await Promise.all([import("./lib/request-trace"), import("./lib/request-trace-store")]);
  installRequestTracing((record) => {
    process.stdout.write(`${logLine(record)}\n`);
    recordRequestTrace(record);
  });
}
