import { createConnection, createServer } from "node:net";
import type { Socket } from "node:net";

// Test-only network interruption. PostgreSQL stays running; only clients using
// this loopback proxy lose their real connections. Never accepts a remote DB.
export async function databaseProxy(databaseUrl: string) {
  const upstream = new URL(databaseUrl);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(upstream.hostname) || !upstream.pathname.endsWith("_test")) {
    throw new Error("Outage harness requires a loopback *_test database");
  }
  const sockets = new Set<Socket>();
  let interrupted = false;
  let blockedConnections = 0;
  const server = createServer((client) => {
    if (interrupted) { blockedConnections += 1; client.destroy(); return; }
    const backend = createConnection({ host: upstream.hostname.replaceAll(/[\[\]]/gu, ""), port: Number(upstream.port || 5432) });
    sockets.add(client); sockets.add(backend);
    const close = () => { client.destroy(); backend.destroy(); sockets.delete(client); sockets.delete(backend); };
    client.on("error", close); backend.on("error", close);
    client.on("close", close); backend.on("close", close);
    client.pipe(backend); backend.pipe(client);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("No proxy port");
  const url = new URL(upstream);
  url.hostname = "127.0.0.1"; url.port = String(address.port);
  return {
    url: url.toString(),
    get blockedConnections() { return blockedConnections; },
    get connections() { return sockets.size / 2; },
    interrupt() { interrupted = true; for (const socket of sockets) socket.destroy(); },
    restore() { interrupted = false; },
    async close() {
      interrupted = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  };
}
