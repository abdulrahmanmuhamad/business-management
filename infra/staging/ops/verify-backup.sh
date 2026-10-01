#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ "${BACKUP_SET:-}" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "BACKUP_SET is unsafe." >&2; exit 1; }
set_dir="/backups/$BACKUP_SET"; manifest="$(mktemp)"; checks="$(mktemp)"
cleanup() { rm -f -- "$manifest" "$checks"; }
trap cleanup EXIT INT TERM
test -d "$set_dir"
mapfile -t names < <(find "$set_dir" -mindepth 1 -maxdepth 1 -type f -printf '%f\n' | sort)
test "${names[*]}" = "database.dump.age manifest.json.age private-evidence.tar.gz.age" || { echo "Backup set must contain exactly three encrypted artifacts." >&2; exit 1; }
test "$(find "$set_dir" -mindepth 1 -maxdepth 1 ! -type f -print -quit)" = ""
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/manifest.json.age" >"$manifest"
node /opt/bm/infra/staging/ops/validate-backup-manifest.mjs "$manifest" >"$checks"
while read -r sha size name; do
  test "$(stat --format=%s "$set_dir/$name")" = "$size" || { echo "Encrypted artifact size mismatch." >&2; exit 1; }
  test "$(sha256sum "$set_dir/$name" | cut -d' ' -f1)" = "$sha" || { echo "Encrypted artifact checksum mismatch." >&2; exit 1; }
done <"$checks"
# Parsers may finish before age reaches its authenticated end of stream.
# Drain the remaining bytes without writing plaintext to disk, and retain failures.
consume_verified_stream() {
  local parser_status=0 drain_status=0
  "$@" || parser_status=$?
  cat >/dev/null || drain_status=$?
  test "$parser_status" -eq 0 && test "$drain_status" -eq 0
}
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/database.dump.age" | consume_verified_stream pg_restore --list >/dev/null
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/private-evidence.tar.gz.age" | consume_verified_stream tar --list --gzip >/dev/null
test -z "$(find "$set_dir" -maxdepth 1 -type f ! -name '*.age' -print -quit)"
echo "Authenticated encrypted backup set verified: $BACKUP_SET"
