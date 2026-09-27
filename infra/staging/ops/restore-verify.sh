#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ "${BACKUP_SET:-}" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "BACKUP_SET is unsafe." >&2; exit 1; }
set_dir="/backups/$BACKUP_SET"
test -d /restore && test -z "$(find /restore -mindepth 1 -print -quit)" || { echo "Restore destination must exist and be empty." >&2; exit 1; }
(cd "$set_dir" && sha256sum --check <(node /opt/bm/infra/staging/ops/manifest-checksums.mjs manifest.json))
node /opt/bm/infra/staging/ops/configure-pg.mjs POSTGRES_ADMIN_DATABASE_URL
# shellcheck disable=SC1091
set -a
source /tmp/pg.env
set +a
restore_db="laila26_restore_verify_$(date -u +%Y%m%d%H%M%S)"
[[ "$restore_db" =~ ^laila26_restore_verify_[0-9]{14}$ ]]
dump_file="/tmp/restore.dump"
cleanup() {
  rm -f -- "$dump_file"
  dropdb --if-exists --force -- "$restore_db" >/dev/null 2>&1 || true
}
trap cleanup EXIT
age --decrypt --identity /run/secrets/backup-age-identity "/backups/$BACKUP_SET/database.dump.age" >"$dump_file"
createdb -- "$restore_db"
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$restore_db" "$dump_file"
PGDATABASE="$restore_db" psql --no-password --tuples-only --no-align --command="SELECT CASE WHEN count(*) = 51 AND max(name) = '051_v1_first_business_bootstrap.sql' THEN 'ok' ELSE 'invalid' END FROM bm_migrations.applied" | grep -Fx ok >/dev/null
PGDATABASE="$restore_db" psql --no-password --tuples-only --no-align --command="SELECT count(*) FROM bm.tenants" >/dev/null
mkdir -m 0700 /restore/evidence
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/private-evidence.tar.gz.age" | tar --extract --gzip --no-same-owner --no-same-permissions --directory=/restore/evidence
read -r expected_evidence_sha expected_evidence_count < <(node /opt/bm/infra/staging/ops/manifest-evidence.mjs "$set_dir/manifest.json")
read -r actual_evidence_sha actual_evidence_count < <(node /opt/bm/infra/staging/ops/evidence-tree-hash.mjs /restore/evidence)
test "$actual_evidence_sha" = "$expected_evidence_sha" && test "$actual_evidence_count" = "$expected_evidence_count" || { echo "Restored evidence does not match the backup manifest." >&2; exit 1; }
echo "Disposable database restore verified and removed; private evidence restored with an exact tree hash."
