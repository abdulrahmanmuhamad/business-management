#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
test -n "${BACKUP_AGE_RECIPIENT:-}" || { echo "BACKUP_AGE_RECIPIENT is required." >&2; exit 1; }
[[ "${BM_RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "Exact release SHA is required." >&2; exit 1; }
node /opt/bm/infra/staging/ops/configure-pg.mjs POSTGRES_ADMIN_DATABASE_URL
# shellcheck disable=SC1091
set -a
source /tmp/pg.env
set +a
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
set_dir="/backups/${stamp}-${BM_RELEASE_SHA:0:12}"
mkdir -m 0700 -- "$set_dir"
db_tmp="$set_dir/database.dump.age.partial"
evidence_tmp="$set_dir/private-evidence.tar.gz.age.partial"
cleanup() { rm -f -- "$db_tmp" "$evidence_tmp"; }
trap cleanup EXIT
pg_dump --format=custom --no-password | age --recipient "$BACKUP_AGE_RECIPIENT" --output "$db_tmp"
test -s "$db_tmp"
tar --create --gzip --directory=/evidence . | age --recipient "$BACKUP_AGE_RECIPIENT" --output "$evidence_tmp"
test -s "$evidence_tmp"
mv -- "$db_tmp" "$set_dir/database.dump.age"
mv -- "$evidence_tmp" "$set_dir/private-evidence.tar.gz.age"
migration_head="$(psql --no-password --tuples-only --no-align --command='SELECT max(name) FROM bm_migrations.applied')"
read -r evidence_tree_sha evidence_file_count < <(node /opt/bm/infra/staging/ops/evidence-tree-hash.mjs /evidence)
db_sha="$(sha256sum "$set_dir/database.dump.age" | cut -d' ' -f1)"
evidence_sha="$(sha256sum "$set_dir/private-evidence.tar.gz.age" | cut -d' ' -f1)"
db_size="$(stat --format=%s "$set_dir/database.dump.age")"
evidence_size="$(stat --format=%s "$set_dir/private-evidence.tar.gz.age")"
export stamp migration_head evidence_tree_sha evidence_file_count db_sha evidence_sha db_size evidence_size set_dir
node /opt/bm/infra/staging/ops/write-backup-manifest.mjs
chmod 0600 "$set_dir/manifest.json"
trap - EXIT
echo "Encrypted backup set created: $(basename "$set_dir")"
