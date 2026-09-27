import { writeFile } from "node:fs/promises";
const artifact = (name, sha, size) => ({ name, sha256: sha, size_bytes: Number(size) });
const manifest = {
  format: "laila26-staging-backup-v2",
  backup_set: process.env.backup_set,
  release_sha: process.env.BM_RELEASE_SHA,
  migration_head: process.env.BM_MIGRATION_HEAD,
  boundary: { started_at: process.env.BACKUP_BOUNDARY_STARTED_AT, completed_at: process.env.boundary_completed_at, writers_quiesced: true },
  evidence_tree: { sha256: process.env.evidence_tree_sha, file_count: Number(process.env.evidence_file_count) },
  artifacts: [
    artifact("database.dump.age", process.env.db_sha, process.env.db_size),
    artifact("private-evidence.tar.gz.age", process.env.evidence_sha, process.env.evidence_size)
  ]
};
await writeFile(process.env.manifest_plaintext, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
