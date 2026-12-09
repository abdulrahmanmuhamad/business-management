import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encryptedArtifactNames, publishSealedSet } from "../../infra/staging/ops/online-backup-set.mjs";
import { createVersionedS3BackupClient, signS3BackupRequest, readS3Body } from "../../infra/staging/ops/s3-backup-client.mjs";
import { publishS3Backup, receiveS3Backup } from "../../infra/staging/ops/s3-backup-transfer.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const vector = { region: "us-east-1", accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", now: Date.parse("2013-05-24T00:00:00Z") };
test("SigV4 matches three independent AWS published vectors including query and reserved URI encoding", () => {
  const get = signS3BackupRequest({ ...vector, method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9" } });
  assert.equal(get.headers.authorization.split("Signature=")[1], "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
  const put = signS3BackupRequest({ ...vector, method: "PUT", url: "https://examplebucket.s3.amazonaws.com/test$file.text", payloadSha256: sha("Welcome to Amazon S3."),
    headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY" } });
  assert.equal(put.headers.authorization.split("Signature=")[1], "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  assert.equal(new URL(put.url).pathname, "/test%24file.text");
  const list = signS3BackupRequest({ ...vector, method: "GET", url: "https://examplebucket.s3.amazonaws.com/?prefix=J&max-keys=2" });
  assert.equal(list.headers.authorization.split("Signature=")[1], "34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  assert.throws(() => signS3BackupRequest({ ...vector, method: "DELETE", url: get.url }), /INVALID_S3_SIGNING_INPUT/u);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "bm-s3-backup-")); t.after(() => rm(root, { recursive: true, force: true }));
  const sealed = join(root, "sealed"), sourceRoot = join(root, "published"), destinationRoot = join(root, "received");
  for (const path of [sealed, sourceRoot, destinationRoot]) await mkdir(path, { mode: 0o700 });
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const id = "20261208T120000Z-aaaaaaaaaaaa", source = "a".repeat(40), now = Date.parse("2026-12-08T12:00:00Z");
  for (const name of encryptedArtifactNames) await writeFile(join(sealed, name), "synthetic S3 ciphertext protocol stub:" + name);
  await publishSealedSet({ sealedDirectory: sealed, finalRoot: sourceRoot, signingKey: keys.privateKey,
    metadata: { id, source, boundary: new Date(now).toISOString(), configurationSha256: "b".repeat(64), writersPaused: false, producersComplete: true, controlPlaneStable: true } });
  const objects = new Map(), events = [], control = { enabled: true, interrupt: false, corrupt: false, substitute: false }; let sequence = 0;
  const fetcher = async (text, request) => {
    const url = new URL(text), key = decodeURIComponent(url.pathname.slice("/synthetic-bucket/".length));
    events.push({ method: request.method, key, versionId: url.searchParams.get("versionId") });
    assert.equal(request.redirect, "error"); assert.match(request.headers.authorization, /^AWS4-HMAC-SHA256/u);
    if (url.searchParams.has("versioning")) return new Response("<VersioningConfiguration><Status>" + (control.enabled ? "Enabled" : "Suspended") + "</Status></VersioningConfiguration>");
    if (url.searchParams.has("list-type")) {
      const keys = [...objects.keys()].filter(key => key.startsWith("backup/complete/")).sort();
      return new Response("<ListBucketResult><IsTruncated>false</IsTruncated>" + keys.map(key => "<Contents><Key>" + key + "</Key></Contents>").join("") + "</ListBucketResult>");
    }
    if (request.method === "PUT") {
      const chunks = [];
      if (Buffer.isBuffer(request.body)) chunks.push(request.body);
      else for await (const chunk of request.body) chunks.push(Buffer.from(chunk));
      const bytes = Buffer.concat(chunks);
      assert.equal(sha(bytes), request.headers["x-amz-content-sha256"]); assert.equal(Number(request.headers["content-length"]), bytes.length);
      assert.equal(request.headers["x-amz-acl"], "private");
      const item = { versionId: "version-" + ++sequence, bytes }; objects.set(key, [...(objects.get(key) ?? []), item]);
      if (control.interrupt && key.endsWith(encryptedArtifactNames[0])) throw new Error("synthetic lost upload acknowledgment");
      return new Response(null, { status: 200, headers: { "x-amz-version-id": item.versionId } });
    }
    const versions = objects.get(key), item = request.method === "HEAD" ? versions?.at(-1) : versions?.find(item => item.versionId === url.searchParams.get("versionId"));
    if (!item) return new Response(null, { status: 404 });
    const bytes = control.corrupt && key.endsWith(encryptedArtifactNames[0]) ? Buffer.from("corrupt") : item.bytes;
    return new Response(request.method === "HEAD" ? null : bytes, { status: 200,
      headers: { "x-amz-version-id": control.substitute ? "substituted-version" : item.versionId, "content-length": String(bytes.length) } });
  };
  const client = createVersionedS3BackupClient({ endpoint: "https://nyc3.digitaloceanspaces.com", region: "nyc3", bucket: "synthetic-bucket", prefix: "backup",
    accessKeyId: "SYNTHETICKEY0000000", secretAccessKey: "synthetic-nonfunctional-secret", fetcher, now: () => now });
  return { sourceRoot, destinationRoot, client, control, objects, events, now,
    args: { client, sourceRoot, id, source, publicKey: keys.publicKey, clockUncertaintyMs: 1000, now: () => now + 10_000 } };
}

test("versioned publisher reads every exact version before final completion, then independent recovery works after source loss", async t => {
  const f = await fixture(t), receipt = await publishS3Backup(f.args);
  assert.equal(receipt.integrityVerified, true); assert.equal(receipt.ageUpperBoundMs, 11_000);
  const completionPut = f.events.findIndex(item => item.method === "PUT" && item.key.startsWith("backup/complete/"));
  assert(completionPut > 11); assert.equal(f.events.filter(item => item.method === "PUT").length, 12);
  assert.equal(f.events.some(item => item.method === "DELETE"), false);
  const listed = await f.client.listCompletePage(); assert.deepEqual(listed.keys, [receipt.pointer.key]);
  assert.equal(await f.client.currentVersion(receipt.pointer.key), receipt.pointer.versionId);
  const discovered = await readS3Body(await f.client.getObject(receipt.pointer.key, receipt.pointer.versionId), 65_536);
  assert.equal(sha(discovered), receipt.pointer.sha256);
  await rm(f.sourceRoot, { recursive: true }); // Only this test's synthetic source is lost.
  const recovered = await receiveS3Backup({ ...f.args, pointer: receipt.pointer, destinationRoot: f.destinationRoot });
  assert.equal(recovered.integrityVerified, true); assert.equal(recovered.envelope.boundary, receipt.boundary);
  assert.deepEqual((await readdir(join(f.destinationRoot, f.args.id))).sort(), [...encryptedArtifactNames, "publication.json", "publication.sig"].sort());
  assert.equal(JSON.stringify(receipt).includes("synthetic-nonfunctional-secret"), false);
});

test("suspended versioning, interrupted transfers and tampered readback cannot create an accepted completion", async t => {
  const f = await fixture(t);
  f.control.enabled = false; await assert.rejects(publishS3Backup(f.args), /S3_BUCKET_VERSIONING_REQUIRED/u);
  assert.equal(f.events.some(item => item.method === "PUT"), false);
  f.control.enabled = true; f.control.interrupt = true; await assert.rejects(publishS3Backup(f.args), /S3_BACKUP_REQUEST_FAILED/u);
  assert.equal([...f.objects.keys()].some(key => key.startsWith("backup/complete/")), false);
  f.control.interrupt = false; f.control.corrupt = true; await assert.rejects(publishS3Backup(f.args), /S3_READBACK_INTEGRITY_FAILED/u);
  assert.equal([...f.objects.keys()].some(key => key.startsWith("backup/complete/")), false);
  f.control.corrupt = false; assert.equal((await publishS3Backup(f.args)).integrityVerified, true);
});

test("version substitution and changed completion receipts refuse recovery without touching the last verified set", async t => {
  const f = await fixture(t), receipt = await publishS3Backup(f.args);
  await receiveS3Backup({ ...f.args, pointer: receipt.pointer, destinationRoot: f.destinationRoot });
  f.control.substitute = true;
  await assert.rejects(receiveS3Backup({ ...f.args, pointer: receipt.pointer, destinationRoot: f.destinationRoot }), /S3_VERSION_SUBSTITUTED/u);
  f.control.substitute = false;
  await assert.rejects(receiveS3Backup({ ...f.args, pointer: { ...receipt.pointer, sha256: "0".repeat(64) }, destinationRoot: f.destinationRoot }), /S3_COMPLETION_INTEGRITY_FAILED/u);
  assert((await readdir(f.destinationRoot)).includes(f.args.id));
  await assert.rejects(f.client.getObject("another-prefix/private.age", randomUUID()), /OUTSIDE_SCOPE/u);
});

test("transfer retries create distinct immutable object keys and cannot refresh stale captured age", async t => {
  const f = await fixture(t), first = await publishS3Backup(f.args), second = await publishS3Backup({ ...f.args, now: () => f.now + 900_001 });
  assert.notEqual(first.pointer.key, second.pointer.key); assert.equal(second.fresh, false); assert.equal(second.ageUpperBoundMs, 901_001);
  assert.equal(f.objects.get(first.pointer.key).length, 1);
  assert.equal(f.events.some(item => item.method === "DELETE"), false);
});
