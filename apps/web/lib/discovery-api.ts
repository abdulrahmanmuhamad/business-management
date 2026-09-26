import { createHmac, timingSafeEqual } from "node:crypto";
import {
  administrationDiscoveryKinds, locationDiscoveryKinds,
  type AdministrationDiscoveryKind, type LocationDiscoveryKind
} from "@bm/database";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DOMAIN = "bm:v1-discovery-cursor:v1";
export const discoveryPrivateHeaders = { "cache-control": "no-store, private", pragma: "no-cache" } as const;

export interface DiscoveryQuery<K extends string> {
  readonly kind: K;
  readonly query: string;
  readonly limit: number;
  readonly afterId?: string;
}

function secret() {
  const value = process.env.BETTER_AUTH_SECRET;
  if (value === undefined || Buffer.byteLength(value) < 32) throw new Error("Discovery cursor signing secret is unavailable.");
  return value;
}
function signature(payload: string) { return createHmac("sha256", secret()).update(DOMAIN).update("\0").update(payload).digest(); }
function scope(sessionId: string, locationId: string | null, kind: string, query: string, limit: number, afterId: string) {
  return { v:1,sessionId,locationId,kind,query,limit,afterId };
}
export function discoveryCursor(sessionId: string, locationId: string | null, kind: string, query: string, limit: number, afterId: string | null) {
  if (afterId === null) return null;
  const payload = Buffer.from(JSON.stringify(scope(sessionId,locationId,kind,query,limit,afterId))).toString("base64url");
  return `${payload}.${signature(payload).toString("base64url")}`;
}
function parseCursor(value: string, expected: Omit<ReturnType<typeof scope>,"v"|"afterId">) {
  const [payload,tag,...extra]=value.split(".");
  if (!payload || !tag || extra.length || value.length>2000) return null;
  const supplied=Buffer.from(tag,"base64url"), wanted=signature(payload);
  if (supplied.length!==wanted.length || !timingSafeEqual(supplied,wanted)) return null;
  try {
    const decoded=JSON.parse(Buffer.from(payload,"base64url").toString("utf8")) as ReturnType<typeof scope>;
    return decoded.v===1 && decoded.sessionId===expected.sessionId && decoded.locationId===expected.locationId &&
      decoded.kind===expected.kind && decoded.query===expected.query && decoded.limit===expected.limit && UUID.test(decoded.afterId)
      ? decoded.afterId : null;
  } catch { return null; }
}
function read<K extends string>(request: Request, sessionId: string, locationId: string | null, kinds: readonly K[]): DiscoveryQuery<K> | null {
  const url=new URL(request.url);
  if (![...url.searchParams.keys()].every((key)=>["kind","q","limit","cursor"].includes(key))) return null;
  const kind=url.searchParams.get("kind") as K | null, query=(url.searchParams.get("q") ?? "").trim();
  const rawLimit=url.searchParams.get("limit"),limit=rawLimit===null?25:Number(rawLimit);
  if (kind===null || !kinds.includes(kind) || query.length>100 || !Number.isInteger(limit) || limit<1 || limit>50) return null;
  const cursor=url.searchParams.get("cursor");
  if (cursor===null) return {kind,query,limit};
  const afterId=parseCursor(cursor,{sessionId,locationId,kind,query,limit});
  return afterId===null?null:{kind,query,limit,afterId};
}
export function readLocationDiscovery(request: Request,sessionId:string,locationId:string) {
  return read<LocationDiscoveryKind>(request,sessionId,locationId,locationDiscoveryKinds);
}
export function readAdministrationDiscovery(request: Request,sessionId:string) {
  return read<AdministrationDiscoveryKind>(request,sessionId,null,administrationDiscoveryKinds);
}
