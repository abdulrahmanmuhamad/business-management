import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { captureOffsiteSet, checkOffsiteFreshness, listOffsiteSets, offsiteObjectName, offsiteTier, publishOffsiteSet, readStoredObjects, restoreOffsiteSet } from "../../infra/staging/ops/offsite-backup.mjs";
import { offsiteKeys, offsiteLifecycle, setUpBackblaze } from "../../infra/staging/ops/offsite-setup.mjs";
import { createVersionedS3BackupClient } from "../../infra/staging/ops/s3-backup-client.mjs";

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const unxml = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");
const realAge = (() => { try { execFileSync("age-keygen", ["--version"], { stdio: "ignore" }); return true; } catch { return false; } })();

/** A small S3 server over real HTTP: versions, paging, and the rights of the key that signs the request. */
async function storage(t) {
  const versions = new Map(), rights = { server: ["PUT", "GET", "HEAD"], monitor: ["LIST"] }, control = { failPuts: 0, corruptNext: false, pageSize: 1000 }; let sequence = 0; const puts = [];
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks), url = new URL(request.url, "http://localhost"), key = decodeURIComponent(url.pathname.slice("/synthetic-bucket/".length));
    const who = /Credential=SYNTHETIC([A-Z]+)0/u.exec(request.headers.authorization ?? "")?.[1]?.toLowerCase(), listing = url.pathname === "/synthetic-bucket" && request.method === "GET";
    const end = (status, headers = {}, value) => { response.writeHead(status, headers); response.end(value); };
    if (!rights[who]?.includes(listing ? "LIST" : request.method) && !(listing && who === "server")) return end(403);
    if (listing) {
      const prefix = url.searchParams.get("prefix");
      if (url.searchParams.has("versions")) return end(200, {}, `<ListVersionsResult>${[...versions].filter(([name]) => name.startsWith(prefix)).flatMap(([name, all]) =>
        [...all].reverse().map(item => `<Version><Key>${unxml(name)}</Key><VersionId>${item.id}</VersionId></Version>`)).join("")}</ListVersionsResult>`);
      const names = [...versions.keys()].filter(name => name.startsWith(prefix) && !versions.get(name).at(-1).hidden).sort(), from = Number(url.searchParams.get("continuation-token") ?? 0);
      const more = from + control.pageSize < names.length;
      return end(200, {}, `<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + control.pageSize}</NextContinuationToken>` : ""}${names.slice(from, from + control.pageSize)
        .map(name => `<Contents><Key>${unxml(name)}</Key></Contents>`).join("")}</ListBucketResult>`);
    }
    if (request.method === "PUT") {
      if (control.failPuts > 0) { control.failPuts--; return end(503); }
      assert.equal(sha(body), request.headers["x-amz-content-sha256"]); assert.equal(createHash("md5").update(body).digest("base64"), request.headers["content-md5"]);
      const item = { id: "v" + ++sequence, body: control.corruptNext ? Buffer.concat([body.subarray(1), Buffer.from("x")]) : body }; control.corruptNext = false;
      versions.set(key, [...(versions.get(key) ?? []), item]); puts.push(key); return end(200, { "x-amz-version-id": item.id });
    }
    const all = versions.get(key) ?? [], wanted = url.searchParams.get("versionId"), item = wanted ? all.find(one => one.id === wanted) : all.at(-1);
    if (!item || item.hidden) return end(404);
    return end(200, { "x-amz-version-id": item.id, "content-length": String(item.body.length) }, request.method === "HEAD" ? undefined : item.body);
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done)); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const connect = who => createVersionedS3BackupClient({ endpoint: "https://s3.us-east-005.backblazeb2.com", region: "us-east-005", bucket: "synthetic-bucket", prefix: "laila26",
    accessKeyId: `SYNTHETIC${who.toUpperCase()}0000`, secretAccessKey: "synthetic-nonfunctional-secret",
    fetcher: (url, init) => { const headers = { ...init.headers }; delete headers.host; return fetch(url.replace("https://s3.us-east-005.backblazeb2.com", base), { ...init, headers }); } });
  return { versions, control, puts, s3: connect("server"), monitor: connect("monitor") };
}

async function world(t) {
  const root = await mkdtemp(join(tmpdir(), "bm-offsite-")); t.after(() => rm(root, { recursive: true, force: true }));
  const at = Object.fromEntries(["evidence", "configuration", "spool", "state", "restored", "bin"].map(name => [name, join(root, name)]));
  for (const path of Object.values(at)) await mkdir(path, { mode: 0o700 });
  // The database tools are replaced here (tests/recovery/offsite-backup-probe.mjs uses the real ones).
  for (const name of ["pg_dump", "pg_dumpall"]) { await writeFile(join(at.bin, name), `#!/bin/sh\necho synthetic ${name}\n`); await chmod(join(at.bin, name), 0o755); }
  let recipient = "age1" + "q".repeat(58); const identityFile = join(root, "identity");
  if (realAge) { execFileSync("age-keygen", ["-o", identityFile], { stdio: "ignore" }); recipient = execFileSync("age-keygen", ["-y", identityFile], { encoding: "utf8" }).trim(); }
  else {
    // The CI host has no age: a stand-in that still changes every byte and refuses damaged input.
    await writeFile(identityFile, "synthetic");
    await writeFile(join(at.bin, "age"), `#!${process.execPath}\nconst c=require("node:crypto"),x=b=>Buffer.from(b.map(v=>v^90)),h=b=>c.createHash("sha256").update(b).digest();const i=[];process.stdin.on("data",d=>i.push(d)).on("end",()=>{const b=Buffer.concat(i);if(process.argv.includes("--encrypt"))process.stdout.write(Buffer.concat([h(b),x(b)]));else{const p=x(b.subarray(32));if(!h(p).equals(b.subarray(0,32)))process.exit(1);process.stdout.write(p)}});`);
    await chmod(join(at.bin, "age"), 0o755);
  }
  const path = process.env.PATH; process.env.PATH = at.bin + delimiter + path; t.after(() => { process.env.PATH = path; });
  await writeFile(join(at.configuration, "staging.env"), "SYNTHETIC=true\n");
  const keys = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const rows = [], source = "a".repeat(40); let clock = Date.parse("2026-12-23T09:07:00.000Z");
  const add = async content => {
    const key = `tenants/${randomUUID()}/evidence/${randomUUID()}/versions/1/original`, bytes = Buffer.from(content);
    await mkdir(dirname(join(at.evidence, key)), { recursive: true }); await writeFile(join(at.evidence, key), bytes);
    const row = { provider: "local-private", key, bytes: String(bytes.length), sha256: sha(bytes), kind: "evidence_original", version: "1" }; rows.push(row); return row;
  };
  const queries = [], client = { query: async text => {
    queries.push(text);
    if (text.includes("clock_timestamp")) return { rows: [{ boundary: new Date(clock).toISOString() }] };
    if (text.includes("pg_export_snapshot")) return { rows: [{ snapshot: "00000003-0000001B-1" }] };
    if (text.includes("to_regclass")) return { rows: [{ present: true }] };
    if (text.includes("SELECT provider")) return { rows: rows.map(row => ({ ...row })) };
    if (text.includes("bm_migrations")) return { rows: [{ name: "281_synthetic.sql", checksum: "c".repeat(64) }] };
    return { rows: [] };
  } };
  const capture = async known => captureOffsiteSet({ client, known: known ?? await readStoredObjects(at.state), source, recipient, signingKey: keys.privateKey, configurationRoot: at.configuration,
    evidenceRoot: at.evidence, spoolRoot: at.spool, env: { PATH: process.env.PATH } });
  const store = await storage(t);
  const publish = () => publishOffsiteSet({ s3: store.s3, spoolRoot: at.spool, stateRoot: at.state, publicKey: keys.publicKey, now: () => clock, pause: async () => {} });
  const restore = (extra = {}) => restoreOffsiteSet({ s3: store.s3, publicKey: keys.publicKey, identityFile, destinationRoot: at.restored, ...extra });
  return { at, rows, add, keys, queries, capture, publish, restore, store, tick: minutes => { clock += minutes * 60_000; }, now: () => clock };
}
const objectPuts = store => store.puts.filter(key => key.startsWith("laila26/objects/"));

