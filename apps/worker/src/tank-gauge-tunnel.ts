import { claimTankGaugeServerRead, settleTankGaugeServerRead, type DatabasePool, type TankGaugeStoredReading } from '@bm/database';
import { connectorSecret, openConnectorSecrets, readVeederRootTcp, tankAlarmName, tankAlarmSerious, type TankGaugeReading } from '@bm/integrations';

/**
 * Tank gauges reached through a secure tunnel (owner, 12 Dec 2026; migration 265): the station's router keeps a
 * WireGuard tunnel to this server, and the worker reads the gauge through it with the read-only reports only.
 * The worker connects only to addresses inside the tunnel network, so a saved setting can never point it elsewhere.
 */

export type TankReader = (options: { host: string; port: number; securityCode: string | null; timeoutMs: number }) => Promise<TankGaugeReading>;

/** "10.88.0.0/16" → a test for IPv4 addresses inside it. */
export function insideNetwork(cidr: string): (address: string) => boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/u.exec(cidr.trim());
  if (m === null) return () => false;
  const parts = m.slice(1, 5).map(Number), bits = Number(m[5]);
  if (parts.some((p) => p > 255) || bits < 8 || bits > 32) return () => false;
  const toInt = ([a = 0, b = 0, c = 0, d = 0]: number[]) => ((a << 24) >>> 0) + (b << 16) + (c << 8) + d;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0, base = (toInt(parts) & mask) >>> 0;
  return (address: string) => {
    const a = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(address);
    if (a === null) return false;
    const q = a.slice(1, 5).map(Number);
    return q.every((p) => p <= 255) && ((toInt(q) & mask) >>> 0) === base;
  };
}

const stored = (r: TankGaugeReading): TankGaugeStoredReading => ({
  read_local: r.read_local, tanks: r.tanks.map((t) => ({ ...t })), deliveries: r.deliveries.map((d) => ({ ...d })),
  alarms: r.alarms === null ? null : r.alarms.map((a) => ({ tank: a.tank, code: a.code, name: tankAlarmName(a.code), serious: tankAlarmSerious(a.code) })),
  tests: { history: r.tests.history === null ? null : r.tests.history.map((t) => ({ ...t })), csld: r.tests.csld === null ? null : r.tests.csld.map((t) => ({ ...t })) }
});

/** Read one due tunnel gauge, if any. */
export async function processOneTankGaugeTunnelRead(pool: DatabasePool, options: {
  readonly network: string; readonly reader?: TankReader; readonly env?: Readonly<Record<string, string | undefined>>; readonly timeoutMs?: number;
} = { network: '10.88.0.0/16' }) {
  const claim = await claimTankGaugeServerRead(pool, 60);
  if (claim.status !== 'claimed') return { status: 'idle' as const };
  const allowed = insideNetwork(options.network);
  let reading: TankGaugeStoredReading | null = null, problem: string | null = null;
  try {
    if (!allowed(claim.address)) throw new Error('The tunnel address is outside the server\'s tunnel network.');
    let securityCode: string | null = null;
    if (claim.secrets_enc !== null) {
      const secrets = openConnectorSecrets(connectorSecret(options.env ?? process.env), claim.secrets_enc);
      securityCode = typeof secrets.security_code === 'string' ? secrets.security_code : null;
    }
    const port = Number(claim.settings.port ?? 10001);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The gauge port is not valid.');
    const read = await (options.reader ?? readVeederRootTcp)({ host: claim.address, port, securityCode, timeoutMs: options.timeoutMs ?? 15_000 });
    reading = stored(read);
    problem = read.problems.length > 0 ? read.problems.join(' ').slice(0, 300) : null;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'The gauge could not be read.';
    problem = `Through the tunnel: ${message}`.slice(0, 300);
  }
  const settled = await settleTankGaugeServerRead(pool, { tenantId: claim.tenant_id, connectionId: claim.connection_id, token: claim.token, reading, problem });
  return { status: settled.status === 'settled' ? (problem === null ? 'read' as const : 'problem' as const) : 'stale' as const };
}
