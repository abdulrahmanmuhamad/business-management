import { readVeederRootReplies, tankAlarmName, tankAlarmSerious, VEEDER_ROOT_READ_COMMANDS, type TankGaugeReading, type VeederRootCommand } from "@bm/integrations";
import type { TankGaugeStoredReading } from "@bm/database";

/** Tank gauge connection, server side (owner, 12 Dec 2026; migration 265). */

export const MAX_REPLY_BYTES = 256_000, MAX_READING_BYTES = 800_000;

/** A parsed reading as the database keeps it: alarm names and whether each is serious come from the manual's list. */
export function storedReading(reading: TankGaugeReading): TankGaugeStoredReading {
  return {
    read_local: reading.read_local,
    tanks: reading.tanks.map((t) => ({ ...t })),
    deliveries: reading.deliveries.map((d) => ({ ...d })),
    alarms: reading.alarms === null ? null : reading.alarms.map((a) => ({ tank: a.tank, code: a.code, name: tankAlarmName(a.code), serious: tankAlarmSerious(a.code) })),
    tests: { history: reading.tests.history === null ? null : reading.tests.history.map((t) => ({ ...t })), csld: reading.tests.csld === null ? null : reading.tests.csld.map((t) => ({ ...t })) }
  };
}
export const EMPTY_READING: TankGaugeStoredReading = { read_local: null, tanks: [], deliveries: [], alarms: null };

/**
 * The store computer's body: {replies: {i20100?, i20200?, i20500?} | null, problem: string | null}. replies are the raw
 * answers of the gauge (only the read commands); null when the gauge could not be reached (problem says why).
 */
export function parseReadingBody(body: unknown): { reading: TankGaugeStoredReading; problem: string | null } | null {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  const b = body as Record<string, unknown>;
  if (Object.keys(b).sort().join(",") !== "problem,replies") return null;
  const deviceProblem = b.problem === null ? null : typeof b.problem === "string" && b.problem.trim().length > 0 && b.problem.length <= 300 && !/[\u0000-\u001f\u007f]/u.test(b.problem) ? b.problem.trim() : undefined;
  if (deviceProblem === undefined) return null;
  if (b.replies === null) return { reading: EMPTY_READING, problem: deviceProblem ?? "The store computer could not read the gauge." };
  if (typeof b.replies !== "object" || Array.isArray(b.replies)) return null;
  const replies: Partial<Record<VeederRootCommand, string>> = {};
  for (const [k, v] of Object.entries(b.replies as Record<string, unknown>)) {
    if (!(VEEDER_ROOT_READ_COMMANDS as readonly string[]).includes(k) || typeof v !== "string" || Buffer.byteLength(v, "latin1") > MAX_REPLY_BYTES) return null;
    replies[k as VeederRootCommand] = v;
  }
  const read = readVeederRootReplies(replies);
  const problems = [...(deviceProblem ? [deviceProblem] : []), ...read.problems];
  return { reading: storedReading(read), problem: problems.length > 0 ? problems.join(" ").slice(0, 300) : null };
}

/** What the owner's router needs for the secure tunnel. Null when the server side is not set up yet. */
export function tunnelServer(env: Readonly<Record<string, string | undefined>> = process.env): { readonly publicKey: string; readonly endpoint: string } | null {
  const publicKey = env.TANK_TUNNEL_SERVER_PUBLIC_KEY?.trim(), endpoint = env.TANK_TUNNEL_ENDPOINT?.trim();
  if (!publicKey || !endpoint || !/^[A-Za-z0-9+/]{43}=$/u.test(publicKey) || !/^[A-Za-z0-9.-]{1,253}:\d{1,5}$/u.test(endpoint)) return null;
  return { publicKey, endpoint };
}
/** The server's own side of the tunnel network (the router sends gauge traffic only to it). */
export const TUNNEL_SERVER_ADDRESS = "10.88.0.1", TUNNEL_NETWORK = "10.88.0.0/16";