test("each photo is uploaded once; later sets carry only the list, and a restore brings every byte back", async t => {
  const w = await world(t), first = await w.add("photo one"); await w.add("photo two");
  assert.equal((await w.capture()).newFiles, 2); const one = await w.publish();
  assert.equal(one.tier, "monthly"); assert.equal(objectPuts(w.store).length, 2);
  assert.ok(w.store.puts.at(-1).startsWith("laila26/complete/monthly/"), "the completion record is the very last upload");
  w.tick(60); const third = await w.add("photo three");
  const next = await w.capture(); assert.deepEqual([next.files, next.newFiles], [3, 1]); await w.publish();
  assert.equal(objectPuts(w.store).length, 3);
  // Nothing readable reaches the provider: no key, id, plain fingerprint or content.
  const sent = [...w.store.versions].map(([key, all]) => key + all.map(item => item.body.toString("latin1")).join("")).join("\n");
  for (const secret of ["photo one", first.key, first.sha256, "SYNTHETIC=true"]) assert.equal(sent.includes(secret), false);
  const result = await w.restore();
  assert.deepEqual([result.files, result.restored, result.already, result.migrationHead], [3, 3, 0, "281_synthetic.sql"]);
  for (const row of [first, third]) assert.equal(sha(await readFile(join(result.directory, "evidence", row.key))), row.sha256);
  assert.equal(await readFile(join(result.directory, "database.dump"), "utf8"), "synthetic pg_dump\n");
  await rm(join(result.directory, "evidence", first.key));
  assert.deepEqual(Object.values(await w.restore()).slice(4, 7), [3, 1, 2], "an interrupted restore continues");
  assert.deepEqual([await readdir(join(w.at.spool, "objects")), await readdir(join(w.at.spool, "sets"))], [[], []]);
});

