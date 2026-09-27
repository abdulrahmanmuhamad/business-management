import { writeFile } from "node:fs/promises";
const manifest = {
  format: "laila26-staging-backup-v1",
  created_at: process.env.stamp,
  application_commit: process.env.BM_RELEASE_SHA,
  migration_head: process.env.migration_head,
  encrypted: true,
  evidence_tree: {
    sha256: process.env.evidence_tree_sha,
    file_count: Number(process.env.evidence_file_count)
  },
  artifacts: [
    { name: "database.dump.age", sha256: process.env.db_sha, size_bytes: Number(process.env.db_size) },
    { name: "private-evidence.tar.gz.age", sha256: process.env.evidence_sha, size_bytes: Number(process.env.evidence_size) }
  ]
};
await writeFile(`${process.env.set_dir}/manifest.json`, JSON.stringify(manifest, null, 2) + "\n", { mode: 0o600 });
