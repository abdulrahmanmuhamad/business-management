#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ "${BACKUP_SET:-}" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "BACKUP_SET is unsafe." >&2; exit 1; }
set_dir="/backups/$BACKUP_SET"
test -d /restore && test -z "$(find /restore -mindepth 1 -print -quit)" || { echo "Restore destination must exist and be empty." >&2; exit 1; }
node /opt/bm/infra/staging/ops/configure-pg.mjs POSTGRES_ADMIN_DATABASE_URL
set -a; source /tmp/pg.env; set +a
restore_db="laila26_restore_verify_$(date -u +%Y%m%d%H%M%S)"; dump_file="$(mktemp)"; manifest="$(mktemp)"; created=false; verified=false
cleanup() {
  local original="$1" cleanup_status=0
  trap - EXIT INT TERM
  rm -f -- "$dump_file" "$manifest" || cleanup_status=1
  rm -rf -- /restore/evidence || cleanup_status=1
  test -z "$(find /restore -mindepth 1 -print -quit)" || cleanup_status=1
  if test "$created" = true; then
    dropdb --force -- "$restore_db" || cleanup_status=1
    exists="$(psql --dbname=postgres --no-password --tuples-only --no-align --command="SELECT count(*) FROM pg_database WHERE datname = '$restore_db'")" || cleanup_status=1
    test "$exists" = "0" || cleanup_status=1
  fi
  if test "$original" -ne 0; then exit "$original"; fi
  test "$cleanup_status" -eq 0 || { echo "Disposable restore cleanup failed." >&2; exit 1; }
  test "$verified" = true && echo "Disposable database and authoritative evidence reconciliation passed; database and plaintext were removed."
}
on_exit() { cleanup "$?"; }
trap on_exit EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
/opt/bm/infra/staging/ops/verify-backup.sh >/dev/null
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/manifest.json.age" >"$manifest"
node /opt/bm/infra/staging/ops/validate-backup-manifest.mjs "$manifest" >/dev/null
read -r expected_migration_head expected_migration_count < <(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(m.migration_head,Number(m.migration_head.slice(0,3)))' "$manifest")
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/database.dump.age" >"$dump_file"
createdb -- "$restore_db"; created=true
pg_restore --exit-on-error --no-owner --no-privileges --dbname="$restore_db" "$dump_file"
# PostgreSQL dumps omit optimizer statistics. Recovery includes preparing them,
# before any working-service or timing claim; never ANALYZE the live database.
PGDATABASE="$restore_db" psql --no-password --set=ON_ERROR_STOP=1 --command='ANALYZE' >/dev/null
restored_migration_identity="$(
  PGDATABASE="$restore_db" psql \
    --no-password \
    --tuples-only \
    --no-align \
    --set=ON_ERROR_STOP=1 \
    --set=expected_head="$expected_migration_head" \
    --set=expected_count="$expected_migration_count" <<'SQL'
SELECT CASE
  WHEN count(*) = :'expected_count'::integer
   AND max(name) = :'expected_head'
  THEN 'ok'
  ELSE 'invalid'
END
FROM bm_migrations.applied;
SQL
)"
test "$restored_migration_identity" = "ok" || {
  echo "Restored migration identity mismatch." >&2
  exit 1
}
mkdir -m 0700 /restore/evidence
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/private-evidence.tar.gz.age" | tar --extract --gzip --no-same-owner --no-same-permissions --directory=/restore/evidence
read -r expected_sha expected_count < <(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(m.evidence_tree.sha256,m.evidence_tree.file_count)' "$manifest")
read -r actual_sha actual_count < <(node /opt/bm/infra/staging/ops/evidence-tree-hash.mjs /restore/evidence)
test "$actual_sha" = "$expected_sha" && test "$actual_count" = "$expected_count" || { echo "Restored evidence tree identity mismatch." >&2; exit 1; }
PGDATABASE="$restore_db" node /opt/bm/infra/staging/ops/reconcile-restored-evidence.mjs /restore/evidence >/dev/null
verified=true