test("customer exports are left out and the site is never paused", async t => {
  const w = await world(t); await w.add("photo"); await w.capture();
  assert.equal(w.queries.some(text => text.includes("customer_export_requests")), false);
  assert.ok(w.queries.includes("COMMIT")); assert.ok(w.queries.some(text => text.includes("READ ONLY")));
});

test("no internet, a lost upload or a damaged upload never makes a complete backup, and the next run finishes it", async t => {
  const w = await world(t); await w.add("photo one"); await w.add("photo two"); await w.capture();
  w.store.control.failPuts = 1000; await assert.rejects(w.publish(), /S3_BACKUP_REQUEST_REFUSED/u);
  assert.equal((await listOffsiteSets(w.store.s3)).length, 0);
  w.tick(60); w.store.control.failPuts = 0; w.store.control.corruptNext = true;
  assert.equal((await w.capture()).newFiles, 0, "encrypted copies waiting in the spool are reused");
  assert.equal((await readdir(join(w.at.spool, "sets"))).length, 1, "sets do not pile up while offline");
  await w.publish(); assert.equal((await listOffsiteSets(w.store.s3)).length, 1);
  assert.equal((await w.restore()).restored, 2);
});

test("a set is not completed when one of its files is not off-site", async t => {
  const w = await world(t), row = await w.add("photo"); await w.capture(new Set([offsiteObjectName(row)]));
  await assert.rejects(w.publish(), /SET_FILES_NOT_ALL_OFFSITE/u); assert.equal((await listOffsiteSets(w.store.s3)).length, 0);
});

test("a photo that is missing, changed or a link stops the backup", async t => {
  const w = await world(t), row = await w.add("photo"); await writeFile(join(w.at.evidence, row.key), "PHOTO");
  await assert.rejects(w.capture(), /ORIGINAL_CHANGED/u);
  await rm(join(w.at.evidence, row.key)); await assert.rejects(w.capture(), /ORIGINAL_MISSING_OR_UNSAFE/u);
  assert.deepEqual(await readdir(join(w.at.spool, "sets")), []);
});

test("a private key among the settings stops the backup", async t => {
  const w = await world(t); await w.add("photo"); await writeFile(join(w.at.configuration, "staging.env"), "AGE-SECRET-KEY-1SYNTHETIC\n");
  await assert.rejects(w.capture(), /PRIVATE_KEY_IN_CONFIGURATION/u);
});

