import test from "node:test";
import assert from "node:assert/strict";
import { parseBackupReadRequest, serveBackupReadRequest } from "../../infra/staging/ops/backup-read-protocol.mjs";
test("forced reader exposes only list and named encrypted/signed artifacts", () => {
  assert.deepEqual(parseBackupReadRequest("list"), { kind: "list", before: null });
  assert.deepEqual(parseBackupReadRequest("get 20261101T160000Z-aaaaaaaaaaaa database.dump.age"), { kind: "get", id: "20261101T160000Z-aaaaaaaaaaaa", name: "database.dump.age" });
  for (const command of ["", "list;whoami", "list\nwhoami", "get ../../etc/passwd database.dump.age", "get 20261101T160000Z-aaaaaaaaaaaa ../private-key", "get 20261101T160000Z-aaaaaaaaaaaa signing-key.pem", "put 20261101T160000Z-aaaaaaaaaaaa database.dump.age", "rm anything", "scp -f /etc/passwd", " get 20261101T160000Z-aaaaaaaaaaaa database.dump.age"]) assert.throws(() => parseBackupReadRequest(command), /DENIED/u);
});

import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
test("reader pages retained history and streams only the requested regular artifact", async () => {
  const root = await mkdtemp(join(tmpdir(), "bm-backup-reader-"));
  for (let i=0;i<105;i++) await mkdir(join(root,"20261101T160000Z-"+i.toString(16).padStart(12,"0")));
  await mkdir(join(root,".partial-not-complete"));
  async function read(command) { const chunks=[]; const output=new Writable({write(chunk,encoding,callback){chunks.push(chunk);callback();}}); await serveBackupReadRequest({root,command,output}); return Buffer.concat(chunks); }
  const first=JSON.parse((await read("list")).toString()); assert.equal(first.sets.length,100); assert.ok(first.nextBefore);
  const next=JSON.parse((await read("list before "+first.nextBefore)).toString()); assert.equal(next.sets.length,5); assert.equal(next.nextBefore,null); assert.equal(new Set([...first.sets,...next.sets]).size,105);
  await writeFile(join(root,first.sets[0],"publication.sig"),"synthetic-signature-bytes"); assert.equal((await read("get "+first.sets[0]+" publication.sig")).toString(),"synthetic-signature-bytes");
});
