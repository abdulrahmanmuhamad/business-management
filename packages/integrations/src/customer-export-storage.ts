import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { link, mkdir, mkdtemp, open, rm, stat, statfs } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
export interface CustomerExportIdentity { readonly tenantId: string; readonly exportId: string; readonly token: string }
export interface CustomerExportEntry { readonly path: string; readonly byte_size: string; readonly sha256: string }
export class CustomerExportCapacityError extends Error {
  public constructor() { super("Customer export storage capacity is unavailable."); this.name = "CustomerExportCapacityError"; }
}
export function customerExportArtifactPath(root: string, identity: CustomerExportIdentity): string {
  if (!isAbsolute(root) || ![identity.tenantId, identity.exportId, identity.token].every(value => uuid.test(value))) {
    throw new TypeError("Customer export storage identity is invalid.");
  }
  return resolve(root, "customer-exports", identity.tenantId, identity.exportId, identity.token, "bundle.tar.gz");
}
export interface CustomerExportWorkspace {
  readonly root: string;
  readonly directory: string;
  readonly content: string;
  readonly bundle: string;
  readonly artifact: string;
  readonly maximumBytes: bigint;
  readonly minimumFreeBytes: bigint;
  written: bigint;
}
async function capacity(root: string, reserve: bigint): Promise<void> {
  const space = await statfs(root, { bigint: true });
  if (space.bavail * space.bsize <= reserve) throw new CustomerExportCapacityError();
}
export async function createCustomerExportWorkspace(root: string, identity: CustomerExportIdentity, options: {
  readonly maximumBytes: bigint; readonly minimumFreeBytes: bigint; readonly expectedSourceBytes: bigint
}): Promise<CustomerExportWorkspace> {
  if (options.maximumBytes<1n || options.minimumFreeBytes<0n || options.expectedSourceBytes<0n || options.expectedSourceBytes>options.maximumBytes) throw new CustomerExportCapacityError();
  const artifact = customerExportArtifactPath(root, identity), parent = dirname(artifact);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  // Source staging and the compressed bundle may coexist. Leave the configured
  // reserve for normal work; every streamed chunk checks free space again.
  await capacity(root, options.minimumFreeBytes + options.expectedSourceBytes * 2n);
  const directory = await mkdtemp(resolve(parent, ".building-")), content = resolve(directory, "content");
  await mkdir(content, { mode: 0o700 });
  return { root, artifact, directory, content, bundle: resolve(directory, "bundle.tar.gz"), ...options, written: 0n };
}
function entryPath(workspace: CustomerExportWorkspace, path: string): string {
  if (!/^(manifest\.json|files\.ndjson|data\/(bm|bm_auth)\.[a-z][a-z0-9_]*\.ndjson|(evidence|documents)\/[0-9a-f-]{36}\/versions\/[1-9][0-9]*\/original)$/u.test(path)) {
    throw new TypeError("Customer export archive path is invalid.");
  }
  return resolve(workspace.content, path);
}
export async function writeCustomerExportEntry(workspace: CustomerExportWorkspace, path: string,
  body: AsyncIterable<Uint8Array>, authorize: () => Promise<unknown>): Promise<CustomerExportEntry> {
  const destination = entryPath(workspace, path);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  const handle = await open(destination, "wx", 0o600), digest = createHash("sha256");
  let byteSize = 0n;
  try {
    for await (const chunk of body) {
      await authorize();
      if (!(chunk instanceof Uint8Array) || chunk.byteLength>262144) throw new TypeError("Customer export chunk exceeds its bound.");
      workspace.written += BigInt(chunk.byteLength); byteSize += BigInt(chunk.byteLength);
      if (workspace.written>workspace.maximumBytes) throw new CustomerExportCapacityError();
      await capacity(workspace.root, workspace.minimumFreeBytes);
      digest.update(chunk);
      let offset = 0;
      while (offset<chunk.byteLength) {
        const result = await handle.write(chunk, offset, chunk.byteLength-offset);
        if (result.bytesWritten<1) throw new Error("Customer export write made no progress.");
        offset += result.bytesWritten;
      }
    }
    await handle.sync();
    return { path, byte_size: byteSize.toString(), sha256: digest.digest("hex") };
  } finally { await handle.close(); }
}
export async function digestCustomerExportArtifact(path: string, authorize: () => Promise<unknown>, signal?:AbortSignal,maximumBytes?:bigint): Promise<{ readonly byteSize: bigint; readonly sha256: string }> {
  signal?.throwIfAborted();
  const digest = createHash("sha256"); let byteSize = 0n;
  const file = await stat(path,{bigint:true});
  signal?.throwIfAborted();
  if (!file.isFile() || file.size<1n || maximumBytes!==undefined&&file.size>maximumBytes) throw new Error("Customer export artifact is unavailable.");
  for await (const chunk of createReadStream(path, { highWaterMark: 65536,...(signal===undefined?{}:{signal}) })) {
    signal?.throwIfAborted();
    await authorize();
    signal?.throwIfAborted();
    digest.update(chunk as Buffer); byteSize += BigInt((chunk as Buffer).byteLength);
    if(maximumBytes!==undefined&&byteSize>maximumBytes)throw new Error("Customer export artifact exceeded its receipt size.");
  }
  return { byteSize, sha256: digest.digest("hex") };
}
export async function publishCustomerExportArtifact(workspace: CustomerExportWorkspace, authorize: () => Promise<unknown>) {
  await authorize();
  // Standard tar is included in the deployment image. No shell, customer file
  // name or caller-chosen path enters the command; all entries are generated.
  const handle = await open(workspace.bundle, "wx", 0o600), digest = createHash("sha256");
  const child = spawn("tar", ["-czf", "-", "-C", workspace.content, "."], { stdio: ["ignore", "pipe", "ignore"] });
  const completion = new Promise<void>((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolvePromise() : reject(new Error("Customer export archive creation failed.")));
  });
  void completion.catch(() => undefined);
  let byteSize = 0n;
  let failure: unknown, checking: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (checking !== undefined) return;
    checking = (async () => {
      await authorize(); await capacity(workspace.root, workspace.minimumFreeBytes);
    })().catch(error => { failure = error; child.kill("SIGTERM"); }).finally(() => { checking = undefined; });
  }, 1000);
  try {
    for await (const chunk of child.stdout) {
      await authorize(); await capacity(workspace.root, workspace.minimumFreeBytes);
      const bytes = chunk as Buffer;
      byteSize += BigInt(bytes.byteLength);
      if (byteSize>workspace.maximumBytes) throw new CustomerExportCapacityError();
      digest.update(bytes);
      let offset = 0;
      while (offset<bytes.byteLength) {
        const result = await handle.write(bytes,offset,bytes.byteLength-offset);
        if (result.bytesWritten<1) throw new Error("Customer export archive write made no progress.");
        offset += result.bytesWritten;
      }
    }
    await completion;
    if (checking !== undefined) await checking;
    if (failure !== undefined) throw failure;
    await handle.sync();
    const integrity = { byteSize, sha256: digest.digest("hex") };
    await authorize();
    await link(workspace.bundle, workspace.artifact);
    const parent = await open(dirname(workspace.artifact),"r");
    try { await parent.sync(); } finally { await parent.close(); }
    return integrity;
  } catch (error) {
    child.kill("SIGTERM"); await completion.catch(() => undefined);
    if (failure !== undefined) throw failure;
    throw error;
  } finally { clearInterval(timer); if (checking !== undefined) await checking; await handle.close(); }
}
export async function cleanCustomerExportWorkspace(workspace: CustomerExportWorkspace): Promise<void> {
  // Only this attempt's generated staging folder is removed. Original files,
  // database history and any published immutable artifact remain untouched.
  await rm(workspace.directory, { recursive: true, force: true });
}