test("a stolen server key cannot replace what a restore returns", async t => {
  const w = await world(t), row = await w.add("photo"); await w.capture(); const { id, tier } = await w.publish();
  const object = [...w.store.versions.keys()].find(key => key.startsWith("laila26/objects/")), junk = Buffer.from("replaced");
  for (const key of [object, `laila26/sets/${tier}/${id}/publication.json`, `laila26/sets/${tier}/${id}/database.dump.age`]) await w.store.s3.putObject(key, { body: junk, bytes: junk.length, sha256: sha(junk) });
  w.store.versions.get(object).push({ id: "marker", hidden: true, body: Buffer.alloc(0) });
  const result = await w.restore(); assert.equal(sha(await readFile(join(result.directory, "evidence", row.key))), row.sha256);
  const other = generateKeyPairSync("ed25519", { privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  await assert.rejects(w.restore({ publicKey: other.publicKey }), /OFFSITE_OBJECT_NOT_RECOVERABLE/u);
});

test("a half-written line in the list of stored files is uploaded again, not trusted", async t => {
  const w = await world(t), row = await w.add("photo"); await appendFile(join(w.at.state, "objects.ndjson"), `{"object":"${offsiteObjectName(row)}","vers`);
  await w.capture(); await w.publish(); assert.equal(objectPuts(w.store).length, 1);
  assert.deepEqual([...await readStoredObjects(w.at.state)], [offsiteObjectName(row)]);
});

test("first of the month, first of the week and the rest are kept for different times", () => {
  let state = {}; const seen = [];
  for (const id of ["20261130T230700Z", "20261201T000700Z", "20261201T010700Z", "20261207T000700Z", "20261207T010700Z", "20270101T000700Z"]) {
    const { tier, ...next } = offsiteTier(id + "-aaaaaaaaaaaa", state); state = next; seen.push(tier);
  }
  assert.deepEqual(seen, ["monthly", "monthly", "hourly", "weekly", "hourly", "monthly"]);
});

test("the hourly check works with a key that can only list names, and fails when a backup is late", async t => {
  const w = await world(t), now = w.now;
  await assert.rejects(checkOffsiteFreshness({ s3: w.store.monitor, now }), /NO_COMPLETE_OFFSITE_BACKUP/u);
  await w.add("photo"); await w.capture(); await w.publish(); w.tick(60); await w.capture(); await w.publish(); w.store.control.pageSize = 1;
  w.tick(170); assert.equal((await checkOffsiteFreshness({ s3: w.store.monitor, now })).ageMinutes, 170);
  w.tick(15); await assert.rejects(checkOffsiteFreshness({ s3: w.store.monitor, now }), /OFFSITE_BACKUP_LATE/u);
  await assert.rejects(w.store.monitor.currentVersion("laila26/complete/monthly/x.json"), /REFUSED/u);
});

test("setup asks Backblaze for a locked private bucket and keys that cannot delete", async () => {
  const calls = [], refuse = {};
  const fetcher = async (url, init) => {
    const name = url.split("/").at(-1), body = init.body ? JSON.parse(init.body) : null; calls.push({ url, body, authorization: init.headers.authorization });
    if (refuse[name]) return Response.json({ code: refuse[name] }, { status: 400 });
    if (name === "b2_authorize_account") return Response.json({ accountId: "acct", authorizationToken: "token", apiInfo: { storageApi: { apiUrl: "https://api005.backblazeb2.com", s3ApiUrl: "https://s3.us-east-005.backblazeb2.com" } } });
    if (name === "b2_create_bucket") return Response.json({ bucketId: "bucket" });
    if (name === "b2_update_bucket") return Response.json({ lifecycleRules: offsiteLifecycle, fileLockConfiguration: { value: { isFileLockEnabled: true, defaultRetention: body.defaultRetention } } });
    return Response.json({ applicationKeyId: "id-" + body.keyName, applicationKey: "secret-" + body.keyName, capabilities: body.capabilities });
  };
  const run = () => setUpBackblaze({ masterKeyId: "synthetic", masterKey: "synthetic-master", bucketName: "synthetic-bucket", fetcher });
  const made = await run();
  assert.deepEqual([made.endpoint, made.region, made.keys.server.id], ["https://s3.us-east-005.backblazeb2.com", "us-east-005", "id-laila26-server"]);
  const bucket = calls.find(call => call.url.endsWith("b2_create_bucket")).body;
  assert.equal(bucket.bucketType, "allPrivate"); assert.equal(bucket.fileLockEnabled, true);
  assert.equal(bucket.lifecycleRules.some(rule => "laila26/objects/".startsWith(rule.fileNamePrefix)), false, "no rule ever removes photos");
  for (const rights of Object.values(offsiteKeys)) assert.equal(rights.some(right => /delete|bypass|Retentions|Keys/u.test(right)), false);
  for (const call of calls.filter(item => item.url.endsWith("b2_create_key"))) assert.deepEqual(call.body.bucketIds, ["bucket"]);
  assert.equal(calls.slice(1).some(call => JSON.stringify(call).includes("synthetic-master")), false, "the master key is only used to sign in");
  refuse.b2_authorize_account = "bad_auth_token"; await assert.rejects(run(), /sign in".*bad_auth_token/u);
});
